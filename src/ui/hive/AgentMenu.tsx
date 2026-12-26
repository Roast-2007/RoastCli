import { useState } from 'react';
import { agentLabel, type AgentInfo } from '../../swarm/types.js';
import type { UiController } from '../controller.js';
import { MessagePanel, PromptPanel } from '../components/MessagePanel.js';
import { SelectPanel } from '../components/SelectPanel.js';

export function canSteer(agent: AgentInfo) {
  return !agent.restored && (agent.id === 'main' || ['queued', 'running', 'waiting', 'paused'].includes(agent.state));
}

function status(agent: AgentInfo, running: boolean) {
  if (agent.restored) return '历史成员';
  if (agent.id === 'main' && !running) return '空闲';
  if (agent.report?.status === 'changes_requested') return '需要修改';
  if (agent.report?.status === 'partial') return '部分完成';
  return (
    agent.waitingFor ??
    {
      queued: '排队中',
      running: '运行中',
      waiting: '等待中',
      paused: '已暂停',
      done: '已完成',
      failed: '失败',
      cancelled: '已取消',
    }[agent.state]
  );
}

interface MenuProps {
  height: number;
  controller: UiController;
  quick?: boolean;
  onClose(): void;
}

export function AgentMenu({
  agent,
  height,
  controller,
  quick = false,
  onAction,
  onClose,
}: MenuProps & { agent: AgentInfo; onAction?(action: 'output' | 'diff'): void }) {
  const [page, setPage] = useState('');
  const [highlight, setHighlight] = useState<string>();
  const name = agent.id === 'main' ? 'queen' : agentLabel(agent);
  const canEdit = canSteer(agent);
  const active = canEdit && (agent.id !== 'main' || controller.isRunning());
  const state = status(agent, controller.isRunning());
  const back = () => setPage('');
  if (page === 'detail')
    return (
      <MessagePanel
        title={`${name} · ${agent.role} · ${state}`}
        text={`${agent.model}${agent.reasoningEffort ? ` · ${agent.reasoningEffort}` : ''}\n\n任务\n${agent.brief}\n\n报告\n${agent.report?.summary || '尚无报告'}`}
        height={height}
        onClose={back}
      />
    );
  if (quick || page === 'steer')
    return (
      <PromptPanel
        title={`发送指示 · ${name}`}
        label={`${state} · 指示内容`}
        height={height}
        onClose={quick ? onClose : back}
        onSubmit={(text) => {
          if (!canEdit) throw new Error('成员已结束，无法发送指示');
          const result = controller.steerAgent(agent.id, text);
          if (result.startsWith('发送失败')) throw new Error(result);
          controller.toast(result, 'success');
          onClose();
        }}
      />
    );
  if (page === 'cancel' && active)
    return (
      <SelectPanel
        key="confirm"
        title={`确认取消 ${name} 及其子树？`}
        height={height}
        entries={[
          { id: 'back', label: '返回' },
          { id: 'cancel', label: '确认取消' },
        ]}
        onClose={back}
        onSelect={(entry) => {
          if (entry.id === 'cancel') {
            controller.cancelAgent(agent.id);
            onClose();
          } else back();
        }}
      />
    );
  const detail = { id: 'detail', label: '查看完整任务与报告' };
  return (
    <SelectPanel
      key="actions"
      title={`${name} · ${agent.role} · ${state}`}
      height={height}
      searchable
      initialId={highlight}
      message={`${agent.model} · ${agent.brief}`}
      entries={[
        ...(onAction
          ? [
              { id: 'output', label: '查看输出' },
              { id: 'diff', label: '查看改动' },
            ]
          : [detail]),
        ...(canEdit ? [{ id: 'steer', label: '发送指示' }] : []),
        ...(active
          ? [
              { id: 'pause', label: agent.state === 'paused' ? '继续执行' : '暂停执行' },
              { id: 'cancel', label: '取消任务与子任务（需确认）' },
            ]
          : []),
        ...(onAction ? [detail] : []),
      ]}
      onClose={onClose}
      onSelect={({ id }) => {
        if (id === 'output' || id === 'diff') return onAction?.(id);
        if (id === 'pause') {
          controller.toast(controller.togglePause(agent.id));
          return onClose();
        }
        setHighlight(id);
        setPage(id);
      }}
    />
  );
}

export function AgentPicker({ agents, height, controller, quick, onClose }: MenuProps & { agents: AgentInfo[] }) {
  const [selected, setSelected] = useState<string>();
  const [highlight, setHighlight] = useState<string>();
  const agent = agents.find((item) => item.id === selected);
  if (agent)
    return (
      <AgentMenu
        key={agent.id}
        agent={agent}
        height={height}
        controller={controller}
        quick={quick}
        onClose={() => setSelected(undefined)}
      />
    );
  return (
    <SelectPanel
      searchable
      title={quick ? '发送指示 · 选择成员' : 'Hive · 成员'}
      height={height}
      initialId={highlight}
      entries={(quick ? agents.filter(canSteer) : agents).map((item) => ({
        id: item.id,
        label: `${agentLabel(item)} · ${item.role} · ${status(item, controller.isRunning())} · ${item.brief}`,
        detail: `${item.model} · ${item.state} · ${item.brief}`,
      }))}
      onClose={onClose}
      onSelect={(entry) => {
        setHighlight(entry.id);
        setSelected(entry.id);
      }}
    />
  );
}
