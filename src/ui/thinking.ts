/**
 * 思考过程的显示状态：流式时滚动显示尾部，结束后停留片刻再折叠成一行；
 * 单击折叠行或 Ctrl+T 展开全文。展开状态存在 UiMeta，Deck 与 Chat 共用。
 */
import { useEffect, useMemo, useState } from 'react';
import type { AgentView } from './store/reducer.js';

/** 思考结束后保持展开的时长 */
export const THINKING_LINGER_MS = 1500;
/** 只检查最近的若干条目，长会话不必每帧扫描全部历史 */
const RECENT_ITEMS = 24;

export interface ThinkingState {
  /** 全局默认：true 时所有思考展开 */
  expand: boolean;
  /** 与全局默认相反的条目，键为 `${agentId}:${itemId}` */
  toggled: readonly string[];
}

export interface ThinkingView {
  open?(id: number): boolean;
  lingering?: ReadonlySet<number>;
}

export const thinkingKey = (agentId: string, id: number) => `${agentId}:${id}`;

export function thinkingOpen(state: ThinkingState, agentId: string, id: number): boolean {
  return state.expand !== state.toggled.includes(thinkingKey(agentId, id));
}

export function toggleThinkingItem(state: ThinkingState, agentId: string, id: number): ThinkingState {
  const key = thinkingKey(agentId, id);
  return { ...state, toggled: state.toggled.includes(key) ? state.toggled.filter((k) => k !== key) : [...state.toggled, key] };
}

export function toggleThinkingAll(state: ThinkingState): ThinkingState {
  return { expand: !state.expand, toggled: [] };
}

export function thinkingState(meta: { thinking?: ThinkingState }, configured?: 'collapse' | 'expand'): ThinkingState {
  return meta.thinking ?? { expand: configured === 'expand', toggled: [] };
}

/** 仍在停留期的思考条目 id 与最早的到期时刻 */
export function lingeringThoughts(view: AgentView | undefined, now: number): { ids: number[]; until: number } {
  const ids: number[] = [];
  let until = Number.POSITIVE_INFINITY;
  for (const item of view?.items.slice(-RECENT_ITEMS) ?? []) {
    if (item.kind !== 'reasoning' || item.endedAt === undefined) continue;
    const end = item.endedAt + THINKING_LINGER_MS;
    if (end <= now) continue;
    ids.push(item.id);
    until = Math.min(until, end);
  }
  return { ids, until };
}

/** 返回停留中的条目；到期时自动重绘，让它们折叠 */
export function useThinkingLinger(view: AgentView | undefined): ReadonlySet<number> {
  const [, setTick] = useState(0);
  const { ids, until } = lingeringThoughts(view, Date.now());
  const key = ids.join(',');
  useEffect(() => {
    if (!key) return;
    const timer = setTimeout(() => setTick((n) => n + 1), Math.max(0, until - Date.now()) + 16);
    return () => clearTimeout(timer);
  }, [key, until]);
  return useMemo(() => new Set(key ? key.split(',').map(Number) : []), [key]);
}
