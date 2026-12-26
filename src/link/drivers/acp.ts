import { VERSION } from '../../core/version.js';
import {
  type Frame,
  type HarnessInput,
  type HarnessResult,
  identifier,
  object,
  type Protocol,
  rpcResult,
  type Send,
  string,
  usage,
  usd,
} from './protocol.js';

function list(value: unknown): Frame[] {
  return Array.isArray(value) ? value.map(object) : [];
}

function modeOption(options: unknown) {
  return list(options).find((option) => option.category === 'mode' || option.id === 'mode');
}

function readMode(options: string[]): string {
  const mode = ['read-only', 'read_only', 'readonly', 'plan'].find((candidate) => options.includes(candidate));
  if (!mode) throw new Error('ACP 工具未提供只读或 plan 模式，已停止，未发送任务');
  return mode;
}

function checkMode(mode: unknown) {
  if (/^(?:bypasspermissions|yolo|fullaccess|dangerfullaccess|allowall|autoapprove)$/i.test(string(mode).replace(/[-_]/g, ''))) {
    throw new Error('拒绝使用自动批准全部操作的 ACP 模式');
  }
}

/** ACP 模式由对端实施。客户端不提供 fs、terminal 能力，拒绝每一次额外授权。 */
export function acp(input: HarnessInput, send: Send): Protocol {
  let requestId = 0;
  let method = '';
  let sessionId: string | undefined;
  let expectedMode: string | undefined;
  let text = '';
  let costUsd: number | undefined;
  const request = (name: string, params: Frame) => {
    method = name;
    send({ jsonrpc: '2.0', id: ++requestId, method, params });
  };
  const prompt = () => request('session/prompt', { sessionId, prompt: [{ type: 'text', text: input.prompt }] });

  function selectMode(result: Frame) {
    const mode = modeOption(result.configOptions);
    if (input.write) {
      checkMode(mode?.currentValue ?? object(result.modes).currentModeId);
      return prompt();
    }
    if (mode) {
      const options = list(mode.options).flatMap((option) => (option.options ? list(option.options) : [option]));
      expectedMode = readMode(options.map((option) => string(option.value)));
      if (mode.currentValue === expectedMode) return prompt();
      return request('session/set_config_option', { sessionId, configId: identifier(mode.id), value: expectedMode });
    }
    // 兼容只实现旧版 modes 的对端。
    const modes = object(result.modes);
    expectedMode = readMode(list(modes.availableModes).map((m) => string(m.id)));
    if (modes.currentModeId === expectedMode) return prompt();
    request('session/set_mode', { sessionId, modeId: expectedMode });
  }

  function update(p: Frame) {
    if (!sessionId || p.sessionId !== sessionId || method !== 'session/prompt') return;
    const u = object(p.update);
    if (object(u._meta)['opencode/child-session'] || object(p._meta)['opencode/child-session']) return;
    if (u.sessionUpdate === 'agent_message_chunk' && object(u.content).type === 'text') {
      const delta = string(object(u.content).text);
      text += delta;
      input.onProgress?.(delta);
    } else if (u.sessionUpdate === 'usage_update') {
      const cost = object(u.cost);
      costUsd = cost.currency === 'USD' ? usd(cost.amount) : undefined;
    } else {
      const mode = u.sessionUpdate === 'current_mode_update' ? u.currentModeId : modeOption(u.configOptions)?.currentValue;
      checkMode(mode);
      if (expectedMode && mode !== undefined && mode !== expectedMode) throw new Error('ACP 会话离开只读模式');
    }
  }

  return {
    start() {
      request('initialize', { protocolVersion: 1, clientInfo: { name: 'roastcli', version: VERSION }, clientCapabilities: {} });
    },
    receive(frame): HarnessResult | undefined {
      if (frame.jsonrpc !== '2.0') throw new Error('无效的 ACP 帧');
      if (frame.method) {
        if (frame.id === undefined) {
          if (frame.method === 'session/update') update(object(frame.params));
        } else {
          const reply = { jsonrpc: '2.0', id: frame.id };
          if (frame.method === 'session/request_permission') {
            send({ ...reply, result: { outcome: { outcome: 'cancelled' } } });
          } else {
            send({ ...reply, error: { code: -32601, message: 'Unsupported client request' } });
          }
        }
        return;
      }
      const result = rpcResult(frame, requestId);
      switch (method) {
        case 'initialize':
          if (result.protocolVersion !== 1) throw new Error('仅支持 ACP v1');
          request('session/new', { cwd: input.cwd, mcpServers: [] });
          return;
        case 'session/new':
          sessionId = identifier(result.sessionId);
          selectMode(result);
          return;
        case 'session/set_config_option':
          if (modeOption(result.configOptions)?.currentValue !== expectedMode) throw new Error('ACP 未确认只读模式');
          prompt();
          return;
        case 'session/set_mode':
          prompt();
          return;
        case 'session/prompt': {
          const tokens = object(result.usage);
          const metrics = {
            sessionId,
            costUsd: result.stopReason === 'end_turn' ? costUsd : undefined,
            usage: usage(tokens.inputTokens, tokens.outputTokens),
          };
          input.onUsage?.(metrics);
          if (result.stopReason !== 'end_turn') throw new Error('ACP 回合未正常结束');
          return { text, ...metrics };
        }
      }
    },
    cancel() {
      if (method === 'session/prompt') send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    },
  };
}
