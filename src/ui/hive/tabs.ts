import { displayWidth, truncateDisplay } from '../../core/text-width.js';

export const TABS = ['计划', '输出', '改动', '消息', '黑板', '用量', '信号'] as const;

// Preserve the original shortcut order. The split view puts signals after changes.
export function missionTabOrder(signals: boolean, narrow: boolean) {
  return narrow ? [0, 1, 2, 3, 4, 5, 6] : signals ? [0, 1, 2, 6, 3, 4, 5] : [0, 1, 2, 3, 4, 5];
}

export function missionTabs(width: number, tab: number, signals = false, ascii = false, narrow = false) {
  const order = missionTabOrder(signals, narrow || (!signals && tab === 6));
  if (width < 1) return [];
  const cell = displayWidth(TABS[0]);
  const pad = width >= (cell + 3) * order.length - 1 ? ' ' : '';
  const count = pad ? order.length : Math.max(1, Math.floor((width - 1) / (cell + 1)));
  const active = order.indexOf(tab);
  // Keep the active tab visible with neighbours on both sides when possible.
  const start = Math.max(0, Math.min(active - Math.floor(count / 2), order.length - count));
  let x = 0;
  return order.slice(start, start + count).map((value, i) => {
    // A visible marker still identifies the current tab with colour disabled.
    const text =
      tab === value && width >= cell + 2 ? `[${TABS[value]}]` : truncateDisplay(`${pad}${TABS[value]}${pad}`, width, ascii ? '.' : '…');
    const item = { tab: value, index: start + i, text, x, width: displayWidth(text), separator: ascii ? '|' : '│' };
    x += item.width + 1;
    return item;
  });
}

export function tabMemberSuffix(width: number, tab: number, member?: string, offset = 0) {
  const info = offset ? ` · 已上翻 ${offset} 行` : '';
  const agent = (tab === 1 || tab === 2) && member ? ` · ${member}` : '';
  return truncateDisplay(info + agent, Math.max(0, Math.min(Math.floor(width / 2), width - 10)));
}
