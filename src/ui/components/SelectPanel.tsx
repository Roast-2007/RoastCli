import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useBoxMetrics, useCursor, useInput, usePaste, type DOMElement } from 'ink';
import { terminalText } from '../../core/terminal-text.js';
import { displayWidth, graphemes, previousBoundary, truncateDisplay } from '../../core/text-width.js';
import { absoluteOrigin } from '../input/cursor.js';
import { searchMenu } from '../input/menu-search.js';
import { motionColor, useEntrance } from '../motion.js';
import { parseMouse, createDoubleClick } from '../mouse.js';
import { panelLayout } from '../scroll.js';
import { useGlyphs, useTerminal } from '../terminal.js';
import { isTerminalReply } from '../terminal-replies.js';
import { useTheme } from '../theme.js';
import { useViewport } from '../viewport.js';

export interface SelectEntry {
  id: string;
  label: string;
  detail?: string;
}
type Action = (entry: SelectEntry) => void | Promise<void>;
interface Props {
  title: string;
  entries: SelectEntry[];
  height: number;
  onSelect: Action;
  onClose(): void;
  initialId?: string;
  message?: string;
  footer?: string;
  onRefresh?(): void;
  onSave?(): void;
  onAdjust?(entry: SelectEntry, delta: number): void;
  searchable?: boolean;
  fuzzy?: boolean;
}
const oneLine = (text: string) => terminalText(text).replace(/\s+/g, ' ');
const fields = (entry: SelectEntry): [string, string?] => [oneLine(entry.label), entry.detail && oneLine(entry.detail)];
const clamp = (n: number, max: number) => Math.max(0, Math.min(n, max));
function suffix(text: string, width: number) {
  if (displayWidth(text) <= width) return text;
  let tail = '';
  for (const { text: char } of graphemes(text).reverse()) {
    width -= displayWidth(char);
    if (width < 0) break;
    tail = char + tail;
  }
  return tail;
}

/** Keyboard and mouse share a selection by identity, including while remote results arrive. */
export function SelectPanel({
  title,
  entries,
  height,
  onSelect,
  onClose,
  initialId,
  message,
  footer,
  onRefresh,
  onSave,
  onAdjust,
  searchable = false,
  fuzzy = false,
}: Props) {
  const theme = useTheme(),
    glyph = useGlyphs(),
    { ascii, mouse } = useTerminal();
  const { columns } = useViewport();
  const [state, render] = useState({ query: '', selected: initialId ?? entries[0]?.id ?? '', offset: 0 });
  // Ink may deliver multiple inputs before React renders again.
  const current = useRef(state);
  const update = (patch: Partial<typeof state>) => {
    current.current = { ...current.current, ...patch };
    render(current.current);
  };
  const [error, setError] = useState('');
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const box = useRef<DOMElement>(null),
    doubleClick = useRef(createDoubleClick());
  useBoxMetrics(box);
  const { setCursorPosition } = useCursor();
  const { query, selected, offset } = state;
  const items = useMemo(() => searchMenu(entries, query, fields, fuzzy), [entries, query, fuzzy]);
  const index = Math.max(
    0,
    items.findIndex((item) => item.id === selected),
  );
  const layout = panelLayout(height, columns, Number(searchable) + Number(Boolean(error || message)));
  const { border, header, extra, width } = layout;
  // Keep row coordinates stable as search narrows. Short menus can show the
  // reason for each choice without another click or a distant status line.
  const hasDetails = entries.some((entry) => !!entry.detail);
  const stride = hasDetails && entries.length > 1 && layout.count >= entries.length * 2 ? 2 : 1;
  const inline = hasDetails && stride === 1 && width >= 82;
  const preview = hasDetails && stride === 1 && layout.count >= 5;
  const count = Math.floor((layout.count - Number(preview)) / stride);
  const reveal = (pos: number, first: number, size: number) => clamp(Math.max(pos - count + 1, Math.min(pos, first)), size - count);
  const first = reveal(index, offset, items.length);
  const active = items[index];
  const accent = motionColor(theme.border, theme.accent, useEntrance(title));
  const selection = motionColor(theme.accent, theme.accent2, useEntrance(active?.id, 144));
  const canSearch = searchable && extra > 0;
  const searchPrefix = width > 12 ? '搜索  ' : '/ ';
  const visible = suffix(query, width - displayWidth(searchPrefix) - 1);
  // Ink reads the cursor during the insertion phase, before layout effects.
  const caretOrigin = canSearch ? absoluteOrigin(box.current) : null;
  setCursorPosition(
    caretOrigin
      ? {
          x: caretOrigin.x + Number(border) * 2 + Math.min(width - 1, displayWidth(searchPrefix + visible)),
          y: caretOrigin.y + Number(border) + header,
        }
      : undefined,
  );
  useLayoutEffect(() => {
    if (current.current !== state) return;
    const id = active?.id ?? '';
    if (first !== offset || id !== selected) update({ offset: first, selected: id });
  }, [first, offset, state, active?.id, selected]);
  const updateQuery = (value: string) => {
    if (pending.current) return;
    setError('');
    doubleClick.current = createDoubleClick();
    update({ query: value, selected: '', offset: 0 });
  };
  const search = (text: string) => updateQuery((current.current.query + oneLine(text)).slice(0, 1024));
  usePaste(search, { isActive: searchable });
  const perform = (run: () => void | Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    setError('');
    const fail = (e: unknown) => setError(e instanceof Error ? e.message : '操作失败');
    try {
      const result = run();
      if (result) {
        setBusy(true);
        void result.catch(fail).finally(() => {
          pending.current = false;
          setBusy(false);
        });
        return;
      }
    } catch (e) {
      fail(e);
    }
    queueMicrotask(() => {
      pending.current = false;
    });
  };
  useInput((input, key) => {
    if (key.eventType === 'release' || isTerminalReply(input)) return;
    if (key.escape || (key.ctrl && input === 'c')) return onClose();
    if (pending.current) return;
    if (key.ctrl && input === 'r' && onRefresh) return perform(onRefresh);
    if (key.ctrl && input === 's' && onSave) return perform(onSave);
    const live = current.current;
    const list = live.query === query ? items : searchMenu(entries, live.query, fields, fuzzy);
    let pos = Math.max(
      0,
      list.findIndex((item) => item.id === live.selected),
    );
    let start = reveal(pos, live.offset, list.length);
    const move = (next: number, top = start) => {
      setError('');
      pos = clamp(next, list.length - 1);
      start = reveal(pos, top, list.length);
      update({ selected: list[pos]?.id ?? '', offset: start });
    };
    const events = parseMouse(input);
    if (events.length) {
      const origin = absoluteOrigin(box.current);
      if (mouse === false || !origin) return;
      for (const event of events) {
        const x = event.x - origin.x,
          y = event.y - origin.y;
        if (x < 0 || x >= columns || y < 0 || y >= height || event.shift) continue;
        if (event.kind === 'wheel') {
          const delta = event.delta ?? 0;
          move(pos + delta, start + delta);
          continue;
        }
        if (event.kind !== 'press' || event.button !== 'left') continue;
        const row = Math.floor((y - Number(border) - header - extra) / stride);
        const item = row >= 0 && row < count ? list[start + row] : undefined;
        if (!item) continue;
        move(start + row);
        if (doubleClick.current(item.id)) return perform(() => onSelect(item));
      }
      return;
    }
    if (key.tab && list.length) return move((pos + (key.shift ? -1 : 1) + list.length) % list.length);
    if (key.upArrow) return move(pos - 1);
    if (key.downArrow) return move(pos + 1);
    if (key.pageUp) return move(pos - count);
    if (key.pageDown) return move(pos + count);
    if (key.home) return move(0);
    if (key.end) return move(list.length - 1);
    const entry = list[pos];
    if (entry && key.return) return perform(() => onSelect(entry));
    if (entry && onAdjust && (key.leftArrow || key.rightArrow)) return onAdjust(entry, key.leftArrow ? -1 : 1);
    if (!searchable) return;
    if (key.backspace || key.delete) return updateQuery(live.query.slice(0, previousBoundary(live.query, live.query.length)));
    if (key.ctrl && input === 'u') return updateQuery('');
    if (input && !key.ctrl && !key.meta) search(input);
  });
  const showNotice = extra > Number(searchable);
  const position = items.length ? `${index + 1}/${items.length}` : '0';
  const hints =
    footer ??
    `${ascii ? '^/v' : '↑↓'} 选择 · Enter 确认 · Esc 返回${onRefresh ? ' · Ctrl+R 刷新' : ''}${items.length > count ? ' · PgUp/PgDn 翻页' : ''}`;
  return (
    <Box
      ref={box}
      width={columns}
      height={height}
      flexDirection="column"
      flexShrink={0}
      overflow="hidden"
      borderStyle={border ? (ascii ? 'classic' : 'round') : undefined}
      borderColor={accent}
      paddingX={border ? 1 : 0}
    >
      {header ? (
        <Box height={1} flexShrink={0} justifyContent="space-between">
          <Text bold color={accent} wrap="truncate-end">
            {truncateDisplay(oneLine(title), width >= 22 ? width - position.length - 2 : width)}
          </Text>
          {width >= 22 ? <Text color={theme.muted}>{position}</Text> : null}
        </Box>
      ) : null}
      {canSearch ? (
        <Text wrap="truncate-end">
          <Text color={theme.accent}>{searchPrefix}</Text>
          {visible}
          <Text inverse> </Text>
          {!query ? <Text dimColor> 输入关键词</Text> : null}
        </Text>
      ) : null}
      {showNotice && (error || message) ? (
        <Text color={error ? theme.danger : theme.muted} wrap="truncate-end">
          {oneLine(error || message!)}
        </Text>
      ) : null}
      <Box height={layout.count - Number(preview)} flexShrink={0} flexDirection="column" overflow="hidden">
        {items.length ? (
          items.slice(first, first + count).map((entry, i) => {
            const focused = i + first === index;
            const label = oneLine(entry.label),
              detail = entry.detail && oneLine(entry.detail);
            const rightAt = Math.min(52, Math.floor(width * 0.48));
            const space = rightAt - displayWidth(label) - 2;
            return (
              <Box key={entry.id} height={stride} flexShrink={0} flexDirection="column">
                <Text wrap="truncate-end">
                  <Text color={focused ? selection : undefined} bold={focused}>
                    {focused ? `${glyph.pointer} ` : '  '}
                    <Text inverse={focused}>{label}</Text>
                  </Text>
                  {inline && space >= 2 && detail && !label.includes(detail) ? (
                    <Text color={theme.muted}>
                      {' '.repeat(space)}
                      {detail}
                    </Text>
                  ) : null}
                </Text>
                {stride === 2 ? (
                  <Text color={focused ? theme.info : theme.muted} wrap="truncate-end">
                    {detail && !label.includes(detail) ? '  ' + detail : ' '}
                  </Text>
                ) : null}
              </Box>
            );
          })
        ) : (
          <Text dimColor wrap="truncate-end">
            没有匹配项{query ? ' · Ctrl+U 清空搜索' : onRefresh ? ' · Ctrl+R 重试' : ''}
          </Text>
        )}
      </Box>
      {preview ? (
        <Text wrap="truncate-end" color={theme.info}>
          {active?.detail ? oneLine(active.detail) : active ? oneLine(active.label) : ' '}
        </Text>
      ) : null}
      {layout.footer ? (
        <Text color={error && !showNotice ? theme.danger : theme.muted} wrap="truncate-end">
          {error && !showNotice ? oneLine(error) : busy ? '处理中…' : hints}
        </Text>
      ) : null}
    </Box>
  );
}
