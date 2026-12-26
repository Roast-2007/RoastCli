import { useEffect, useMemo, useState } from 'react';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Session } from '../../agent/session.js';
import { saveConfigPatch } from '../../cli/provider-settings.js';
import { DEFAULT_N, DEFAULT_STRATEGY, missionInput, strategyUsesN, type HiveStrategy } from '../../swarm/strategies.js';
import { MODE_CYCLE, type PermissionMode } from '../../tools/permissions/engine.js';
import { renderTodos } from '../../tools/interact/index.js';
import type { UiController } from '../controller.js';
import type { OverlayKind, UiStore } from '../store/store.js';
import { skillPrompt } from '../commands.js';
import { initTarget } from '../init-prompt.js';
import { AgentPicker, canSteer } from '../hive/AgentMenu.js';
import { formatCost } from '../status-info.js';
import { formatUsageBreakdown } from '../../core/usage-cost.js';
import { DEFAULT_THEME, THEMES } from '../theme.js';
import { SelectPanel, type SelectEntry } from './SelectPanel.js';
import { ModelPanel } from './ModelPanel.js';
import { MessagePanel, PromptPanel } from './MessagePanel.js';
import { StrategyPanel } from './StrategyPanel.js';
import { sessionStrategies } from '../strategy.js';

interface PanelProps {
  session: Session;
  store: UiStore;
  controller: UiController;
  height: number;
}

function HiveSettings({ session, store, controller, height, templates }: PanelProps & { templates: Map<string, HiveStrategy> }) {
  const [page, setPage] = useState('');
  const [highlight, setHighlight] = useState<string>();
  const { swarm, strategy, n } = store.getState().meta;
  const name = strategy ?? session.config.swarm.strategy ?? DEFAULT_STRATEGY;
  const template = templates.get(name);
  const current = template && strategyUsesN(template) ? `${name} · 并行 ${n ?? template.n ?? DEFAULT_N}` : name;
  const back = () => setPage('');
  const close = () => store.setMeta({ overlay: null });
  if (page === 'strategy') return <StrategyPanel store={store} strategies={templates} height={height} onClose={back} />;
  if (page === 'models' || page === 'queen')
    return <ModelPanel session={session} store={store} height={height} hive={page === 'models'} onClose={back} />;
  if (page === 'agents' || page === 'steer')
    return <AgentPicker agents={swarm} height={height} controller={controller} quick={page === 'steer'} onClose={back} />;
  if (page === 'mission')
    return (
      <PromptPanel
        title={`发起任务 · ${current}`}
        label="任务目标"
        height={height}
        onClose={back}
        onSubmit={(text) => {
          if (controller.isRunning()) throw new Error('当前任务仍在执行，请先返回并发送指示');
          const mission = missionInput(templates, text, name, n);
          controller.submit(mission, `/hive ${name} ${mission.n} ${text}`);
          close();
        }}
      />
    );
  const active = swarm.filter((agent) => agent.parentId && canSteer(agent)).length;
  const fixed = Object.keys(session.config.swarm.models ?? {}).filter((role) => role !== 'queen').length;
  return (
    <SelectPanel
      title="Hive · 蜂群设置"
      height={height}
      initialId={highlight}
      searchable
      entries={[
        { id: 'strategy', label: `策略与并行数 · ${current}`, detail: '选择协作模板，应用到本会话的后续任务 · /strategy' },
        {
          id: 'models',
          label: `角色模型 · ${fixed ? `已固定 ${fixed} 个角色` : 'Queen 自动选择'}`,
          detail: '设置模型和推理强度，或跟随主会话 · /hive models',
        },
        { id: 'agents', label: `成员与报告 · ${active} 个子任务进行中`, detail: '查看任务与报告，暂停、继续或取消 · /agents' },
        { id: 'steer', label: '发送指示', detail: '选择 Queen 或活跃成员，直接发送消息' },
        { id: 'queen', label: `主会话模型 · ${session.providerName}:${session.model}`, detail: '更改 Queen 的模型和推理强度 · /model' },
        ...(!controller.isRunning() ? [{ id: 'mission', label: '发起任务', detail: `使用 ${current} 策略 · /hive <目标>` }] : []),
      ]}
      onClose={close}
      onSelect={({ id }) => {
        setHighlight(id);
        setPage(id);
      }}
    />
  );
}

export function CommandPanel({ kind, session, store, controller, height }: PanelProps & { kind: OverlayKind }) {
  const [selected, setSelected] = useState<SelectEntry | null>(null);
  const [body, setBody] = useState<string | null>(null);
  const [prompt, setPrompt] = useState(false);
  const [memory, setMemory] = useState('读取记忆…');
  const close = () => store.setMeta({ overlay: null });
  const cwd = session.log.header.cwd;
  const templates = useMemo(
    () => (kind === 'swarm' || kind === 'strategy' ? sessionStrategies(session, true) : new Map()),
    [kind, session],
  );
  useEffect(() => {
    if (kind !== 'memory') return;
    let cancelled = false;
    void (session.memory.list?.({ limit: 30 }) ?? Promise.resolve([]))
      .then((facts) => {
        if (!cancelled) setMemory(facts.map((fact) => `[${fact.id}] ${fact.content}`).join('\n') || '没有记忆；输入 # 内容 保存项目说明');
      })
      .catch((err) => {
        if (!cancelled) setMemory(err instanceof Error ? err.message : '读取失败');
      });
    return () => {
      cancelled = true;
    };
  }, [kind, session]);
  if (kind === 'model' || kind === 'hive-models')
    return <ModelPanel key={kind} session={session} store={store} height={height} hive={kind === 'hive-models'} />;
  if (body !== null) return <MessagePanel title={selected?.label ?? kind} text={body} height={height} onClose={() => setBody(null)} />;
  if (kind === 'theme')
    return (
      <SelectPanel
        title="主题 · Enter 应用并保存"
        height={height}
        entries={Object.keys(THEMES).map((name) => ({
          id: name,
          label: `${name} · ${{ ember: '余烬橙', aurora: '极光青紫', daylight: '浅色终端', mono: '单色' }[name]}`,
        }))}
        initialId={store.getState().meta.theme ?? session.config.ui?.theme ?? DEFAULT_THEME.name}
        onClose={close}
        onSelect={(entry) => {
          saveConfigPatch(cwd, { ui: { theme: entry.id } });
          session.config.ui = { ...session.config.ui, theme: entry.id };
          store.setMeta({ theme: entry.id, overlay: null });
          store.addNotice('main', `主题 → ${entry.id}`, 'success');
        }}
        message="NO_COLOR / ROAST_THEME 等环境变量优先"
      />
    );
  if (kind === 'mode')
    return (
      <SelectPanel
        title="权限模式"
        height={height}
        initialId={session.permissions.mode}
        onClose={close}
        entries={MODE_CYCLE.map((mode) => ({
          id: mode,
          label: `${mode} · ${{ default: '标准审批', acceptEdits: '自动批准工作区编辑', auto: '帮我审批：高风险操作 10 秒内确认，其余自动批准', plan: '仅规划与读取', yolo: '自动批准常规操作' }[mode]}`,
        }))}
        onSelect={(entry) => {
          session.permissions.setMode(entry.id as PermissionMode);
          close();
        }}
      />
    );
  if (kind === 'compact')
    return (
      <PromptPanel
        title="压缩上下文"
        label="关注点（可留空）"
        optional
        height={height}
        onClose={close}
        onSubmit={async (focus) => {
          const saved = await session.compact(focus || undefined);
          store.addNotice('main', saved > 0 ? `已压缩上下文，约节省 ${saved} tokens` : '暂无可压缩的内容（历史轮次太少）');
          close();
        }}
      />
    );
  if (kind === 'init')
    return (
      <SelectPanel
        title="初始化项目说明"
        height={height}
        onClose={close}
        entries={[
          { id: 'analyze', label: `分析仓库并生成/更新 ${initTarget(cwd)}` },
          { id: 'create', label: `只创建空模板 ROAST.md${existsSync(join(cwd, 'ROAST.md')) ? '（已存在，不能覆盖）' : ''}` },
          { id: 'cancel', label: '返回' },
        ]}
        message={existsSync(join(cwd, 'ROAST.md')) ? 'ROAST.md 已存在' : '写入项目约定、常用命令和记忆'}
        onSelect={(entry) => {
          if (entry.id === 'cancel') return close();
          close();
          controller.runCommand(entry.id === 'create' ? '/init template' : '/init');
        }}
      />
    );
  if (kind === 'strategy') return <StrategyPanel store={store} strategies={templates} height={height} />;
  if (kind === 'swarm')
    return <HiveSettings session={session} store={store} controller={controller} height={height} templates={templates} />;
  if (kind === 'agents')
    return <AgentPicker agents={store.getState().meta.swarm} controller={controller} height={height} onClose={close} />;
  if (kind === 'skills') {
    if (selected && prompt)
      return (
        <PromptPanel
          title={selected.label}
          label="技能参数（可留空）"
          optional
          height={height}
          onClose={() => setPrompt(false)}
          onSubmit={(text) => {
            close();
            controller.submit(skillPrompt(selected.id, text), `/${selected.id} ${text}`);
          }}
        />
      );
    return (
      <SelectPanel
        title="技能 · 选择并运行"
        height={height}
        entries={session.skills.list().map((skill) => ({ id: skill.name, label: `${skill.name} · ${skill.description}` }))}
        searchable
        initialId={selected?.id}
        onClose={close}
        onSelect={(entry) => {
          setSelected(entry);
          setPrompt(true);
        }}
      />
    );
  }
  if (kind === 'board' || kind === 'mcp') {
    const entries =
      kind === 'board'
        ? session.swarm.board.list('/').map((entry) => ({ id: entry.key, label: `${entry.key} · v${entry.version} · ${entry.chars} 字` }))
        : session.mcpStatus().map((entry) => ({ id: entry.name, label: `${entry.name} · ${entry.state} · ${entry.toolCount} 个工具` }));
    return (
      <SelectPanel
        title={kind === 'board' ? '黑板 · 查看完整内容' : 'MCP · 连接状态'}
        entries={entries}
        height={height}
        searchable
        onClose={close}
        onSelect={(entry) => {
          setSelected(entry);
          const value =
            kind === 'board' ? session.swarm.board.read(entry.id)?.value : session.mcpStatus().find((status) => status.name === entry.id);
          setBody(typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? '条目已删除'));
        }}
      />
    );
  }
  if (kind === 'memory' && prompt)
    return (
      <PromptPanel
        title="检索记忆"
        label="关键词"
        height={height}
        onClose={() => setPrompt(false)}
        onSubmit={async (query) => {
          const facts = await session.memory.recall(query);
          setSelected({ id: query, label: `记忆 · ${query}` });
          setBody(facts.map((fact) => `[${fact.id}] ${fact.content}`).join('\n') || '没有匹配的记忆');
          setPrompt(false);
        }}
      />
    );
  if (kind === 'memory')
    return (
      <SelectPanel
        title="项目记忆"
        height={height}
        onClose={close}
        entries={[
          { id: 'list', label: '查看记忆' },
          { id: 'search', label: '关键词检索' },
        ]}
        onSelect={(entry) => {
          setSelected(entry);
          if (entry.id === 'search') setPrompt(true);
          else setBody(memory);
        }}
      />
    );
  const usage = store.getState().agents['main']!.totalUsage,
    cost = session.cost();
  if (kind === 'cost' && session.costBreakdown)
    return <MessagePanel title="用量与费用" text={formatUsageBreakdown(session.costBreakdown())} height={height} onClose={close} />;
  const text =
    kind === 'cost'
      ? `输入 ${usage.input + usage.cacheRead}\n缓存命中 ${usage.cacheRead}\n输出 ${usage.output}\n缓存写入 ${usage.cacheWrite}\n${cost === null ? '部分模型缺少 pricing，无法完整估算费用' : `约 ${formatCost(cost)}`}`
      : kind === 'todo'
        ? renderTodos(store.getState().agents['main']!.todos)
        : session.log.path;
  return (
    <MessagePanel
      title={{ cost: '用量与费用', todo: '待办清单', logs: '本次运行日志' }[kind as 'cost' | 'todo' | 'logs'] ?? kind}
      text={text}
      height={height}
      onClose={close}
    />
  );
}
