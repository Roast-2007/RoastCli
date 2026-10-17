import type { Supervisor } from './supervisor.js';
import {
  graphSummary,
  PLAN_KEY,
  planGraph,
  readGraph,
  refreshGraph,
  reviewRounds,
  scopesOverlap,
  TERMINAL,
  writer,
  type GraphTask,
  type TaskGraph,
  type TaskInput,
} from './graph.js';
import type { Report } from './types.js';
import { formatProgress } from './progress.js';

export type RunDecision = 'complete' | 'merge' | 'failed' | 'message' | 'timeout';
/** Volatile orchestration only. Every task state/attempt lives exclusively on the journaled board. */
export class GraphRunner {
  private enabled = false;
  private chain: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private events: string[] = [];
  private cursor = 0;
  private userQueued = false;
  constructor(private readonly host: Supervisor) {}
  graph(): TaskGraph | undefined {
    return readGraph(this.host.board.read(PLAN_KEY)?.value);
  }
  private save(graph: TaskGraph): void {
    const previous = this.graph();
    refreshGraph(graph);
    for (const task of graph.tasks) {
      const old = previous?.tasks.find((t) => t.id === task.id);
      if (old?.state !== task.state || old.note !== task.note)
        this.events.push(`${task.id}: ${old?.state ?? 'new'} → ${task.state}${task.note ? `：${task.note}` : ''}`);
    }
    this.host.board.write(PLAN_KEY, JSON.stringify(graph), { author: graph.owner });
    this.host.graphChanged();
    for (const listener of this.listeners) listener();
  }
  private change(graph: TaskGraph, task: GraphTask, state: GraphTask['state'], note: string): void {
    task.state = state;
    task.note = note;
    this.save(graph);
    if (state === 'failed') this.host.notifyQueen('alert', `${task.id} 最终失败`, note);
    if (state === 'awaiting_merge') this.host.notifyQueen('info', `${task.id} 等待合并`, note);
    if (graph.tasks.every((t) => TERMINAL.has(t.state))) this.host.notifyQueen('info', '任务图完成', graphSummary(graph));
  }
  stop(): void {
    this.enabled = false;
    this.userQueued = false;
  }
  userMessage(): void {
    this.userQueued = true;
    for (const listener of this.listeners) listener();
  }
  reload(interrupt = true): void {
    this.stop();
    this.events = [];
    this.cursor = 0;
    const graph = this.graph();
    if (!graph) return;
    let changed = false;
    for (const task of graph.tasks) {
      if (TERMINAL.has(task.state) || !interrupt) continue;
      const live = task.attempts.some((a) => this.host.isLive(a.agentId));
      if (!live) {
        task.state = 'interrupted';
        task.note = '会话恢复：没有活着的成员；用 plan_tasks update retry: true 继续';
        changed = true;
      }
    }
    if (changed) this.save(graph);
  }
  plan(caller: string, mode: 'replace' | 'update', inputs: TaskInput[]): string {
    this.host.requireQueen(caller);
    const previous = this.graph();
    if (mode === 'replace' && previous?.tasks.some((t) => t.attempts.some((a) => this.host.isLive(a.agentId))))
      throw new Error('有运行中的任务，请先取消再 replace');
    for (const input of inputs)
      if (input.retry && previous?.tasks.find((t) => t.id === input.id)?.attempts.some((a) => this.host.isLive(a.agentId)))
        throw new Error(`${input.id} 的成员仍在收尾，请稍后 retry`);
    const graph = planGraph(previous, mode, inputs, (input) => this.host.validateTask(input));
    // Resolve every task before side effects (including a mission that has become read-only).
    for (const task of graph.tasks) this.host.validateTask(task);
    if (mode === 'replace') {
      this.stop();
      this.events = [];
      this.cursor = 0;
    }
    for (const input of inputs)
      if (input.cancel)
        for (const attempt of previous?.tasks.find((t) => t.id === input.id)?.attempts ?? []) this.host.cancelSubtree(attempt.agentId);
    this.save(graph);
    this.schedule();
    return graphSummary(graph);
  }
  scope(agentId: string): string[] | undefined {
    const graph = this.graph();
    return graph?.tasks.find((t) => t.attempts.some((a) => a.agentId === agentId))?.scope;
  }
  verify(agentId: string): string[] | undefined {
    return this.graph()?.tasks.find((t) => t.attempts.some((a) => a.agentId === agentId))?.verify;
  }
  private schedule(): void {
    this.chain = this.chain
      .then(() => this.pump())
      .catch((err: unknown) => {
        this.host.notifyQueen('alert', '任务图调度出错', err instanceof Error ? err.message : String(err));
      });
  }
  async idle(): Promise<void> {
    await this.chain;
  }
  private handoff(graph: TaskGraph, task: GraphTask): string {
    return task.dependsOn
      .map((id) => {
        const upstream = graph.tasks.find((t) => t.id === id)!;
        const attempt = upstream.attempts.filter((a) => a.kind !== 'review').at(-1);
        const report = attempt && this.host.board.read(`/reports/${attempt.agentId}`);
        return `上游 ${id} 已完成，改动已合并进你的基线。\n${report?.value.slice(0, 1200) ?? upstream.note ?? ''}\n完整报告 refs: /reports/${attempt?.agentId ?? id}`;
      })
      .join('\n\n');
  }
  private async pump(): Promise<void> {
    if (!this.enabled || this.host.planMode()) return;
    let graph = this.graph();
    if (!graph) return;
    refreshGraph(graph);
    for (const candidate of graph.tasks) {
      if (candidate.state !== 'ready') continue;
      // Reload after every await: plan_tasks may cancel/update while IO is in flight.
      graph = this.graph()!;
      let task = graph.tasks.find((t) => t.id === candidate.id);
      if (!task || task.state !== 'ready' || !this.enabled) continue;
      const activeWriters = this.host.tree().filter((a) => writer(a.role) && this.host.isLive(a.id));
      if (writer(task.role) && activeWriters.length >= this.host.writerLimit) {
        task.note = `等待 writer 并发名额 n=${this.host.writerLimit}`;
        this.save(graph);
        continue;
      }
      const currentTask = task;
      const conflict = graph.tasks.find(
        (t) =>
          t.id !== currentTask.id &&
          writer(t.role) &&
          ['running', 'reviewing'].includes(t.state) &&
          scopesOverlap(currentTask.scope, t.scope),
      );
      if (writer(task.role) && conflict) {
        task.note = `scope 与 ${conflict.id} 重叠，顺延`;
        this.save(graph);
        continue;
      }
      const previous = task.attempts.filter((a) => a.kind !== 'review').at(-1);
      const preserve =
        previous &&
        this.host.canContinue(previous.agentId) &&
        (task.attempts.at(-1)?.kind === 'review' || (await this.host.changedFiles(previous.agentId)).length > 0);
      // IO above can overlap a Queen update or mission cancellation.
      graph = this.graph();
      task = graph?.tasks.find((t) => t.id === candidate.id);
      if (!graph || !task || task.state !== 'ready' || !this.enabled || this.host.planMode()) continue;
      // Manual spawns or a scope update may have happened during changedFiles IO.
      if (writer(task.role) && this.host.tree().filter((a) => writer(a.role) && this.host.isLive(a.id)).length >= this.host.writerLimit)
        continue;
      if (
        writer(task.role) &&
        graph.tasks.some(
          (t) => t.id !== task!.id && writer(t.role) && ['running', 'reviewing'].includes(t.state) && scopesOverlap(task!.scope, t.scope),
        )
      )
        continue;
      const continueFrom = preserve ? previous!.agentId : undefined;
      const result = this.host.spawn(graph.owner, {
        role: task.role,
        agent: task.agent,
        taskId: task.id,
        task: `${task.task}\n\n验收：${task.acceptance}\n${this.handoff(graph, task)}${task.note ? `\n上次状态：${task.note}` : ''}`,
        verify: task.verify,
        scope: task.scope,
        model: task.model,
        reasoningEffort: task.reasoning_effort,
        isolation: task.isolation,
        continueFrom,
      });
      if (!result.ok) {
        task.note = result.reason;
        this.save(graph);
        continue;
      }
      task.attempts.push({
        agentId: result.id,
        kind: continueFrom ? 'continue' : 'work',
        status: 'running',
        at: this.host.timestamp(),
        spawnTurn: this.host.currentTurn,
      });
      this.change(graph, task, 'running', `派发 ${result.id}（尝试 ${task.attempts.filter((a) => a.kind !== 'review').length}）`);
    }
  }
  async memberEnded(id: string): Promise<void> {
    // Serialize graph transitions and spawning. No dependency on the member's finished promise.
    const next = this.chain.then(() => this.finish(id));
    this.chain = next.catch((err: unknown) => {
      this.host.notifyQueen('alert', '任务图收尾出错', String(err));
    });
    await this.chain;
    this.schedule();
  }
  private async finish(id: string): Promise<void> {
    let graph = this.graph();
    const found = graph?.tasks.find((t) => t.attempts.at(-1)?.agentId === id);
    if (!graph || !found) return;
    const files = await this.host.changedFiles(id);
    graph = this.graph();
    const task = graph?.tasks.find((t) => t.id === found.id);
    if (!graph || !task || task.attempts.at(-1)?.agentId !== id) return;
    const attempt = task.attempts.at(-1)!;
    const report = this.host.info(id)?.report;
    attempt.status = report?.status ?? 'failed';
    this.save(graph);
    if (TERMINAL.has(task.state)) return;
    if (report?.status === 'cancelled') {
      this.change(graph, task, 'cancelled', report.summary);
      return;
    }
    if (attempt.kind === 'review') {
      this.finishReview(graph, task, report);
      return;
    }
    if (report?.status !== 'done') {
      // Count failure retries separately from review fixes; a Queen retry starts a new budget.
      const failures = task.attempts
        .slice(task.retryBase ?? 0)
        .filter((a) => a.kind !== 'review' && ['failed', 'partial', 'changes_requested'].includes(a.status)).length;
      if (failures <= task.retries && this.enabled) {
        this.change(graph, task, 'ready', `自动重试：${report?.summary ?? '没有报告'}`);
        this.host.notifyQueen('info', `${task.id} 自动续做`, task.note!);
      } else this.change(graph, task, 'failed', `重试次数用尽：${report?.summary ?? '没有报告'}`);
      return;
    }
    if (
      this.enabled &&
      writer(task.role) &&
      reviewRounds(task) &&
      (files.length || (!this.host.hasWorktree(id) && this.host.wasModified(id)))
    ) {
      this.startReview(graph, task, id);
      return;
    }
    this.change(
      graph,
      task,
      this.host.hasWorktree(id) && files.length ? 'awaiting_merge' : 'done',
      files.length ? `报告通过；merge_worktree ${id}` : '报告通过，无需合并',
    );
  }
  private startReview(graph: TaskGraph, task: GraphTask, writerId: string): void {
    const result = this.host.spawn(graph.owner, {
      role: 'critic',
      taskId: task.id,
      reviewFrom: writerId,
      verify: task.verify,
      task: `只读评审 ${writerId} 相对基线 ${this.host.diffTarget(writerId)?.base ?? '任务开始时的工作区'} 的改动。\n任务：${task.task}\n验收：${task.acceptance}\n运行 verify，问题按严重程度列出；通过 report done，否则 report changes_requested。`,
    });
    if (!result.ok) {
      this.change(
        graph,
        task,
        this.host.hasWorktree(writerId) ? 'awaiting_merge' : 'done',
        `评审未能派发：${result.reason}；有未解决的评审意见（尚未评审）`,
      );
      return;
    }
    task.attempts.push({
      agentId: result.id,
      kind: 'review',
      status: 'running',
      at: this.host.timestamp(),
      spawnTurn: this.host.currentTurn,
    });
    this.change(graph, task, 'reviewing', `评审 ${result.id}`);
  }
  private finishReview(graph: TaskGraph, task: GraphTask, report?: Report): void {
    const rounds = task.attempts.slice(task.retryBase ?? 0).filter((a) => a.kind === 'review').length;
    const author = task.attempts.filter((a) => a.kind !== 'review').at(-1)!;
    if (report?.status === 'changes_requested' && rounds < reviewRounds(task) && this.enabled) {
      this.change(graph, task, 'ready', `修正 critic 的问题清单：${report.summary}`);
    } else {
      const unresolved = report?.status !== 'done';
      const isolated = this.host.hasWorktree(author.agentId);
      this.change(
        graph,
        task,
        isolated ? 'awaiting_merge' : 'done',
        `${unresolved ? '有未解决的评审意见：' + (report?.summary ?? '评审失败') + '；' : '评审通过；'}${isolated ? `merge_worktree ${author.agentId}` : '共享工作区，无需合并'}`,
      );
    }
  }
  mergeAllowed(id: string): boolean {
    const task = this.graph()?.tasks.find((t) => t.attempts.some((a) => a.agentId === id));
    return !task || task.state === 'awaiting_merge' || ['failed', 'cancelled', 'interrupted'].includes(task.state);
  }
  merged(id: string, discard: boolean): void {
    const graph = this.graph(),
      task = graph?.tasks.find((t) => t.attempts.filter((a) => a.kind !== 'review').at(-1)?.agentId === id);
    if (!graph || !task) return;
    this.change(graph, task, discard ? 'failed' : 'done', discard ? `${id} 的改动被丢弃` : `${id} 已合并`);
    this.schedule();
  }
  summary(): string {
    const graph = this.graph();
    return graph ? `\n任务图：${graph.tasks.map((t) => `${t.id}=${t.state}`).join(' · ')}` : '';
  }
  async run(
    caller: string,
    ids: string[] | undefined,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<{ reason: RunDecision; text: string }> {
    this.host.requireQueen(caller);
    if (this.host.planMode()) throw new Error('plan 模式下只能提交计划');
    const initial = this.graph();
    if (!initial) throw new Error('请先用 plan_tasks 提交任务图');
    const focus = ids ?? initial.tasks.map((t) => t.id);
    for (const id of focus) if (!initial.tasks.some((t) => t.id === id)) throw new Error(`未知任务 ${id}`);
    this.enabled = true;
    this.schedule();
    const since = this.host.timestamp();
    let timedOut = false;
    const wake = () => {
      for (const listener of this.listeners) listener();
    };
    const cancelTimer = this.host.waitTimeout(since, timeoutMs, () => {
      timedOut = true;
      wake();
    });
    const offMessage = this.host.onMessage((_e, recipient) => {
      if (recipient === caller) wake();
    });
    const abort = () => {
      this.stop();
      wake();
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      for (;;) {
        if (signal.aborted) throw new DOMException('等待被中断', 'AbortError');
        const graph = this.graph()!;
        const tasks = graph.tasks.filter((t) => focus.includes(t.id));
        const inbox = this.host.mailbox(caller)?.drainPeek() ?? [];
        const merge = graph.tasks.some(
          (t) =>
            t.state === 'awaiting_merge' &&
            (graph.tasks.some((d) => ['pending', 'ready'].includes(d.state) && d.dependsOn.includes(t.id)) ||
              !graph.tasks.some((a) => ['running', 'reviewing'].includes(a.state))),
        );
        const reason: RunDecision | undefined = tasks.some((t) => t.state === 'failed')
          ? 'failed'
          : tasks.every((t) => TERMINAL.has(t.state))
            ? 'complete'
            : merge
              ? 'merge'
              : this.userQueued || inbox.some((e) => ['question', 'answer', 'alert', 'steer'].includes(e.kind))
                ? 'message'
                : timedOut
                  ? 'timeout'
                  : undefined;
        if (reason) {
          if (reason === 'message') this.userQueued = false;
          // Only consume reports after the abort check and once a result will be returned.
          const members = new Set(graph.tasks.flatMap((t) => t.attempts.map((a) => a.agentId)));
          this.host.mailbox(caller)?.remove((e) => e.kind === 'report' && members.has(e.from));
          const events = this.events.slice(this.cursor);
          this.cursor = this.events.length;
          const suggestions = graph.tasks
            .filter((t) => t.state === 'awaiting_merge')
            .map(
              (t) =>
                `merge_worktree ${t.attempts.filter((a) => a.kind !== 'review').at(-1)!.agentId} 以解锁 ${
                  graph.tasks
                    .filter((d) => d.dependsOn.includes(t.id))
                    .map((d) => d.id)
                    .join(', ') || '任务结束'
                }`,
            );
          const progress = graph.tasks.flatMap((t) =>
            t.attempts
              .filter((a) => this.host.isLive(a.agentId))
              .map((a) => formatProgress(this.host.info(a.agentId)!, (at) => this.host.activityAge(at))),
          );
          return {
            reason,
            text: `${reason}\n${graph.tasks.map((t) => `${t.id} ${t.state}${t.note ? `：${t.note}` : ''}`).join('\n')}\n事件：\n${events.join('\n') || '无'}\n${progress.join('\n')}\n建议：${suggestions.join('；') || (reason === 'failed' ? '检查报告，用 plan_tasks update retry: true 重试' : reason === 'complete' ? '在 Queen 工作区验证并总结' : '处理消息或再次 run_tasks 等待')}`,
          };
        }
        await new Promise<void>((resolve) => {
          const done = () => {
            this.listeners.delete(done);
            resolve();
          };
          this.listeners.add(done);
        });
      }
    } finally {
      cancelTimer();
      offMessage();
      signal.removeEventListener('abort', abort);
    }
  }
}
