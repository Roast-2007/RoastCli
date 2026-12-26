/**
 * Supervisor：蜂群的运行时中枢。
 * - agent 树：root（主会话 Queen）+ 派生的子 agent（各自独立的 AgentRuntime / 日志 / services / mailbox）
 * - 消息总线与黑板；报告（report）投递到父 agent 的 mailbox 并写入黑板 /reports/<id>
 * - wait：父 agent 等待后代（不耗 token）；收到提问等唤醒类消息时提前返回
 * - 结构上无死锁：只有"父等后代"这一种阻塞关系
 */
import path from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import type { AgentRuntime } from '../agent/runtime.js';
import type { BoundaryHooks } from '../agent/boundary.js';
import type { UiEvent } from '../agent/ui-events.js';
import type { ModelRef, ReasoningEffort } from '../core/config.js';
import { RunLogWriter } from '../session/log-writer.js';
import type { ToolServices } from '../tools/tool.js';
import { Blackboard } from './board.js';
import { MessageBus } from './bus.js';
import { Mailbox, renderInbox } from './mailbox.js';
import { ROLE_INFO, roleCard } from './roles.js';
import type { Address, AgentInfo, AgentRole, Envelope, Report } from './types.js';
import { formatMerge, reportWorktreeNote, wantsWorktree, worktreeNote, type IsolationMode, type WorktreeProvider } from './isolation.js';
import type { Worktree } from './worktree.js';
import { ProgressWatchdog } from './watchdog.js';
import type { SessionEvent } from '../session/events.js';
import type { DiffTarget } from './diff.js';
import type { HiveJournal } from './hive-journal.js';
import { ActiveClock } from './active-clock.js';
import { autoReportSummary } from './auto-report.js';
import { TODOS_KEY, type TodoItem } from '../tools/interact/index.js';
import type { AgentProfile } from './profiles.js';
import { GraphRunner } from './graph-runner.js';
import { VerifyGate } from './verify.js';
import type { TaskInput } from './graph.js';

export interface CreateRuntimeInput {
  id: string;
  role: AgentRole;
  log: RunLogWriter;
  services: ToolServices;
  boundary: BoundaryHooks;
  modelRef: ModelRef;
  /** 该 agent 的工作目录（worktree 隔离时为 worktree 内的对应目录） */
  cwd: string;
  worktree?: Worktree;
}

export interface SupervisorDeps {
  profiles?: Map<string, AgentProfile>;
  /** 主日志路径（子 agent 日志写在同目录 agents/<id>.jsonl） */
  mainLogPath: string;
  runId: string;
  cwd: string;
  createRuntime(input: CreateRuntimeInput): AgentRuntime;
  createServices(agentId: string): ToolServices;
  modelFor(role: AgentRole, override?: string, effort?: ReasoningEffort | null): ModelRef;
  roleModels?: Partial<Record<AgentRole, string>>;
  roleEffort?(role: AgentRole): ReasoningEffort | null | undefined;
  maxAgents?: number;
  maxDepth?: number;
  maxSteps?: number;
  onAgentEvent?(agentId: string, ev: UiEvent): void;
  onSessionEvent?(ref: ModelRef, event: SessionEvent): void;
  onChange?(): void;
  /** 子 agent 运行结束（释放租约等） */
  onAgentEnd?(agentId: string): void;
  /** 提问方等待回答的上限（毫秒），超时后不再等待 */
  questionWaitMs?: number;
  /** 单个子 agent 的运行时长上限（毫秒），超时取消其子树 */
  maxAgentMs?: number;
  /** git worktree 隔离（未提供时所有 agent 共享工作区） */
  worktrees?: WorktreeProvider;
  now?: () => number;
  journal?: HiveJournal;
  planMode?(): boolean;
  mutates?(name: string, args: unknown): boolean;
}

export interface SpawnOptions {
  role?: AgentRole;
  agent?: string;
  task: string;
  taskId?: string;
  refs?: string[];
  isolation?: IsolationMode;
  model?: string;
  reasoningEffort?: ReasoningEffort | null;
  verify?: string[];
  scope?: string[];
  continueFrom?: string;
  /** Internal: a critic borrows the writer's coordinates, never its ownership. */
  reviewFrom?: string;
}

interface Rec {
  info: AgentInfo;
  mailbox: Mailbox;
  controller: AbortController;
  reported: Promise<Report>;
  resolveReport(r: Report): void;
  cwd: string;
  isolation: IsolationMode;
  worktree?: Worktree;
  merged?: boolean;
  /** 运行（含收尾）结束 */
  finished?: Promise<void>;
  runtime?: AgentRuntime;
  services?: ToolServices;
  verify: string[];
  gate: VerifyGate;
  continuation?: Rec;
  borrowed?: boolean;
  transferred?: boolean;
  scope?: string[];
}

export type SpawnResult = { ok: true; id: string } | { ok: false; reason: string };
export interface WaitResult {
  reason: 'done' | 'message' | 'timeout' | 'aborted';
  reports: Report[];
  pending: string[];
  progress?: AgentInfo[];
}

const LIVE: ReadonlySet<AgentInfo['state']> = new Set(['queued', 'running', 'waiting', 'paused']);
/** 合并前等待已 report 的下级完成收尾的上限 */
const FINISH_GRACE_MS = 5_000;

/** 等待 p 结束，最多 ms 毫秒（定时器会被清理，不拖住进程退出） */
async function settleWithin(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([p, new Promise((r) => (timer = setTimeout(r, ms)))]);
  } finally {
    clearTimeout(timer);
  }
}
export class Supervisor {
  readonly bus: MessageBus;
  readonly board: Blackboard;
  readonly tasks: GraphRunner;
  writerLimit = 3;
  private readonly recs = new Map<string, Rec>();
  private readonly now: () => number;
  private readonly activeClock: ActiveClock;
  private seq = 0;
  private msgSeq = 0;
  private readOnlyMission = false;
  currentTurn = 0;
  private readonly retired: Rec[] = [];

  observeMission(event: SessionEvent): void {
    if (event.agentId && event.agentId !== 'main') return;
    if (event.type === 'turn/start') {
      this.readOnlyMission = false;
      this.currentTurn = event.turn;
    }
    if (event.type === 'hive/mission') {
      this.readOnlyMission = event.readOnly === true;
      this.writerLimit = event.n;
    }
    if (event.type === 'turn/end') {
      this.readOnlyMission = false;
      this.tasks.stop();
    }
  }
  /** Copy only the immutable review coordinates; callers cannot mutate a worktree record. */
  diffTarget(id: string): DiffTarget | undefined {
    const rec = this.recs.get(id);
    return rec ? { cwd: rec.worktree?.cwd ?? rec.cwd, ...(rec.worktree ? { base: rec.worktree.base } : {}) } : undefined;
  }
  childDiffTarget(parentId: string, id: string): DiffTarget | undefined {
    return this.recs.get(id)?.info.parentId === parentId ? this.diffTarget(id) : undefined;
  }
  /** 各 agent 已发出、尚未得到回答的提问（id 集合）：提问方无事可做时等待回答，而不是结束 */
  private readonly openQuestions = new Map<string, Set<string>>();
  private readonly runs = new Set<Promise<void>>();
  private readonly messageListeners = new Set<(e: Envelope, recipient: string) => void>();

  /** 订阅所有投递的消息（含报告、黑板通知等系统消息），供时间线展示 */
  onMessage(listener: (e: Envelope, recipient: string) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }
  /** 无进展看门狗：连续多少个 step 没有实质产出就提醒父 agent */
  private watchdogSteps = 12;

  setWatchdog(opts: { steps: number }): void {
    this.watchdogSteps = opts.steps;
  }

  constructor(private readonly deps: SupervisorDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.activeClock = new ActiveClock(this.now);
    this.bus = new MessageBus(
      { resolve: (from, to) => this.resolve(from, to), deliver: (id, e) => this.deliver(id, e, false) },
      { now: this.now },
    );
    this.board = new Blackboard(
      (watcher, meta) =>
        this.deliver(
          watcher,
          this.systemEnvelope(
            'board',
            watcher,
            'info',
            `黑板更新 ${meta.key} v${meta.version}`,
            `${meta.author} 更新了 ${meta.key}（${meta.chars} 字），需要时 board_read 读取`,
          ),
        ),
      this.now,
    );
    this.board.onWrite((entry) => {
      this.deps.journal?.append({ v: 1, type: 'board', turn: this.currentTurn, entry });
    });
    this.tasks = new GraphRunner(this);
    this.bus.onSend((e, recipients) => {
      this.deps.journal?.message(this.currentTurn, e, recipients);
      if (e.kind === 'question') this.openQuestions.set(e.from, new Set([...(this.openQuestions.get(e.from) ?? []), e.id]));
    });
  }

  setUserInteraction(waiting: boolean): void {
    this.activeClock.setPaused(waiting);
  }
  activeElapsed(since: number): number {
    return this.activeClock.elapsed(since);
  }
  activityAge(at: number): number {
    return Math.max(0, this.now() - at);
  }

  /** 所有子 agent 运行结束 */
  async whenIdle(): Promise<void> {
    do {
      await this.tasks.idle();
      if (this.runs.size > 0) await Promise.allSettled([...this.runs]);
    } while (this.runs.size > 0);
  }

  registerRoot(id: string, model: string): void {
    const dir = path.join(path.dirname(this.deps.mainLogPath), 'agents');
    if (existsSync(dir))
      for (const name of readdirSync(dir)) {
        const match = /^[qlwscj](\d+)\.jsonl$/.exec(name);
        if (match) this.seq = Math.max(this.seq, Number(match[1]));
      }
    this.recs.set(
      id,
      this.makeRec(
        { id, parentId: null, role: 'queen', depth: 0, state: 'running', brief: '主会话', model, startedAt: this.now(), children: [] },
        this.deps.cwd,
      ),
    );
  }
  /** 恢复成员不加入 recs，只保留 id 水位与系统消息水位。 */
  reserveHistory(runDirs: readonly string[], ids: readonly string[], messages: readonly Envelope[]): void {
    for (const dir of runDirs) {
      try {
        ids = [...ids, ...readdirSync(path.join(dir, 'agents')).map((name) => name.replace(/\.jsonl$/, ''))];
      } catch {
        /* 旧 run 可没有子日志。 */
      }
    }
    for (const id of ids) {
      const match = /^[qlwscj](\d+)$/.exec(id);
      if (match) this.seq = Math.max(this.seq, Number(match[1]));
    }
    for (const message of messages) {
      const match = /-(\d+)$/.exec(message.id);
      if (match) this.msgSeq = Math.max(this.msgSeq, Number(match[1]));
    }
  }
  removeEndedFrom(turn: number): string[] {
    const removed: string[] = [];
    for (const [id, rec] of this.recs)
      if (rec.info.parentId && !LIVE.has(rec.info.state) && rec.info.spawnTurn !== undefined && rec.info.spawnTurn >= turn) {
        this.recs.delete(id);
        this.openQuestions.delete(id);
        this.retired.push(rec);
        removed.push(id);
      }
    for (const rec of this.recs.values()) {
      rec.info = { ...rec.info, children: rec.info.children.filter((id) => !removed.includes(id)) };
      rec.mailbox.remove((message) => removed.includes(message.from));
    }
    this.deps.onChange?.();
    return removed;
  }

  setRootModel(model: string): void {
    for (const rec of this.recs.values()) if (rec.info.parentId === null) rec.info = { ...rec.info, model };
    this.deps.onChange?.();
  }

  private makeRec(info: AgentInfo, cwd: string, isolation: IsolationMode = 'shared'): Rec {
    let resolveReport!: (r: Report) => void;
    const reported = new Promise<Report>((r) => (resolveReport = r));
    return {
      info,
      mailbox: new Mailbox(),
      controller: new AbortController(),
      reported,
      resolveReport,
      cwd,
      isolation,
      verify: [],
      gate: new VerifyGate(this.deps.mutates, () => this.tasks.verify(info.id) ?? this.recs.get(info.id)?.verify ?? []),
    };
  }

  timestamp(): number {
    return this.now();
  }
  graphChanged(): void {
    this.deps.onChange?.();
  }
  planMode(): boolean {
    return this.deps.planMode?.() === true;
  }
  waitTimeout(since: number, limit: number, done: () => void): () => void {
    return this.activeClock.timeout(since, limit, done);
  }
  requireQueen(caller: string): void {
    if (this.info(caller)?.role !== 'queen') throw new Error('只有 Queen 可以使用任务图；lead 请继续用 spawn_agent / await_agents');
  }
  isLive(id: string): boolean {
    const info = this.info(id);
    return !!info && LIVE.has(info.state);
  }
  hasWorktree(id: string): boolean {
    const rec = this.recs.get(id);
    return !!rec?.worktree && !rec.borrowed;
  }
  canContinue(id: string): boolean {
    const rec = this.recs.get(id);
    return !!rec?.info.report && !this.isLive(id) && !rec.merged && !rec.transferred && !rec.borrowed;
  }
  wasModified(id: string): boolean {
    return this.recs.get(id)?.gate.modified === true;
  }
  async changedFiles(id: string): Promise<string[]> {
    const rec = this.recs.get(id);
    return rec?.worktree ? ((await this.deps.worktrees?.changedFiles(rec.worktree).catch(() => ['（无法读取改动列表）'])) ?? []) : [];
  }
  scopeFor(id: string): string[] | undefined {
    const rec = this.recs.get(id);
    if (rec?.scope || this.tasks.scope(id)) return this.tasks.scope(id) ?? rec?.scope;
    return rec?.info.parentId ? this.scopeFor(rec.info.parentId) : undefined;
  }
  missingVerification(id: string): string[] {
    const rec = this.recs.get(id);
    return rec?.gate.missing(this.tasks.verify(id) ?? rec.verify) ?? [];
  }
  notifyQueen(kind: 'info' | 'alert', subject: string, body: string): void {
    this.deliver('main', this.systemEnvelope('graph', 'main', kind, subject, body));
  }
  private route(opts: Pick<SpawnOptions, 'role' | 'agent' | 'model' | 'reasoningEffort'>): {
    role: Exclude<AgentRole, 'queen'>;
    profile?: AgentProfile;
    modelRef: ModelRef;
  } {
    const profile = opts.agent ? this.deps.profiles?.get(opts.agent) : undefined;
    if (opts.agent && !profile)
      throw new Error(`未知 profile ${opts.agent}（可用：${[...(this.deps.profiles?.keys() ?? [])].join(', ') || '无'}）`);
    if (profile && opts.role && opts.role !== profile.role) throw new Error(`profile ${profile.name} 的 role 为 ${profile.role}`);
    const role = profile?.role ?? opts.role;
    if (!role) throw new Error('请指定 role 或 agent');
    if (role === 'queen') throw new Error('不能派生 queen');
    if (this.readOnlyMission && (role === 'worker' || role === 'lead')) throw new Error('本任务为只读调研');
    const userRoute = profile?.model ?? this.deps.roleModels?.[role];
    if (userRoute && opts.model && opts.model !== userRoute) throw new Error(`${profile?.name ?? role} 已由用户指定为 ${userRoute}`);
    if (profile?.reasoningEffort !== undefined && opts.reasoningEffort !== undefined && opts.reasoningEffort !== profile.reasoningEffort)
      throw new Error(`${profile.name} 已由用户指定 reasoning effort 为 ${profile.reasoningEffort}`);
    // A profile can pin its own effort. Otherwise "inherit" takes the main
    // effort, and a user-set role effort (including null = auto) wins.
    const keepEffort = userRoute === 'inherit' || (!profile?.model && this.deps.roleEffort?.(role) !== undefined);
    const modelRef = {
      ...this.deps.modelFor(
        role,
        profile?.model ?? (userRoute ? undefined : (opts.model ?? this.roleModels.get(role))),
        profile?.reasoningEffort ?? (keepEffort ? undefined : opts.reasoningEffort),
      ),
    };
    return { role, profile, modelRef };
  }
  validateTask(input: TaskInput): Exclude<AgentRole, 'queen'> {
    return this.route({ ...input, reasoningEffort: input.reasoning_effort }).role;
  }

  info(id: string): AgentInfo | undefined {
    return this.recs.get(id)?.info;
  }

  tree(): AgentInfo[] {
    return [...this.recs.values()].map((r) => r.info);
  }

  mailbox(id: string): Mailbox | undefined {
    return this.recs.get(id)?.mailbox;
  }

  activeChildren(id: string): string[] {
    return (this.recs.get(id)?.info.children ?? []).filter((c) => {
      const info = this.recs.get(c)?.info;
      return info !== undefined && LIVE.has(info.state) && !info.report;
    });
  }

  private resolve(from: string, to: Address): string[] | null {
    const me = this.recs.get(from)?.info;
    if (!me) return [];
    if (to === 'broadcast') return me.parentId === null ? this.tree().map((a) => a.id) : null;
    if ('agent' in to) return this.recs.has(to.agent) ? [to.agent] : [];
    if ('role' in to)
      return this.tree()
        .filter((a) => a.role === to.role)
        .map((a) => a.id);
    if ('topic' in to)
      return this.tree()
        .filter((a) => a.taskId === to.topic && LIVE.has(a.state))
        .map((a) => a.id);
    if (to.rel === 'parent') return me.parentId ? [me.parentId] : [];
    if (to.rel === 'children') return me.children;
    const parent = me.parentId ? this.recs.get(me.parentId)?.info : undefined;
    return parent ? parent.children : [];
  }

  private deliver(id: string, e: Envelope, journal = true): void {
    if (journal) this.deps.journal?.message(this.currentTurn, e, [id]);
    if (e.kind === 'answer') {
      const open = this.openQuestions.get(id);
      if (open) {
        if (e.replyTo && open.has(e.replyTo)) open.delete(e.replyTo);
        else open.clear();
      }
    }
    this.recs.get(id)?.mailbox.enqueue(e);
    for (const l of this.messageListeners) l(e, id);
    this.deps.onChange?.();
  }

  private systemEnvelope(from: string, to: string, kind: Envelope['kind'], subject: string, body: string, refs: string[] = []): Envelope {
    return { id: `m-${from}-${++this.msgSeq}`, from, to: { agent: to }, kind, subject, body, refs, hop: 0, at: this.now() };
  }

  spawn(parentId: string, opts: SpawnOptions): SpawnResult {
    let routed: ReturnType<Supervisor['route']>;
    try {
      routed = this.route(opts);
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
    const { role, profile, modelRef } = routed;
    const parent = this.recs.get(parentId);
    if (!parent) return { ok: false, reason: `未知的上级 ${parentId}` };
    const maxAgents = this.deps.maxAgents ?? 20;
    const maxDepth = this.deps.maxDepth ?? 3;
    if (this.recs.size - 1 >= maxAgents) return { ok: false, reason: `已达 agent 数量上限 ${maxAgents}` };
    if (parent.info.depth + 1 > maxDepth) return { ok: false, reason: `已达最大层级 ${maxDepth}` };
    if (parent.controller.signal.aborted) return { ok: false, reason: '上级已取消，不能派生新 agent' };
    const previous = opts.continueFrom ? this.recs.get(opts.continueFrom) : undefined;
    if (opts.continueFrom) {
      if (!previous || previous.info.parentId !== parentId) return { ok: false, reason: `${opts.continueFrom} 不是你的直接下级` };
      if (this.isLive(opts.continueFrom) || !previous.info.report)
        return { ok: false, reason: `${opts.continueFrom} 仍在运行或尚未 report` };
      if (previous.merged || previous.transferred || previous.borrowed)
        return { ok: false, reason: `${opts.continueFrom} 的 worktree 已经合并、丢弃或交接` };
      if (previous.worktree && !['worker', 'lead'].includes(role)) return { ok: false, reason: '只有 writer 可以接管 writer worktree' };
      if ([...this.recs.values()].some((r) => r.borrowed && r.worktree?.root === previous.worktree?.root && this.isLive(r.info.id)))
        return { ok: false, reason: 'worktree 仍在评审中，请等 critic 结束' };
    }
    const id = `${ROLE_INFO[role].prefix}${++this.seq}`;
    const rec = this.makeRec(
      {
        id,
        parentId,
        role,
        ...(profile ? { profile: profile.name } : {}),
        depth: parent.info.depth + 1,
        state: 'running',
        brief: opts.task,
        ...(opts.taskId ? { taskId: opts.taskId } : {}),
        model: `${modelRef.provider}:${modelRef.model}`,
        ...(modelRef.reasoningEffort !== undefined ? { reasoningEffort: modelRef.reasoningEffort } : {}),
        startedAt: this.now(),
        steps: 0,
        maxSteps: this.deps.maxSteps ?? 150,
        children: [],
        spawnTurn: parent.info.parentId ? parent.info.spawnTurn : this.currentTurn,
      },
      parent.cwd,
      opts.isolation ?? 'auto',
    );
    rec.verify = opts.verify ?? previous?.verify ?? [];
    rec.scope = opts.scope ?? previous?.scope;
    if (previous) {
      rec.continuation = previous;
      rec.cwd = previous.cwd;
      previous.transferred = true;
    }
    if (opts.reviewFrom) {
      const author = this.recs.get(opts.reviewFrom)!;
      rec.cwd = author.cwd;
      rec.worktree = author.worktree;
      rec.borrowed = true;
      if (author.worktree) rec.info = { ...rec.info, worktree: author.worktree.root };
    }
    parent.controller.signal.addEventListener('abort', () => rec.controller.abort(), { once: true });
    this.recs.set(id, rec);
    parent.info = { ...parent.info, children: [...parent.info.children, id] };
    const run = this.run(
      rec,
      modelRef,
      roleCard({
        id,
        role,
        profile,
        parentId,
        task: opts.task,
        taskId: opts.taskId,
        refs: opts.refs ?? [],
        maxSteps: this.deps.maxSteps,
      }) +
        this.notesCard() +
        (rec.verify.length
          ? `\n\n必须执行的 verify（最后一次修改文件之后成功执行，才能 report done）：\n${rec.verify.map((c) => `- ${c}`).join('\n')}`
          : '') +
        (rec.scope
          ? `\n\nScope（相对 Queen cwd）：${rec.scope.join(', ')}。范围外修改请向 parent 提问申请放宽。bash 仍遵循普通权限。`
          : ''),
    );
    rec.finished = run;
    this.runs.add(run);
    void run.finally(() => this.runs.delete(run));
    this.deps.onChange?.();
    return { ok: true, id };
  }

  private notesCard(): string {
    const notes = this.board.recent('/colony/notes', 10);
    return notes.length
      ? `\n\nColony notes\n${notes
          .map((n) => `${n.key}: ${n.value.replace(/\s+/g, ' ')}`.slice(0, 239))
          .join('\n')
          .slice(0, 2400)}`
      : '';
  }

  private roleModels = new Map<AgentRole, string>();
  configureModels(caller: string, models: Partial<Record<AgentRole, string>>): string {
    if (this.recs.get(caller)?.info.parentId !== null) throw new Error('只有 Queen 可以设置蜂群角色模型');
    for (const [role, model] of Object.entries(models)) {
      if (role === 'queen') throw new Error('Queen 模型请用 /model 或 --role-model queen=provider:model 设置');
      const userRoute = this.deps.roleModels?.[role as AgentRole];
      if (userRoute && userRoute !== model) throw new Error(`${role} 已由用户指定为 ${userRoute}`);
      this.deps.modelFor(role as AgentRole, model === 'inherit' ? undefined : model);
    }
    for (const [role, model] of Object.entries(models)) {
      if (model === 'inherit') this.roleModels.delete(role as AgentRole);
      else this.roleModels.set(role as AgentRole, model);
    }
    return Object.entries(models)
      .map(([role, model]) => `${role}=${model}`)
      .join(', ');
  }

  /** 按隔离策略准备工作区；返回追加到角色卡的说明 */
  private async isolate(rec: Rec): Promise<string> {
    if (rec.borrowed) return `\n评审目录：${rec.cwd}。共享 writer 的 worktree，只读；不要创建新 worktree。`;
    if (rec.continuation) {
      const previous = rec.continuation,
        wt = previous.worktree;
      const files = wt ? await this.deps.worktrees?.changedFiles(wt) : [];
      if (wt) {
        rec.worktree = this.deps.worktrees?.transfer
          ? await this.deps.worktrees.transfer(wt, rec.info.id)
          : { ...wt, agentId: rec.info.id };
        previous.worktree = undefined;
        const { worktree: _old, ...oldInfo } = previous.info;
        previous.info = oldInfo;
        rec.info = { ...rec.info, worktree: rec.worktree!.root };
      }
      const todos = previous.services?.get<TodoItem[]>(TODOS_KEY)?.filter((t) => t.status !== 'completed') ?? [];
      return `\n在已有改动上继续，不要从头开始。\n前一个成员 ${previous.info.id} 的报告：\n${previous.info.report?.summary ?? ''}\n未完成待办：${todos.map((t) => t.content).join('；') || '见报告'}\n改动文件：${files?.slice(0, 30).join(', ') || '无独立 worktree 改动'}${rec.worktree ? worktreeNote(rec.worktree) : ''}`;
    }
    if (!this.deps.worktrees || !wantsWorktree(rec.isolation, rec.info.role)) return '';
    try {
      const worktrees = this.deps.worktrees;
      const wt = await this.serialize(rec.info.parentId ?? rec.info.id, () => worktrees.create(rec.info.id, rec.cwd));
      if (!wt) return '';
      rec.worktree = wt;
      rec.cwd = wt.cwd;
      rec.info = { ...rec.info, worktree: wt.root };
      return worktreeNote(wt);
    } catch (err) {
      return `\n（未能创建独立 worktree：${err instanceof Error ? err.message : String(err)}。你与上级共享工作区，修改文件前注意与同级协调）`;
    }
  }

  private async start(rec: Rec, modelRef: ModelRef): Promise<{ log: RunLogWriter; runtime: AgentRuntime; note: string }> {
    const id = rec.info.id;
    const note = await this.isolate(rec);
    const log = await RunLogWriter.create(
      '',
      { cwd: rec.cwd, provider: modelRef.provider, model: modelRef.model },
      {
        runDir: path.dirname(this.deps.mainLogPath),
        runId: this.deps.runId,
        fileName: path.join('agents', `${id}.jsonl`),
        agentId: id,
      },
    );
    try {
      rec.services = this.deps.createServices(id);
      const runtime = this.deps.createRuntime({
        id,
        role: rec.info.role,
        log,
        services: rec.services,
        boundary: this.hooksFor(id),
        modelRef,
        cwd: rec.cwd,
        ...(rec.worktree ? { worktree: rec.worktree } : {}),
      });
      return { log, runtime, note };
    } catch (err) {
      await log.close().catch(() => {});
      throw err;
    }
  }

  private async run(rec: Rec, modelRef: ModelRef, prompt: string): Promise<void> {
    const id = rec.info.id;
    let log: RunLogWriter | undefined;
    let cancelTimer: (() => void) | undefined;
    let lastText = '';
    let errorMessage: string | undefined;
    let lastReason = 'completed';
    let offWatchdog: (() => void) | undefined;
    const limit = this.deps.maxAgentMs ?? 60 * 60_000;
    try {
      const started = await this.start(rec, modelRef);
      log = started.log;
      const { runtime, note } = started;
      rec.runtime = runtime;
      const watchdog = new ProgressWatchdog(() => this.watchdogSteps);
      offWatchdog = runtime.committer?.onCommit((event) => {
        rec.gate.observe(event);
        rec.info = { ...rec.info, lastActivityAt: this.now() };
        if (event.type === 'step/start') rec.info = { ...rec.info, steps: event.step };
        if (event.type === 'tool/call') rec.info = { ...rec.info, lastTool: event.name };
        if (event.type === 'assistant/message') {
          const text = event.message.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
          if (text.trim()) lastText = text;
        }
        if (event.type === 'turn/end' && event.error) errorMessage = event.error;
        this.deps.onSessionEvent?.(modelRef, event);
        const alert = watchdog.observe(event);
        if (!alert || !rec.info.parentId || rec.controller.signal.aborted || rec.info.report) return;
        this.deliver(
          rec.info.parentId,
          this.systemEnvelope(
            id,
            rec.info.parentId,
            'alert',
            `${id} 需要检查进展`,
            `${id} 已连续 ${alert.steps} 个已完成步骤没有新增工具结果或产出。${alert.denied ? '其中有操作被拒绝，请先检查权限拒绝原因。' : '请检查是否重复相同操作或遇到工具错误。'}可用 agents_status 查看状态，再 send_message 给它 steer，或让它 report 当前结论。`,
          ),
        );
      });
      runtime.setPaused(rec.info.state === 'paused');
      cancelTimer = this.activeClock.timeout(rec.info.startedAt, limit, () =>
        this.cancelSubtree(id, `运行超过 ${Math.round(limit / 60_000)} 分钟`),
      );
      let streaming = '';
      for await (const ev of runtime.run(prompt + note, rec.controller.signal)) {
        this.deps.onAgentEvent?.(id, ev);
        if (ev.type === 'text-delta') streaming += ev.text;
        else if (ev.type === 'stream-reset') streaming = '';
        else if (ev.type === 'stream-commit') {
          if (streaming.trim()) lastText = streaming;
          streaming = '';
        } else if (ev.type === 'turn-end') lastReason = ev.reason;
      }
    } catch (err) {
      lastReason = 'error';
      errorMessage = err instanceof Error ? err.message : String(err);
    } finally {
      offWatchdog?.();
      cancelTimer?.();
      await log?.close().catch((err: unknown) => {
        lastReason = 'error';
        errorMessage = err instanceof Error ? err.message : String(err);
      });
      const cancelled = rec.controller.signal.aborted || lastReason === 'aborted';
      if (!rec.info.report) {
        let status: Report['status'] = cancelled
          ? 'cancelled'
          : lastReason === 'max-steps'
            ? 'partial'
            : lastReason === 'error'
              ? 'failed'
              : 'done';
        const files = rec.worktree
          ? await this.deps.worktrees?.changedFiles(rec.worktree).catch(() => ['（无法读取改动列表）'])
          : undefined;
        let summary = autoReportSummary({
          reason: cancelled ? 'aborted' : lastReason,
          maxSteps: this.deps.maxSteps ?? 150,
          error: errorMessage,
          text: lastText,
          todos: rec.services?.get<TodoItem[]>(TODOS_KEY) ?? [],
          files,
          worktree: !!rec.worktree,
        });
        const missing = this.missingVerification(id);
        if (status === 'done' && missing.length) {
          status = 'partial';
          summary += `\n未完成验证：${missing.join('；')}`;
        }
        this.report(id, { agentId: id, status, summary, refs: [] });
      }
      const state: AgentInfo['state'] =
        cancelled || rec.info.report?.status === 'cancelled'
          ? 'cancelled'
          : rec.info.report?.status === 'failed' || lastReason === 'error'
            ? 'failed'
            : 'done';
      const { waitingFor: _waiting, ...info } = rec.info;
      rec.info = { ...info, state, endedAt: this.now() };
      this.deps.onAgentEnd?.(id);
      this.deps.onChange?.();
      await this.tasks.memberEnded(id);
    }
  }

  /** 记录报告（首个有效），投递给父 agent，写黑板 /reports/<id> */
  report(id: string, report: Report): boolean {
    const rec = this.recs.get(id);
    const parentId = rec?.info.parentId;
    if (!rec || rec.info.report || !parentId) return false;
    if (report.status === 'done' && this.missingVerification(id).length) return false;
    const full = rec.worktree ? { ...report, summary: report.summary + reportWorktreeNote(id, rec.worktree) } : report;
    rec.info = { ...rec.info, report: full };
    this.board.write(`/reports/${id}`, `[${full.status}] ${full.summary}`, { author: id });
    this.deliver(parentId, this.systemEnvelope(id, parentId, 'report', `${id} ${full.status}`, full.summary, full.refs));
    rec.resolveReport(full);
    return true;
  }

  /** 按父 agent 串行化的工作区操作（合并 / 丢弃 / 派生时的基线快照）：同一工作区的补丁与快照不会交错 */
  private readonly workspaceChains = new Map<string, Promise<unknown>>();

  private serialize<T>(parentId: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.workspaceChains.get(parentId) ?? Promise.resolve()).then(fn);
    this.workspaceChains.set(
      parentId,
      next.catch(() => undefined),
    );
    return next;
  }

  /**
   * 父 agent 合并（或丢弃）直接下级 worktree 中的改动；discard 用于 best-of-N 中落选的候选。
   * 只按父 agent 串行（不同父 agent 的工作区互不影响），且不等待仍在运行的下级（避免卡住、无法中断）。
   */
  mergeWorktree(callerId: string, childId: string, opts: { discard?: boolean } = {}): Promise<{ ok: boolean; text: string }> {
    return this.serialize(callerId, () => this.doMerge(callerId, childId, opts.discard === true));
  }

  private async doMerge(callerId: string, childId: string, discard: boolean): Promise<{ ok: boolean; text: string }> {
    const rec = this.recs.get(childId);
    if (!rec || rec.info.parentId !== callerId) return { ok: false, text: `${childId} 不是你的直接下级` };
    if (rec.transferred) return { ok: false, text: `${childId} 的 worktree 已交接给续做成员` };
    if (rec.borrowed || !this.tasks.mergeAllowed(childId))
      return { ok: false, text: `${childId} 的图任务仍在执行或评审，请 run_tasks 等待合并决策点` };
    if (!rec.worktree || !this.deps.worktrees) {
      return {
        ok: false,
        text: rec.merged ? `${childId} 的 worktree 已经处理过了` : `${childId} 没有使用独立 worktree（与你共享工作区，改动已直接生效）`,
      };
    }
    if (!rec.info.report) return { ok: false, text: `${childId} 还没有 report，请等它完成后再处理（await_agents）` };
    // report 之后通常只剩最后一步收尾：短暂等待；超过宽限期仍在运行（如在等它的下级）则不阻塞
    if (LIVE.has(rec.info.state) && rec.finished) await settleWithin(rec.finished, FINISH_GRACE_MS);
    if (LIVE.has(rec.info.state)) {
      return {
        ok: false,
        text: `${childId} 已 report 但仍在运行（可能在收尾或等待它的下级），请稍后再处理；可先 await_agents 或查看 agents_status`,
      };
    }
    if (discard) {
      const files = await this.deps.worktrees.changedFiles(rec.worktree).catch(() => []);
      await this.closeWorktree(rec);
      this.tasks.merged(childId, true);
      return { ok: true, text: `已丢弃 ${childId} 的改动（${files.length} 个文件），worktree 已删除` };
    }
    const result = await this.deps.worktrees.merge(rec.worktree);
    if (result.ok) {
      await this.closeWorktree(rec);
      this.tasks.merged(childId, false);
    }
    return { ok: result.ok, text: formatMerge(childId, result, rec.worktree) };
  }

  private async closeWorktree(rec: Rec): Promise<void> {
    if (rec.worktree) await this.deps.worktrees?.remove(rec.worktree);
    const { worktree: _done, ...info } = rec.info;
    rec.worktree = undefined;
    rec.merged = true;
    rec.info = info;
    this.deps.onChange?.();
  }

  /** 收尾：删除没有任何改动的 worktree；有未合并改动的保留（返回其路径，供提示用户） */
  async cleanupWorktrees(): Promise<string[]> {
    const kept: string[] = [];
    for (const rec of [...this.recs.values(), ...this.retired]) {
      const wt = rec.worktree;
      if (!wt || rec.borrowed || !this.deps.worktrees) continue;
      const changed = await this.deps.worktrees.changedFiles(wt).catch(() => ['?']);
      if (changed.length === 0) {
        try {
          await this.deps.worktrees.remove(wt);
          rec.worktree = undefined;
          const { worktree: _removed, ...info } = rec.info;
          rec.info = info;
          continue;
        } catch {
          kept.push(wt.root);
        }
      } else kept.push(wt.root);
      await this.deps.worktrees.release?.(wt).catch(() => {});
    }
    return kept;
  }

  /**
   * 等待目标子 agent（不耗 token）。目标的报告直接随结果返回（从 inbox 中移除，避免重复投递）；
   * 其余唤醒类消息（提问、steer、非目标的报告……）让等待提前返回 'message'，由下一个 step 的 inbox 送达。
   * 每轮循环开始时 inbox 中不会残留唤醒类消息，所以等待不会空转。
   */
  async wait(parentId: string, ids: string[], mode: 'any' | 'all', opts: { timeoutMs?: number; signal: AbortSignal }): Promise<WaitResult> {
    const parent = this.recs.get(parentId);
    const targets = (ids.length ? ids : (parent?.info.children ?? [])).filter((t) => this.recs.has(t));
    const since = this.now(),
      limit = opts.timeoutMs ?? Number.POSITIVE_INFINITY;
    let cancelTimer: (() => void) | undefined;
    const timeout = new Promise<void>((resolve) => {
      cancelTimer = this.activeClock.timeout(since, limit, resolve);
    });
    try {
      for (;;) {
        const reports = targets.map((t) => this.recs.get(t)!.info.report).filter((r): r is Report => r !== undefined);
        const pending = targets.filter((t) => !this.recs.get(t)!.info.report);
        // 中断时不消费报告：结果不会到达模型，报告必须留在 inbox 里随下一个 step 送达
        if (opts.signal.aborted) return { reason: 'aborted', reports, pending };
        this.consumeReports(parentId, reports);
        if ((mode === 'all' && pending.length === 0) || (mode === 'any' && reports.length > 0) || targets.length === 0)
          return { reason: 'done', reports, pending };
        if (parent?.mailbox.hasWaking()) return { reason: 'message', reports, pending };
        if (this.activeElapsed(since) >= limit)
          return { reason: 'timeout', reports, pending, progress: pending.map((id) => this.recs.get(id)!.info) };
        await Promise.race([
          ...pending.map((t) => this.recs.get(t)!.reported),
          parent?.mailbox.waitForWake(opts.signal) ?? timeout,
          timeout,
        ]);
      }
    } finally {
      cancelTimer?.();
    }
  }

  /** await 已直接返回的报告，不再通过 inbox 重复投递 */
  private consumeReports(parentId: string, reports: Report[]): void {
    const ids = new Set(reports.map((r) => r.agentId));
    this.recs.get(parentId)?.mailbox.remove((e) => e.kind === 'report' && ids.has(e.from));
  }

  cancelSubtree(id: string, reason = '被上级取消'): void {
    const rec = this.recs.get(id);
    if (!rec) return;
    for (const c of rec.info.children) this.cancelSubtree(c, reason);
    if (rec.info.parentId) rec.controller.abort(reason);
  }

  setPaused(id: string, paused: boolean): boolean {
    const rec = this.recs.get(id);
    if (!rec?.info.parentId || !LIVE.has(rec.info.state)) return false;
    rec.runtime?.setPaused(paused);
    rec.info = { ...rec.info, state: paused ? 'paused' : rec.info.waitingFor ? 'waiting' : 'running' };
    this.deps.onChange?.();
    return true;
  }

  /** User approval is a wait, not stalled execution. */
  setInteractionWaiting(id: string, reason?: string): void {
    const rec = this.recs.get(id);
    if (!rec || !LIVE.has(rec.info.state) || rec.info.waitingFor === reason) return;
    const { waitingFor: _previous, ...info } = rec.info;
    rec.info = {
      ...info,
      state: info.state === 'paused' ? 'paused' : reason ? 'waiting' : 'running',
      ...(reason ? { waitingFor: reason } : {}),
    };
    this.deps.onChange?.();
  }

  /** 子 agent 的边界钩子：step 前投递 inbox；想结束时若仍有活跃子 agent 则等待（不耗 token） */
  hooksFor(id: string): BoundaryHooks {
    return {
      beforeRequest: () => {
        const envs = this.recs.get(id)?.mailbox.drain() ?? [];
        return envs.length ? [{ kind: 'inject', source: 'inbox', blocks: [{ type: 'text', text: renderInbox(envs) }] }] : [];
      },
      onWouldEndTurn: () => {
        const mb = this.recs.get(id)?.mailbox;
        if (mb && mb.size > 0) return { kind: 'continue' };
        const active = this.activeChildren(id);
        const asked = this.openQuestions.get(id)?.size ?? 0;
        if ((active.length === 0 && asked === 0) || !mb) return { kind: 'end' };
        if (active.length > 0) return { kind: 'wait', reason: `等待子 agent：${active.join(', ')}`, until: mb.waitForWake() };
        // 只在等提问的回答：带超时，超时后放弃等待（避免上级空闲时无限挂起）
        const timeout = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), this.deps.questionWaitMs ?? 10 * 60_000));
        const until = Promise.race([mb.waitForWake().then(() => 'woke' as const), timeout]).then((r) => {
          if (r === 'timeout') this.openQuestions.get(id)?.clear();
        });
        return { kind: 'wait', reason: '等待上级回答提问', until };
      },
    };
  }
}
