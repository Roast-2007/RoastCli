import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createSession, type Session } from '../../src/agent/session.js';
import { ConfigSchema } from '../../src/core/config.js';
import { ProviderRegistry } from '../../src/providers/adapter.js';
import { loadRunLog, deriveMessages } from '../../src/session/projection.js';
import { WorktreeManager } from '../../src/swarm/worktree.js';
import { readGraph, PLAN_KEY, type TaskInput } from '../../src/swarm/graph.js';
import { RoutedProvider } from '../fixtures/routed-provider.js';
import type { Script } from '../fixtures/scripted-provider.js';
import { textScript, toolCallScript, toolCallsScript } from '../fixtures/chunks.js';
import { tempWorkspace } from '../fixtures/workspace.js';
import { pairingErrors } from '../fixtures/history.js';
import { canonicalPath } from '../../src/core/paths.js';
import { replayMismatches } from '../fixtures/replay.js';

const call = toolCallScript;
const done = (summary = '完成') => [call('report', 'report', { status: 'done', summary }), textScript('结束')];
const task = (id: string, extra: Partial<TaskInput> = {}): TaskInput => ({ id, title: id, task: `完成 ${id}`, role: 'worker', ...extra });
async function fixture(scripts: Record<string, Script[]>, git = false, patch = {}) {
  const ws = tempWorkspace('roast-graph-');
  ws.file('.gitignore', '.roast/\n');
  ws.file('base.txt', 'base\n');
  if (git)
    for (const args of [
      ['init', '-q'],
      ['add', '-A'],
      ['commit', '-qm', 'init'],
    ]) {
      const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
        cwd: ws.dir,
      });
      expect(result.status).toBe(0);
    }
  const config = ConfigSchema.parse({
    providers: { p: { driver: 'openai-compat', auth: 'none' } },
    default: 'p:m',
    logsDir: '.roast/logs',
    maxSteps: 40,
    swarm: { maxSteps: 20 },
    ...patch,
  });
  const provider = new RoutedProvider(scripts),
    providers = new ProviderRegistry();
  providers.register('p', provider);
  const s = await createSession({ cwd: ws.dir, config, providers, permissionMode: 'yolo' });
  return { s, provider, ws, config, providers };
}
async function drain(s: Session, text = '任务') {
  for await (const _ of s.loop.run(text));
  await s.swarm.whenIdle();
}
const graph = (s: Session) => s.swarm.tasks.graph()!;
const text = (p: RoutedProvider, id: string, index: number) =>
  JSON.stringify(p.requests.filter((r) => r.agent === id)[index]?.req.messages);
const run = (s: Session, signal = new AbortController().signal, timeout = 10000) => s.swarm.tasks.run('main', undefined, timeout, signal);

describe('Hive 可执行任务图（RoutedProvider）', () => {
  it('多个自定义 verify 依次成功不会互相清空，之后的 shell 修改仍使它们失效', async () => {
    const verify = ['node -e "console.log(1)"', 'node -e "console.log(2)"'];
    const f = await fixture({
      main: [call('s', 'spawn_agent', { role: 'worker', task: '验证', verify }), call('a', 'await_agents', {}), textScript('完成')],
      w1: [
        call('v1', 'bash', { command: verify[0] }),
        call('v2', 'bash', { command: verify[1] }),
        call('w', 'bash', { command: "node -e \"require('fs').writeFileSync('a.txt', 'changed')\"" }),
        call('r0', 'report', { status: 'done', summary: '过期验证' }),
        call('v3', 'bash', { command: verify[0] }),
        call('v4', 'bash', { command: verify[1] }),
        ...done('两条检查通过'),
      ],
    });
    try {
      await drain(f.s);
      const events = loadRunLog(path.join(path.dirname(f.s.log.path), 'agents/w1.jsonl')).events;
      expect(
        events.filter((e) => e.type === 'tool/result' && e.name === 'report').map((e) => e.type === 'tool/result' && e.isError),
      ).toEqual([true, false]);
      expect(f.s.swarm.info('w1')?.report?.summary).toBe('两条检查通过');
    } finally {
      await f.s.shutdown();
    }
  });
  it('同批 write → verify → report 能通过，旧验证不能跨过同批后续写入，report 后拒绝再写', async () => {
    const f = await fixture({
      main: [
        call('s', 'spawn_agent', { role: 'worker', task: '实现', verify: ['node --version'] }),
        call('a', 'await_agents', {}),
        textScript('完成'),
      ],
      w1: [
        call('v0', 'bash', { command: 'node --version' }),
        toolCallsScript([
          { id: 'w0', name: 'write', args: { path: 'a.txt', content: 'a' } },
          { id: 'r0', name: 'report', args: { status: 'done', summary: '旧验证' } },
        ]),
        toolCallsScript([
          { id: 'v1', name: 'bash', args: { command: 'node --version' } },
          { id: 'r1', name: 'report', args: { status: 'done', summary: '同批成功' } },
          { id: 'w1', name: 'write', args: { path: 'late.txt', content: 'no' } },
        ]),
        textScript('结束'),
      ],
    });
    try {
      await drain(f.s);
      expect(f.s.swarm.info('w1')!.report?.summary).toBe('同批成功');
      expect(existsSync(path.join(f.ws.dir, 'late.txt'))).toBe(false);
      const events = loadRunLog(path.join(path.dirname(f.s.log.path), 'agents/w1.jsonl')).events;
      expect(
        events.filter((e) => e.type === 'tool/result' && e.name === 'report').map((e) => e.type === 'tool/result' && e.isError),
      ).toEqual([true, false]);
      expect(pairingErrors(deriveMessages(events))).toEqual([]);
      expect(replayMismatches(path.join(path.dirname(f.s.log.path), 'agents/w1.jsonl'))).toEqual([]);
    } finally {
      await f.s.shutdown();
    }
  });
  it('菱形依赖在 merge 决策点返回，合并自动解锁下游并交接报告，日志始终配对且可重放', async () => {
    const tasks = [
      task('t1', { scope: ['one.txt'], verify: ['node --version'] }),
      task('t2', { dependsOn: ['t1'], scope: ['two.txt'] }),
      task('t3', { dependsOn: ['t1'], scope: ['three.txt'] }),
      task('t4', { dependsOn: ['t2', 't3'], scope: ['four.txt'] }),
    ];
    const f = await fixture(
      {
        main: [
          call('p', 'plan_tasks', { mode: 'replace', tasks }),
          call('r1', 'run_tasks', {}),
          call('m1', 'merge_worktree', { agentId: 'w1' }),
          call('r2', 'run_tasks', {}),
          call('m2', 'merge_worktree', { agentId: 'w2' }),
          call('r3', 'run_tasks', {}),
          call('m3', 'merge_worktree', { agentId: 'w3' }),
          call('r4', 'run_tasks', {}),
          call('m4', 'merge_worktree', { agentId: 'w4' }),
          call('r5', 'run_tasks', {}),
          textScript('完成'),
        ],
        w1: [
          call('w', 'write', { path: 'one.txt', content: 'one' }),
          call('v', 'bash', { command: 'node --version' }),
          ...done('上游发现：统一使用 schema'),
        ],
        w2: [call('w', 'write', { path: 'two.txt', content: 'two' }), ...done('第二层 A')],
        w3: [call('w', 'write', { path: 'three.txt', content: 'three' }), ...done('第二层 B')],
        w4: [call('w', 'write', { path: 'four.txt', content: 'four' }), ...done('汇总')],
      },
      true,
    );
    try {
      f.s.swarm.writerLimit = 1;
      await drain(f.s);
      expect(graph(f.s).tasks.map((t) => t.state)).toEqual(['done', 'done', 'done', 'done']);
      expect(text(f.provider, 'main', 2)).toContain('merge');
      expect(text(f.provider, 'w2', 0)).toContain('上游发现：统一使用 schema');
      expect(text(f.provider, 'w2', 0)).toContain('改动已合并进你的基线');
      expect(text(f.provider, 'w4', 0)).toContain('/reports/w2');
      expect(text(f.provider, 'w4', 0)).toContain('/reports/w3');
      expect(readFileSync(path.join(f.ws.dir, 'four.txt'), 'utf8')).toBe('four');
      expect(
        f.s.swarm
          .tree()
          .filter((a) => a.parentId)
          .every((a) => a.parentId === 'main' && !!a.taskId),
      ).toBe(true);
      for (const log of [
        f.s.log.path,
        ...f.s.swarm
          .tree()
          .filter((a) => a.parentId)
          .map((a) => path.join(path.dirname(f.s.log.path), 'agents', `${a.id}.jsonl`)),
      ]) {
        expect(replayMismatches(log)).toEqual([]);
        expect(pairingErrors(deriveMessages(loadRunLog(log).events))).toEqual([]);
      }
    } finally {
      await f.s.shutdown();
    }
  }, 30000);

  it('partial 自动在原 worktree 续做，交接报告、待办、文件和所有权', async () => {
    const f = await fixture(
      {
        w1: [
          call('t', 'todo_write', { todos: [{ content: '补齐文件', status: 'pending' }] }),
          call('w', 'write', { path: 'a.txt', content: '已有成果' }),
          call('r', 'report', { status: 'partial', summary: '还需补齐文件' }),
          textScript('结束'),
        ],
        w2: [call('read', 'read', { path: 'a.txt' }), call('w', 'write', { path: 'a.txt', content: '已有成果+修正' }), ...done()],
      },
      true,
    );
    try {
      f.s.swarm.tasks.plan('main', 'replace', [task('a', { scope: ['a.txt'] })]);
      expect((await run(f.s)).reason).toBe('merge');
      await f.s.swarm.whenIdle();
      expect(graph(f.s).tasks[0]?.attempts.map((a) => [a.agentId, a.kind, a.status])).toEqual([
        ['w1', 'work', 'partial'],
        ['w2', 'continue', 'done'],
      ]);
      for (const expected of ['在已有改动上继续，不要从头开始', '还需补齐文件', '补齐文件', 'a.txt'])
        expect(text(f.provider, 'w2', 0)).toContain(expected);
      expect(text(f.provider, 'w2', 1)).toContain('已有成果');
      const wt = f.s.swarm.info('w2')!.worktree!;
      expect(f.s.swarm.info('w1')!.worktree).toBeUndefined();
      expect(readFileSync(path.join(wt, 'a.txt'), 'utf8')).toBe('已有成果+修正');
      const manager = new WorktreeManager({ home: process.env['ROAST_HOME']!, runId: f.s.log.header.runId });
      expect((await manager.list(f.ws.dir)).find((w) => canonicalPath(w.root) === canonicalPath(wt))?.agentId).toBe('w2');
      expect((await f.s.swarm.mergeWorktree('main', 'w2')).ok).toBe(true);
    } finally {
      await f.s.shutdown();
    }
  }, 30000);

  it('耗尽重试后 failed，下游 blocked，发唤醒 alert；Queen retry 重新获得重试预算', async () => {
    const fail = [call('r', 'report', { status: 'failed', summary: '环境缺失' }), textScript('结束')];
    const f = await fixture({ w1: fail, w2: fail, w3: done() });
    try {
      f.s.swarm.tasks.plan('main', 'replace', [task('a'), task('b', { dependsOn: ['a'] })]);
      expect((await run(f.s)).reason).toBe('failed');
      await f.s.swarm.whenIdle();
      expect(graph(f.s).tasks.map((t) => t.state)).toEqual(['failed', 'blocked']);
      expect(
        f.s.swarm
          .mailbox('main')!
          .drainPeek()
          .some((e) => e.kind === 'alert' && e.body.includes('环境缺失')),
      ).toBe(true);
      f.s.swarm.mailbox('main')!.drain();
      f.s.swarm.tasks.plan('main', 'update', [{ id: 'a', retry: true }]);
      await run(f.s);
      await f.s.swarm.whenIdle();
      expect(graph(f.s).tasks[0]?.state).toBe('done');
    } finally {
      await f.s.shutdown();
    }
  });

  it.each([2, 1])(
    '评审 changes_requested 后续做并复审，review=%i 时准确保留未解决意见',
    async (rounds) => {
      const f = await fixture(
        {
          w1: [call('w', 'write', { path: 'a.txt', content: '待修正' }), ...done()],
          c2: [call('r', 'report', { status: 'changes_requested', summary: '缺少错误处理' }), textScript('结束')],
          w3: [call('w', 'write', { path: 'a.txt', content: '已修正错误处理' }), ...done()],
          c4: done('审查通过'),
        },
        true,
      );
      try {
        f.s.swarm.tasks.plan('main', 'replace', [task('a', { review: rounds, scope: ['a.txt'] })]);
        const result = await run(f.s);
        await f.s.swarm.whenIdle();
        expect(result.reason).toBe('merge');
        expect(graph(f.s).tasks[0]?.state).toBe('awaiting_merge');
        if (rounds === 2) {
          expect(graph(f.s).tasks[0]?.attempts.map((a) => a.kind)).toEqual(['work', 'review', 'continue', 'review']);
          expect(text(f.provider, 'w3', 0)).toContain('缺少错误处理');
          expect(f.s.swarm.info('c2')!.worktree).toBe(f.s.swarm.info('w3')!.worktree);
          expect(text(f.provider, 'c2', 0)).toContain('基线');
        } else expect(result.text).toContain('有未解决的评审意见');
      } finally {
        await f.s.shutdown();
      }
    },
    30000,
  );

  it.each(['n', 'scope'])('%s 将第二个 writer 保持 ready，前一个完成后无需 Queen 再派发', async (kind) => {
    const f = await fixture({
      w1: [call('q', 'send_message', { to: 'parent', kind: 'question', subject: '决定', body: '继续吗' }), textScript('等待回答')],
      w2: done(),
    });
    try {
      f.s.swarm.writerLimit = kind === 'n' ? 1 : 3;
      f.s.swarm.tasks.plan('main', 'replace', [
        task('a', { scope: ['a/**'] }),
        task('b', { scope: [kind === 'scope' ? 'a/file.txt' : 'b/**'] }),
      ]);
      expect((await run(f.s)).reason).toBe('message');
      expect(graph(f.s).tasks[1]).toMatchObject({ state: 'ready', note: expect.stringContaining(kind === 'n' ? '并发名额' : '重叠') });
      expect(f.provider.requests.some((r) => r.agent === 'w2')).toBe(false);
      f.s.swarm.mailbox('main')!.drain();
      f.s.swarm.bus.send('main', { to: { agent: 'w1' }, kind: 'answer', subject: '决定', body: '继续' });
      expect((await run(f.s)).reason).toBe('complete');
      expect(graph(f.s).tasks.every((t) => t.state === 'done')).toBe(true);
    } finally {
      await f.s.shutdown();
    }
  });

  it('spawn verify 门禁拒绝未验证和验证后修改，成功复合命令分段通过', async () => {
    const f = await fixture({
      main: [
        call('s', 'spawn_agent', { role: 'worker', task: '修改并验证', verify: ['node --version'] }),
        call('a', 'await_agents', {}),
        textScript('完成'),
      ],
      w1: [
        call('r0', 'report', { status: 'done', summary: '未验证' }),
        call('v1', 'bash', { command: 'node   --version' }),
        call('w', 'write', { path: 'a.txt', content: 'changed' }),
        call('r1', 'report', { status: 'done', summary: '验证过但又改文件' }),
        call('v2', 'bash', { command: 'pwd && node --version' }),
        call('r2', 'report', { status: 'done', summary: '最终通过' }),
        textScript('结束'),
      ],
    });
    try {
      await drain(f.s);
      const events = loadRunLog(path.join(path.dirname(f.s.log.path), 'agents/w1.jsonl')).events;
      expect(
        events.filter((e) => e.type === 'tool/result' && e.name === 'report').map((e) => e.type === 'tool/result' && !!e.isError),
      ).toEqual([true, true, false]);
      expect(text(f.provider, 'w1', 1)).toContain('如果无法通过，请 report partial 或 failed');
      expect(f.s.swarm.info('w1')!.report?.summary).toBe('最终通过');
    } finally {
      await f.s.shutdown();
    }
  });

  it('exitCode 非零不满足门禁，未 report 的正常结束降级 partial 并标注未完成验证', async () => {
    const command = 'node -e "process.exit(1)"';
    const f = await fixture({
      w1: [call('b', 'bash', { command }), call('r', 'report', { status: 'done', summary: '不应通过' }), textScript('无法验证')],
    });
    try {
      f.s.swarm.spawn('main', { role: 'worker', task: '检查', verify: [command] });
      await f.s.swarm.whenIdle();
      expect(f.s.swarm.info('w1')?.report).toMatchObject({ status: 'partial', summary: expect.stringContaining('未完成验证') });
      const events = loadRunLog(path.join(path.dirname(f.s.log.path), 'agents/w1.jsonl')).events;
      expect(events.find((e) => e.type === 'tool/result' && e.name === 'bash')).toMatchObject({ metadata: { exitCode: 1 } });
      expect(events.find((e) => e.type === 'tool/result' && e.name === 'report')).toMatchObject({ isError: true });
    } finally {
      await f.s.shutdown();
    }
  });

  it('scope 越界拒绝后动态放宽立即生效，verify 更新立即阻止 done，bash 仍走普通权限', async () => {
    const f = await fixture({
      w1: [
        call('w0', 'write', { path: 'outside.txt', content: 'blocked' }),
        call('q', 'send_message', { to: 'parent', kind: 'question', subject: 'scope', body: '申请 outside.txt' }),
        textScript('等待放宽'),
        call('w1', 'write', { path: 'outside.txt', content: 'allowed' }),
        call('b', 'bash', { command: 'printf shell > shell.txt' }),
        call('r0', 'report', { status: 'done', summary: '缺 verify' }),
        call('v', 'bash', { command: 'node --version' }),
        ...done(),
      ],
    });
    try {
      f.s.swarm.tasks.plan('main', 'replace', [task('a', { scope: ['src/**'], retries: 0 })]);
      expect((await run(f.s)).reason).toBe('message');
      expect(existsSync(path.join(f.ws.dir, 'outside.txt'))).toBe(false);
      // Let the worker reach its question wait before delivering an answer.
      await vi.waitFor(() => expect(f.provider.requests.filter((r) => r.agent === 'w1')).toHaveLength(3));
      f.s.swarm.tasks.plan('main', 'update', [{ id: 'a', scope: ['src/**', 'outside.txt'], verify: ['node --version'] }]);
      f.s.swarm.mailbox('main')!.drain();
      f.s.swarm.bus.send('main', { to: { agent: 'w1' }, kind: 'answer', subject: 'scope', body: '已放宽并要求 node --version' });
      expect((await run(f.s)).reason).toBe('complete');
      await f.s.swarm.whenIdle();
      expect(readFileSync(path.join(f.ws.dir, 'outside.txt'), 'utf8')).toBe('allowed');
      expect(readFileSync(path.join(f.ws.dir, 'shell.txt'), 'utf8')).toBe('shell');
      expect(text(f.provider, 'w1', 1)).toContain('不在 scope 内');
      expect(text(f.provider, 'w1', 6)).toContain('未满足验证门禁');
    } finally {
      await f.s.shutdown();
    }
  });

  it('手工 continue_from 拒绝非直接下级、仍在运行和已合并的成员', async () => {
    const f = await fixture(
      {
        w1: [call('q', 'send_message', { to: 'parent', kind: 'question', subject: '等待', body: '请决定' }), textScript('等待')],
        w2: [call('w', 'write', { path: 'a.txt', content: 'a' }), ...done()],
      },
      true,
    );
    try {
      f.s.swarm.spawn('main', { role: 'worker', task: '等待' });
      expect(f.s.swarm.spawn('main', { role: 'worker', task: '续做', continueFrom: 'w1' })).toMatchObject({
        ok: false,
        reason: expect.stringContaining('仍在运行'),
      });
      expect(f.s.swarm.spawn('w1', { role: 'worker', task: '续做', continueFrom: 'w1' })).toMatchObject({
        ok: false,
        reason: expect.stringContaining('直接下级'),
      });
      f.s.swarm.cancelSubtree('w1');
      await f.s.swarm.whenIdle();
      f.s.swarm.spawn('main', { role: 'worker', task: '实现' });
      await f.s.swarm.whenIdle();
      expect((await f.s.swarm.mergeWorktree('main', 'w2')).ok).toBe(true);
      expect(f.s.swarm.spawn('main', { role: 'worker', task: '续做', continueFrom: 'w2' })).toMatchObject({
        ok: false,
        reason: expect.stringContaining('已经合并'),
      });
    } finally {
      await f.s.shutdown();
    }
  }, 30000);

  it('lead 和只读 mission 拒绝图 writer；plan 模式只能提交；模型路由与 profile 和手工派发一致', async () => {
    const f = await fixture({ w1: done() }, false, { swarm: { models: { worker: 'inherit' }, worktrees: false } });
    try {
      expect(() => f.s.swarm.tasks.plan('l1', 'replace', [task('a')])).toThrow('lead 请继续用');
      expect(() => f.s.swarm.tasks.plan('main', 'replace', [task('a', { model: 'p:other' })])).toThrow('worker 已由用户指定为 inherit');
      expect(f.s.swarm.spawn('main', { role: 'worker', task: 'x', model: 'p:other' })).toMatchObject({
        ok: false,
        reason: 'worker 已由用户指定为 inherit',
      });
      f.s.swarm.observeMission({
        type: 'hive/mission',
        turn: 1,
        at: new Date().toISOString(),
        missionId: 'm1',
        goal: 'read',
        strategy: 'research',
        n: 2,
        brief: 'read',
        readOnly: true,
      });
      expect(() => f.s.swarm.tasks.plan('main', 'replace', [task('a')])).toThrow('只读调研');
      f.s.swarm.observeMission({ type: 'turn/end', turn: 1, at: new Date().toISOString(), reason: 'completed' });
      f.s.permissions.setMode('plan');
      f.s.swarm.tasks.plan('main', 'replace', [task('a')]);
      await expect(run(f.s)).rejects.toThrow('plan 模式下只能提交计划');
      expect(f.s.swarm.tree()).toHaveLength(1);
      f.s.permissions.setMode('yolo');
      expect((await run(f.s)).reason).toBe('complete');
      expect(f.s.swarm.info('w1')!.model).toBe('p:m');
    } finally {
      await f.s.shutdown();
    }
  });

  it('Colony notes 按时间取最近十条，逐条和总长受限，后派生手工和图成员都能看到', async () => {
    const f = await fixture({ w1: done(), w2: done() });
    try {
      for (let i = 0; i < 12; i++) f.s.swarm.board.write(`/colony/notes/n${i}`, `${i}: ${'测试约定'.repeat(100)}`, { author: 'main' });
      f.s.swarm.spawn('main', { role: 'worker', task: '手工' });
      await f.s.swarm.whenIdle();
      f.s.swarm.tasks.plan('main', 'replace', [task('a')]);
      await run(f.s);
      await f.s.swarm.whenIdle();
      for (const id of ['w1', 'w2']) {
        const req = f.provider.requests.find((r) => r.agent === id)!.req;
        const card = req.messages[0]!.content.find((b) => b.type === 'text');
        const notes = card?.type === 'text' ? card.text.split('Colony notes\n')[1]! : '';
        expect(notes.split('\n')).toHaveLength(10);
        expect(notes.length).toBeLessThanOrEqual(2400);
        expect(notes.split('\n').every((n) => n.length <= 240)).toBe(true);
        expect(notes.split('\n').map((n) => n.split(':')[0])).toEqual(Array.from({ length: 10 }, (_, i) => `/colony/notes/n${11 - i}`));
      }
      expect(f.provider.requests.filter((r) => r.agent === 'w1')[0]!.req.system).toEqual(
        f.provider.requests.filter((r) => r.agent === 'w2')[0]!.req.system,
      );
    } finally {
      await f.s.shutdown();
    }
  });

  it('恢复图派生成员的 taskId 和 parentId，未完成图中断且不自动启动，回退后从黑板重新加载', async () => {
    const f = await fixture({
      main: [
        call('p1', 'plan_tasks', { mode: 'replace', tasks: [task('first')] }),
        call('r1', 'run_tasks', {}),
        textScript('first done'),
        call('p2', 'plan_tasks', { mode: 'replace', tasks: [task('second')] }),
        call('r2', 'run_tasks', {}),
        textScript('second done'),
      ],
      w1: done(),
      w2: done(),
    });
    let restored: Session | undefined;
    try {
      await drain(f.s, 'first');
      const first = graph(f.s);
      await drain(f.s, 'second');
      expect(graph(f.s).tasks[0]!.id).toBe('second');
      await f.s.rewind(2);
      expect(graph(f.s)).toEqual(first);
      expect(f.s.swarm.info('w2')).toBeUndefined();
      await f.s.shutdown();
      restored = await createSession({ cwd: f.ws.dir, config: f.config, providers: f.providers, resumeLogPath: f.s.log.path });
      expect(graph(restored)).toEqual(first);
      expect(restored.restoredHive.members.map((m) => [m.info.id, m.info.parentId, m.info.taskId, m.spawnTurn])).toEqual([
        ['w1', 'main', 'first', 1],
      ]);
      expect(replayMismatches(restored.log.path)).toEqual([]);
    } finally {
      await restored?.shutdown();
      await f.s.shutdown();
    }

    const pending = await fixture(
      {
        main: [
          call('p', 'plan_tasks', { mode: 'replace', tasks: [task('pending')] }),
          call('r', 'run_tasks', {}),
          textScript('交给用户合并'),
        ],
        w1: [call('w', 'write', { path: 'unmerged.txt', content: 'keep' }), ...done()],
      },
      true,
    );
    let resumed: Session | undefined;
    try {
      await drain(pending.s);
      expect(graph(pending.s).tasks[0]?.state).toBe('awaiting_merge');
      await pending.s.shutdown();
      const count = pending.provider.requests.length;
      resumed = await createSession({
        cwd: pending.ws.dir,
        config: pending.config,
        providers: pending.providers,
        resumeLogPath: pending.s.log.path,
      });
      expect(graph(resumed).tasks[0]).toMatchObject({ state: 'interrupted', attempts: [{ agentId: 'w1', kind: 'work', status: 'done' }] });
      expect(resumed.restoredHive.members[0]?.info).toMatchObject({ taskId: 'pending', parentId: 'main', role: 'worker' });
      expect(pending.provider.requests).toHaveLength(count);
      resumed.swarm.tasks.plan('main', 'update', [{ id: 'pending', retry: true }]);
      expect(graph(resumed).tasks[0]?.state).toBe('ready');
    } finally {
      await resumed?.shutdown();
      await pending.s.shutdown();
    }
  }, 30000);

  it('中断 run_tasks 保留报告和成对日志；用户插话提前返回 message', async () => {
    const f = await fixture({
      main: [call('p', 'plan_tasks', { mode: 'replace', tasks: [task('a')] }), call('r', 'run_tasks', {}), textScript('不应请求')],
      w1: done('报告不能丢'),
    });
    const ac = new AbortController();
    f.s.swarm.onMessage((e) => {
      if (e.kind === 'report') ac.abort();
    });
    try {
      for await (const _ of f.s.loop.run('开始', ac.signal));
      await f.s.swarm.whenIdle();
      expect(f.s.swarm.mailbox('main')!.drainPeek()).toContainEqual(
        expect.objectContaining({ kind: 'report', body: expect.stringContaining('报告不能丢') }),
      );
      expect(pairingErrors([...f.s.loop.committer.messages()])).toEqual([]);
      expect(replayMismatches(f.s.log.path)).toEqual([]);
      expect(loadRunLog(f.s.log.path).events.filter((e) => e.type === 'tool/result' && e.name === 'run_tasks')).toHaveLength(1);
      const fresh = new AbortController();
      f.s.swarm.tasks.plan('main', 'replace', [task('waiting', { role: 'scout' })]);
      f.s.swarm.tasks.userMessage();
      expect((await f.s.swarm.tasks.run('main', undefined, 1000, fresh.signal)).reason).toBe('message');
    } finally {
      await f.s.shutdown();
    }
  });

  it('cancel 取消活跃成员子树且不重试，replace 必须等收尾；discard 使下游 blocked', async () => {
    const f = await fixture({
      l1: [call('s', 'spawn_agent', { role: 'worker', task: '等待' }), call('a', 'await_agents', {}), textScript('等待')],
      w2: [call('q', 'send_message', { to: 'main', kind: 'question', subject: '等待', body: '请决定' }), textScript('等待')],
    });
    try {
      f.s.swarm.tasks.plan('main', 'replace', [task('a', { role: 'lead' }), task('b', { dependsOn: ['a'] })]);
      expect((await run(f.s)).reason).toBe('message');
      expect(() => f.s.swarm.tasks.plan('main', 'replace', [task('x')])).toThrow('先取消');
      f.s.swarm.tasks.plan('main', 'update', [{ id: 'a', cancel: true }]);
      await f.s.swarm.whenIdle();
      expect(f.s.swarm.info('l1')?.state).toBe('cancelled');
      expect(f.s.swarm.info('w2')?.state).toBe('cancelled');
      expect(graph(f.s).tasks.map((t) => t.state)).toEqual(['cancelled', 'blocked']);
      expect(f.provider.requests.some((r) => r.agent === 'l3')).toBe(false);
    } finally {
      await f.s.shutdown();
    }
    const discard = await fixture({ w1: [call('w', 'write', { path: 'a.txt', content: 'no' }), ...done()] }, true);
    try {
      discard.s.swarm.tasks.plan('main', 'replace', [task('a'), task('b', { dependsOn: ['a'] })]);
      await run(discard.s);
      await discard.s.swarm.whenIdle();
      expect((await discard.s.swarm.mergeWorktree('main', 'w1', { discard: true })).ok).toBe(true);
      expect(graph(discard.s).tasks.map((t) => t.state)).toEqual(['failed', 'blocked']);
      expect(graph(discard.s).tasks[0]!.note).toContain('被丢弃');
      expect(existsSync(path.join(discard.ws.dir, 'a.txt'))).toBe(false);
    } finally {
      await discard.s.shutdown();
    }
  }, 30000);

  it('profile 任务按用户模型派生，并且成员不能 board_write 覆盖激活的图', async () => {
    const f = await fixture({
      w1: [
        call('p', 'board_write', { key: 'mission//plan/', value: '{}' }),
        call('n', 'board_write', { key: '/colony/notes/build', value: '一\n二\n三' }),
        ...done(),
      ],
    });
    const { parseProfile } = await import('../../src/swarm/profiles.js');
    // Profile catalog is immutable in a session; load it in a new session before dispatch.
    await f.s.shutdown();
    const home = process.env['ROAST_HOME']!;
    const profileName = `graph-profile-${Date.now()}`;
    const { mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const dir = path.join(home, 'agents');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${profileName}.md`);
    writeFileSync(file, '---\nrole: worker\nmodel: inherit\n---\n专用任务');
    const s = await createSession({ cwd: f.ws.dir, config: f.config, providers: f.providers, permissionMode: 'yolo' });
    try {
      expect(parseProfile(readFileSync(file, 'utf8'), profileName).profile).toBeDefined();
      s.swarm.tasks.plan('main', 'replace', [{ id: 'profile', title: 'profile', task: '专用', agent: profileName }]);
      expect((await run(s)).reason).toBe('complete');
      await s.swarm.whenIdle();
      expect(s.swarm.info('w1')).toMatchObject({ profile: profileName, model: 'p:m', taskId: 'profile' });
      expect(text(f.provider, 'w1', 1)).toContain('请改用 plan_tasks');
      expect(text(f.provider, 'w1', 2)).toContain('不超过两行');
      expect(readGraph(s.swarm.board.read(PLAN_KEY)?.value)?.tasks[0]?.state).toBe('done');
    } finally {
      await s.shutdown();
      rmSync(file);
    }
  });

  it('maxAgents 将任务保留 ready 并解释原因，等待用户审批时 run_tasks 暂停超时预算', async () => {
    const f = await fixture({ w1: done() }, false, { swarm: { maxAgents: 1, worktrees: false } });
    try {
      f.s.swarm.spawn('main', { role: 'worker', task: '占用会话名额' });
      await f.s.swarm.whenIdle();
      f.s.swarm.mailbox('main')!.drain();
      f.s.swarm.tasks.plan('main', 'replace', [task('a')]);
      f.s.swarm.setUserInteraction(true);
      vi.useFakeTimers();
      const waiting = run(f.s, new AbortController().signal, 1000);
      let finished = false;
      void waiting.then(() => {
        finished = true;
      });
      await vi.advanceTimersByTimeAsync(120000);
      expect(finished).toBe(false);
      expect(graph(f.s).tasks[0]).toMatchObject({ state: 'ready', note: '已达 agent 数量上限 1' });
      f.s.swarm.setUserInteraction(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await waiting).toMatchObject({ reason: 'timeout', text: expect.stringContaining('a ready') });
    } finally {
      vi.useRealTimers();
      await f.s.shutdown();
    }
  });
});
