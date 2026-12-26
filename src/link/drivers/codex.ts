import { VERSION } from '../../core/version.js';
import {
  type HarnessInput,
  type HarnessResult,
  identifier,
  object,
  type Protocol,
  rpcResult,
  type Send,
  string,
  usage,
} from './protocol.js';

// Codex app-server 的 stdio 实现省略 jsonrpc 字段。与 ACP 的会话、审批和结束语义不同。
export function codex(input: HarnessInput, send: Send): Protocol {
  let threadId: string | undefined;
  let turnId: string | undefined;
  let requestId = 1;
  let lastAnswer = '';
  const partialAnswers: string[] = [];
  let tokens: HarnessResult['usage'];
  const route = { ...(input.model ? { model: input.model } : {}), ...(input.fast ? { serviceTier: 'priority' } : {}) };
  let actual: Pick<HarnessResult, 'model' | 'serviceTier'> = {};
  const sandbox = input.write ? 'workspace-write' : 'read-only';
  const sandboxPolicy = input.write
    ? { type: 'workspaceWrite', writableRoots: [input.cwd], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true }
    : { type: 'readOnly', networkAccess: false };

  return {
    start() {
      send({ id: requestId, method: 'initialize', params: { clientInfo: { name: 'roastcli', title: 'RoastCli', version: VERSION } } });
    },
    receive(frame) {
      if (!frame.method) {
        const result = rpcResult(frame, requestId);
        switch (requestId++) {
          case 1:
            send({ method: 'initialized', params: {} });
            send({ id: requestId, method: 'thread/start', params: { cwd: input.cwd, sandbox, approvalPolicy: 'on-request', ...route } });
            return;
          case 2: {
            threadId = identifier(object(result.thread).id);
            if (object(result.sandbox).type !== sandboxPolicy.type) throw new Error('Codex 未确认指定的沙箱模式');
            if (input.model && result.model !== input.model) throw new Error('Codex 未确认指定模型，已停止发送任务');
            if (input.fast && result.serviceTier !== 'priority' && result.serviceTier !== 'fast')
              throw new Error('Codex 未确认 Fast 模式，已停止发送任务');
            actual = {
              ...(result.model ? { model: identifier(result.model) } : {}),
              ...(result.serviceTier ? { serviceTier: identifier(result.serviceTier) } : {}),
            };
            send({
              id: requestId,
              method: 'turn/start',
              params: {
                threadId,
                ...route,
                ...(input.fast ? { serviceTier: actual.serviceTier } : {}),
                cwd: input.cwd,
                approvalPolicy: 'on-request',
                sandboxPolicy,
                input: [{ type: 'text', text: input.prompt, text_elements: [] }],
              },
            });
            return;
          }
          case 3:
            turnId = identifier(object(result.turn).id);
            return;
          default:
            throw new Error('意外的 Codex RPC 响应');
        }
      }
      if (frame.id !== undefined) {
        // --write 仅允许原生沙箱内的修改，不放权给额外的命令、网络或文件请求。
        const id = frame.id;
        switch (frame.method) {
          case 'item/commandExecution/requestApproval':
          case 'item/fileChange/requestApproval':
            send({ id, result: { decision: 'decline' } });
            break;
          case 'item/permissions/requestApproval':
            send({ id, result: { permissions: {}, scope: 'turn' } });
            break;
          case 'mcpServer/elicitation/request':
            send({ id, result: { action: 'decline', content: null } });
            break;
          default:
            send({ id, error: { code: -32601, message: 'Unsupported client request' } });
        }
        return;
      }
      const p = object(frame.params);
      if (!threadId || p.threadId !== threadId || (turnId && p.turnId !== undefined && p.turnId !== turnId)) return;
      if (frame.method === 'model/rerouted') {
        if (input.model && p.toModel !== input.model) throw new Error('Codex 已改用其他模型，已停止本次任务');
        actual.model = identifier(p.toModel);
        return;
      }
      if (!turnId) return;
      switch (frame.method) {
        case 'item/agentMessage/delta':
          input.onProgress?.(string(p.delta));
          break;
        case 'item/completed': {
          const item = object(p.item);
          if (item.type === 'agentMessage') {
            if (item.phase === 'partial_answer') partialAnswers.push(string(item.text));
            else if (!item.phase || item.phase === 'final_answer') lastAnswer = string(item.text);
          }
          break;
        }
        case 'thread/tokenUsage/updated': {
          const total = object(object(p.tokenUsage).total);
          tokens = usage(total.inputTokens, total.outputTokens);
          break;
        }
        case 'turn/completed': {
          const turn = object(p.turn);
          if (turn.id !== turnId) return;
          const metrics = { sessionId: threadId, usage: tokens, ...actual };
          input.onUsage?.(metrics);
          if (turn.status !== 'completed') throw new Error(turn.status === 'interrupted' ? 'Codex 回合中断' : 'Codex 回合失败');
          return { text: [...partialAnswers, lastAnswer].filter(Boolean).join('\n\n'), ...metrics };
        }
      }
    },
    cancel() {
      if (turnId) send({ id: requestId, method: 'turn/interrupt', params: { threadId, turnId } });
    },
  };
}
