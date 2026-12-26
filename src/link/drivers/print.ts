import { type HarnessInput, identifier, object, type Protocol, string, usage, usd } from './protocol.js';

export function claudeArgs(write: boolean): string[] {
  return [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--setting-sources',
    'user',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--permission-mode',
    write ? 'acceptEdits' : 'dontAsk',
    '--tools',
    write ? 'Read,Glob,Grep,Edit,Write' : 'Read,Glob,Grep',
    '--disallowedTools',
    'mcp__*',
  ];
}

export function claude(input: HarnessInput, end: (data: string) => void): Protocol {
  let model: string | undefined;
  return {
    start: () => end(input.prompt),
    receive(frame) {
      if (frame.type === 'system' && frame.subtype === 'init' && frame.model) {
        model = identifier(frame.model);
        if (input.model && !matchesClaudeModel(input.model, model)) throw new Error('Claude Code 初始化模型与指定模型不符');
      }
      if (frame.type === 'assistant' && !frame.parent_tool_use_id) {
        const active = string(object(frame.message).model);
        if (active && active !== '<synthetic>') {
          model = identifier(active);
          if (input.model && !matchesClaudeModel(input.model, model)) throw new Error('Claude Code 返回的模型与指定模型不符');
        }
      }
      const event = object(frame.event);
      const delta = object(event.delta);
      if (
        frame.type === 'stream_event' &&
        !frame.parent_tool_use_id &&
        event.type === 'content_block_delta' &&
        delta.type === 'text_delta'
      ) {
        input.onProgress?.(string(delta.text));
      }
      if (frame.type !== 'result') return;
      const tokens = object(frame.usage);
      const counts = usage(tokens.input_tokens, tokens.output_tokens);
      const cache = usage(tokens.cache_read_input_tokens ?? 0, tokens.cache_creation_input_tokens ?? 0);
      const metrics = {
        ...(model ? { model } : {}),
        sessionId: frame.session_id == null ? undefined : identifier(frame.session_id),
        costUsd: usd(frame.total_cost_usd),
        usage: counts && cache ? usage(counts.input + cache.input + cache.output, counts.output) : undefined,
      };
      input.onUsage?.(metrics);
      if (input.model && (!model || !matchesClaudeModel(input.model, model))) throw new Error('Claude Code 未确认指定模型');
      if (frame.subtype !== 'success' || frame.is_error !== false) throw new Error('Claude Code 未成功完成任务');
      return { text: string(frame.result), ...metrics };
    },
  };
}

function matchesClaudeModel(requested: string, actual: string): boolean {
  if (requested === actual || requested.replace(/\[\d+[mk]\]$/i, '') === actual.replace(/\[\d+[mk]\]$/i, '')) return true;
  const family = requested.toLowerCase();
  return (
    ['haiku', 'sonnet', 'opus', 'fable'].includes(family) &&
    new RegExp(`^(?:claude-)?${family}(?:$|[-.:\\[]\\d)`).test(actual.toLowerCase())
  );
}

export function custom(input: HarnessInput, end: (data: string) => void): Protocol {
  return {
    start: () => end(JSON.stringify({ type: 'task', prompt: input.prompt, cwd: input.cwd, write: input.write }) + '\n'),
    receive(frame) {
      switch (frame.type) {
        case 'progress':
          input.onProgress?.(string(frame.text));
          return;
        case 'error':
        case 'result': {
          const tokens = object(frame.usage);
          const metrics = {
            sessionId: frame.sessionId == null ? undefined : identifier(frame.sessionId),
            usage: usage(tokens.input, tokens.output),
            costUsd: usd(frame.costUsd),
          };
          input.onUsage?.(metrics);
          if (frame.type === 'error') throw new Error('自定义工具报告任务失败');
          return { text: string(frame.text), ...metrics };
        }
        default:
          throw new Error('自定义工具返回未知消息类型');
      }
    },
  };
}
