import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import { registerLink } from '../../../src/link/cli.js';
import { harnessCommand } from '../../../src/link/drivers/command.js';
import { codex } from '../../../src/link/drivers/codex.js';
import { claude } from '../../../src/link/drivers/print.js';
import type { HarnessInput } from '../../../src/link/drivers/protocol.js';
import { LinkJournal } from '../../../src/link/journal.js';
import { race } from '../../../src/link/runner.js';
import { trustProject } from '../../../src/core/config.js';
import { tempWorkspace } from '../../fixtures/workspace.js';

const model = 'gpt-6.3-astra';
function input(kind: HarnessInput['kind']): HarnessInput {
  return {
    kind,
    cwd: process.cwd(),
    write: false,
    prompt: 'private goal',
    signal: new AbortController().signal,
    ...(kind === 'codex' ? { model, fast: true } : { model: 'haiku' }),
  };
}
function startCodex() {
  const send = vi.fn();
  const protocol = codex(input('codex'), send);
  protocol.start();
  protocol.receive({ id: 1, result: {} });
  const start = (route: object) =>
    protocol.receive({ id: 2, result: { ...route, thread: { id: 'thread' }, sandbox: { type: 'readOnly' } } });
  return { protocol, send, start };
}
describe('operator-pinned harness routes', () => {
  it('confirms the Codex model, sandbox and Fast tier before submitting the task, recording the returned route', () => {
    const { protocol, send, start } = startCodex();
    expect(harnessCommand(input('codex')).args).toContain('features.fast_mode=true');
    const route = { model, serviceTier: 'priority' };
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ method: 'thread/start', params: expect.objectContaining(route) }));
    start(route);
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: 'turn/start',
        params: expect.objectContaining({ ...route, input: [expect.objectContaining({ text: 'private goal' })] }),
      }),
    );
    protocol.receive({ id: 3, result: { turn: { id: 'one' } } });
    expect(
      protocol.receive({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'one', status: 'completed' } } }),
    ).toMatchObject(route);
  });
  it.each([
    { model: 'different', serviceTier: 'priority' },
    { model, serviceTier: null },
    { model, serviceTier: 'default' },
  ])('withholds the task if the server confirms %j', (route) => {
    const { start, send } = startCodex();
    expect(() => start(route)).toThrow(/未确认/);
    expect(JSON.stringify(send.mock.calls)).not.toContain('private goal');
  });
  it('rejects a server reroute on the active turn', () => {
    const { protocol, start } = startCodex();
    start({ model, serviceTier: 'priority' });
    protocol.receive({ id: 3, result: { turn: { id: 'one' } } });
    const message = { method: 'model/rerouted', params: { threadId: 'thread', turnId: 'one', toModel: 'other' } };
    protocol.receive({ ...message, params: { ...message.params, turnId: 'elsewhere' } });
    expect(() => protocol.receive(message)).toThrow(/改用/);
  });
  it('allows the native Claude Haiku context suffix and counts cache once', () => {
    const opts = input('claude');
    expect(harnessCommand(opts).args.slice(-2)).toEqual(['--model', 'haiku']);
    const protocol = claude(opts, vi.fn());
    protocol.receive({ type: 'system', subtype: 'init', model: 'claude-haiku-5-5[1M]' });
    protocol.receive({ type: 'assistant', message: { model: 'claude-haiku-5-5' } });
    const result = protocol.receive({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'done',
      usage: { input_tokens: 7, cache_read_input_tokens: 30, cache_creation_input_tokens: 11, output_tokens: 2 },
    });
    expect(result).toMatchObject({ text: 'done', model: 'claude-haiku-5-5', usage: { input: 48, output: 2 } });
    expect(result?.costUsd).toBeUndefined();
  });
  it('stops on an unexpected Claude model, including a later alias remap', () => {
    const protocol = claude(input('claude'), vi.fn());
    expect(() => protocol.receive({ type: 'system', subtype: 'init', model: 'claude-sonnet-haiku' })).toThrow(/指定模型/);
    protocol.receive({ type: 'system', subtype: 'init', model: 'claude-haiku-5-5' });
    expect(() => protocol.receive({ type: 'assistant', message: { model: 'claude-other' } })).toThrow(/指定模型/);
    expect(() => harnessCommand({ ...input('claude'), fast: true })).toThrow(/--fast/);
    expect(() => harnessCommand({ ...input('claude'), model: '--fallback' })).toThrow(/模型名/);
    expect(() => harnessCommand(input('custom'))).toThrow(/--model/);
  });
  it('rejects incompatible fallback options before opening the room with or without a parent model option', async () => {
    for (const root of [false, true]) {
      const program = new Command().exitOverride();
      if (root) program.option('-m, --model <name>');
      registerLink(program);
      await expect(
        program.parseAsync(['link', 'run', 'claude', 'goal', '--model', 'haiku', '--fallback', 'codex'], { from: 'user' }),
      ).rejects.toThrow(/--fallback/);
    }
  });
  it('preflights every race route before starting any task', async () => {
    const ws = tempWorkspace();
    trustProject(ws.dir);
    const j = new LinkJournal(ws.dir, 'models');
    const options = { approve: true, write: true, fast: true, codexModel: model, claudeModel: '--invalid' };
    await expect(race(j, ['codex', 'claude'], 'do not run', options)).rejects.toThrow(/模型名/);
    await expect(race(j, ['claude', 'claude'], 'do not run', options)).rejects.toThrow(/--with codex/);
    await expect(race(j, ['codex', 'codex'], 'do not run', options)).rejects.toThrow(/--with claude/);
    await expect(race(j, ['codex', 'claude'], 'do not run', { ...options, model })).rejects.toThrow(/--codex-model/);
    expect(j.read().events).toHaveLength(0);
  });
});
