import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import { terminalText } from '../core/terminal-text.js';
import { truncateDisplay } from '../core/text-width.js';
import { isUncPath } from '../core/paths.js';
import { MapToolServices } from '../tools/tool.js';
import { formatArena, runArena } from './arena.js';
import { describe, LinkClient, nameSchema, packetFields, publicEvent } from './client.js';
import {
  checkPolicy,
  involvesTask,
  LinkJournal,
  linkReadAccess,
  type LinkReadAccess,
  type LinkEvent,
  type RoomState,
  taskOf,
} from './journal.js';
import { remember } from './memory.js';
import { checkoutRelay, pruneRelay } from './relay.js';
import { apply, checkpoint, fork, harnessKind, preview, race, runLinked, workOnce, type RunOptions } from './runner.js';
import { linkTools } from './tools.js';

const append = (value: string, prev: string[] = []) => [...prev, value];
const string = (value: unknown) => terminalText(String(value));
const short = (value: string) => truncateDisplay(string(value).replace(/\s+/g, ' '), 120);
function line(e: LinkEvent) {
  let label: string;
  switch (e.type) {
    case 'joined':
      label = '加入 · ' + e.peer.harness;
      break;
    case 'left':
      label = '离开';
      break;
    case 'message':
      label = `→ @${e.to}  ${short(e.text)}`;
      break;
    case 'board':
      label = `${e.key} v${e.version}  ${short(e.value)}`;
      break;
    case 'memory':
      label = `记忆 ${e.entry.key}  ${short(e.entry.text)}`;
      break;
    case 'forgotten':
      label = '撤下记忆 ' + e.key;
      break;
    case 'task':
      label = `${e.task.id} ${e.action} → @${e.task.owner ?? e.task.to} · ${e.task.state}  ${short(e.task.report ?? e.task.goal)}`;
      break;
    case 'progress':
      label = e.taskId + ' ' + short(e.text);
      break;
    case 'arena':
      label =
        'Arena ' +
        e.arenaId +
        ' · ' +
        e.entries.map((r) => (e.executed ? r.id + ' ' + r.passed + '/' + r.total : r.id)).join(' · ') +
        (e.executed ? (e.recommendation ? ' · 推荐 ' + e.recommendation : ' · 暂无推荐') : ' · 已冻结');
      break;
    case 'usage':
      label = `${e.taskId} · ${e.run.harness} · ${e.run.costUsd ?? '费用未知'}`;
      break;
    case 'applied':
      label = `已应用 ${e.taskId} · ${e.files.length} 个文件`;
      break;
  }
  return `#${e.seq}  ${e.at.slice(11, 19)}Z  @${e.from}  ${label}`;
}
function status(s: RoomState, access: LinkReadAccess) {
  access.requireRead('hive_status');
  const byAttempt = new Map<string, { id: string; attempt: number; harness: string; costUsd: number | null }>();
  let hidden = !access.allows('hive_replay');
  for (const e of s.events) {
    if ((e.type === 'usage' || (e.type === 'task' && e.run)) && !access.event(e)) {
      hidden = true;
      continue;
    }
    if (e.type === 'task' && e.run) byAttempt.set(e.task.id + '/' + e.task.attempt, { id: e.task.id, attempt: e.task.attempt, ...e.run });
    if (e.type === 'usage') byAttempt.set(e.taskId + '/' + e.attempt, { id: e.taskId, attempt: e.attempt, ...e.run });
  }
  const runs = [...byAttempt.values()];
  return {
    cursor: s.events.length,
    tasks: [...s.tasks.values()]
      .filter((t) => access.task(t) && access.allows('hive_replay', t.id))
      .map((t) => ({ ...describe(t), blocked: s.blocked(t) })),
    board: [...s.board.keys()].filter((key) => access.allows('hive_board', key)),
    memory: [...s.memory.keys()].filter((key) => access.allows('hive_recall', key)),
    arenas: s.events.filter((e) => e.type === 'arena' && access.event(e)),
    runs,
    costUsd: hidden || runs.some((r) => r.costUsd === null) ? null : runs.reduce((n, r) => n + (r.costUsd ?? 0), 0),
  };
}
function readableTasks(j: LinkJournal, ids: string[], at?: number) {
  const access = linkReadAccess(j);
  for (const id of ids) {
    access.requireRead('hive_tasks', id);
    if (at !== undefined) access.requireRead('hive_replay', id);
  }
  const state = at === undefined ? j.read() : j.at(at);
  return ids.map((id) => {
    const t = state.task(id);
    if (!access.task(t)) throw new Error('关联任务读取受限');
    return t;
  });
}
async function interruptible<T>(action: (signal: AbortSignal) => Promise<T>) {
  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  process.once('SIGINT', abort);
  try {
    return await action(ctrl.signal);
  } finally {
    process.off('SIGINT', abort);
    if (ctrl.signal.aborted) process.exitCode = 130;
  }
}
function runOptions(c: Command) {
  return c
    .option('--approve', '本次信任外部程序、账户计费和可能的项目内容外发')
    .option('--write', '允许修改隔离副本（worktree 不提供系统沙箱）')
    .option('--timeout <seconds>', '超时秒数，默认 1800', Number)
    .option('--acceptance <text>', '验收标准');
}
function reportOptions(c: Command) {
  return c
    .option('--decisions <text>', '关键决策')
    .option('--failed-attempts <text>', '已失败的办法')
    .option('--checks <text>', '测试及结果（成员自述）')
    .option('--todo <text>', '待办');
}
function packet(opts: Record<string, string | undefined>) {
  return Object.fromEntries(Object.entries(packetFields).flatMap(([k, schema]) => (opts[k] ? [[k, schema.parse(opts[k])]] : [])));
}
export function registerLink(program: Command) {
  const link = program
    .command('link')
    .description('连接本机的编程 Agent，协作、接力与回放')
    .option('--room <room>', '同一受信任目录下的房间', 'default')
    .option('--json', '单行 JSON（serve 始终使用 MCP）');
  const journal = () => new LinkJournal(process.cwd(), link.opts().room);
  const print = (data: unknown, human?: string) => {
    const raw = link.opts().json;
    process.stdout.write((raw ? JSON.stringify(data) : string(human ?? JSON.stringify(data, null, 2))) + '\n');
  };
  const event = (e: LinkEvent) => print(publicEvent(e), line(e) + (e.type === 'task' && e.task.workspace ? '\n' + e.task.workspace : ''));
  async function call(name: string, args: Record<string, unknown> = {}) {
    const j = journal(),
      client = LinkClient.operator(j);
    const tool = linkTools(client).find((t) => t.name === 'hive_' + name)!;
    const result = await interruptible((signal) => tool.execute(args, { signal, cwd: j.root, services: new MapToolServices() }));
    const text = result.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('');
    if (result.isError) throw new Error(text);
    print(JSON.parse(text));
  }
  link
    .command('config <name>')
    .description('为当前项目生成 MCP 连接设置，不写配置')
    .option('--format <format>', 'json（默认）、codex（TOML）、claude 或 opencode（v2）', 'json')
    .option('--read-only', '仅提供查询工具')
    .option('--snapshots', '额外允许查看任务补丁，可写连接还可冻结项目')
    .action((name, o) => {
      if (nameSchema.parse(name) === 'user') throw new Error('user 为操作员保留');
      const j = journal();
      const entry = realpathSync(process.argv[1]!);
      const command = process.execPath;
      const args = [
        ...(/\.ts$/.test(entry) ? ['--import', import.meta.resolve('tsx')] : []),
        entry,
        'link',
        '--room',
        j.room,
        'serve',
        '--project',
        j.root,
        '--name',
        name,
        ...(o.readOnly ? ['--read-only'] : []),
        ...(o.snapshots ? ['--snapshots'] : []),
      ];
      if (o.format === 'codex') {
        const toml = ['[mcp_servers.roast-link]', 'command = ' + JSON.stringify(command), 'args = ' + JSON.stringify(args)].join('\n');
        return print(toml, toml);
      }
      if (o.format === 'opencode') return print({ mcp: { servers: { 'roast-link': { type: 'local', command: [command, ...args] } } } });
      if (!['json', 'claude'].includes(o.format)) throw new Error('连接格式应为 json、codex、claude 或 opencode');
      print({ mcpServers: { 'roast-link': { command, args } } });
    });
  link
    .command('serve')
    .description('作为外部 harness 的本地 stdio MCP 服务加入房间')
    .requiredOption('--name <peer>', '本进程专用身份')
    .option('--harness <name>', '外部工具名称')
    .option('--project <path>', '绑定受信任的本地绝对目录，默认当前目录')
    .option('--snapshots', '允许读取任务补丁和冻结本目录文件，可能涉及源码外发')
    .option('--capability <label>', '能力标签，可重复', append)
    .option('--read-only', '仅提供查询工具')
    .action(async (opts) => {
      const root = opts.project ?? process.cwd();
      if (!path.isAbsolute(root) || isUncPath(root)) throw new Error('请使用本地绝对路径');
      const { serveLink } = await import('./server.js');
      await serveLink(path.resolve(root), link.opts().room, opts);
    });
  const paged = (command: Command, max = 100) =>
    command.option('--offset <n>', '跳过前 n 条', Number).option('--limit <n>', '最多 ' + max + ' 条', Number);
  paged(link.command('peers').description('查看在线成员和能力')).action((o) => call('peers', o));
  link
    .command('prune')
    .description('仅清理本仓库已释放且无改动的 Link 工作树，保留快照')
    .requiredOption('--yes', '确认清理')
    .action(async () => {
      const j = journal();
      checkPolicy(j.root, { tool: 'hive_prune', kind: 'execute' });
      print(await pruneRelay(j.root));
    });
  link
    .command('send <to> <text>')
    .description('向成员发消息，* 发给全房间')
    .option('--reply-to <seq>', '回复的消息编号', Number)
    .option('--task <id>', '关联任务')
    .action((to, text, o) => call('send', { to, text, replyTo: o.replyTo, taskId: o.task }));
  link
    .command('inbox')
    .description('查看给操作员 user 的消息与报告')
    .option('--after <seq>', '上次游标', Number)
    .option('--wait <sec>', '最多等待 50 秒', Number)
    .action((o) => call('inbox', o));
  paged(link.command('board [key]').description('列出共享键或读取当前版本的内容')).action((key, o) => call('board', { key, ...o }));
  link
    .command('publish <key> <value>')
    .description('向共享黑板发布数据，默认仅新建')
    .option('--version <n>', '期望的当前版本', Number, 0)
    .action((key, value, o) => call('publish', { key, value, version: o.version }));
  link
    .command('delegate <to> <goal>')
    .description('委托给指定成员或 *，等待领取')
    .option('--acceptance <text>', '验收标准')
    .option('--after <id>', '依赖已存在的任务，可重复', append)
    .option('--review-of <id>', '只读评审该任务的冻结快照')
    .option('--challenge-of <id>', '为冻结候选编写反例，只接受测试文件')
    .action((to, goal, o) =>
      call('delegate', { to, goal, acceptance: o.acceptance, dependsOn: o.after, reviewOf: o.reviewOf, challengeOf: o.challengeOf }),
    );
  paged(link.command('tasks [id]').description('查看任务、阻塞原因或完整报告'))
    .option('--field <name>', '按任务 id 查看完整的 goal、acceptance、reviewGoal、report、todo、failedAttempts、decisions 或 checks')
    .action((id, o) => call('tasks', { id, ...o }));
  link
    .command('cancel <id>')
    .description('取消委托，停止托管进程')
    .action((id) => call('cancel', { id }));
  reportOptions(link.command('handoff <id> <to> <report>').description('保留任务与快照，再交给另一成员')).action((id, to, report, o) =>
    call('handoff', { id, to, report, ...packet(o) }),
  );
  link
    .command('remember <key> <text>')
    .description('新增项目记忆')
    .option('--file <path>', '关联相对路径，可重复', append)
    .action((key, text, o) => call('remember', { key, text, files: o.file }));
  paged(link.command('recall [query]').description('检索项目记忆与文件变化'), 30).action((query, o) => call('recall', { query, ...o }));
  for (const action of ['verify', 'forget'] as const) {
    link
      .command(action + ' <key>')
      .description(action === 'verify' ? '人工复核后更新记忆的文件基线' : '从当前记忆中撤下，历史记录保留')
      .action((key) => {
        const j = journal();
        if (action === 'verify') linkReadAccess(j).requireRead('hive_recall', key);
        checkPolicy(j.root, { tool: 'hive_' + action, kind: 'execute', target: key, targetKind: 'label' });
        event(
          LinkClient.operator(j).change((s) => {
            const old = s.memory.get(key);
            if (!old) throw new Error('记忆不存在');
            if (action === 'forget') return { type: 'forgotten', key };
            return {
              type: 'memory',
              entry: remember(
                j.root,
                old.author,
                key,
                old.text,
                old.files.map((f) => f.path),
                'user',
              ),
            };
          }),
        );
      });
  }
  link
    .command('status')
    .description('查看房间与托管运行费用')
    .action(() => {
      const j = journal(),
        access = linkReadAccess(j),
        peers = LinkClient.operator(j)
          .peers()
          .filter((p) => access.allows('hive_peers', p.name)),
        st = status(j.read(), access);
      print(
        { room: j.room, peers, ...st },
        [
          `Hive Link · ${j.room} · #${st.cursor} · 托管费用 ${st.costUsd === null ? '未知' : '$' + st.costUsd.toFixed(5)}`,
          ...peers.map((p) => `@${p.name}  ${p.harness}  ${p.capabilities.join(' · ')}`),
          ...st.tasks.map(
            (t) => `${t.id} ${t.state}  @${t.owner ?? t.to}  ${short(t.goal)}${t.blocked.length ? ' ← ' + t.blocked.join(',') : ''}`,
          ),
          `黑板 ${st.board.length}  记忆 ${st.memory.length}`,
          ...st.arenas.slice(-3).map(line),
        ].join('\n'),
      );
    });
  link
    .command('replay')
    .description('回放事件，指定 --at 时同时重建历史状态')
    .option('--task <id>', '按任务筛选事件')
    .option('--after <seq>', '从游标之后开始', Number, 0)
    .option('--at <seq>', '截至这个序号（含）', Number)
    .option('--follow', '跟随实时事件')
    .action(async (o) => {
      const j = journal();
      if (o.at !== undefined && o.follow) throw new Error('--at 与 --follow 不能同时使用');
      const authorize = () => {
        const access = linkReadAccess(j);
        access.requireRead('hive_replay', o.task);
        if (o.task) access.requireRead('hive_tasks', o.task);
        return access;
      };
      const access = authorize();
      const s = o.at !== undefined ? j.at(o.at) : j.read();
      if (o.after < 0 || !Number.isSafeInteger(o.after) || o.after > s.events.length) throw new Error('游标无效');
      const events = s.events.slice(o.after).filter((e) => (!o.task || involvesTask(e, o.task)) && access.event(e));
      const projection = o.at === undefined ? undefined : status(s, access);
      print(
        { cursor: s.events.length, events: events.map(publicEvent), state: projection },
        [...events.map(line), ...(projection ? [JSON.stringify(projection, null, 2)] : [])].join('\n'),
      );
      if (!o.follow) return;
      const client = LinkClient.operator(j);
      await interruptible(async (signal) => {
        let after = s.events.length;
        while (!signal.aborted) {
          const batch = await client.timeline({ after, task: o.task, wait: 30 }, signal).catch((error) => {
            if (!signal.aborted) throw error;
          });
          if (!batch) break;
          const current = authorize();
          for (const e of j.read().events.slice(after, batch.cursor))
            if ((!o.task || involvesTask(e, o.task)) && current.event(e)) event(e);
          after = batch.cursor;
        }
      });
    });
  reportOptions(
    link
      .command('checkpoint <id>')
      .description('冻结当前目录或同仓库现有工作树')
      .option('--source <dir>', '工作树根目录，默认当前目录')
      .option('--report <text>', '现场摘要'),
  ).action(async (id, o) => {
    const j = journal();
    readableTasks(j, [id]);
    checkPolicy(j.root, { tool: 'hive_checkpoint', kind: 'execute', targetKind: 'label', target: id });
    const result = await checkpoint(j, id, path.resolve(o.source ?? '.'), packet(o));
    readableTasks(j, [id]);
    event(result);
  });
  link
    .command('fork <id> <to>')
    .description('从指定历史节点最近的快照派生独立任务')
    .requiredOption('--at <seq>', '事件序号', Number)
    .option('--goal <text>', '替换目标')
    .action((id, to, o) => {
      const j = journal();
      readableTasks(j, [id], o.at);
      checkPolicy(j.root, { tool: 'hive_delegate', kind: 'execute', targetKind: 'label', target: to });
      event(fork(j, id, o.at, to, o.goal));
    });
  link
    .command('checkout <id>')
    .description('在新工作树中打开冻结现场')
    .option('--at <seq>', '重建指定时间点', Number)
    .action(async (id, o) => {
      const j = journal();
      checkPolicy(j.root, { tool: 'hive_checkout', kind: 'execute', targetKind: 'label', target: id });
      const t = readableTasks(j, [id], o.at)[0]!;
      if (!t.snapshot) throw new Error('任务尚无快照');
      const workspace = await checkoutRelay(j.root, t.snapshot);
      readableTasks(j, [id], o.at);
      print({ task: describe(t), workspace }, workspace);
    });
  link
    .command('apply <id>')
    .description('预览相对起点的补丁，传入完整快照 ID 确认应用')
    .option('--confirm <commit>', '已审阅的目标快照 ID')
    .action(async (id, o) => {
      const j = journal();
      readableTasks(j, [id]);
      linkReadAccess(j).requireRead('hive_diff', id);
      if (o.confirm) {
        checkPolicy(j.root, { tool: 'hive_apply', kind: 'execute', targetKind: 'label', target: id });
        const result = await apply(j, id, o.confirm);
        readableTasks(j, [id]);
        return event(result);
      }
      const p = await preview(j, id);
      readableTasks(j, [id]);
      linkReadAccess(j).requireRead('hive_diff', id);
      print(p, p.files.join('\n') + '\n' + p.diff + `\n仅预览 · 审阅后添加 --confirm ${p.commit}`);
    });
  runOptions(link.command('run <kind> [goal]').description('托管 codex / claude / acp / custom / roast，一次一份隔离副本'))
    .option('--model <id>', '指定 Codex 或 Claude Code 的模型，不自动回退')
    .option('--fast', '要求 Codex Fast 模式，未确认则停止')
    .option('--as <name>', '成员名，默认使用驱动名')
    .option('--task <id>', '领取或继续已有任务')
    .option('--command <program>', '显式指定可信的外部程序')
    .option('--arg <arg>', '传给程序的前置参数，可重复', append)
    .option('--fallback <kind>', '失败时允许另一驱动续做一次（同样允许外发和计费）')
    .action(async (kind, goal, o: RunOptions & { fallback?: string }) =>
      interruptible(async (signal) => {
        o.model ??= program.opts().model;
        if (o.fallback && (o.fast || o.model !== undefined)) throw new Error('指定 --model 或 --fast 时不能使用 --fallback');
        if (o.fallback && (o.command || o.arg?.length)) throw new Error('显式启动器不能自动换用另一程序');
        const fallback = harnessKind.optional().parse(o.fallback);
        if (fallback === 'custom') throw new Error('custom 需要独立的 --command，不能作为自动接力目标');
        const progress = (s: string) => {
          if (!link.opts().json) process.stderr.write(short(s) + '\n');
        };
        const j = journal();
        if (o.task) readableTasks(j, [o.task]);
        else linkReadAccess(j).requireRead('hive_tasks');
        let e = await runLinked(j, harnessKind.parse(kind), goal, { ...o, progress, signal });
        if (e.type === 'task' && e.task.state === 'failed' && e.task.snapshot && !e.task.snapshotError && fallback && !signal.aborted)
          e = await runLinked(j, fallback, undefined, {
            task: e.task.id,
            approve: o.approve,
            write: o.write,
            timeout: o.timeout,
            progress,
            signal,
          });
        const id = taskOf(e);
        if (id) readableTasks(j, [id]);
        if (e.type === 'task' && e.task.state !== 'done') process.exitCode = 1;
        print(publicEvent(e), line(e) + (e.type === 'task' ? '\n' + (e.task.report ?? '') + '\n' + (e.task.workspace ?? '') : ''));
      }),
    );
  link
    .command('worker <kind>')
    .description('等待一个来自已在线成员的新委托，运行一次后退出')
    .option('--model <id>', '指定 Codex 或 Claude Code 的模型')
    .option('--fast', '要求 Codex Fast 模式')
    .requiredOption('--from <peer>', '只接受该成员本次连接的新任务')
    .option('--as <name>', '接收名称，默认驱动名')
    .option('--wait <seconds>', '等待任务秒数，默认 600', Number)
    .option('--timeout <seconds>', '任务超时，默认 1800', Number)
    .option('--command <program>', '显式指定可信程序')
    .option('--arg <arg>', '前置参数，可重复', append)
    .option('--write', '允许修改独立副本')
    .option('--approve', '授权该连接触发一次运行，允许外发与计费')
    .action(async (kind, o) =>
      interruptible(async (signal) => {
        const j = journal();
        const access = linkReadAccess(j);
        access.requireRead('hive_tasks');
        access.requireRead('hive_peers', o.from);
        const e = await workOnce(j, harnessKind.parse(kind), o.from, { ...o, model: o.model ?? program.opts().model, signal });
        const id = taskOf(e);
        if (id) readableTasks(j, [id]);
        if (e.type === 'task' && e.task.state !== 'done') process.exitCode = 1;
        print(publicEvent(e));
      }),
    );
  runOptions(
    link
      .command('race <goal>')
      .description('同一起点并行实现，之后用 compare 交叉测试')
      .option('--codex-model <id>', '指定所有 Codex 候选的模型')
      .option('--claude-model <id>', '指定所有 Claude Code 候选的模型')
      .option('--fast', '要求所有 Codex 候选使用 Fast 模式')
      .requiredOption('--with <kind>', '每个候选指定一次，可重复', append),
  ).action(async (goal, o) =>
    interruptible(async (signal) => {
      const j = journal();
      linkReadAccess(j).requireRead('hive_tasks');
      const results = await race(j, o.with, goal, { ...o, model: program.opts().model, signal });
      const ids = results.flatMap((e) => ('type' in e && e.type === 'task' ? [e.task.id] : 'taskId' in e && e.taskId ? [e.taskId] : []));
      readableTasks(j, ids);
      if (results.some((e) => !('type' in e) || e.type !== 'task' || e.task.state !== 'done')) process.exitCode = 1;
      print(results);
    }),
  );
  link
    .command('compare <ids...>')
    .description('使用相同起点的 Link 快照构建 Arena')
    .option('--check <command>', '测试命令，可重复', append)
    .option('--test-path <glob>', '测试范围，可重复', append)
    .option('--with-deps', '复制主目录 node_modules')
    .option('--approve-tests', '本次运行所有候选代码和测试，需信任并审阅')
    .action(async (ids: string[], o) =>
      interruptible(async (signal) => {
        const j = journal(),
          tasks = readableTasks(j, ids),
          base = tasks[0]?.before?.commit;
        if (!base || tasks.some((t) => t.before?.commit !== base || !t.snapshot || t.managed || t.snapshotError || t.state === 'running'))
          throw new Error('需要同一起点的已冻结任务');
        const report = await runArena({
          cwd: j.root,
          linkRoom: j.room,
          base,
          candidates: tasks.map((t) => ({ name: t.id, source: t.snapshot!.commit })),
          testPaths: o.testPath,
          checks: o.check,
          withDeps: o.withDeps,
          approveTests: o.approveTests,
          signal,
          onProgress: link.opts().json ? undefined : (line) => process.stderr.write(terminalText(line) + '\n'),
        });
        readableTasks(j, ids);
        print(report, formatArena(report).trimEnd());
      }),
    );
}
