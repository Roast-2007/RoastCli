import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import { trustProject } from '../../src/core/config.js';
import { registerLink } from '../../src/link/cli.js';
import { LinkClient } from '../../src/link/client.js';
import { LinkJournal } from '../../src/link/journal.js';
import { linkTools } from '../../src/link/tools.js';
import { PERMISSIONS_KEY } from '../../src/tools/interact/index.js';
import { PermissionEngine } from '../../src/tools/permissions/engine.js';
import { MapToolServices } from '../../src/tools/tool.js';
import { tempWorkspace } from '../fixtures/workspace.js';

function fixture() {
  const ws = tempWorkspace();
  const policy = (deny: string[]) => ws.file('.roast/config.json', JSON.stringify({ permissions: { deny } }));
  policy([]);
  trustProject(ws.dir);
  const journal = new LinkJournal(ws.dir, 'default');
  const bob = LinkClient.join(journal, 'bob', 'secret-driver');
  const user = LinkClient.operator(journal);
  const services = new MapToolServices();
  const tool = async (name: string, args: unknown) => {
    const t = linkTools(user, false, true).find((t) => t.name === 'hive_' + name)!;
    const result = await t.execute(args, { cwd: ws.dir, signal: new AbortController().signal, services });
    const text = result.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
    if (result.isError) throw new Error(text);
    return JSON.parse(text);
  };
  const current = vi.spyOn(process, 'cwd').mockReturnValue(ws.dir);
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const cli = async (...args: string[]) => {
    const command = new Command().exitOverride();
    registerLink(command);
    write.mockClear();
    await command.parseAsync(['link', '--json', ...args], { from: 'user' });
    return JSON.parse(write.mock.calls.at(-1)![0].toString());
  };
  return {
    ws,
    services,
    journal,
    bob,
    policy,
    cli,
    tool,
    close: () => {
      current.mockRestore();
      write.mockRestore();
      bob.close();
    },
  };
}

describe('Hive Link read permissions', () => {
  it('respects session file read restrictions when saving or rechecking shared memory', async () => {
    const f = fixture();
    try {
      f.ws.file('locked.ts', 'private');
      await f.tool('remember', { key: 'original', text: 'note', files: ['locked.ts'] });
      expect(await f.tool('recall', {})).toMatchObject([{ stale: false, files: ['locked.ts'] }]);
      const engine = new PermissionEngine({ mode: 'yolo', allow: [], ask: [], deny: ['read(locked.ts)'] });
      f.services.set(PERMISSIONS_KEY, engine);
      await expect(f.tool('remember', { key: 'next', text: 'note', files: ['locked.ts'] })).rejects.toThrow(/deny/);
      expect(await f.tool('recall', {})).toMatchObject([{ stale: true, unverified: true, files: [] }]);
      expect(f.journal.read().memory.size).toBe(1);
    } finally {
      f.close();
    }
  });

  it('follows copied reports through a fork and review when a source task becomes restricted later', async () => {
    const f = fixture();
    try {
      const snapshot = { base: 'a'.repeat(40), commit: 'b'.repeat(40), files: [] };
      f.bob.delegate({ to: 'user', goal: 'private-task' }, snapshot);
      const checkpoint = f.bob.change((s) => ({
        type: 'task',
        action: 'checkpoint',
        task: { ...s.task('t1'), report: 'copied-report' },
      }));
      await f.cli('fork', 't1', 'bob', '--at', String(checkpoint.seq), '--goal', 'branch');
      await f.cli('delegate', 'bob', 'review', '--review-of', 't2');
      expect(await f.cli('tasks', 't3', '--field', 'report')).toMatchObject({ report: 'copied-report' });
      f.bob.change(() => ({ type: 'progress', taskId: 't3', text: 'derived-output' }));
      f.bob.change(() => ({ type: 'usage', taskId: 't2', attempt: 1, run: { harness: 'custom', costUsd: 0.1 } }));
      f.policy(['hive_tasks(t1)']);
      expect(await f.cli('tasks')).toEqual([]);
      expect(await f.cli('status')).toMatchObject({ tasks: [], runs: [], costUsd: null });
      expect(JSON.stringify(await f.cli('replay'))).not.toMatch(/copied-report|derived-output/);
      await expect(f.cli('tasks', 't3', '--field', 'report')).rejects.toThrow(/读取受限/);
      await expect(f.tool('diff', { id: 't2' })).rejects.toThrow(/读取受限/);
      await expect(f.cli('delegate', 'bob', 'next', '--after', 't3')).rejects.toThrow(/读取受限/);
    } finally {
      f.close();
    }
  });

  it('filters the live view, replay, historical projection, inbox and tool results by key, sender and task', async () => {
    const f = fixture();
    try {
      for (const key of ['internal', 'open']) {
        const label = key === 'open' ? 'public' : 'secret';
        f.bob.change(() => ({ type: 'board', key, value: label + '-board', version: 1 }));
        f.bob.change(() => ({
          type: 'memory',
          entry: { key, text: label + '-fact', files: [], author: 'bob', checkedAt: new Date().toISOString() },
        }));
        f.bob.delegate({ to: 'user', goal: label + '-task' });
      }
      f.bob.change(() => ({ type: 'message', to: 'user', text: 'secret-mail' }));
      f.bob.change(() => ({
        type: 'arena',
        arenaId: 'secret-arena',
        executed: true,
        recommendation: 't1',
        entries: [{ id: 't1', commit: 'abc', passed: 1, total: 1 }],
      }));
      f.bob.change(() => ({ type: 'usage', taskId: 't1', attempt: 1, run: { harness: 'secret-meter', costUsd: 0.12 } }));
      f.bob.change(() => ({ type: 'usage', taskId: 't2', attempt: 1, run: { harness: 'custom', costUsd: 0.34 } }));
      const cursor = f.journal.read().events.length;
      f.policy([
        'hive_board(internal)',
        'hive_recall(internal)',
        'hive_publish(internal)',
        'hive_inbox(bob)',
        'hive_peers(bob)',
        'hive_tasks(t1)',
      ]);
      const status = await f.cli('status');
      expect(status).toMatchObject({
        cursor,
        peers: [],
        board: ['open'],
        memory: ['open'],
        costUsd: null,
        runs: [{ id: 't2', costUsd: 0.34 }],
        arenas: [],
        tasks: [{ id: 't2' }],
      });
      expect(await f.cli('replay', '--at', String(cursor))).toMatchObject({ cursor, state: { costUsd: null, tasks: [{ id: 't2' }] } });
      expect(await f.cli('inbox')).toMatchObject({ events: [], cursor });
      expect(await f.cli('tasks', '--limit', '1')).toMatchObject([{ id: 't2' }]);
      expect(await f.cli('board', '--limit', '1')).toMatchObject([{ key: 'open' }]);
      expect(await f.cli('recall')).toMatchObject([{ key: 'open' }]);
      const replay = await f.tool('replay', {});
      expect(JSON.stringify(replay)).toContain('public-board');
      for (const data of [status, replay, await f.cli('replay', '--at', String(cursor))])
        expect(JSON.stringify(data)).not.toMatch(/secret-|internal/);
      for (const args of [
        ['tasks', 't1', '--field', 'goal'],
        ['board', 'internal'],
        ['publish', 'internal', 'value', '--version', '1'],
        ['verify', 'internal'],
        ['replay', '--task', 't1'],
        ['checkpoint', 't1'],
        ['checkout', 't1'],
        ['fork', 't1', 'bob', '--at', String(cursor)],
        ['apply', 't1'],
        ['compare', 't1', 't2'],
        ['handoff', 't1', 'bob', 'report'],
      ])
        await expect(f.cli(...args)).rejects.toThrow(/deny/);
      for (const name of ['tasks', 'diff', 'claim', 'checkpoint']) await expect(f.tool(name, { id: 't1' })).rejects.toThrow(/deny/);
      expect(f.journal.read().events.length).toBe(cursor);
      const cancelled = await f.cli('cancel', 't1');
      expect(cancelled.task).toEqual({ id: 't1', state: 'cancelled' });
      expect(JSON.stringify(cancelled)).not.toContain('secret-');
    } finally {
      f.close();
    }
  });

  it('rechecks policy after an inbox wait and blocks replay and status when disabled', async () => {
    const f = fixture();
    try {
      const waiting = f.tool('inbox', { wait: 3 });
      f.policy(['hive_inbox', 'hive_replay', 'hive_status']);
      f.bob.change(() => ({ type: 'message', to: 'user', text: 'secret-message' }));
      await expect(waiting).rejects.toThrow(/deny/);
      for (const name of ['inbox', 'replay', 'status']) await expect(f.cli(name)).rejects.toThrow(/deny/);
      f.policy(['hive_replay']);
      expect(await f.cli('status')).toMatchObject({ costUsd: null, runs: [] });
    } finally {
      f.close();
    }
  });
});
