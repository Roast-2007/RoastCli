import { terminalText } from '../../core/terminal-text.js';

export interface HarnessInput {
  kind: 'codex' | 'claude' | 'acp' | 'custom';
  command?: string;
  args?: string[];
  model?: string;
  fast?: boolean;
  cwd: string;
  prompt: string;
  write: boolean;
  signal: AbortSignal;
  onProgress?: (text: string) => void;
  /** 最终帧明确报告的金额和 token 数。失败回合也可能计费，不累加中间更新。 */
  onUsage?: (metrics: Omit<HarnessResult, 'text'>) => void;
}

export interface HarnessResult {
  text: string;
  sessionId?: string;
  model?: string;
  serviceTier?: string;
  costUsd?: number;
  usage?: { input: number; output: number };
}

export type Frame = Record<string, unknown>;
export type Send = (frame: Frame) => void;

/** 一次调用只创建一个会话、执行一轮。只有完成帧可以提交最终结果。 */
export interface Protocol {
  start(): void;
  receive(frame: Frame): HarnessResult | undefined;
  cancel?(): void;
}

export function object(value: unknown): Frame {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Frame) : {};
}

export function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function identifier(value: unknown): string {
  const id = string(value);
  if (!id || id.length > 512 || terminalText(id) !== id || /\s/.test(id)) throw new Error('外部会话或回合 ID 无效');
  return id;
}

export function usage(input: unknown, output: unknown): HarnessResult['usage'] {
  const tokens = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  return tokens(input) && tokens(output) ? { input, output } : undefined;
}

export function usd(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function rpcResult(frame: Frame, expectedId: number): Frame {
  if (frame.id !== expectedId) throw new Error('外部 RPC 响应 ID 不匹配');
  if (frame.error) {
    const code = object(frame.error).code;
    if (frame.jsonrpc === '2.0' && code === -32000) throw new Error('ACP 工具要求认证，请先在原生 CLI 登录');
    throw new Error('外部 RPC 请求失败' + (typeof code === 'number' ? ' (' + code + ')' : ''));
  }
  if (!frame.result || typeof frame.result !== 'object' || Array.isArray(frame.result)) throw new Error('外部 RPC 响应无效');
  return object(frame.result);
}
