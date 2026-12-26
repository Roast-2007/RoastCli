import { resolve } from 'node:path';
import { useMemo, useState } from 'react';
import type { Session } from '../../agent/session.js';
import { terminalText } from '../../core/terminal-text.js';
import { displayWidth } from '../../core/text-width.js';
import { alive, type LinkClient, summary } from '../../link/client.js';
import { type HarnessRun, type LinkEvent, type LinkReadAccess, linkReadAccess, type MemoryEntry, type Peer } from '../../link/journal.js';
import { recall } from '../../link/memory.js';
import { linkTools } from '../../link/tools.js';
import { permissionRequestOf } from '../../tools/permissions/hook.js';
import { MapToolServices } from '../../tools/tool.js';
import type { UiController } from '../controller.js';
import { panelLayout } from '../scroll.js';
import { formatCost } from '../status-info.js';
import type { UiStore } from '../store/store.js';
import { useViewport } from '../viewport.js';
import { MessagePanel, PromptPanel } from './MessagePanel.js';
import { type SelectEntry, SelectPanel } from './SelectPanel.js';

const sections = {
  peers: ['在线成员', 'hive_peers'],
  inbox: ['收件箱', 'hive_inbox'],
  tasks: ['任务', 'hive_tasks'],
  board: ['黑板', 'hive_board'],
  recall: ['共享经验', 'hive_recall'],
  arena: ['Arena', 'hive_replay'],
  cost: ['托管费用', 'hive_replay'],
} as const;
type Section = keyof typeof sections;
type Row = SelectEntry & { body?: () => string; peer?: Peer };
type Props = { session: Session; store: UiStore; controller: UiController; height: number };

const clean = (text: string) => terminalText(text).replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
const line = (text: string) => clean(text).replace(/\s+/g, ' ').trim();
const quote = (text: string) => '  ' + clean(text).replace(/\n/g, '\n  ');
const money = (cost: number | null) => (cost == null ? '费用未知' : formatCost(cost));
const stamp = (at: string) => at.slice(0, 16).replace('T', ' ') + ' UTC';

// Fingerprint only the selected entry. A room may reference many large files.
function fact(session: Session, link: LinkClient, entry: MemoryEntry) {
  const root = link.journal.root;
  const readable = entry.files.every(
    ({ path }) =>
      session.permissions.evaluate({
        tool: 'read',
        kind: 'read',
        agentId: 'main',
        cwd: root,
        target: resolve(root, path),
      }).behavior === 'allow',
  );
  const changed = readable ? recall(root, entry).changed : [];
  const status = !entry.files.length
    ? '未关联文件，需人工复核'
    : !readable
      ? '读取受限，无法核验'
      : changed.length
        ? '可能已过期 · 文件变化、缺失或不可读'
        : '关联文件未变';
  return [
    status,
    `@${entry.author} · ${stamp(entry.checkedAt)}`,
    entry.verifiedBy ? `复核 @${entry.verifiedBy}` : '',
    entry.revision ? `版本 ${entry.revision}` : '',
    ...entry.files.map(({ path }) => `${changed.includes(path) ? '需复核' : '来源'} · ${line(path)}`),
    quote(entry.text),
  ]
    .filter(Boolean)
    .join('\n');
}

function ledger(events: LinkEvent[], access: LinkReadAccess) {
  let hidden = false;
  const latest = new Map<string, { key: string; run: HarnessRun; at: string }>();
  for (const event of events) {
    if (event.type !== 'task' && event.type !== 'usage') continue;
    if (!event.run) continue;
    if (!access.event(event)) {
      hidden = true;
      continue;
    }
    const key = event.type === 'task' ? `${event.task.id}/${event.task.attempt}` : `${event.taskId}/${event.attempt}`;
    latest.set(key, { key, run: event.run, at: event.at });
  }
  const runs = [...latest.values()].reverse();
  const total = hidden || runs.some(({ run }) => run.costUsd == null) ? null : runs.reduce((n, { run }) => n + (run.costUsd ?? 0), 0);
  return { runs, amount: runs.length || hidden ? money(total) : '暂无记录' };
}

function loadRows(session: Session, link: LinkClient, tab?: Section): Row[] {
  const access = linkReadAccess(link.journal, session.permissions);
  if (tab) access.requireRead(sections[tab][1]);
  const s = link.state();
  const peers = () => [...s.peers.values()].filter((peer) => access.allows('hive_peers', peer.name) && alive(peer));
  const tasks = () => [...s.tasks.values()].filter(access.task);
  const board = () => [...s.board.values()].filter((e) => access.allows('hive_board', e.key));
  const memory = () => [...s.memory.values()].filter((e) => access.allows('hive_recall', e.key));
  const inbox = () =>
    s.events.filter(
      (e): e is Extract<LinkEvent, { type: 'message' }> =>
        e.type === 'message' && e.from !== link.name && (e.to === link.name || e.to === '*') && access.event(e, true),
    );
  const arenas = () => s.events.filter((e): e is Extract<LinkEvent, { type: 'arena' }> => e.type === 'arena' && access.event(e));
  switch (tab) {
    case 'peers':
      return peers().map((p) => ({
        id: p.name,
        label: `@${p.name} · ${line(p.harness)}${p.name === link.name ? ' · 本端' : ''}`,
        detail: p.capabilities.map(line).join(' · ') || '未声明能力',
        body: () => [`@${p.name} · ${line(p.harness)}`, ...p.capabilities.map(line)].join('\n'),
        peer: p.name === link.name ? undefined : p,
      }));
    case 'inbox':
      return inbox()
        .reverse()
        .map((e) => ({
          id: String(e.seq),
          label: `@${e.from} · ${e.to === '*' ? '广播' : '定向'} · ${line(e.text)}`,
          detail: `#${e.seq} · ${stamp(e.at)} ${e.taskId ?? ''}`,
          body: () =>
            [
              `@${e.from} → ${e.to === '*' ? '全房间' : '@' + e.to}`,
              `#${e.seq} · ${stamp(e.at)}`,
              e.replyTo ? `回复 #${e.replyTo}` : '',
              e.taskId ? `任务 ${e.taskId}` : '',
              quote(e.text),
            ]
              .filter(Boolean)
              .join('\n'),
        }));
    case 'tasks':
      return tasks()
        .reverse()
        .map((t) => {
          const blocked = s.blocked(t);
          const owner = t.owner ? s.peers.get(t.owner) : undefined;
          const offline = t.state === 'running' && (!owner || t.session !== owner.session || !alive(owner));
          const state = offline
            ? '持有人离线'
            : blocked.length && t.state === 'queued'
              ? '等待上游'
              : { queued: '待领取', running: '进行中', failed: '失败', done: '完成', partial: '部分完成', cancelled: '已取消' }[t.state];
          const who = t.owner ?? t.to;
          return {
            id: t.id,
            label: `${t.id} · ${state} · @${who} · ${line(t.goal)}`,
            detail: `${t.state} · ${line(t.report ?? t.acceptance)}`,
            body: () =>
              [
                `${state} · @${t.creator} → @${who} · 已领取 ${t.attempt} 次`,
                blocked.length ? '等待 ' + blocked.join(', ') : '',
                t.reviewOf ? '只读评审 ' + t.reviewOf : '',
                t.challengeOf ? '反例测试 ' + t.challengeOf : '',
                t.forkOf ? '派生自 #' + t.forkOf : '',
                ...Object.entries({
                  目标: t.goal,
                  验收: t.acceptance,
                  报告: t.report,
                  决策: t.decisions,
                  失败尝试: t.failedAttempts,
                  待办: t.todo,
                  检查: t.checks,
                  快照错误: t.snapshotError,
                  快照: t.snapshot?.commit,
                }).flatMap(([name, text]) => (text ? [name + '\n' + quote(text)] : [])),
              ]
                .filter(Boolean)
                .join('\n'),
          };
        });
    case 'board':
      return board()
        .sort((a, b) => b.seq - a.seq)
        .map((e) => ({
          id: String(e.seq),
          label: `${line(e.key)} · v${e.version} · @${e.from}`,
          detail: line(e.value),
          body: () => `@${e.from} · v${e.version} · ${stamp(e.at)}\n${quote(e.value)}`,
        }));
    case 'recall':
      return memory()
        .reverse()
        .map((e) => ({
          id: e.key,
          label: `${line(e.key)} · @${e.author} · ${e.files.length} 个来源`,
          detail: line(e.text),
          body: () => fact(session, link, e),
        }));
    case 'arena':
      return arenas()
        .reverse()
        .map((e) => {
          const result = !e.executed ? '仅冻结 · 未运行' : e.recommendation ? '推荐 ' + line(e.recommendation) : '暂无推荐';
          return {
            id: String(e.seq),
            label: `${result} · ${line(e.arenaId)}`,
            detail: `${stamp(e.at)} · ${e.entries.map((r) => line(r.id)).join(' · ')}`,
            body: () =>
              [
                e.arenaId,
                stamp(e.at),
                result,
                ...e.entries.map((r) => `${r.id}${e.executed ? ' · 通过 ' + r.passed + '/' + r.total : ''}\n  ${r.commit}`),
              ].join('\n'),
          };
        });
    case 'cost': {
      const { runs, amount } = ledger(s.events, access);
      return runs.map(({ key, run, at }) => {
        const tier = run.serviceTier === 'priority' || run.serviceTier === 'fast' ? 'Fast' : run.serviceTier;
        const driver = line([run.harness, run.model, tier].filter(Boolean).join(' · '));
        const tokens = run.usage ? `输入 ${run.usage.input} · 输出 ${run.usage.output} tokens` : '用量未知';
        return {
          id: key,
          label: `${key} · ${money(run.costUsd)} · ${driver}`,
          detail: tokens,
          body: () => [stamp(at), driver, tokens, money(run.costUsd), '房间合计 · ' + amount].join('\n'),
        };
      });
    }
    default: {
      const counts = {
        peers: () => peers().length,
        inbox: () => inbox().length,
        tasks: () => tasks().length,
        board: () => board().length,
        recall: () => memory().length,
        arena: () => arenas().length,
        cost: () => ledger(s.events, access).amount,
      };
      const hints = {
        peers: '成员能力 · 发送消息',
        inbox: '收到的定向消息与广播',
        tasks: '进度 · 接力报告',
        board: '共享键值与版本',
        recall: '打开记录检查来源是否过期',
        arena: '最近的交叉测试与推荐',
        cost: '按任务和尝试次数计费',
      };
      return (Object.keys(sections) as Section[]).map((id) => {
        try {
          access.requireRead(sections[id][1]);
          return { id, label: `${sections[id][0]} · ${counts[id]()}`, detail: hints[id] + ' · ' + id };
        } catch {
          return { id, label: `${sections[id][0]} · 权限受限`, detail: id };
        }
      });
    }
  }
}

// Only a human-confirmed message goes through this path. Delegating to an
// approved worker could launch a billable run, so this panel never delegates.
async function sendMessage(session: Session, link: LinkClient, peer: Peer, text: string) {
  linkReadAccess(link.journal, session.permissions).requireRead('hive_peers', peer.name);
  if (link.state().peers.get(peer.name)?.session !== peer.session || !alive(peer)) throw new Error('收件人已离线或重连，请刷新');
  const tool = linkTools(link).find((t) => t.name === 'hive_send')!;
  const args = { to: peer.name, text };
  const ctx = { agentId: 'main', cwd: link.journal.root, signal: new AbortController().signal, services: new MapToolServices() };
  const decision = session.permissions.evaluate(permissionRequestOf(tool, args, ctx));
  if (decision.behavior === 'deny' || decision.forced) throw new Error(decision.reason);
  const result = await tool.execute(args, ctx);
  if (result.isError) throw new Error(result.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('') || '发送失败');
}

export function LinkPanel({ session, store, controller, height }: Props) {
  const link = session.link;
  const { columns } = useViewport();
  const [tab, setTab] = useState<Section>();
  const [lastTab, setLastTab] = useState<Section>();
  const [lastRow, setLastRow] = useState<string>();
  const [revision, refresh] = useState(0);
  const [selected, select] = useState<Row>();
  const [step, setStep] = useState<'peer' | 'detail' | 'compose' | 'confirm' | 'preview'>('detail');
  const [draft, setDraft] = useState('');
  const [body, setBody] = useState('');
  const close = () => store.setMeta({ overlay: null });
  const page = useMemo(() => {
    try {
      return { rows: link ? loadRows(session, link, tab) : [] };
    } catch (error) {
      return { error: error instanceof Error ? clean(error.message) : '无法读取房间' };
    }
  }, [session, link, tab, revision]);
  if (!link)
    return (
      <MessagePanel
        title="Hive Link · 未连接"
        text={[
          '在受信任的项目根目录启动会话',
          '  roast --link queen',
          '',
          '为其他工具生成 MCP 设置',
          '  roast link config codex --format codex',
          '  roast link config claude --format claude',
          '',
          '将对应片段加入各自的项目配置后重载。每个在线成员需使用不同名称。',
        ].join('\n')}
        height={height}
        onClose={close}
      />
    );
  const back = () => {
    if (selected) select(undefined);
    else if (tab) setTab(undefined);
    else close();
  };
  if (!page.rows) return <MessagePanel title="Hive Link · 无法读取" text={page.error} height={height} onClose={back} />;
  const peer = selected?.peer;
  if (peer && step === 'peer')
    return (
      <SelectPanel
        key="peer"
        title={selected.label}
        height={height}
        message={selected.detail}
        entries={[
          { id: 'view', label: '查看成员资料' },
          { id: 'send', label: '发送消息 · 房间可见' },
        ]}
        onClose={back}
        onSelect={({ id }) => setStep(id === 'send' ? 'compose' : 'detail')}
      />
    );
  if (peer && step === 'compose')
    return (
      <PromptPanel
        title={`发给 @${peer.name} · 房间可见`}
        height={height}
        label="消息 · 下一步确认"
        initialValue={draft}
        onClose={() => setStep('peer')}
        onSubmit={(text) => {
          if (clean(text) !== text || !summary.safeParse(text).success) throw new Error('请输入 1–8000 个字符，不含控制符');
          setDraft(text);
          const layout = panelLayout(height, columns, 1);
          const clipped =
            !layout.extra ||
            line(text) !== text ||
            displayWidth(text) > layout.width ||
            displayWidth(`确认发给 @${peer.name} · 房间可见`) > layout.width;
          setStep(clipped ? 'preview' : 'confirm');
        }}
      />
    );
  if (peer && step === 'confirm')
    return (
      <SelectPanel
        key="confirm"
        title={`确认发给 @${peer.name} · 房间可见`}
        height={height}
        message={draft}
        entries={[
          { id: 'preview', label: '查看全文' },
          { id: 'send', label: `确认发送给 @${peer.name}` },
          { id: 'cancel', label: '取消' },
        ]}
        onClose={() => setStep('compose')}
        onSelect={async ({ id }) => {
          if (id === 'preview') return setStep('preview');
          if (id === 'cancel') {
            setDraft('');
            return setStep('peer');
          }
          await sendMessage(session, link, peer, draft);
          controller.notify(`已发送给 @${peer.name}`);
          setDraft('');
          back();
        }}
      />
    );
  if (peer && step === 'preview')
    return (
      <MessagePanel
        title="消息预览 · Enter 进入确认"
        text={`发给 @${peer.name} · 房间可见\n\n${draft}`}
        height={height}
        onClose={() => setStep('confirm')}
      />
    );
  if (selected)
    return (
      <MessagePanel
        title={`${tab ? sections[tab][0] : 'Link'} · ${clean(selected.label)}`}
        height={height}
        text={body}
        onClose={peer ? () => setStep('peer') : back}
      />
    );
  const title = tab ? `${sections[tab][0]} · ${link.journal.room}` : `Hive Link · ${link.journal.room} · @${link.name}`;
  return (
    <SelectPanel
      key={tab ?? 'room'}
      title={title}
      height={height}
      searchable
      entries={page.rows}
      initialId={tab ? lastRow : lastTab}
      onClose={back}
      onRefresh={() => refresh((n) => n + 1)}
      message={page.rows.length ? undefined : '暂无记录 · Ctrl+R 刷新'}
      onSelect={({ id }) => {
        if (!tab) {
          setTab(id as Section);
          setLastTab(id as Section);
          setLastRow(undefined);
          return;
        }
        const previous = page.rows.find((r) => r.id === id);
        const row = loadRows(session, link, tab).find((r) => r.id === id);
        if (!row || row.peer?.session !== previous?.peer?.session) throw new Error('记录已过期或读取受限，请刷新');
        setBody(clean(row.body?.() ?? ''));
        setDraft('');
        setStep(row.peer ? 'peer' : 'detail');
        select(row);
        setLastRow(id);
      }}
    />
  );
}
