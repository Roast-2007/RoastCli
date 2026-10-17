import type { AgentInfo } from '../../swarm/types.js';
import { treeOrder } from './lines.js';
import { TASK_STATES, type GraphTask } from '../../swarm/graph.js';
export interface PlanTask
  extends Partial<
    Pick<
      GraphTask,
      | 'task'
      | 'agent'
      | 'scope'
      | 'verify'
      | 'review'
      | 'retries'
      | 'model'
      | 'reasoning_effort'
      | 'isolation'
      | 'state'
      | 'attempts'
      | 'note'
    >
  > {
  id: string;
  title: string;
  role: string;
  acceptance: string;
  dependsOn: string[];
}
export interface PlanRow {
  id: string;
  title: string;
  agents: AgentInfo[];
  state: string;
  task?: PlanTask;
}
export function parsePlan(value: string | undefined): PlanTask[] | null {
  try {
    const parsed: unknown = JSON.parse(value ?? '');
    const raw = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' && 'tasks' in parsed ? parsed.tasks : null;
    if (!Array.isArray(raw)) return null;
    const ids = new Set<string>();
    const tasks: PlanTask[] = [];
    for (const task of raw) {
      if (!task || typeof task !== 'object') continue;
      const id = typeof task.id === 'number' && Number.isFinite(task.id) ? String(task.id) : task.id;
      const title = [task.title, task.task, task.name, task.description].find((v) => typeof v === 'string' && v.trim());
      if (typeof id !== 'string' || !id.trim() || ids.has(id) || !title) continue;
      ids.add(id);
      tasks.push({
        id,
        title,
        role: typeof task.role === 'string' ? task.role : '',
        acceptance: typeof task.acceptance === 'string' ? task.acceptance : '',
        dependsOn: Array.isArray(task.dependsOn) ? task.dependsOn.filter((v: unknown): v is string => typeof v === 'string') : [],
        ...(TASK_STATES.includes(task.state) ? { state: task.state } : {}),
        ...(typeof task.task === 'string' && task.state ? { task: task.task } : {}),
        ...(typeof task.agent === 'string' ? { agent: task.agent } : {}),
        ...(Array.isArray(task.scope) ? { scope: task.scope.filter((s: unknown) => typeof s === 'string') } : {}),
        ...(Array.isArray(task.verify) ? { verify: task.verify.filter((s: unknown) => typeof s === 'string') } : {}),
        ...(typeof task.review === 'boolean' || typeof task.review === 'number' ? { review: task.review } : {}),
        ...(typeof task.retries === 'number' ? { retries: task.retries } : {}),
        ...(typeof task.note === 'string' ? { note: task.note } : {}),
        ...(Array.isArray(task.attempts)
          ? {
              attempts: task.attempts.filter((a: unknown) => a && typeof a === 'object' && 'agentId' in a && typeof a.agentId === 'string'),
            }
          : {}),
        ...(typeof task.model === 'string' ? { model: task.model } : {}),
        ...(task.reasoning_effort !== undefined ? { reasoning_effort: task.reasoning_effort } : {}),
        ...(typeof task.isolation === 'string' ? { isolation: task.isolation } : {}),
      });
    }
    return tasks.length ? tasks : null;
  } catch {
    return null;
  }
}
export function planRows(value: string | undefined, agents: AgentInfo[]): PlanRow[] {
  const children = treeOrder(agents).filter((agent) => agent.parentId);
  const tasks = parsePlan(value);
  if (!tasks)
    return children.map((agent) => ({
      id: agent.taskId ?? agent.id,
      title: agent.brief,
      agents: [agent],
      state: agent.report?.status ?? agent.state,
    }));
  return tasks.map((task) => {
    const assigned = children.filter((agent) =>
      task.attempts ? task.attempts.some((a) => a.agentId === agent.id) : agent.taskId === task.id,
    );
    const latest = assigned.at(-1);
    return {
      id: task.id,
      title: task.title,
      agents: assigned,
      state: task.state ?? latest?.report?.status ?? latest?.state ?? 'pending',
      task,
    };
  });
}
