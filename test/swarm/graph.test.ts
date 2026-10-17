import { describe, expect, it } from 'vitest';
import { planGraph, graphSummary, scopesOverlap, type TaskInput } from '../../src/swarm/graph.js';
const task = (id: string, extra: Partial<TaskInput> = {}): TaskInput => ({ id, title: id, task: `实现 ${id}`, role: 'worker', ...extra });
const resolve = (t: TaskInput) => t.role ?? 'worker';
describe('任务图纯逻辑', () => {
  it('拒绝环并给出路径、未知依赖、重复 id 和非法字段', () => {
    expect(() => planGraph(undefined, 'replace', [task('a', { dependsOn: ['b'] }), task('b', { dependsOn: ['a'] })], resolve)).toThrow(
      'a → b → a',
    );
    expect(() => planGraph(undefined, 'replace', [task('a', { dependsOn: ['missing'] })], resolve)).toThrow('未知依赖 missing');
    expect(() => planGraph(undefined, 'replace', [task('a'), task('a')], resolve)).toThrow('重复 id');
    for (const bad of [
      task('../x'),
      task('a', { retries: 4 }),
      task('a', { review: 4 }),
      task('a', { verify: Array(6).fill('test') }),
      task('a', { scope: ['../x'] }),
      task('a', { role: 'scout', scope: ['**'] }),
    ])
      expect(() => planGraph(undefined, 'replace', [bad], resolve)).toThrow();
  });
  it('生成菱形并行层，取消传播阻塞，显式 retry 重开而不自动复活下游', () => {
    let graph = planGraph(
      undefined,
      'replace',
      [task('a'), task('b', { dependsOn: ['a'] }), task('c', { dependsOn: ['a'] }), task('d', { dependsOn: ['b', 'c'] })],
      resolve,
    );
    expect(graphSummary(graph)).toContain('a → b, c → d');
    expect(graph.tasks.map((t) => t.state)).toEqual(['ready', 'pending', 'pending', 'pending']);
    graph = planGraph(graph, 'update', [{ id: 'a', cancel: true }], resolve);
    expect(graph.tasks.map((t) => t.state)).toEqual(['cancelled', 'blocked', 'blocked', 'blocked']);
    graph = planGraph(
      graph,
      'update',
      [
        { id: 'a', retry: true },
        { id: 'b', retry: true },
      ],
      resolve,
    );
    expect(graph.tasks.map((t) => t.state)).toEqual(['ready', 'pending', 'blocked', 'blocked']);
  });
  it('运行中只允许放宽 scope 和修改 verify，replace 要求先取消', () => {
    const graph = planGraph(undefined, 'replace', [task('a', { scope: ['src/a/**'] })], resolve);
    graph.tasks[0]!.state = 'running';
    graph.tasks[0]!.attempts.push({ agentId: 'w1', kind: 'work', status: 'running', at: 0 });
    expect(() => planGraph(graph, 'replace', [task('x')], resolve)).toThrow('先取消');
    expect(() => planGraph(graph, 'update', [{ id: 'a', task: 'change' }], resolve)).toThrow('已开始');
    expect(() => planGraph(graph, 'update', [{ id: 'a', scope: ['src/b/**'] }], resolve)).toThrow('放宽');
    expect(planGraph(graph, 'update', [{ id: 'a', scope: ['src/**'], verify: ['pnpm test'] }], resolve).tasks[0]).toMatchObject({
      state: 'running',
      scope: ['src/**'],
      verify: ['pnpm test'],
    });
  });
  it('按 glob 静态范围保守串行化，不把 scope 约束变成依赖', () => {
    expect(scopesOverlap(['src/a/**'], ['src/b/**'])).toBe(false);
    for (const pair of [
      [['src/**'], ['src/a.ts']],
      [['**/*.ts'], ['docs/**']],
      [undefined, ['src/**']],
    ] as const)
      expect(scopesOverlap(pair[0] && [...pair[0]], [...pair[1]])).toBe(true);
    expect(scopesOverlap([], ['**'])).toBe(false);
  });
});
