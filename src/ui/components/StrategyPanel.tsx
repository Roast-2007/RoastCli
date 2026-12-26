import { useRef, useState } from 'react';
import { Box, Text, useBoxMetrics, useInput, type DOMElement } from 'ink';
import { terminalText } from '../../core/terminal-text.js';
import { displayWidth, truncateDisplay } from '../../core/text-width.js';
import type { UiStore } from '../store/store.js';
import type { HiveStrategy } from '../../swarm/strategies.js';
import { DEFAULT_N, strategyUsesN, substitute } from '../../swarm/strategies.js';
import { absoluteOrigin } from '../input/cursor.js';
import { motionColor, useEntrance } from '../motion.js';
import { parseMouse } from '../mouse.js';
import { panelLayout } from '../scroll.js';
import { setStrategy } from '../strategy.js';
import { useTerminal } from '../terminal.js';
import { useTheme } from '../theme.js';
import { useViewport } from '../viewport.js';
import { SelectPanel } from './SelectPanel.js';

function preview(strategy: HiveStrategy, n: number) {
  return terminalText(substitute(strategy.description || strategy.playbook, { n: String(n) })).replace(/\s+/g, ' ');
}

function Parallelism({
  strategy,
  initial,
  height,
  onBack,
  onApply,
}: {
  strategy: HiveStrategy;
  initial: number;
  height: number;
  onBack(): void;
  onApply(n: number): void;
}) {
  const theme = useTheme(),
    { ascii, mouse } = useTerminal(),
    { columns } = useViewport();
  const { border, width, header, footer, count } = panelLayout(height, columns);
  const [n, setN] = useState(initial);
  const current = useRef(n);
  const controls = useRef<DOMElement>(null);
  useBoxMetrics(controls);
  const accent = motionColor(theme.accent2, theme.accent, useEntrance(n));
  const adjust = (value: number) => {
    current.current = Math.max(2, Math.min(8, value));
    setN(current.current);
  };
  const compact = width < 9;
  const minus = compact ? '-' : '[-] ',
    plus = compact ? '+' : ' [+]';
  const track = width >= 20 ? `  ${(ascii ? '#' : '●').repeat(n)}${(ascii ? '-' : '○').repeat(8 - n)}` : '';
  const apply = width >= 29 ? '  [应用]' : '';
  const trackX = minus.length + 1 + plus.length + 2;
  const applyX = displayWidth(minus + n + plus + track) + 2;
  useInput((input, key) => {
    if (key.eventType === 'release') return;
    if (key.escape || (key.ctrl && input === 'c')) return onBack();
    if (key.return) return onApply(current.current);
    if (key.home) return adjust(2);
    if (key.end) return adjust(8);
    if (key.leftArrow || key.downArrow || input === '-') return adjust(current.current - 1);
    if (key.rightArrow || key.upArrow || input === '+') return adjust(current.current + 1);
    if (/^[2-8]$/.test(input)) return adjust(Number(input));
    if (mouse === false) return;
    const origin = absoluteOrigin(controls.current);
    if (!origin) return;
    for (const event of parseMouse(input)) {
      const x = event.x - origin.x;
      if (event.shift || event.y !== origin.y || x < 0 || x >= width) continue;
      if (event.kind === 'wheel') adjust(current.current - Math.sign(event.delta ?? 0));
      if (event.kind !== 'press' || event.button !== 'left') continue;
      if (x < minus.length) adjust(current.current - 1);
      if (x > minus.length && x <= minus.length + plus.length) adjust(current.current + 1);
      if (track && x >= trackX && x < trackX + 8) adjust(x - trackX + 1);
      if (apply && x >= applyX && x < applyX + displayWidth(apply.trim())) return onApply(current.current);
    }
  });
  return (
    <Box
      width={columns}
      height={height}
      flexDirection="column"
      overflow="hidden"
      borderStyle={border ? (ascii ? 'classic' : 'round') : undefined}
      borderColor={theme.border}
      paddingX={border ? 1 : 0}
    >
      {header ? (
        <Text color={theme.accent} bold wrap="truncate-end">
          {truncateDisplay(`并行数 · ${terminalText(strategy.name)} · 2–8`, width)}
        </Text>
      ) : null}
      <Box ref={controls} height={1}>
        <Text wrap="truncate-end" aria-label={`并行数 ${n}，最少 2，最多 8，左右方向键调整，回车应用`}>
          {width < 3 ? (
            n
          ) : (
            <>
              <Text color={n > 2 ? theme.accent : theme.muted}>{minus}</Text>
              <Text bold inverse color={accent}>
                {n}
              </Text>
              <Text color={n < 8 ? theme.accent : theme.muted}>{plus}</Text>
              <Text color={accent}>{track}</Text>
              <Text bold color={theme.accent}>
                {apply}
              </Text>
            </>
          )}
        </Text>
      </Box>
      {count > 1 ? <Text wrap="truncate-end">{truncateDisplay(preview(strategy, n), width)}</Text> : null}
      {footer ? (
        <Text color={theme.muted} wrap="truncate-end">
          {ascii ? '<>' : '←→'} 调整 · Enter 应用 · Esc 返回
        </Text>
      ) : null}
    </Box>
  );
}

export function StrategyPanel({
  store,
  strategies,
  height,
  onClose,
}: {
  store: UiStore;
  strategies: Map<string, HiveStrategy>;
  height: number;
  onClose?(): void;
}) {
  const meta = store.getState().meta;
  const [selected, select] = useState<string | undefined>(meta.strategyStep);
  const [highlight, setHighlight] = useState(meta.strategyStep ?? meta.strategy);
  const close = () => {
    if (onClose) return onClose();
    store.setMeta({ overlay: null, strategyStep: undefined });
  };
  const initialCount = (item: HiveStrategy) => (item.name === meta.strategy ? meta.n : undefined) ?? item.n ?? meta.n ?? DEFAULT_N;
  const strategy = selected ? strategies.get(selected) : undefined;
  if (strategy) {
    return (
      <Parallelism
        strategy={strategy}
        height={height}
        initial={initialCount(strategy)}
        onBack={() => {
          select(undefined);
          store.setMeta({ strategyStep: undefined });
        }}
        onApply={(n) => {
          setStrategy(store, strategy.name, n, true);
          close();
        }}
      />
    );
  }
  return (
    <SelectPanel
      key="strategies"
      title="策略"
      entries={[...strategies.values()].map((item) => ({
        id: item.name,
        label: `${item.name}${item.name === meta.strategy ? ' · 当前' : ''} · ${preview(item, initialCount(item))}`,
        detail: [
          item.source === 'builtin' ? '内置策略' : item.source === 'project' ? '项目策略' : '个人策略',
          item.readOnly ? '只读' : '',
          strategyUsesN(item) ? 'Enter 调整并行数' : 'Enter 应用',
        ]
          .filter(Boolean)
          .join(' · '),
      }))}
      height={height}
      initialId={highlight}
      searchable
      onClose={close}
      onSelect={(entry) => {
        const item = strategies.get(entry.id)!;
        if (strategyUsesN(item)) {
          setHighlight(entry.id);
          select(entry.id);
        } else {
          setStrategy(store, entry.id, meta.n ?? DEFAULT_N, false);
          close();
        }
      }}
    />
  );
}
