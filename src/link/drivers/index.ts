import { spawn } from 'node:child_process';
import path from 'node:path';
import { terminalText } from '../../core/terminal-text.js';
import { killTree } from '../../tools/bash/shell.js';
import { acp } from './acp.js';
import { codex } from './codex.js';
import { harnessEnvironment, launchCommand } from './command.js';
import { claude, custom } from './print.js';
import { type Frame, type HarnessInput, type HarnessResult, object, type Protocol } from './protocol.js';

export type { HarnessInput, HarnessResult } from './protocol.js';

const MAX_LINE = 8 * 1024 * 1024;
const MAX_OUTPUT = 32 * 1024 * 1024;

// During cancellation a server may acknowledge the interrupt before sending
// the final usage. Never advance a handshake, send a prompt or accept output.
function finalAccounting(kind: HarnessInput['kind'], frame: Frame) {
  if (kind === 'codex') return frame.method === 'thread/tokenUsage/updated' || frame.method === 'turn/completed';
  if (kind === 'acp') {
    if (frame.method === 'session/update') return object(object(frame.params).update).sessionUpdate === 'usage_update';
    return !frame.method && typeof object(frame.result).stopReason === 'string';
  }
  return frame.type === 'result' || (kind === 'custom' && frame.type === 'error');
}

/** 协议按 UTF-8 分行，进度非最终结果。直到子进程退出，任务才可交接。 */
export async function runHarness(options: HarnessInput): Promise<HarnessResult> {
  let metered = false;
  const input: HarnessInput = {
    ...options,
    cwd: path.resolve(options.cwd),
    onProgress(text) {
      const clean = terminalText(text);
      if (clean) options.onProgress?.(clean);
    },
    onUsage(metrics) {
      if (metered) return;
      metered = true;
      options.onUsage?.(metrics);
    },
  };
  const { signal } = input;
  signal.throwIfAborted();
  const { file, args } = launchCommand(input);
  const child = spawn(file, args, {
    cwd: input.cwd,
    env: harnessEnvironment(),
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let cancelled = false;
  const send = (frame: Frame) => {
    if (!cancelled) child.stdin.write(JSON.stringify(frame) + '\n');
  };
  const end = (data: string) => child.stdin.end(data);
  const protocol: Protocol =
    input.kind === 'codex'
      ? codex(input, send)
      : input.kind === 'acp'
        ? acp(input, send)
        : input.kind === 'claude'
          ? claude(input, end)
          : custom(input, end);

  return new Promise<HarnessResult>((resolve, reject) => {
    let outcome: HarnessResult | undefined;
    let failure: Error | undefined;
    let timer: NodeJS.Timeout | undefined;
    let closed = false;
    let pending = '';
    let bytes = 0;
    const running = () => child.exitCode === null && child.signalCode === null;
    const cleanup = () => {
      if (running()) killTree(child.pid, { sync: true });
    };

    function finish(code: number | null): void {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      process.off('exit', cleanup);
      signal.removeEventListener('abort', abort);
      child.stdin.destroy();
      child.stdout.destroy();
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error('外部工具异常退出 (' + (code ?? 'signal') + ')，请检查原生 CLI 版本和登录状态'));
      else if (!outcome) reject(new Error('外部工具未返回完成消息'));
      else resolve(outcome);
    }

    function stop(error: Error, grace = 0): void {
      if (closed || failure) return;
      failure = error;
      clearTimeout(timer);
      timer = setTimeout(() => {
        cleanup();
        finish(null);
      }, grace);
    }
    function abort(): void {
      if (closed || failure) return;
      const canCancel = !child.stdin.writableEnded && protocol.cancel;
      if (canCancel) protocol.cancel?.();
      cancelled = true;
      stop(signal.reason instanceof Error ? signal.reason : new DOMException('外部任务已取消', 'AbortError'), canCancel ? 250 : 0);
    }

    function read(line: string): void {
      if (closed || (failure && (!cancelled || metered)) || !line.trim()) return;
      if (line.length > MAX_LINE) throw new Error('外部工具单行输出过大');
      let frame: unknown;
      try {
        frame = JSON.parse(line);
      } catch {
        throw new Error('外部工具返回无效 JSONL');
      }
      if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('外部工具返回无效消息');
      if (cancelled && !finalAccounting(input.kind, frame as Frame)) return;
      if (outcome) {
        if (input.kind === 'custom' || input.kind === 'claude') throw new Error('外部工具在完成后继续输出');
        return;
      }
      const result = protocol.receive(frame as Frame);
      if (!result || failure) return;
      const text = terminalText(result.text);
      if (!text.trim()) throw new Error('外部工具未返回最终回答');
      outcome = { ...result, text };
      if (!child.stdin.writableEnded) child.stdin.end();
      // RPC 服务器有时会在 EOF 后继续监听。已收到完成事件，给它留出正常退出时间。
      clearTimeout(timer);
      timer = setTimeout(() => {
        const force = running() && (input.kind === 'codex' || input.kind === 'acp');
        cleanup();
        finish(force ? 0 : child.exitCode);
      }, 3000);
    }

    function consume(data: string, eof = false): void {
      if (closed || (failure && (!cancelled || metered))) return;
      try {
        bytes += Buffer.byteLength(data);
        if (bytes > MAX_OUTPUT) throw new Error('外部工具输出过大');
        const lines = (pending + data).split('\n');
        pending = eof ? '' : (lines.pop() ?? '');
        if (pending.length > MAX_LINE) throw new Error('外部工具单行输出过大');
        for (const line of lines) {
          try {
            read(line);
          } catch (error) {
            // A route change may share a read with the final bill. Stop
            // immediately, then only account for frames already delivered.
            cancelled = true;
            stop(error instanceof Error ? error : new Error('外部协议错误'));
            if (metered) break;
          }
        }
      } catch (error) {
        stop(error instanceof Error ? error : new Error('外部协议错误'));
      }
    }

    process.once('exit', cleanup);
    signal.addEventListener('abort', abort, { once: true });
    child.on('error', () => stop(new Error('无法启动外部工具，请检查可执行文件和工作目录')));
    child.stdin.on('error', () => {
      if (!outcome) stop(new Error('外部工具输入管道关闭'));
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (data: string) => consume(data));
    child.stdout.on('end', () => {
      consume('', true);
      if (!outcome && !failure) stop(new Error('外部工具未返回完成消息'));
    });
    child.stdout.on('error', () => stop(new Error('读取外部工具输出失败')));
    child.on('exit', (code) => {
      if (closed || failure) return;
      clearTimeout(timer);
      timer = setTimeout(() => finish(code), 1000);
    });
    child.on('close', finish);
    protocol.start();
  });
}
