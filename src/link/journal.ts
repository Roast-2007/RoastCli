import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isProjectTrusted, roastHome } from '../core/config.js';
import { canonicalPath, isPathInside, isUncPath } from '../core/paths.js';
import { RoastError } from '../core/errors.js';
import { PermissionEngine, type PermissionRequest } from '../tools/permissions/engine.js';
import { loadPermissionRules } from '../tools/permissions/settings.js';
import type { RelaySnapshot } from './relay.js';

export interface Peer {
  name: string;
  harness: string;
  session: string;
  pid: number;
  capabilities: string[];
}
export interface LinkTask {
  id: string;
  goal: string;
  creator: string;
  to: string;
  acceptance: string;
  dependsOn: string[];
  state: 'queued' | 'running' | 'done' | 'partial' | 'failed' | 'cancelled';
  owner?: string;
  session?: string;
  attempt: number;
  report?: string;
  decisions?: string;
  failedAttempts?: string;
  todo?: string;
  checks?: string;
  forkOf?: number;
  forkSource?: string;
  reviewOf?: string;
  reviewGoal?: string;
  challengeOf?: string;
  challengeStart?: RelaySnapshot;
  managed?: boolean;
  snapshotError?: string;
  before?: RelaySnapshot;
  snapshot?: RelaySnapshot;
  workspace?: string;
}
export interface MemoryEntry {
  key: string;
  text: string;
  revision?: string;
  files: { path: string; digest: string }[];
  checkedAt: string;
  author: string;
  verifiedBy?: string;
}
export interface HarnessRun {
  harness: string;
  requestedModel?: string;
  requestedServiceTier?: string;
  sessionId?: string;
  model?: string;
  serviceTier?: string;
  costUsd: number | null;
  usage?: { input: number; output: number };
}
export type Change =
  | { type: 'joined'; peer: Peer }
  | { type: 'left'; session: string }
  | { type: 'message'; to: string; text: string; replyTo?: number; taskId?: string }
  | { type: 'board'; key: string; version: number; value: string }
  | { type: 'memory'; entry: MemoryEntry }
  | { type: 'forgotten'; key: string }
  | {
      type: 'task';
      action: 'delegate' | 'claim' | 'report' | 'handoff' | 'cancel' | 'checkpoint' | 'fork' | 'start' | 'finish' | 'stopped';
      task: LinkTask;
      run?: HarnessRun;
    }
  | { type: 'progress'; taskId: string; text: string }
  | {
      type: 'arena';
      arenaId: string;
      entries: { id: string; commit: string; passed: number; total: number }[];
      recommendation: string | null;
      executed: boolean;
    }
  | {
      type: 'usage';
      taskId: string;
      attempt: number;
      run: HarnessRun;
    }
  | { type: 'applied'; taskId: string; commit: string; files: string[] };
export type LinkEvent = Change & { v: 1; seq: number; at: string; from: string };
export const taskOf = (e: LinkEvent) => (e.type === 'task' ? e.task.id : 'taskId' in e ? e.taskId : undefined);
export const involvesTask = (e: LinkEvent, task: string) =>
  e.type === 'arena' ? e.entries.some((item) => item.id === task) : taskOf(e) === task;

export function checkTrust(root: string) {
  if (!isProjectTrusted(root)) throw new RoastError('UNTRUSTED_CONFIG', 'Hive Link 需要信任当前目录，请先检查配置并运行 roast trust');
}

function projectPermissions(root: string) {
  checkTrust(root);
  const rules = loadPermissionRules(root);
  return new PermissionEngine({ ...rules, mode: rules.defaultMode ?? 'default' });
}

// Direct operator commands supply their own consent. Deny, plan mode and forced confirmations still win.
export function checkPolicy(root: string, request: Omit<PermissionRequest, 'cwd'>) {
  const result = projectPermissions(root).evaluate({ ...request, cwd: root });
  if (result.behavior === 'deny' || result.forced || result.reason === '命中 ask 规则')
    throw new Error(`${request.tool} 被拒绝 · ${result.reason}`);
}

// One snapshot per response, never one settings read per event. Long polls
// must obtain a fresh snapshot after waiting, before releasing their payload.
export function linkReadAccess(journal: LinkJournal, session?: PermissionEngine) {
  const root = journal.root;
  const project = projectPermissions(root);
  const cache = new Map<string, string>();
  function refusal(tool: string, target?: string) {
    const key = tool + '\0' + (target ?? '');
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const request: PermissionRequest = {
      tool,
      kind: 'read',
      cwd: root,
      targetKind: tool === 'read' ? 'path' : 'label',
      target,
      agentId: 'main',
    };
    const policy = project.evaluate(request);
    const decision = session && policy.behavior === 'allow' ? session.evaluate(request) : policy;
    const reason = decision.behavior === 'allow' ? '' : `${tool} 被拒绝 · ${decision.reason}`;
    cache.set(key, reason);
    return reason;
  }
  function requireRead(tool: string, target?: string) {
    const reason = refusal(tool, target);
    if (reason) throw new Error(reason);
  }
  const allows = (tool: string, target?: string) => !refusal(tool, target);
  // Reviews, challenges and forks copy prior reports. A new task can only
  // reference earlier tasks, so Map insertion order is already topological.
  // Keep just direct IDs in the journal and evaluate each lineage once.
  let lineage: Map<string, boolean> | undefined;
  function readableId(id: string) {
    if (!allows('hive_tasks', id)) return false;
    if (!lineage) {
      const visible = new Map<string, boolean>();
      for (const t of journal.read().tasks.values()) {
        const refs = [t.reviewOf, t.challengeOf, t.forkSource, ...t.dependsOn];
        visible.set(t.id, allows('hive_tasks', t.id) && refs.every((ref) => !ref || visible.get(ref) === true));
      }
      lineage = visible;
    }
    return lineage.get(id) ?? true;
  }
  const task = (t: LinkTask) => readableId(t.id);
  function event(e: LinkEvent, inbox = false) {
    const id = taskOf(e);
    if (inbox ? !allows('hive_inbox', e.from) : !allows('hive_replay', id)) return false;
    if (id && !readableId(id)) return false;
    switch (e.type) {
      case 'joined':
      case 'left':
        return allows('hive_peers', e.from);
      case 'message':
        return allows('hive_inbox', e.from);
      case 'board':
        return allows('hive_board', e.key);
      case 'memory':
        return allows('hive_recall', e.entry.key);
      case 'forgotten':
        return allows('hive_recall', e.key);
      case 'arena':
        return e.entries.every((row) => readableId(row.id) && allows('hive_replay', row.id));
      default:
        return true;
    }
  }
  return { requireRead, allows, task, event };
}
export type LinkReadAccess = ReturnType<typeof linkReadAccess>;

export class RoomState {
  readonly peers = new Map<string, Peer>();
  readonly board = new Map<string, LinkEvent & { type: 'board' }>();
  readonly memory = new Map<string, MemoryEntry>();
  readonly tasks = new Map<string, LinkTask>();
  readonly events: LinkEvent[] = [];
  fold(e: LinkEvent) {
    this.events.push(e);
    switch (e.type) {
      case 'joined':
        this.peers.set(e.from, e.peer);
        break;
      case 'left':
        if (this.peers.get(e.from)?.session === e.session) this.peers.delete(e.from);
        break;
      case 'board':
        this.board.set(e.key, e);
        break;
      case 'memory':
        this.memory.set(e.entry.key, e.entry);
        break;
      case 'forgotten':
        this.memory.delete(e.key);
        break;
      case 'task':
        this.tasks.set(e.task.id, e.task);
        break;
    }
  }
  task(id: string) {
    const t = this.tasks.get(id);
    if (!t) throw new Error('任务不存在 ' + id);
    return t;
  }
  blocked(t: LinkTask) {
    return t.dependsOn.filter((id) => this.tasks.get(id)?.state !== 'done');
  }
}

// Rename publishes a complete directory atomically. A nonempty destination
// cannot be replaced, even on POSIX. No stale locks or hard-link requirement.
export class LinkJournal {
  private readonly state = new RoomState();
  readonly dir: string;
  constructor(
    readonly root: string,
    readonly room: string,
  ) {
    checkTrust(root);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(room)) throw new Error('房间名应为 1–48 位字母、数字、下划线或连字符');
    const key = createHash('sha256').update(canonicalPath(root)).update('\0').update(room).digest('hex');
    this.dir = path.resolve(roastHome(), 'link', key);
    if (
      isUncPath(this.dir) ||
      isPathInside(root, this.dir) ||
      [this.dir, path.dirname(this.dir)].some((p) => lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink())
    )
      throw new Error('Link 数据目录必须在本机项目目录之外，且不能是链接');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }
  read() {
    checkTrust(this.root);
    for (;;) {
      const seq = this.state.events.length + 1;
      const file = path.join(this.dir, String(seq), 'event.json');
      if (!existsSync(file)) break;
      const event = JSON.parse(readFileSync(file, 'utf8')) as LinkEvent;
      if (event.v !== 1 || event.seq !== seq) throw new Error('无法识别 Link 日志版本或序号 ' + seq);
      this.state.fold(event);
    }
    return this.state;
  }
  at(seq: number) {
    const current = this.read();
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > current.events.length) throw new Error('无效的时间线位置');
    const state = new RoomState();
    for (const e of current.events.slice(0, seq)) state.fold(e);
    return state;
  }
  commit(from: string, build: (s: RoomState) => Change): LinkEvent {
    for (let attempt = 0; attempt < 128; attempt++) {
      const state = this.read();
      const seq = state.events.length + 1;
      const e: LinkEvent = { ...build(state), v: 1, seq, at: new Date().toISOString(), from };
      const tmp = path.join(this.dir, randomUUID() + '.tmp');
      mkdirSync(tmp, { mode: 0o700 });
      const slot = path.join(this.dir, String(seq));
      const file = path.join(tmp, 'event.json');
      try {
        writeFileSync(file, JSON.stringify(e), { flag: 'wx', mode: 0o600, flush: true });
        renameSync(tmp, slot);
      } catch (error) {
        if (existsSync(file)) unlinkSync(file);
        rmdirSync(tmp);
        if (existsSync(path.join(slot, 'event.json'))) continue;
        throw error;
      }
      state.fold(e);
      return e;
    }
    throw new Error('协作写入冲突过多，请重试');
  }
}
