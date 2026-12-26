import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { type Change, type LinkEvent, LinkJournal, type LinkTask, type Peer, type RoomState, involvesTask } from './journal.js';

export const nameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/);
export const taskId = z.string().regex(/^t[1-9]\d*$/);
export const target = z.string().regex(/^(?:\*|[a-zA-Z0-9][a-zA-Z0-9_-]{0,47})$/);
export const summary = z.string().trim().min(1).max(8000);
export const packetFields = {
  report: summary,
  todo: summary.optional(),
  failedAttempts: summary.optional(),
  decisions: summary.optional(),
  checks: summary.optional(),
};
export const delegateSchema = z.object({
  to: target,
  goal: summary,
  acceptance: summary.optional(),
  dependsOn: z.array(taskId).max(16).optional(),
  reviewOf: taskId.optional().describe('Read-only review of a task with a frozen code snapshot'),
  challengeOf: taskId.optional().describe('Write counterexample tests against a frozen candidate. Only test files may change.'),
});
export const deliverySchema = z.object({ id: taskId, ...packetFields, status: z.enum(['partial', 'failed', 'done']) });
export const handoffSchema = z.object({ id: taskId, to: target, ...packetFields });

export function alive(peer: Peer) {
  try {
    process.kill(peer.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function describe(t: LinkTask) {
  const { before, snapshot, session, challengeStart, ...publicTask } = t;
  return {
    ...publicTask,
    base: before?.commit,
    commit: snapshot?.commit,
    challengeBase: challengeStart?.commit,
    files: snapshot?.files.slice(0, 60),
  };
}

// Events are already durable when MCP serializes its response. Bound single
// records as well as batches: escaped input may be six times its original size.
export const taskField = z.enum(['goal', 'acceptance', 'reviewGoal', 'report', 'todo', 'failedAttempts', 'decisions', 'checks']);
export function taskView(t: LinkTask) {
  const view = describe(t);
  if (JSON.stringify(view).length <= 80000) return view;
  const brief = { ...view, truncated: true };
  for (const key of taskField.options) {
    const value = brief[key];
    if (value) Object.assign(brief, { [key]: value.slice(0, 700) });
  }
  brief.workspace = brief.workspace?.slice(0, 700);
  brief.snapshotError = brief.snapshotError?.slice(0, 700);
  brief.files = brief.files?.slice(0, 10).map((file) => file.slice(0, 180));
  return brief;
}

export function publicEvent(e: LinkEvent) {
  if (e.type === 'applied' && JSON.stringify(e.files).length > 80000)
    return { ...e, truncated: true, fileCount: e.files.length, files: e.files.slice(0, 60).map((file) => file.slice(0, 180)) };
  return e.type === 'task'
    ? { ...e, task: taskView(e.task) }
    : e.type === 'memory'
      ? { ...e, entry: { ...e.entry, files: e.entry.files.map((f) => f.path) } }
      : e;
}

export class LinkClient {
  readonly session = randomUUID();
  private closed = false;
  private constructor(
    readonly journal: LinkJournal,
    readonly name: string,
  ) {}
  static operator(journal: LinkJournal) {
    return new LinkClient(journal, 'user');
  }
  static join(journal: LinkJournal, preferred: string, harness: string, capabilities: string[] = [], autoName = false) {
    nameSchema.parse(preferred);
    if (preferred === 'user') throw new Error('user 为操作员保留');
    const label = summary.max(100).parse(harness);
    const skills = z.array(summary.max(100)).max(20).parse(capabilities);
    // Reserve each candidate in the journal itself. Concurrent launches can
    // pick the same suffix, so a preliminary peers() lookup isn't sufficient.
    for (let i = 1; ; i++) {
      const suffix = i === 1 ? '' : '-' + i;
      const name = preferred.slice(0, 48 - suffix.length) + suffix;
      const client = new LinkClient(journal, name);
      const occupied = new Error('成员名已占用 ' + name + '，请换名。托管已有任务请先用 link handoff 重新分配，再用 --as 指定新名称');
      try {
        journal.commit(name, (s) => {
          const old = s.peers.get(name);
          if (old && alive(old)) throw occupied;
          return {
            type: 'joined',
            peer: { name, harness: label, capabilities: skills, session: client.session, pid: process.pid },
          };
        });
        return client;
      } catch (error) {
        if (!autoName || error !== occupied) throw error;
      }
    }
  }
  close() {
    if (this.closed || this.name === 'user') return;
    this.closed = true;
    try {
      this.journal.commit(this.name, () => ({ type: 'left', session: this.session }));
    } catch {
      /* Trust may have been revoked. Peers also check process liveness. */
    }
  }
  state() {
    if (this.closed) throw new Error('Link 已关闭');
    const s = this.journal.read();
    this.assertSession(s);
    return s;
  }
  private assertSession(s: RoomState) {
    if (this.name !== 'user' && (this.closed || s.peers.get(this.name)?.session !== this.session)) throw new Error('Link 身份已过期');
  }
  change(build: (s: RoomState) => Change) {
    return this.journal.commit(this.name, (s) => {
      this.assertSession(s);
      return build(s);
    });
  }
  peers() {
    return [...this.state().peers.values()].filter(alive).map(({ name, harness, capabilities }) => ({ name, harness, capabilities }));
  }

  async timeline(opts: { after?: number; limit?: number; task?: string; wait?: number; inbox?: boolean }, signal?: AbortSignal) {
    const until = Date.now() + (opts.wait ?? 0) * 1000;
    let cursor = opts.after ?? 0;
    for (;;) {
      signal?.throwIfAborted();
      const s = this.state();
      if (cursor > s.events.length) throw new Error('游标超出时间线');
      const batch = [];
      let size = 0;
      while (cursor < s.events.length && batch.length < (opts.limit ?? 30)) {
        const e = s.events[cursor]!;
        if ((opts.task && !involvesTask(e, opts.task)) || (opts.inbox && !this.addressed(e))) {
          cursor++;
          continue;
        }
        const data = publicEvent(e);
        const length = JSON.stringify(data).length;
        if (batch.length && size + length > 48000) break;
        batch.push(data);
        size += length;
        cursor++;
      }
      if (batch.length || Date.now() >= until) return { cursor, events: batch, more: cursor < s.events.length };
      await sleep(Math.min(250, until - Date.now()), undefined, { signal });
    }
  }
  private addressed(e: LinkEvent) {
    if (e.from === this.name) return false;
    if (e.type === 'message') return e.to === '*' || e.to === this.name;
    if (e.type === 'task')
      return e.task.creator === this.name || e.task.owner === this.name || e.task.to === this.name || e.task.to === '*';
    return false;
  }
  delegate(input: z.infer<typeof delegateSchema>, base?: LinkTask['before'], fork?: { task: LinkTask; seq: number }) {
    const data = delegateSchema.strict().parse(input);
    return this.change((s) => {
      const dependsOn = [...new Set(data.dependsOn)];
      for (const dep of dependsOn) s.task(dep);
      if (data.reviewOf && data.challengeOf) throw new Error('只读评审和出题不能同时指定');
      const source = data.reviewOf ?? data.challengeOf;
      const review = source ? s.task(source) : undefined;
      if (
        review &&
        (!review.snapshot || review.snapshotError || review.managed || (dependsOn.includes(review.id) && review.state !== 'done'))
      )
        throw new Error('评审需要有效的代码快照，托管任务请等待收尾');
      return {
        type: 'task',
        action: fork ? 'fork' : 'delegate',
        task: {
          id: 't' + (s.tasks.size + 1),
          creator: this.name,
          to: data.to,
          goal: data.goal,
          acceptance: data.acceptance ?? review?.acceptance ?? '',
          dependsOn,
          state: 'queued',
          attempt: 0,
          before: review?.before ?? base,
          snapshot: review?.snapshot ?? fork?.task.snapshot ?? base,
          ...(review
            ? {
                ...(data.challengeOf ? { challengeOf: review.id, challengeStart: review.snapshot } : { reviewOf: review.id }),
                reviewGoal: review.goal,
                report: review.report,
                checks: review.checks,
                decisions: review.decisions,
              }
            : {}),
          ...(fork
            ? {
                forkOf: fork.seq,
                forkSource: fork.task.id,
                report: fork.task.report,
                decisions: fork.task.decisions,
                failedAttempts: fork.task.failedAttempts,
                todo: fork.task.todo,
                checks: fork.task.checks,
              }
            : {}),
        },
      };
    });
  }
  claim(id: string, expected?: LinkTask, sender?: Peer) {
    return this.change((s) => {
      const t = s.task(id);
      if (expected && t !== expected) throw new Error('待领任务已发生变化');
      if (sender && (t.creator !== sender.name || s.peers.get(sender.name)?.session !== sender.session || !alive(sender)))
        throw new Error('委托成员已离线或换号');
      if (t.state !== 'queued' || (t.to !== '*' && t.to !== this.name)) throw new Error('任务未分配给你或已被领取');
      if (s.blocked(t).length) throw new Error('上游任务未完成 ' + s.blocked(t).join(', '));
      return {
        type: 'task',
        action: 'claim',
        task: { ...t, owner: this.name, session: this.session, state: 'running', attempt: t.attempt + 1 },
      };
    });
  }
  owned(s: RoomState, id: string) {
    const t = s.task(id);
    if (t.state !== 'running' || t.session !== this.session) throw new Error('当前会话不持有这个任务');
    return t;
  }
  report(input: z.infer<typeof deliverySchema>) {
    const { id, status, ...packet } = deliverySchema.strict().parse(input);
    return this.change((s) => {
      const task = this.owned(s, id);
      if (status === 'done' && task.challengeStart && (task.snapshotError || task.challengeStart.commit === task.snapshot?.commit))
        throw new Error('出题完成前请先冻结新增测试');
      return { type: 'task', action: 'report', task: { ...task, ...packet, state: status } };
    });
  }
  handoff(input: z.infer<typeof handoffSchema>, expected?: LinkTask) {
    const { id, ...packet } = handoffSchema.strict().parse(input);
    return this.change((s) => {
      const task = s.task(id);
      if (expected && task !== expected) throw new Error('待交接任务已发生变化');
      if (this.name !== 'user') this.owned(s, id);
      if (this.name === 'user' && (task.state === 'running' || task.managed)) {
        const peer = s.peers.get(task.owner ?? '');
        if (peer && peer.session === task.session && alive(peer)) throw new Error('请先取消正在运行的任务或由持有人交接');
      }
      return {
        type: 'task',
        action: 'handoff',
        // The next peer receives the immutable snapshot, not the previous
        // checkout. Keep a failed snapshot's location for operator recovery.
        task: {
          ...task,
          ...packet,
          state: 'queued',
          owner: undefined,
          session: undefined,
          managed: undefined,
          workspace: task.snapshotError ? task.workspace : undefined,
        },
      };
    });
  }
  cancel(id: string) {
    return this.change((s) => {
      const t = s.task(id);
      if (this.name !== 'user' && this.name !== t.creator && this.session !== t.session) throw new Error('只有创建者或持有人可以取消');
      if (t.state !== 'queued' && t.state !== 'running') throw new Error('任务已结束');
      return { type: 'task', action: 'cancel', task: { ...t, state: 'cancelled' } };
    });
  }
}
