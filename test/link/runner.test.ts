import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { trustProject } from '../../src/core/config.js';
import { LinkClient } from '../../src/link/client.js';
import { linkTools } from '../../src/link/tools.js';
import { MapToolServices } from '../../src/tools/tool.js';
import { LinkJournal } from '../../src/link/journal.js';
import { apply, fork, preview, runLinked, workOnce } from '../../src/link/runner.js';
import { runArena } from '../../src/link/arena.js';
import { tempWorkspace } from '../fixtures/workspace.js';

function create() {
  const ws = tempWorkspace();
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'core.autocrlf=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', ...args],
      { cwd: ws.dir, encoding: 'utf8' },
    ).trim();
  git('init', '-q');
  const entry = ws.file('app.js', 'old\r\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
  ws.file('app.js', 'dirty\r\n');
  trustProject(ws.dir);
  const j = new LinkJournal(ws.dir, 'test');
  const tools = tempWorkspace();
  function script(name: string, body: string) {
    const file = tools.file(
      name + '.cjs',
      `const {readFileSync,writeFileSync}=require('node:fs');
      const {prompt,write}=JSON.parse(readFileSync(0,'utf8'));
      const file=readFileSync('app.js','utf8');
      const send=x=>console.log(JSON.stringify(x));
      ${body}`,
    );
    return { command: process.execPath, arg: [file], approve: true, write: true, as: name };
  }
  return { j, ws, entry, script, git };
}
describe('Link managed jobs', () => {
  it('keeps live peers online while auto-naming new jobs and never steals a direct assignment', async () => {
    const { j, script } = create();
    const online = LinkClient.join(j, 'custom', 'independent');
    const job = { ...script('other', `send({type:'result',text:'complete'});`), as: undefined };
    const finished = await runLinked(j, 'custom', 'new work', job);
    expect(finished).toMatchObject({ from: 'custom-2', task: { to: 'custom-2', state: 'done' } });
    expect(online.peers()).toEqual([{ name: 'custom', harness: 'independent', capabilities: [] }]);
    await expect(runLinked(j, 'custom', 'rejected', { ...job, as: 'custom' })).rejects.toThrow(/占用/);
    online.delegate({ to: 'custom', goal: 'assigned to live session' });
    await expect(runLinked(j, 'custom', undefined, { ...job, task: 't2' })).rejects.toThrow(/handoff/);
    await expect(runLinked(j, 'custom', undefined, { ...job, as: 'other', task: 't2' })).rejects.toThrow(/--as custom/);
    expect(online.state().task('t2')).toMatchObject({ to: 'custom', state: 'queued' });
    await expect(workOnce(j, 'roast', 'custom', { approve: true, model: 'unsupported' })).rejects.toThrow(/--model/);
    expect(online.peers()).toHaveLength(1);
    online.close();
  }, 30000);
  it('enforces a new deny rule set while preparing the worktree, before launching a driver', async () => {
    const { j, ws, script } = create();
    const job = script('late', `writeFileSync('started','yes');send({type:'result',text:'started'});`);
    ws.file('.roast/config.json', JSON.stringify({ permissions: { deny: [] } }));
    trustProject(j.root);
    const commit = j.commit.bind(j);
    const intercepted = vi.spyOn(j, 'commit').mockImplementation((from, build) => {
      const e = commit(from, build);
      if (e.type === 'task' && e.action === 'start')
        ws.file('.roast/config.json', JSON.stringify({ permissions: { deny: ['hive_run(custom)'] } }));
      return e;
    });
    try {
      const result = await runLinked(j, 'custom', 'do not launch', job);
      expect(result).toMatchObject({ task: { state: 'failed', report: expect.stringContaining('deny') } });
      expect(existsSync(join(j.read().task('t1').workspace!, 'started'))).toBe(false);
    } finally {
      intercepted.mockRestore();
    }
  }, 30000);
  it('lets a challenger add counterexamples to a frozen implementation and rejects production changes', async () => {
    const { j, script, entry } = create();
    const author = script('writer', `writeFileSync('app.js','code');send({type:'result',text:'candidate'});`);
    await runLinked(j, 'custom', 'preserve API', author);
    const client = LinkClient.join(j, 'judge', 'mcp');
    const original = j.read().task('t1');
    expect(() => client.delegate({ goal: 'a', to: 'peer', challengeOf: 't1', reviewOf: 't1' })).toThrow(/同时/);
    client.delegate({ goal: 'break it', to: 'peer', challengeOf: 't1' });
    const peer = script(
      'peer',
      `if(file!=='code'||!prompt.includes('preserve API'))process.exit(2);
      writeFileSync('app.test.js','counterexample');send({type:'result',text:'test added'});`,
    );
    await expect(runLinked(j, 'custom', undefined, { ...peer, task: 't2', write: false })).rejects.toThrow(/出题/);
    const good = await runLinked(j, 'custom', undefined, { ...peer, task: 't2' });
    expect(good).toMatchObject({ task: { state: 'done', challengeOf: 't1', before: original.before } });
    expect((await preview(j, 't2')).files).toEqual(['app.js', 'app.test.js']);
    client.delegate({ goal: 'break it', to: 'bad', challengeOf: 't1' });
    const bad = script('bad', `writeFileSync('app.js','changed');send({type:'result',text:'success'});`);
    expect(await runLinked(j, 'custom', undefined, { ...bad, task: 't3' })).toMatchObject({
      task: { state: 'failed', report: expect.stringContaining('只接收测试文件'), snapshotError: expect.any(String) },
    });
    await expect(preview(j, 't3')).rejects.toThrow();
    expect(j.read().task('t1')).toEqual(original);
    expect(readFileSync(entry, 'utf8')).toBe('dirty\r\n');
    client.close();
  }, 60000);
  it('an opt-in peer publishes a frozen diff for another harness, with no implicit run or writer fallback', async () => {
    const { ws, j, script } = create();
    const author = LinkClient.join(j, 'author', 'client');
    const panel = linkTools(author, false, true);
    expect(linkTools(author).some((t) => t.name === 'hive_diff')).toBe(false);
    async function call(name: string) {
      const result = await panel
        .find((t) => t.name === 'hive_' + name)!
        .execute({ id: 't1' }, { signal: new AbortController().signal, cwd: j.root, services: new MapToolServices() });
      expect(result.isError).toBeFalsy();
      return JSON.parse(
        result.content
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join(''),
      );
    }
    author.delegate({ to: 'author', goal: 'implement', acceptance: 'preserve API' });
    author.claim('t1');
    await call('checkpoint');
    ws.file('app.js', 'implementation');
    await call('checkpoint');
    expect((await call('diff')).diff).toContain('+implementation');
    author.delegate({ to: 'reviewer', goal: 'independent review', reviewOf: 't1' });
    ws.file('app.js', 'additional work');
    const peer = script(
      'reviewer',
      `if(file!=='implementation'||!prompt.includes('preserve API'))process.exit(1);
      send({type:'result',text:'reviewed'});`,
    );
    await expect(runLinked(j, 'custom', undefined, { ...peer, task: 't2' })).rejects.toThrow(/只读/);
    expect(await runLinked(j, 'custom', undefined, { ...peer, task: 't2', write: false })).toMatchObject({
      task: { state: 'done', reviewOf: 't1', report: 'reviewed' },
    });
    expect((await author.timeline({ inbox: true })).events.at(-1)).toMatchObject({ type: 'task', action: 'finish' });
    author.close();
  }, 30000);
  it('captures actual failure charges even when there is no successful result', async () => {
    const { j, script } = create();
    const f = script('paid', `send({type:'error',costUsd:0.24,usage:{input:80,output:10}});`);
    expect(await runLinked(j, 'custom', 'test', f)).toMatchObject({
      task: { state: 'failed' },
      run: { costUsd: 0.24, usage: { input: 80, output: 10 } },
    });
  }, 30000);
  it('retains charges and releases the checkout when cancellation races a failed attempt commit', async () => {
    const { j, script } = create();
    const op = LinkClient.operator(new LinkJournal(j.root, 'test'));
    const commit = j.commit.bind(j);
    const intercepted = vi.spyOn(j, 'commit').mockImplementation((from, build) =>
      commit(from, (s) => {
        const e = build(s);
        if (e.type === 'task' && e.action === 'finish' && e.task.state === 'failed') op.cancel(e.task.id);
        return e;
      }),
    );
    try {
      const f = script('paid', `send({type:'error',costUsd:0.24,usage:{input:80,output:10}});`);
      expect(await runLinked(j, 'custom', 'cancel at finish', f)).toMatchObject({
        action: 'stopped',
        task: { state: 'cancelled' },
        run: { costUsd: 0.24, usage: { input: 80, output: 10 } },
      });
      expect(j.read().task('t1').managed).toBeUndefined();
      expect(j.read().events.filter((e) => 'run' in e && e.run?.costUsd === 0.24)).toHaveLength(1);
    } finally {
      intercepted.mockRestore();
    }
  }, 30000);
  it('one-shot worker accepts only new direct assignments from the pinned connection', async () => {
    const { j, script } = create();
    const sender = LinkClient.join(new LinkJournal(j.root, 'test'), 'queen', 'roast');
    const reviewer = script('critic', `send({type:'result',text:prompt.includes('new task')?'review':'wrong'});`);
    sender.delegate({ to: 'critic', goal: 'old task' });
    const done = workOnce(j, 'custom', 'queen', { ...reviewer, write: false, wait: 12 });
    LinkClient.operator(j).delegate({ to: 'critic', goal: 'wrong sender' });
    sender.delegate({ to: '*', goal: 'broadcast' });
    sender.delegate({ to: 'critic', goal: 'new task' });
    expect(await done).toMatchObject({ task: { id: 't4', creator: 'queen', state: 'done', report: 'review' } });
    expect(sender.state().task('t1').state).toBe('queued');
    const second = workOnce(j, 'custom', 'queen', reviewer);
    sender.close();
    const replacement = LinkClient.join(j, 'queen', 'other');
    replacement.delegate({ to: 'critic', goal: 'forged' });
    await expect(second).rejects.toThrow(/离线/);
    replacement.close();
  }, 30000);
  it('checks actual driver parameters against project deny rules before launch', async () => {
    const { ws, j } = create();
    ws.file('.roast/config.json', JSON.stringify({ permissions: { deny: ['bash(fake-codex-test app-server)'] } }));
    trustProject(j.root);
    await expect(runLinked(j, 'codex', 'never launch', { command: 'fake-codex-test', approve: true })).rejects.toThrow(/deny/);
    expect(j.read().events).toHaveLength(0);
  });
  it('leaves a denied direct assignment queued without exposing it to the worker', async () => {
    const { ws, j, script } = create();
    LinkClient.operator(j).delegate({ to: 'peer', goal: 'private' });
    ws.file('.roast/config.json', JSON.stringify({ permissions: { deny: ['hive_tasks(t1)'] } }));
    trustProject(j.root);
    const job = script('peer', `send({type:'result',text:'must never run'});`);
    await expect(runLinked(j, 'custom', undefined, { ...job, task: 't1' })).rejects.toThrow(/读取受限/);
    expect(j.read().task('t1')).toMatchObject({ state: 'queued', to: 'peer' });
    expect(j.read().events).toHaveLength(1);
  });
  it('failed writer keeps bytes, a different peer continues the task and an earlier snapshot can branch into Arena', async () => {
    const { j, entry, script, git } = create();
    const head = git('rev-parse', 'HEAD'),
      index = git('write-tree');
    const crash = script(
      'first',
      String.raw`
      if(!write||file!=='dirty\r\n')process.exit(1);
      writeFileSync('app.js','draft\r\n');
      send({type:'progress',text:'saved partial result'});
      process.exitCode=4;`,
    );
    await expect(runLinked(j, 'custom', 'test', { ...crash, approve: false })).rejects.toThrow(/approve/);
    expect(j.read().events).toEqual([]);
    const failed = await runLinked(j, 'custom', 'implement', crash);
    expect(failed).toMatchObject({ type: 'task', task: { id: 't1', state: 'failed' }, run: { costUsd: null } });
    const recovery = script(
      'second',
      String.raw`
      if(file!=='draft\r\n'||!prompt.includes('implement'))process.exit(1);
      writeFileSync('app.js','finished\r\n');
      send({type:'result',sessionId:'external',costUsd:0.04,text:'new solution'});`,
    );
    const complete = await runLinked(j, 'custom', undefined, { ...recovery, task: 't1' });
    expect(complete).toMatchObject({ task: { state: 'done', owner: 'second', attempt: 2 }, run: { costUsd: 0.04 } });
    const before = j.read().task('t1').before!;
    fork(j, 't1', failed.seq, 'third', 'try another way');
    const third = script(
      'third',
      String.raw`
      if(file!=='draft\r\n'||!prompt.includes('try another way'))process.exit(1);
      writeFileSync('app.js','other\r\n');send({type:'result',text:'alternative'});`,
    );
    expect(await runLinked(j, 'custom', undefined, { ...third, task: 't2' })).toMatchObject({ task: { state: 'done' } });
    const arena = await runArena({
      cwd: j.root,
      base: before.commit,
      candidates: ['t1', 't2'].map((name) => ({ name, source: j.read().task(name).snapshot!.commit })),
    });
    expect(arena.entries.map((e) => e.changed)).toEqual([[], ['app.js'], ['app.js']]);
    expect(readFileSync(entry, 'utf8')).toBe('dirty\r\n');
    const p = await preview(j, 't1');
    expect(p.diff).toContain('finished');
    await expect(apply(j, 't1', j.read().task('t2').snapshot!.commit)).rejects.toThrow(/快照/);
    await apply(j, 't1', p.commit);
    expect(readFileSync(entry, 'utf8')).toBe('finished\r\n');
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(git('write-tree')).toBe(index);
  }, 60000);
  it('a read-only driver that changes code cannot return an applicable patch', async () => {
    const { j, entry, script } = create();
    const bad = script('bad', `writeFileSync('app.js','violation');send({type:'result',text:'checked'});`);
    const e = await runLinked(j, 'custom', 'review', { ...bad, write: false });
    expect(e).toMatchObject({ task: { state: 'failed', report: expect.stringContaining('只读') } });
    expect((await preview(j, 't1')).files).toEqual([]);
    expect(readFileSync(entry, 'utf8')).toBe('dirty\r\n');
  }, 30000);
  it('cancelling via another client interrupts a running harness and never publishes late success', async () => {
    const { j, script } = create();
    const op = LinkClient.operator(new LinkJournal(j.root, 'test'));
    const slow = script('slow', `writeFileSync('app.js','preserved');send({type:'progress',text:'active'});setInterval(()=>{},10000);`);
    const end = await runLinked(j, 'custom', 'wait', { ...slow, timeout: 20, progress: () => op.cancel('t1') });
    expect(end).toMatchObject({ action: 'stopped', task: { state: 'cancelled' } });
    expect((await preview(j, 't1')).diff).toContain('+preserved');
    expect(j.read().events.some((e) => e.type === 'task' && e.action === 'finish')).toBe(false);
    expect(op.peers()).toEqual([]);
  }, 30000);
});
