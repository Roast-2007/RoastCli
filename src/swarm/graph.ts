import { z } from 'zod';
import picomatch from 'picomatch';
import { ReasoningEffortSchema } from '../core/config.js';
import { ISOLATION_MODES } from './isolation.js';
import type { AgentRole } from './types.js';

export const PLAN_KEY = '/mission/plan';
export const TASK_STATES = [
  'pending',
  'ready',
  'running',
  'reviewing',
  'awaiting_merge',
  'done',
  'failed',
  'blocked',
  'cancelled',
  'interrupted',
] as const;
export type TaskState = (typeof TASK_STATES)[number];
export const TERMINAL = new Set<TaskState>(['done', 'failed', 'blocked', 'cancelled', 'interrupted']);
export const writer = (role: string): boolean => role === 'worker' || role === 'lead';
const scope = z.array(z.string().min(1));
export const VerifySchema = z.array(z.string().trim().min(1)).max(5);
const fields = {
  id: z.string().regex(/^[A-Za-z0-9_.-]{1,32}$/),
  title: z.string().trim().min(1),
  role: z.enum(['lead', 'worker', 'scout', 'critic', 'judge']).optional(),
  agent: z.string().min(1).optional(),
  task: z.string().trim().min(1),
  acceptance: z.string().default(''),
  dependsOn: z.array(z.string()).default([]),
  scope: scope.optional(),
  verify: VerifySchema.default([]),
  review: z.union([z.boolean(), z.number().int().min(1).max(3)]).default(false),
  retries: z.number().int().min(0).max(3).default(1),
  model: z.string().min(1).optional(),
  reasoning_effort: ReasoningEffortSchema.nullable().optional(),
  isolation: z.enum(ISOLATION_MODES).optional(),
};
export const TaskInputSchema = z
  .object(fields)
  .partial()
  .required({ id: true })
  .extend({ cancel: z.boolean().optional(), retry: z.boolean().optional() })
  .strict();
export type TaskInput = z.infer<typeof TaskInputSchema>;
const definition = z.object(fields);
const attemptSchema = z.object({
  agentId: z.string(),
  kind: z.enum(['work', 'continue', 'review']),
  status: z.string(),
  at: z.number(),
  spawnTurn: z.number().optional(),
});
export type TaskAttempt = z.infer<typeof attemptSchema>;
const taskSchema = definition.extend({
  role: z.enum(['lead', 'worker', 'scout', 'critic', 'judge']),
  state: z.enum(TASK_STATES),
  attempts: z.array(attemptSchema),
  note: z.string().optional(),
  retryBase: z.number().optional(),
});
export type GraphTask = z.infer<typeof taskSchema>;
const graphSchema = z.object({ version: z.literal(2), owner: z.string(), tasks: z.array(taskSchema) });
export type TaskGraph = z.infer<typeof graphSchema>;
export function readGraph(value?: string): TaskGraph | undefined {
  try {
    return graphSchema.parse(JSON.parse(value ?? ''));
  } catch {
    return undefined;
  }
}
export const reviewRounds = (task: Pick<GraphTask, 'review'>): number =>
  task.review === true ? 2 : task.review === false ? 0 : task.review;

/** Validate atomically before any cancellation, spawning or board write. */
export function planGraph(
  current: TaskGraph | undefined,
  mode: 'replace' | 'update',
  inputs: TaskInput[],
  resolve: (input: TaskInput) => Exclude<AgentRole, 'queen'>,
): TaskGraph {
  if (mode === 'replace' && current?.tasks.some((t) => ['running', 'reviewing'].includes(t.state)))
    throw new Error('有运行中的任务，请先取消再 replace');
  const graph: TaskGraph = mode === 'update' && current ? structuredClone(current) : { version: 2, owner: 'main', tasks: [] };
  const ids = new Set<string>();
  for (const raw of inputs) {
    const input = TaskInputSchema.parse(raw);
    if (ids.has(input.id)) throw new Error(`重复 id：${input.id}`);
    ids.add(input.id);
    if (input.cancel && input.retry) throw new Error(`${input.id} 不能同时 cancel 和 retry`);
    const old = graph.tasks.find((t) => t.id === input.id);
    if (!old && (input.cancel || input.retry)) throw new Error(`未知任务 ${input.id}`);
    if (old?.attempts.length) {
      const allowed = new Set(['id', 'cancel', 'retry', 'scope', 'verify']);
      for (const key of Object.keys(input))
        if (!allowed.has(key)) throw new Error(`${input.id} 已开始，只能放宽 scope、修改 verify 或 cancel / retry`);
      if (input.scope && (!old.scope || !scopeWidens(old.scope, input.scope)))
        throw new Error(`${input.id} 已开始，只能放宽 scope（保留旧 glob 后添加新 glob）`);
    }
    const merged = definition.parse({ ...old, ...input });
    if (
      merged.scope?.some(
        (s) => s.startsWith('/') || s.includes('\\') || s.split('/').includes('..') || s.startsWith('!') || /^[A-Za-z]:/.test(s),
      )
    )
      throw new Error('scope 必须是相对 Queen cwd 的正向 glob');
    const role = resolve({ ...merged, role: merged.agent && input.role === undefined && !old ? undefined : merged.role });
    if (merged.scope && !writer(role)) throw new Error(`${input.id}：scope 只能给 worker / lead`);
    const task: GraphTask = {
      ...merged,
      role,
      state: old?.state ?? 'pending',
      attempts: old?.attempts ?? [],
      ...(old?.note ? { note: old.note } : {}),
      ...(old?.retryBase !== undefined ? { retryBase: old.retryBase } : {}),
    };
    if (input.cancel) {
      task.state = 'cancelled';
      task.note = '被 Queen 取消';
    }
    if (input.retry) {
      if (!old || !['failed', 'cancelled', 'interrupted', 'blocked'].includes(old.state)) throw new Error(`${input.id} 当前状态不能 retry`);
      task.state = 'pending';
      task.note = 'Queen 重新打开任务';
      task.retryBase = task.attempts.length;
    }
    if (old) graph.tasks[graph.tasks.indexOf(old)] = task;
    else graph.tasks.push(task);
  }
  const byId = new Map(graph.tasks.map((t) => [t.id, t]));
  const visited = new Set<string>(),
    stack: string[] = [];
  const visit = (id: string) => {
    if (stack.includes(id)) throw new Error(`依赖成环：${[...stack.slice(stack.indexOf(id)), id].join(' → ')}`);
    if (visited.has(id)) return;
    stack.push(id);
    for (const dep of byId.get(id)!.dependsOn) {
      if (!byId.has(dep)) throw new Error(`${id} 的未知依赖 ${dep}`);
      visit(dep);
    }
    stack.pop();
    visited.add(id);
  };
  for (const task of graph.tasks) visit(task.id);
  refreshGraph(graph);
  return graph;
}
export function refreshGraph(graph: TaskGraph): void {
  // Iterate to a fixed point so failure propagation is independent of array order.
  for (let i = 0; i < graph.tasks.length; i++)
    for (const task of graph.tasks) {
      if (!['pending', 'ready'].includes(task.state)) continue;
      const deps = graph.tasks.filter((t) => task.dependsOn.includes(t.id));
      const failed = deps.find((d) => TERMINAL.has(d.state) && d.state !== 'done');
      if (failed) {
        task.state = 'blocked';
        task.note = `上游 ${failed.id} ${failed.state}`;
      } else task.state = deps.every((d) => d.state === 'done') ? 'ready' : 'pending';
    }
}
/** Conservative overlap: a wildcard may cover any suffix below its static directory. */
export function scopesOverlap(a?: string[], b?: string[]): boolean {
  if (!a || !b) return true;
  const base = (s: string) => {
    const scan = picomatch.scan(s);
    return scan.isGlob ? scan.base.replace(/\/$/, '') : s;
  };
  return a.some((x) =>
    b.some((y) => {
      if (picomatch.isMatch(x, y, { dot: true }) || picomatch.isMatch(y, x, { dot: true })) return true;
      const p = base(x),
        q = base(y);
      return !p || !q || p === q || p.startsWith(`${q}/`) || q.startsWith(`${p}/`);
    }),
  );
}
export function scopeWidens(old: string[], next: string[]): boolean {
  return old.every((s) => next.includes(s) || next.some((n) => n === '**' || (n.endsWith('/**') && s.startsWith(n.slice(0, -2)))));
}
export function graphSummary(graph: TaskGraph): string {
  const remaining = new Set(graph.tasks.map((t) => t.id)),
    layers: string[][] = [];
  while (remaining.size) {
    const layer = graph.tasks.filter((t) => remaining.has(t.id) && t.dependsOn.every((d) => !remaining.has(d))).map((t) => t.id);
    if (!layer.length) break;
    layers.push(layer);
    for (const id of layer) remaining.delete(id);
  }
  const warnings: string[] = [];
  const reachable = (id: string, target: string): boolean =>
    graph.tasks.find((t) => t.id === id)!.dependsOn.some((d) => d === target || reachable(d, target));
  for (let i = 0; i < graph.tasks.length; i++)
    for (const b of graph.tasks.slice(i + 1)) {
      const a = graph.tasks[i]!;
      if (writer(a.role) && writer(b.role) && !reachable(a.id, b.id) && !reachable(b.id, a.id) && (!a.scope || !b.scope))
        warnings.push(`${a.id} / ${b.id} 并行 writer 缺少 scope，合并时可能冲突；调度时保守顺延`);
    }
  return `并行层：${layers.map((l) => l.join(', ')).join(' → ')}\n就绪：${
    graph.tasks
      .filter((t) => t.state === 'ready')
      .map((t) => t.id)
      .join(', ') || '无'
  }\n${graph.tasks.map((t) => `${t.id} ${t.state}${t.note ? `：${t.note}` : ''}`).join('\n')}${warnings.length ? `\n警告：${warnings.join('；')}` : ''}`;
}
