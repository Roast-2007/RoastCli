import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import { trustProject, ConfigSchema } from '../../src/core/config.js';
import { createSession } from '../../src/agent/session.js';
import { ProviderRegistry } from '../../src/providers/adapter.js';
import { LinkClient } from '../../src/link/client.js';
import { registerLink } from '../../src/link/cli.js';
import { LinkJournal } from '../../src/link/journal.js';
import { linkTools } from '../../src/link/tools.js';
import { MapToolServices } from '../../src/tools/tool.js';
import { ScriptedProvider } from '../fixtures/scripted-provider.js';
import { textScript, toolCallScript } from '../fixtures/chunks.js';
import { tempWorkspace } from '../fixtures/workspace.js';
import { pairingErrors } from '../fixtures/history.js';
import { replayMismatches } from '../fixtures/replay.js';

function room() {
  const ws = tempWorkspace();
  trustProject(ws.dir);
  const journal = new LinkJournal(ws.dir, 'default');
  const alice = LinkClient.join(journal, 'alice', 'roast');
  const bob = LinkClient.join(new LinkJournal(ws.dir, 'default'), 'bob', 'custom');
  return { ws, journal, alice, bob };
}
async function invoke(c: LinkClient, action: string, args: unknown, agentId = 'main') {
  const t = linkTools(c).find((t) => t.name === 'hive_' + action)!;
  const r = await t.execute(args, { agentId, signal: new AbortController().signal, cwd: c.journal.root, services: new MapToolServices() });
  const text = r.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
  if (r.isError) throw new Error(text);
  return JSON.parse(text);
}

describe('Link shared state', () => {
  it('allows CLI callers to page through room data and fetch a single full task field', async () => {
    const { ws, alice, bob } = room();
    for (const key of ['first', 'second']) {
      alice.delegate({ to: 'bob', goal: key });
      await invoke(alice, 'publish', { key, value: key, version: 0 });
      await invoke(bob, 'remember', { key, text: key });
    }
    const current = vi.spyOn(process, 'cwd').mockReturnValue(ws.dir);
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      async function call(...args: string[]) {
        const cli = new Command();
        registerLink(cli);
        await cli.parseAsync(['link', '--json', ...args], { from: 'user' });
        return JSON.parse(write.mock.calls.at(-1)![0].toString());
      }
      const page = ['--offset', '1', '--limit', '1'];
      expect((await call('peers', ...page)).peers).toMatchObject([{ name: 'bob' }]);
      expect(await call('tasks', ...page)).toMatchObject([{ id: 't2' }]);
      expect(await call('tasks', 't1', '--field', 'goal')).toEqual({ id: 't1', goal: 'first' });
      expect(await call('board', ...page)).toMatchObject([{ key: 'second' }]);
      expect(await call('recall', ...page)).toMatchObject([{ key: 'first' }]);
      await expect(call('tasks', '--field', 'report')).rejects.toThrow(/任务 id/);
    } finally {
      current.mockRestore();
      write.mockRestore();
      alice.close();
      bob.close();
    }
  });
  it('commits large escaped messages once, advances inbox and preserves full fields for retrieval', async () => {
    const { journal, alice, bob } = room();
    const large = '\u0001'.repeat(8000);
    const assigned = await invoke(alice, 'delegate', { to: 'bob', goal: large, acceptance: large });
    expect(assigned.task).toMatchObject({ id: 't1', truncated: true });
    expect(journal.read().tasks.size).toBe(1);
    const inbox = await invoke(bob, 'inbox', {});
    expect(inbox.events).toHaveLength(1);
    expect(inbox.events[0].task.truncated).toBe(true);
    expect(inbox.cursor).toBe(assigned.seq);
    expect((await invoke(bob, 'tasks', { id: 't1', field: 'goal' })).goal).toEqual(large);
    await invoke(bob, 'claim', { id: 't1' });
    const handed = await invoke(bob, 'handoff', { id: 't1', to: 'alice', report: large, decisions: large, todo: large });
    expect(handed.task).toMatchObject({ state: 'queued', truncated: true });
    expect((await invoke(alice, 'tasks', { id: 't1', field: 'report' })).report).toEqual(large);
    expect((await invoke(alice, 'replay', { after: handed.seq - 1 })).cursor).toBe(handed.seq);
    await invoke(alice, 'delegate', { to: 'bob', goal: 'follow up' });
    expect((await invoke(bob, 'inbox', { after: inbox.cursor })).events).toMatchObject([{ task: { id: 't2' } }]);
    expect(await invoke(alice, 'tasks', { offset: 1, limit: 1 })).toMatchObject([{ id: 't2' }]);
    expect((await invoke(alice, 'peers', { offset: 1, limit: 1 })).peers).toMatchObject([{ name: 'bob' }]);
    await expect(invoke(alice, 'tasks', { field: 'session', id: 't1' })).rejects.toThrow();
    alice.close();
    bob.close();
  });
  it('rechecks the pinned sender and task version inside atomic claim and retry', () => {
    const { journal, alice, bob } = room();
    alice.delegate({ to: 'bob', goal: 'original' });
    const expected = bob.state().task('t1');
    const sender = bob.state().peers.get('alice')!;
    alice.close();
    const replacement = LinkClient.join(journal, 'alice', 'other');
    expect(() => bob.claim('t1', expected, sender)).toThrow(/离线/);
    expect(bob.state().task('t1').state).toBe('queued');
    const operator = LinkClient.operator(journal);
    operator.handoff({ id: 't1', to: 'alice', report: 'retargeted' });
    expect(() => operator.handoff({ id: 't1', to: 'bob', report: 'stale' }, expected)).toThrow(/变更|变化/);
    expect(bob.state().task('t1').to).toBe('alice');
    replacement.close();
    bob.close();
  });
  it('trust, room and active identity stay bound across requests', async () => {
    const other = tempWorkspace();
    expect(() => new LinkJournal(other.dir, 'default')).toThrow(/信任/);
    const { journal, alice, bob, ws } = room();
    expect(() => new LinkJournal(ws.dir, '../escape')).toThrow();
    expect(() => LinkClient.join(journal, 'alice', 'custom')).toThrow();
    expect(() => LinkClient.join(journal, 'user', 'custom')).toThrow();
    expect(new LinkJournal(ws.dir, 'other').read().events).toEqual([]);
    await expect(invoke(alice, 'send', { to: 'bob', from: 'user', text: 'impersonate' })).rejects.toThrow();
    await expect(invoke(alice, 'send', { to: 'bob', text: 'spoof' }, 'w1')).rejects.toThrow();
    await invoke(alice, 'send', { to: 'bob', text: 'hello' });
    const inbox = await bob.timeline({ inbox: true });
    expect(inbox.events).toHaveLength(1);
    expect((await bob.timeline({ after: inbox.cursor, inbox: true })).events).toHaveLength(0);
    const ctrl = new AbortController();
    const waiting = bob.timeline({ after: inbox.cursor, inbox: true, wait: 30 }, ctrl.signal);
    ctrl.abort();
    await expect(waiting).rejects.toThrow();
    alice.close();
    expect(bob.peers().map((p) => p.name)).toEqual(['bob']);
    ws.file('.roast/config.json', JSON.stringify({ hooks: { Stop: [{ command: 'changed' }] } }));
    expect(() => bob.state()).toThrow(/信任/);
    bob.close();
  });
  it('claim, dependencies, cancellation, versioned edits, time travel and immutable handoff', async () => {
    const { journal, alice, bob } = room();
    const root = LinkClient.operator(journal);
    const t1 = root.delegate({ to: '*', goal: 'implement', acceptance: 'passes' });
    root.delegate({ to: 'bob', goal: 'review', dependsOn: ['t1'] });
    expect(() => bob.claim('t2')).toThrow(/上游/);
    const claim = alice.claim('t1');
    expect(() => bob.claim('t1')).toThrow();
    expect(() => bob.report({ id: 't1', report: 'fake', status: 'done' })).toThrow();
    expect(() => bob.cancel('t1')).toThrow();
    expect(() => root.handoff({ id: 't1', to: 'bob', report: 'stolen' })).toThrow();
    alice.handoff({ id: 't1', to: 'bob', report: 'close', failedAttempts: 'first way', todo: 'tests' });
    bob.claim('t1');
    expect(journal.read().task('t1')).toMatchObject({ attempt: 2, owner: 'bob', todo: 'tests', failedAttempts: 'first way' });
    expect(journal.at(t1.seq).task('t1').state).toBe('queued');
    expect(journal.at(claim.seq).task('t1').owner).toBe('alice');
    bob.report({ id: 't1', status: 'done', report: 'complete' });
    bob.claim('t2');
    root.cancel('t2');
    expect(() => bob.report({ id: 't2', status: 'done', report: 'late' })).toThrow();
    await invoke(alice, 'publish', { key: 'api', version: 0, value: 'v1' });
    await expect(invoke(bob, 'publish', { key: 'api', version: 0, value: 'stale' })).rejects.toThrow(/版本冲突/);
    await invoke(bob, 'publish', { key: 'api', version: 1, value: 'v2' });
    expect(await invoke(alice, 'board', { key: 'api' })).toMatchObject({ version: 2, from: 'bob', value: 'v2' });
    alice.close();
    bob.close();
  });
  it('marks source drift, limits reads and preserves provenance', async () => {
    const { ws, alice, bob } = room();
    ws.file('index.ts', '1');
    ws.file('.env', 'example');
    for (const bad of ['.env', '../secret', 'C:\\file', '//server/share']) {
      await expect(invoke(alice, 'remember', { key: 'no', text: 'no', files: [bad] })).rejects.toThrow();
    }
    await invoke(alice, 'remember', { key: 'api', text: 'contract', files: ['index.ts'] });
    await expect(invoke(bob, 'remember', { key: 'api', text: 'replace' })).rejects.toThrow();
    expect(await invoke(bob, 'recall', {})).toMatchObject([{ author: 'alice', stale: false }]);
    ws.file('index.ts', '2');
    expect(await invoke(bob, 'recall', { query: 'API' })).toMatchObject([{ changed: ['index.ts'], stale: true }]);
    ws.file('.roast/config.json', JSON.stringify({ permissions: { deny: ['read(index.ts)', 'hive_send'] } }));
    trustProject(ws.dir);
    await expect(invoke(bob, 'remember', { key: 'secret', text: 'secret', files: ['index.ts'] })).rejects.toThrow(/deny/);
    await expect(invoke(bob, 'send', { to: '*', text: 'denied' })).rejects.toThrow(/deny/);
    alice.close();
    bob.close();
  });
  it.each(['plan', 'yolo'] as const)('native session applies %s rules, stable schemas and replay', async (mode) => {
    const { ws, alice, bob } = room();
    const provider = new ScriptedProvider([
      toolCallScript('m', 'hive_send', { to: 'bob', text: '您好' }),
      toolCallScript('r', 'hive_peers', {}),
      textScript('ok'),
    ]);
    const providers = new ProviderRegistry();
    providers.register('p', provider);
    const config = ConfigSchema.parse({ providers: { p: { driver: 'openai-compat', auth: 'none' } }, default: 'p:m' });
    const session = await createSession({
      cwd: ws.dir,
      providers,
      config,
      link: alice,
      permissionMode: mode,
      disallowedTools: ['hive_publish'],
    });
    try {
      for await (const _ of session.loop.run('send greeting'));
      const events = session.displayEvents();
      expect(events.filter((e) => e.type === 'tool/result' && e.name === 'hive_send')).toMatchObject([{ isError: mode === 'plan' }]);
      expect((await bob.timeline({ inbox: true })).events.length).toBe(mode === 'plan' ? 0 : 1);
      expect(provider.requests[0]?.tools).toEqual(provider.requests[2]?.tools);
      expect(provider.requests[0]?.tools?.some((t) => t.name === 'hive_publish')).toBe(false);
      session.loop.committer.flush();
      expect(replayMismatches(session.log.path)).toEqual([]);
      expect(pairingErrors([...session.loop.committer.state.messages])).toEqual([]);
    } finally {
      await session.shutdown();
      alice.close();
      bob.close();
    }
  });
});
