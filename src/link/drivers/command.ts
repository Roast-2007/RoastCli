import { accessSync, constants, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { isLexicallyInside, isPathInside, isUncPath } from '../../core/paths.js';
import { utf8ChildEnv } from '../../tools/bash/output.js';
import { claudeArgs } from './print.js';
import type { HarnessInput } from './protocol.js';

interface Command {
  file: string;
  args: string[];
}

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** 直接调用 npm 安装的入口，不把任何参数交给 cmd.exe 或 PowerShell。 */
function windowsShim(file: string, args: string[], available: (file: string) => boolean): Command | undefined {
  const paths = new Map([
    ['codex.cmd', ['@openai/codex/bin/codex.js']],
    ['claude.cmd', ['@anthropic-ai/claude-code/cli.js']],
    ['opencode.cmd', ['@opencode/cli/bin/opencode.exe', 'opencode-ai/bin/opencode']],
  ]);
  for (const target of paths.get(path.basename(file).toLowerCase()) ?? []) {
    const entry = path.join(path.dirname(file), 'node_modules', target);
    if (available(entry)) return target.endsWith('.exe') ? { file: entry, args } : { file: process.execPath, args: [entry, ...args] };
  }
}

function resolveCommand(name: string, args: string[], cwd: string): Command {
  if (!name.trim() || isUncPath(name) || /[\r\n\0]/.test(name)) throw new Error('外部命令名无效');
  const win = process.platform === 'win32';
  const absolute = path.isAbsolute(name);
  if (win && absolute && !/^[a-z]:[\\/]/i.test(name)) throw new Error('Windows 绝对路径需包含盘符');
  if (!absolute && (/[\\/:]/.test(name) || name === '.' || name === '..')) throw new Error('请指定 PATH 中的命令名或绝对路径');
  // Windows 默认会先在子进程 cwd 查找同名程序。只搜索 PATH 中的绝对目录，跳过项目及其 node_modules/.bin。
  const folders = absolute ? [path.dirname(name)] : (process.env.PATH ?? '').split(path.delimiter);
  const names = win && !path.extname(name) ? [name + '.exe', name + '.cmd'] : [name];
  const roots = [cwd, process.cwd()];
  const available = (file: string) => {
    // 先排除项目内的路径，避免跟随项目链接。项目外的入口和 npm 实际目标也不能指回项目。
    if (!absolute && roots.some((root) => isLexicallyInside(root, file))) return false;
    return existsSync(file) && (absolute || !roots.some((root) => isPathInside(root, file)));
  };
  for (const folder of folders) {
    const dir = folder.replace(/^"|"$/g, '');
    if (!path.isAbsolute(dir) || isUncPath(dir) || (win && !/^[a-z]:[\\/]/i.test(dir))) continue;
    if (!absolute && /[\\/]node_modules[\\/]\.bin(?:[\\/]|$)/i.test(dir)) continue;
    for (const candidate of names) {
      const file = absolute ? candidate : path.join(dir, candidate);
      if (!available(file)) continue;
      if (win && /\.cmd$/i.test(file)) {
        const shim = windowsShim(file, args, available);
        if (shim) return shim;
      } else if ((!win || /\.exe$/i.test(file)) && executable(file)) {
        return { file, args };
      }
    }
  }
  throw new Error('找不到可运行的外部工具，请检查 PATH 或使用 --command 指定可执行文件的绝对路径');
}

/** 与调用方的权限检查共用相同的逻辑命令和参数，随后才解析系统路径。 */
export function harnessCommand(input: Pick<HarnessInput, 'kind' | 'command' | 'args' | 'write' | 'model' | 'fast'>): Command {
  if (input.fast && input.kind !== 'codex') throw new Error('--fast 仅适用于 Codex');
  if (input.model !== undefined) {
    if (input.kind !== 'codex' && input.kind !== 'claude') throw new Error('--model 仅适用于 Codex 和 Claude Code');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/+\[\]-]{0,199}$/.test(input.model)) throw new Error('请提供有效的外部模型名');
  }
  const args = [...(input.args ?? [])];
  if (
    args.some((arg) =>
      /^(?:--(?:dangerously.*|yolo|full-auto|allow-all.*|skip-permissions|trust|permission-mode|allowed-?tools|sandbox)|-s)(?:=|$)/i.test(
        arg,
      ),
    )
  ) {
    throw new Error('不允许通过额外参数覆盖外部工具的权限');
  }
  if (input.kind === 'codex' || input.kind === 'claude') {
    if (args.length && !input.command) throw new Error('Codex 和 Claude 内置启动器不接受 --arg，仅可为显式 --command 添加前置参数');
    // 自定义启动器可以带入口文件路径，但不接收会覆盖原生权限、协议或路由的 CLI 选项。
    if (args.some((arg) => arg.startsWith('-'))) throw new Error('Codex 和 Claude 驱动不接受额外选项');
    args.push(...(input.kind === 'codex' ? ['app-server'] : claudeArgs(input.write)));
    if (input.kind === 'claude' && input.model) args.push('--model', input.model);
    if (input.fast) args.push('-c', 'features.fast_mode=true');
    return { file: input.command ?? input.kind, args };
  }
  if (input.kind === 'acp' && !input.command) return { file: 'opencode', args: ['acp', ...args] };
  if (!input.command) throw new Error('请用 --command 指定自定义工具');
  return { file: input.command, args };
}

export function launchCommand(input: HarnessInput): Command {
  const { file, args } = harnessCommand(input);
  return resolveCommand(file, args, input.cwd);
}

// 使用外部 CLI 自己的登录目录，不转发 Roast 密钥、API 环境变量、NODE_OPTIONS 或 shell 启动脚本变量。
export function harnessEnvironment(): NodeJS.ProcessEnv {
  const allowed =
    /^(?:PATH|PATHEXT|HOME|USER|USERNAME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|COMSPEC|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|TMPDIR|TEMP|TMP|LANG|LC_ALL|SHELL|XDG_(?:CONFIG|DATA|CACHE|RUNTIME|STATE)_HOME|XDG_RUNTIME_DIR|CODEX_HOME|CLAUDE_CONFIG_DIR)$/i;
  const entries = Object.entries(process.env).filter(([key]) => allowed.test(key));
  return utf8ChildEnv({ ...Object.fromEntries(entries), NO_COLOR: '1' });
}
