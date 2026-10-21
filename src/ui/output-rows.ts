import type { DiffMeta } from '../tools/file-ops.js';
import { terminalText } from '../core/terminal-text.js';
import { displayWidth, truncateDisplay } from '../core/text-width.js';
import { argSummary } from './components/ToolCard.js';
import { compactNumber } from './hive/status.js';
import { markdownRows, wrapSpans, type Span } from './markdown/rows.js';
import type { AgentView, DisplayItem, ToolView } from './store/reducer.js';
import type { ThinkingView } from './thinking.js';

export interface OutputRow {
  spans: Span[];
  callId?: string;
  /** 思考条目 id：单击切换展开 */
  thinkId?: number;
}
const s = (text: string, color?: Span['color'], dim = false): Span => ({ text: terminalText(text), color, dim });
const output = (rows: Span[][], callId?: string, thinkId?: number): OutputRow[] =>
  rows.map((spans) => ({
    spans: spans.map((part) => ({ ...part, text: terminalText(part.text) })),
    ...(callId ? { callId } : {}),
    ...(thinkId !== undefined ? { thinkId } : {}),
  }));
/** 流式思考与停留期显示的尾部行数 */
const THINKING_TAIL = 6,
  COMPACT_THINKING_TAIL = 2;
type ThinkingMode = 'open' | 'linger' | 'closed';
type Reasoning = Extract<DisplayItem, { kind: 'reasoning' }>;

function thoughtGutter(rows: Span[][], ascii: boolean): Span[][] {
  return rows.map((row) => [s(ascii ? '| ' : '│ ', 'muted', true), ...row.map((part) => ({ ...part, dim: true, italic: true }))]);
}
/** 只取文本尾部换行，流式时每帧不必重排整段思考 */
function thoughtTail(text: string, width: number, count: number, ascii: boolean): Span[][] {
  const recent = text.slice(-Math.max(400, count * width * 3));
  const rows = terminalText(recent)
    .split('\n')
    .filter((line) => line.trim())
    .flatMap((line) => wrapSpans([s(line.trim())], Math.max(1, width - 2)));
  return thoughtGutter(rows.slice(-count), ascii);
}
function thoughtLabel(item: { text: string; durationMs?: number }, ascii: boolean, open: boolean): string {
  const facts = [item.durationMs ? `${(item.durationMs / 1000).toFixed(1)}s` : '', `${compactNumber(item.text.length)} 字`].filter(Boolean);
  return `${open ? (ascii ? 'v' : '▾') : ascii ? '>' : '▸'} 思考 · ${facts.join(' · ')}`;
}
function reasoningRows(item: Reasoning, width: number, ascii: boolean, compact: boolean, mode: ThinkingMode): OutputRow[] {
  const label = thoughtLabel(item, ascii, mode !== 'closed');
  if (mode === 'closed') {
    const room = width - displayWidth(label) - 2;
    const preview = room >= 6 ? truncateDisplay(item.text.replace(/\s+/g, ' ').trim(), room) : '';
    const spans = [
      s(truncateDisplay(label, width), 'muted'),
      ...(preview ? [{ ...s(`  ${preview}`, undefined, true), italic: true }] : []),
    ];
    return output([wrapSpans(spans, width)[0]!], undefined, item.id);
  }
  const body =
    mode === 'linger'
      ? thoughtTail(item.text, width, compact ? COMPACT_THINKING_TAIL : THINKING_TAIL, ascii)
      : thoughtGutter(markdownRows(item.text, Math.max(1, width - 2), ascii, 0), ascii);
  return output([...wrapSpans([s(label, 'muted')], width), ...body], undefined, item.id);
}
function toolRows(tool: ToolView, width: number, ascii: boolean, compact: boolean): OutputRow[] {
  const icon =
    tool.status === 'done'
      ? ascii
        ? '+'
        : '✓'
      : tool.status === 'error'
        ? ascii
          ? 'x'
          : '✗'
        : tool.status === 'interrupted'
          ? ascii
            ? '-'
            : '⊘'
          : ascii
            ? '*'
            : '◌';
  const diff = tool.metadata?.['diff'] as DiffMeta | undefined;
  const rows = wrapSpans(
    [
      s(`${icon} `, tool.status === 'error' ? 'danger' : tool.status === 'done' ? 'success' : 'accent'),
      { ...s(tool.name, 'tool'), bold: true },
      s(` ${argSummary(tool.name, tool.args)}`),
      ...(diff ? [s(` +${diff.added} -${diff.removed}`, 'success')] : []),
      s(tool.status === 'running' ? '' : ` · ${(tool.durationMs / 1000).toFixed(1)}s`, undefined, true),
    ],
    width,
  );
  // 错误与实时输出缩进到工具行之下，和 diff 预览对齐
  const indent = (sub: Span[][]) => (width > 4 ? sub.map((row) => [s('  '), ...row]) : sub);
  const inner = width > 4 ? width - 2 : width;
  if (tool.status === 'error' && tool.preview) {
    const error = indent(wrapSpans([s(tool.preview, 'danger')], inner));
    rows.push(...(compact ? error.slice(0, 1) : error));
  }
  if (tool.status === 'running' && tool.live) {
    const live = indent(
      terminalText(tool.live)
        .split('\n')
        .filter(Boolean)
        .slice(-4)
        .flatMap((line) => wrapSpans([s(line, undefined, true)], inner)),
    );
    rows.push(...(compact ? live.slice(-2) : live));
  }
  if (!compact && diff && tool.status === 'done') {
    const lines = diff.hunks.flatMap((h) => h.lines);
    for (const line of lines.slice(0, 24))
      rows.push(
        ...wrapSpans(
          [s(`  ${line}`, line.startsWith('+') ? 'success' : line.startsWith('-') ? 'danger' : undefined, line.startsWith(' '))],
          width,
        ),
      );
    if (lines.length > 24 || diff.truncated) rows.push([s('… Ctrl+O 查看完整工具输出', undefined, true)]);
  }
  return output(rows, tool.callId);
}
function toolGroupRows(tools: ToolView[], width: number, ascii: boolean): OutputRow[] {
  const names = tools.map((tool) => argSummary(tool.name, tool.args)).filter(Boolean);
  const duration = tools.reduce((sum, tool) => sum + tool.durationMs, 0);
  const spans = [
    s(`${ascii ? '+' : '✓'} `, 'success'),
    { ...s(tools[0]!.name, 'tool'), bold: true },
    s(` ×${tools.length}`, 'tool'),
    s(` · ${(duration / 1000).toFixed(1)}s`, undefined, true),
    s(` ${names.join(ascii ? ', ' : ' · ')}`, undefined, true),
  ];
  // 同类只读工具合成一行；双击打开第一个，详情里 ←→ 逐个查看
  const fits = wrapSpans(spans, width).length === 1;
  return output([fits ? spans : [...wrapSpans(spans, Math.max(1, width - 1))[0]!, s('…', undefined, true)]], tools[0]!.callId);
}
export function itemOutputRows(
  item: DisplayItem,
  width: number,
  ascii = false,
  spacing = 1,
  compact = false,
  thinking: ThinkingMode = 'closed',
): OutputRow[] {
  switch (item.kind) {
    case 'mission':
      return output(
        wrapSpans(
          [{ ...s(`${ascii ? '*' : '⬡'} 任务 #${item.missionId.slice(1)} · ${item.strategy} · ${item.goal}`, 'user'), bold: true }],
          width,
        ),
      );
    case 'user':
      return output([[], ...wrapSpans([{ ...s(`${ascii ? '>' : '›'} ${item.text}`, 'user'), bold: true }], width)]);
    case 'markdown':
      return [
        ...output(markdownRows(item.text, width, ascii, compact ? 0 : spacing)),
        ...(item.partial ? output(wrapSpans([s('（已中断，未发送给模型）', undefined, true)], width)) : []),
      ];
    case 'reasoning':
      return reasoningRows(item, width, ascii, compact, thinking);
    case 'notice':
      return item.quiet
        ? []
        : output(
            wrapSpans(
              [
                s(
                  `${ascii ? '*' : '•'} ${item.text}`,
                  item.tone === 'error' ? 'danger' : item.tone === 'warn' ? 'warn' : item.tone === 'success' ? 'success' : 'info',
                ),
              ],
              width,
            ),
          );
    case 'tool':
      return toolRows(item.tool, width, ascii, compact);
    case 'tool-group':
      return toolGroupRows(item.tools, width, ascii);
    case 'turn-summary':
      return output(
        wrapSpans(
          [
            s(
              `${ascii ? '*' : '✻'} 用时 ${(item.durationMs / 1000).toFixed(1)}s · ${ascii ? '^' : '↑'}${compactNumber(item.usage.input + item.usage.cacheRead)} ${ascii ? 'v' : '↓'}${compactNumber(item.usage.output)}${item.reason === 'completed' ? '' : item.reason === 'aborted' ? ' · 已中断' : item.reason === 'max-steps' ? ' · 步数上限' : ' · 出错'}`,
              undefined,
              true,
            ),
          ],
          width,
        ),
      );
  }
}
/** 流式思考：标题加滚动的尾部几行 */
function liveThinkingRows(text: string, width: number, ascii: boolean, compact: boolean): OutputRow[] {
  return output([
    ...wrapSpans([s(`${ascii ? '*' : '✻'} 思考中 · ${compactNumber(text.length)} 字`, 'accent')], width),
    ...thoughtTail(text, width, compact ? COMPACT_THINKING_TAIL : THINKING_TAIL, ascii),
  ]);
}
function thinkingMode(item: DisplayItem, thinking?: ThinkingView): ThinkingMode {
  if (item.kind !== 'reasoning') return 'closed';
  return thinking?.open?.(item.id) ? 'open' : thinking?.lingering?.has(item.id) ? 'linger' : 'closed';
}
/** 不可变条目按 WeakMap 缓存；换宽度或切换排版时重算，思考条目另按展开状态区分。 */
export function createOutputRows() {
  let cache = new WeakMap<DisplayItem, { mode: ThinkingMode; rows: OutputRow[] }>(),
    signature = '';
  return (
    view: AgentView,
    width: number,
    ascii: boolean,
    spacing = 1,
    after = 0,
    compact = false,
    thinking?: ThinkingView,
  ): OutputRow[] => {
    const next = `${width}:${ascii}:${spacing}:${compact}`;
    if (signature !== next) {
      signature = next;
      cache = new WeakMap();
    }
    const rows: OutputRow[] = [];
    for (const item of view.items) {
      if (item.id <= after) continue;
      const mode = thinkingMode(item, thinking);
      let block = cache.get(item);
      if (!block || block.mode !== mode) {
        block = { mode, rows: itemOutputRows(item, width, ascii, spacing, compact, mode) };
        cache.set(item, block);
      }
      rows.push(...block.rows);
    }
    if (view.reasoning.trim()) rows.push(...liveThinkingRows(view.reasoning, width, ascii, compact));
    if (view.pending) rows.push(...output(markdownRows(view.pending, width, ascii, compact ? 0 : spacing)));
    for (const tool of view.tools) rows.push(...toolRows(tool, width, ascii, compact));
    if (view.running && !view.reasoning.trim() && !view.pending && !view.tools.length)
      rows.push({ spans: [s(`${ascii ? '*' : '✻'} 等待模型响应…`, 'accent')] });
    return rows;
  };
}
export function outputPadding(columns: number, configured?: number): number {
  return Math.min(configured ?? (columns >= 60 ? 2 : columns >= 30 ? 1 : 0), Math.max(0, Math.floor((columns - 12) / 2)));
}
