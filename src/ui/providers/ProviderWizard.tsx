import { Box, type DOMElement, Text, useBoxMetrics, useCursor, useInput, usePaste } from 'ink';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  draftFromProfile,
  draftModelIds,
  type ProviderDraft,
  type ProviderSettings,
  providerOverrideWarnings,
  providerSettingsSource,
  readProviderSettings,
  saveProviderSettings,
  validateProviderDraft,
} from '../../cli/provider-settings.js';
import {
  isProjectTrusted,
  loadConfig,
  type ReasoningEffort,
  type RoastConfig,
  reasoningEfforts,
  resolveApiKey,
  untrustedProviderOverrides,
} from '../../core/config.js';
import { terminalText } from '../../core/terminal-text.js';
import { displayWidth, graphemes, nextBoundary, previousBoundary, wrapDisplay } from '../../core/text-width.js';
import { type CatalogModel, discoverModels } from '../../providers/models.js';
import { PROVIDER_PRESETS } from '../../providers/presets.js';
import { KeyBar, type KeyHint } from '../components/KeyBar.js';
import { SelectPanel } from '../components/SelectPanel.js';
import { absoluteOrigin } from '../input/cursor.js';
import { motionColor, useEntrance } from '../motion.js';
import { parseMouse, useMouseReporting } from '../mouse.js';
import { useScroll } from '../scroll.js';
import { TerminalContext, terminalPreferences, useGlyphs, useTerminal } from '../terminal.js';
import { pickTheme, ThemeContext, useTheme } from '../theme.js';
import { useViewport } from '../viewport.js';

export interface ProviderWizardProps {
  cwd: string;
  onExit(saved: boolean): void;
  ui?: RoastConfig['ui'];
}

function cleanInput(text: string): string {
  return terminalText(text).replace(/[\n\t]/g, '');
}

// Ink's cursor is shared across a render. Mount one owner for the focused field
// so an inactive sibling cannot erase the IME position.
function FieldCursor({ x, y }: { x: number; y: number }) {
  useCursor().setCursorPosition({ x, y });
  return null;
}

interface FieldProps {
  label: string;
  value: string;
  secret?: boolean;
  active: boolean;
  onChange(value: string): void;
  showLabel?: boolean;
  acceptInput?(): boolean;
  onFocus?(): void;
}

/** Local-only form input: never uses the conversation history or UI store. */
export function Field({ label, value, secret, active, onChange, showLabel = true, acceptInput, onFocus }: FieldProps) {
  const theme = useTheme();
  const glyph = useGlyphs();
  const { mouse } = useTerminal();
  const { columns } = useViewport();
  const [cursor, setCursor] = useState(value.length);
  const inputState = useRef({ value, cursor });
  const position = Math.min(cursor, value.length);
  inputState.current = { value, cursor: position };
  const ref = useRef<DOMElement>(null);
  const metrics = useBoxMetrics(ref);
  const origin = absoluteOrigin(ref.current);
  const width = metrics.width || Math.max(1, columns - 2);
  const prefix = width >= 5 ? (active ? ` ${glyph.pointer} ` : '   ') : '';
  const available = Math.max(1, width - displayWidth(prefix));
  // A single-line window follows the caret instead of jumping to a blank
  // wrapped line at the exact right edge. Indexes stay in UTF-16 coordinates.
  const cells = useMemo(
    () =>
      graphemes(value).map(({ text, start, end }) => ({
        text: secret ? '*' : text,
        width: secret ? 1 : displayWidth(text),
        start,
        end,
      })),
    [value, secret],
  );
  const index = position >= value.length ? cells.length : cells.findIndex((cell) => cell.end > position);
  let start = active ? index : 0;
  let used = Math.max(1, cells[start]?.width ?? 1);
  while (start > 0 && used + cells[start - 1]!.width <= available) used += cells[--start]!.width;
  let end = start;
  let span = 0;
  while (end < cells.length && span + cells[end]!.width <= available) span += cells[end++]!.width;
  const slice = (from: number, to: number) =>
    cells
      .slice(from, to)
      .map((cell) => cell.text)
      .join('');
  const before = active ? slice(start, index) : '';
  const caret = index < end ? cells[index]!.text : ' ';
  const move = (next: number) => {
    inputState.current.cursor = next;
    setCursor(next);
  };
  const replace = (next: string, col: number) => {
    inputState.current.value = next;
    move(col);
    onChange(next);
  };
  const insert = (raw: string) => {
    if (acceptInput?.() === false) return;
    const text = cleanInput(raw);
    if (!text) return;
    const current = inputState.current;
    replace(current.value.slice(0, current.cursor) + text + current.value.slice(current.cursor), current.cursor + text.length);
  };
  usePaste(insert, { isActive: active });
  useInput(
    (input, key) => {
      if (key.eventType === 'release') return;
      const events = parseMouse(input);
      if (events.length) {
        if (mouse === false || !origin) return;
        for (const event of events) {
          if (event.kind !== 'press' || event.button !== 'left' || event.shift || event.x < origin.x || event.x >= origin.x + width)
            continue;
          if (showLabel && event.y === origin.y - 1) return onFocus?.();
          if (event.y !== origin.y) continue;
          onFocus?.();
          let x = origin.x + displayWidth(prefix);
          for (const cell of cells.slice(start, end)) {
            if (event.x < x + cell.width) return move(cell.start);
            x += cell.width;
          }
          return move(cells[end]?.start ?? value.length);
        }
        return;
      }
      if (!active || acceptInput?.() === false) return;
      const current = inputState.current;
      if (key.leftArrow) return move(previousBoundary(current.value, current.cursor));
      if (key.rightArrow) return move(nextBoundary(current.value, current.cursor));
      if (key.home || (key.ctrl && input === 'a')) return move(0);
      if (key.end || (key.ctrl && input === 'e')) return move(current.value.length);
      if (key.ctrl && input === 'u') return replace(current.value.slice(current.cursor), 0);
      if (key.ctrl && input === 'k') return replace(current.value.slice(0, current.cursor), current.cursor);
      if (key.backspace) {
        if (current.cursor) {
          const before = previousBoundary(current.value, current.cursor);
          replace(current.value.slice(0, before) + current.value.slice(current.cursor), before);
        }
        return;
      }
      if (key.delete)
        return replace(
          current.value.slice(0, current.cursor) + current.value.slice(nextBoundary(current.value, current.cursor)),
          current.cursor,
        );
      if (key.return || key.tab || key.escape || key.ctrl || key.meta || key.upArrow || key.downArrow || key.pageUp || key.pageDown) return;
      if (input) insert(input);
    },
    { isActive: active || !!onFocus },
  );
  return (
    <Box flexDirection="column" flexShrink={0}>
      {showLabel ? (
        <Text bold={active} color={active ? theme.accent : theme.muted} wrap="truncate-end">
          {label}
        </Text>
      ) : null}
      <Box ref={ref} height={1}>
        {active && origin ? <FieldCursor x={origin.x + displayWidth(prefix + before)} y={origin.y} /> : null}
        <Text color={active ? theme.accent : undefined} wrap="truncate-end">
          {prefix}
          {active ? (
            <>
              {before}
              <Text inverse>{caret}</Text>
              {slice(index + 1, end)}
            </>
          ) : (
            slice(start, end) || '（未填写）'
          )}
        </Text>
      </Box>
    </Box>
  );
}

function Choice({
  active,
  label,
  value,
  onClick,
  locked = false,
}: {
  active: boolean;
  label: string;
  value: string;
  onClick(): void;
  locked?: boolean;
}) {
  const ref = useRef<DOMElement>(null);
  const { width } = useBoxMetrics(ref);
  const { mouse, ascii } = useTerminal();
  const theme = useTheme();
  const glyph = useGlyphs();
  const accent = motionColor(theme.accent2, theme.accent, useEntrance(active));
  useInput(
    (input) => {
      const origin = absoluteOrigin(ref.current);
      if (!origin) return;
      if (
        parseMouse(input).some(
          (e) => e.kind === 'press' && !e.shift && e.button === 'left' && e.y === origin.y && e.x >= origin.x && e.x < origin.x + width,
        )
      )
        onClick();
    },
    { isActive: mouse !== false },
  );
  return (
    <Box ref={ref} height={1} flexShrink={0}>
      <Text color={active ? accent : undefined} wrap="truncate-end">
        {active ? `${glyph.pointer} ` : '  '}
        {label}：<Text bold={active}>{value}</Text>
        <Text color={theme.muted}>{locked ? ' · 首个配置自动设为默认' : ` · ${ascii ? '<>' : '←→'} 切换`}</Text>
      </Text>
    </Box>
  );
}

function credentialStatus(settings: ProviderSettings, name: string): string {
  if (settings.providers[name]?.auth === 'none') return '无需密钥';
  try {
    resolveApiKey(settings.providers[name]!, name);
    return '凭据已设置';
  } catch {
    return '缺少凭据';
  }
}

export function ProviderWizard(props: ProviderWizardProps) {
  const theme = useMemo(() => pickTheme(process.env, props.ui?.theme), [props.ui?.theme]);
  const terminal = useMemo(() => {
    try {
      return terminalPreferences(process.env, props.ui ?? loadConfig(props.cwd)?.ui);
    } catch {
      return terminalPreferences(process.env, props.ui);
    }
  }, [props.ui, props.cwd]);
  return (
    <ThemeContext.Provider value={theme}>
      <TerminalContext.Provider value={terminal}>
        <Wizard {...props} />
      </TerminalContext.Provider>
    </ThemeContext.Provider>
  );
}

function Wizard({ cwd, onExit }: ProviderWizardProps) {
  useMouseReporting();
  const theme = useTheme();
  const { mouse, ascii } = useTerminal();
  const { rows, columns } = useViewport();
  const read = (): { settings: ProviderSettings; project: string[]; error?: string } => {
    try {
      return { settings: readProviderSettings(cwd), project: untrustedProviderOverrides(cwd) };
    } catch (err) {
      return {
        settings: { providers: {}, file: providerSettingsSource(cwd).path },
        project: [],
        error: err instanceof Error ? err.message : '无法读取配置',
      };
    }
  };
  const [loaded, setLoaded] = useState(read);
  const [step, setStep] = useState<'home' | 'preset' | 'connection' | 'credential' | 'models' | 'review' | 'saved'>('home');
  const stepRef = useRef(step);
  const previous = useRef({ home: ':add', preset: '' });
  const [field, setFieldState] = useState(0);
  const fieldRef = useRef(field);
  const setField = (next: number) => {
    fieldRef.current = next;
    setFieldState(next);
  };
  const [draft, setDraftState] = useState<ProviderDraft | null>(null);
  const draftRef = useRef(draft);
  const setDraft = (next: ProviderDraft | null) => {
    draftRef.current = next;
    setDraftState(next);
  };
  const [error, setError] = useState('');
  const [savedMessage, setSavedMessage] = useState('');
  const hasSaved = useRef(false);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [remoteModels, setRemoteModels] = useState<CatalogModel[]>([]);
  const [modelMessage, setModelMessage] = useState('');
  const [refresh, setRefresh] = useState(0);
  const settings = loaded.settings;
  const presets = Object.values(PROVIDER_PRESETS);
  const go = (next: typeof step) => {
    stepRef.current = next;
    setStep(next);
    setError('');
    setField(0);
    pageScroll.move(0);
  };
  const update = (patch: Partial<ProviderDraft>) => {
    if (draftRef.current) setDraft({ ...draftRef.current, ...patch });
    setError('');
  };
  const connectionError = (current: ProviderDraft) => {
    try {
      if (isProjectTrusted(cwd)) return;
      const names = new Set([...loaded.project, ...untrustedProviderOverrides(cwd)]);
      if (names.has(current.name) || (current.existing && [...names].some((name) => settings.providers[name] === current.existing)))
        return '项目连接尚未信任，请检查配置后运行 roast trust';
    } catch {
      return '无法检查项目连接，请确认配置和权限';
    }
  };
  const openModels = () => {
    const current = draftRef.current;
    if (!current) return;
    const invalid = connectionError(current) ?? validateProviderDraft({ ...current, model: current.model.trim() || 'discovery' });
    if (invalid) return setError(invalid);
    go('models');
  };
  useEffect(() => {
    if (step !== 'models' || !draftRef.current) return;
    const current = draftRef.current;
    const abort = new AbortController();
    const profile = { ...current.existing, driver: current.driver, baseURL: current.baseURL, auth: current.auth };
    const blocked = connectionError(current);
    if (blocked) {
      setModelMessage(blocked);
      setRemoteModels([]);
      return;
    }
    setModelMessage('自动获取模型列表…已配置模型仍可选择');
    setRemoteModels(
      Object.entries(current.existing?.models ?? {}).map(([id, meta]) => ({
        id,
        meta,
        provider: current.name,
        ref: `${current.name}:${id}`,
        source: 'configured',
      })),
    );
    const apiKey = current.auth === 'none' ? '' : current.apiKey.trim();
    void discoverModels(profile, current.name, { ...(apiKey ? { apiKey } : {}), signal: abort.signal })
      .then((models) => {
        if (abort.signal.aborted || stepRef.current !== 'models') return;
        const configured = Object.entries(profile.models ?? {}).map(([id, meta]) => ({
          id,
          meta,
          provider: current.name,
          ref: `${current.name}:${id}`,
          source: 'configured' as const,
        }));
        setRemoteModels([...new Map([...configured, ...models].map((model) => [model.id, model])).values()]);
        setModelMessage(`已获取 ${models.length} 个模型 · Enter 勾选多个模型`);
        const live = draftRef.current;
        if (live) update({ modelMeta: Object.fromEntries(models.map((model) => [model.id, model.meta])) });
      })
      .catch((err) => {
        if (!abort.signal.aborted) setModelMessage(`${err instanceof Error ? err.message : '获取失败'}；Esc 返回手填模型`);
      });
    return () => abort.abort();
  }, [step, refresh]);
  const review = () => {
    const draft = draftRef.current;
    if (!draft) return;
    const invalid = connectionError(draft) ?? validateProviderDraft(draft);
    if (invalid) return setError(invalid);
    try {
      setWarnings(providerOverrideWarnings(cwd, draft.name, draft.makeDefault || !settings.default));
      go('review');
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法读取配置');
    }
  };
  const heading = rows >= 18 ? 3 : rows >= 6 ? 2 : rows >= 4 ? 1 : 0;
  const gap = rows >= 8 ? 1 : 0;
  const footer = rows >= 2 ? 1 : 0;
  const inset = columns >= 8 ? 1 : 0;
  const width = columns - inset * 2;
  const errors = error ? wrapDisplay(terminalText(error), width).slice(0, Math.min(2, Math.max(1, rows - 7))) : [];
  const bodyHeight = Math.max(1, rows - heading - gap - footer - errors.length);
  // Keep the effective model in view while the user inspects a wrapped URL
  // or save path. Long model names must still be readable in full by scrolling.
  const defaultLine =
    step === 'review' && draft && !loaded.error
      ? terminalText(`默认模型：${draft.makeDefault || !settings.default ? `${draft.name}:${draftModelIds(draft)[0]}` : settings.default}`)
      : '';
  const pinned = heading >= 2 && Boolean(defaultLine);
  const reviewText = draft
    ? [
        `${settings.providers[draft.name] ? '更新已有供应商' : '添加供应商'}：${draft.name}`,
        `协议：${draft.driver}`,
        `地址：${draft.baseURL}`,
        `模型：${draft.model}`,
        draft.auth === 'none' ? '认证：无密钥' : '凭据：本地保存 API Key（已遮罩）',
        `Reasoning effort：${draft.reasoningEffort ?? '自动（供应商默认）'}`,
        ...(!pinned || displayWidth(defaultLine) > width ? [defaultLine] : []),
        `保存位置：${settings.file}`,
        '下一次启动生效。',
        ...warnings,
      ]
    : [];
  const pageLines = (
    loaded.error ? [`${loaded.error} · Enter 重试`] : step === 'review' ? reviewText : step === 'saved' ? [savedMessage, ...warnings] : []
  ).flatMap((line) => wrapDisplay(terminalText(line), width));
  const pageScroll = useScroll(pageLines.length, bodyHeight),
    pageOffset = pageScroll.start;
  const accent = motionColor(theme.border, theme.accent, useEntrance(step));

  const back = () => {
    switch (stepRef.current) {
      case 'home':
      case 'saved':
        return onExit(hasSaved.current);
      case 'models':
      case 'review':
        return go('credential');
      case 'credential':
        return go('connection');
      case 'connection': {
        const existing = draftRef.current?.existing;
        setDraft(null);
        return go(existing ? 'home' : 'preset');
      }
      case 'preset':
        return go('home');
    }
  };
  const advance = () => {
    if (loaded.error) {
      setLoaded(read());
      return;
    }
    const current = draftRef.current;
    if (!current) return;
    switch (stepRef.current) {
      case 'connection': {
        if (fieldRef.current < 2) return setField(fieldRef.current + 1);
        const invalid = validateProviderDraft({ ...current, model: current.model.trim() || 'discovery' }, false);
        if (invalid) return setError(invalid);
        return go('credential');
      }
      case 'credential':
        return current.model.trim() ? review() : openModels();
      case 'review': {
        const blocked = connectionError(current);
        if (blocked) return setError(blocked);
        try {
          const result = saveProviderSettings(cwd, current.auth === 'none' ? { ...current, apiKey: '' } : current);
          hasSaved.current = true;
          setWarnings(result.warnings);
          setSavedMessage(`已保存到 ${result.file}，下一次启动生效。`);
          setDraft({ ...current, apiKey: '' });
          setLoaded(read());
          go('saved');
        } catch (err) {
          setError(err instanceof Error ? err.message : '保存失败，请重试');
        }
        return;
      }
      case 'saved':
        previous.current.home = current.name;
        setDraft(null);
        return go('home');
    }
  };
  const changeOption = (index: number, delta: number) => {
    const current = draftRef.current;
    if (!current || stepRef.current !== 'credential') return;
    setField(index);
    if (index === 1) {
      const model = draftModelIds(current)[0]!;
      const meta = current.existing?.models?.[model] ?? current.modelMeta?.[model];
      const efforts: (ReasoningEffort | undefined)[] = [undefined, ...reasoningEfforts(current.driver, current.baseURL, meta)];
      const at = Math.max(0, efforts.indexOf(current.reasoningEffort));
      update({ reasoningEffort: efforts[(at + delta + efforts.length) % efforts.length] });
    } else if (index === 2 && settings.default) update({ makeDefault: !current.makeDefault });
    else if (index === 3) update({ auth: current.auth === 'none' ? 'api-key' : 'none' });
  };
  const form = step === 'connection' || step === 'credential';
  const menu = !loaded.error && (step === 'home' || step === 'preset' || step === 'models');
  const moveField = (delta: number, cycle = true) => {
    const count = stepRef.current === 'connection' ? 3 : 4;
    const next = fieldRef.current + delta;
    setField(cycle ? (next + count) % count : Math.max(0, Math.min(count - 1, next)));
  };
  useInput(
    (input, key) => {
      if (key.eventType === 'release') return;
      if (key.ctrl && input === 'c') return onExit(hasSaved.current);
      if (key.escape) return back();
      if (pageLines.length && pageScroll.onKey(input, key)) return;
      const step = stepRef.current;
      if (key.return) return advance();
      if (key.ctrl && input === 'l' && (step === 'credential' || step === 'review')) return openModels();
      if (step !== 'connection' && step !== 'credential') return;
      if (key.tab || key.upArrow || key.downArrow) return moveField(key.upArrow || (key.tab && key.shift) ? -1 : 1);
      if (key.pageUp || key.pageDown) return moveField(key.pageUp ? -4 : 4, false);
      if (step === 'credential' && fieldRef.current && (key.leftArrow || key.rightArrow || input === ' '))
        return changeOption(fieldRef.current, key.leftArrow ? -1 : 1);
      if (mouse !== false)
        for (const event of parseMouse(input)) {
          if (!event.shift && event.kind === 'wheel' && event.delta) moveField(Math.sign(event.delta), false);
        }
    },
    { isActive: !menu },
  );

  if (!loaded.error && (step === 'home' || step === 'preset')) {
    const home = step === 'home';
    const trusted = !loaded.project.length || isProjectTrusted(cwd);
    const entries = home
      ? [
          { id: ':add', label: `${ascii ? '+' : '＋'} 添加供应商` },
          ...Object.entries(settings.providers).map(([name, profile]) => {
            const status = !trusted && loaded.project.includes(name) ? '需 roast trust' : credentialStatus(settings, name);
            const selected = settings.default?.startsWith(name + ':') ? `默认 ${settings.default.slice(name.length + 1)} · ` : '';
            return { id: name, label: `${name} · ${selected}${status}`, detail: profile.driver };
          }),
        ]
      : presets.map((p) => ({
          id: p.name,
          label: p.label + (columns >= 55 && p.model ? ` · ${p.model}` : ''),
          detail: `${p.name} ${p.model} ${p.baseURL}`,
        }));
    return (
      <SelectPanel
        key={step}
        height={rows}
        searchable
        title={home ? 'ROAST · 已配置供应商' : '1 / 4 · 选择供应商'}
        message={home && rows >= 9 ? `保存位置：${settings.file}` : undefined}
        initialId={previous.current[step] || undefined}
        entries={entries}
        footer={`${ascii ? 'Up/Down' : '↑↓'} 选择 · Enter 确认 · Esc 返回${mouse !== false ? ' · 双击打开' : ''} · Ctrl+U 清空`}
        onClose={back}
        onSelect={({ id }) => {
          if (stepRef.current !== step) return;
          previous.current[step] = id;
          if (home) {
            if (id === ':add') return go('preset');
            const editing = draftFromProfile(id, settings.providers[id]!, settings.default);
            setDraft({ ...editing, makeDefault: editing.makeDefault || !settings.default });
          } else {
            const preset = presets.find((p) => p.name === id)!;
            let name = preset.name;
            for (let suffix = 2; settings.providers[name]; suffix++) name = `${preset.name}-${suffix}`;
            setDraft({
              name,
              driver: preset.driver,
              baseURL: preset.baseURL,
              model: preset.model,
              apiKey: '',
              makeDefault: !settings.default,
            });
          }
          go('connection');
        }}
      />
    );
  }
  if (step === 'models' && draft) {
    const ids = draftModelIds(draft);
    return (
      <SelectPanel
        title="模型列表 · 可选择多个模型"
        height={rows}
        searchable
        message={modelMessage}
        onClose={() => go('credential')}
        onRefresh={() => setRefresh((value) => value + 1)}
        entries={[
          { id: ':done', label: `完成选择 · ${ids.length} 个模型（首个为默认）` },
          ...remoteModels.map((model) => ({
            id: model.id,
            label: `${ids.includes(model.id) ? '[x]' : '[ ]'} ${model.id}${model.meta.name ? ` · ${model.meta.name}` : ''}`,
          })),
        ]}
        onSelect={(entry) => {
          if (stepRef.current !== 'models') return;
          if (entry.id === ':done') {
            if (!ids.length) throw new Error('请先选择模型，或 Esc 返回手动输入');
            return go('credential');
          }
          const next = ids.includes(entry.id) ? ids.filter((id) => id !== entry.id) : [...ids, entry.id];
          update({
            model: next.join(', '),
            reasoningEffort: draft.existing?.models?.[next[0]!]?.reasoningEffort ?? draft.modelMeta?.[next[0]!]?.reasoningEffort,
          });
        }}
      />
    );
  }
  const title = {
    home: '已配置供应商',
    preset: '1 / 4 · 选择供应商',
    connection: '2 / 4 · 连接与模型',
    credential: '3 / 4 · 配置凭据',
    models: '自动获取模型',
    review: '4 / 4 · 确认并保存',
    saved: '保存成功',
  }[step];
  const note = presets.find((p) => p.name === draft?.name)?.note;
  const hints: KeyHint[] = [];
  const hint = (key: string, label: string, action: string) => hints.push({ key, label, action });
  hint(
    'Enter',
    loaded.error ? '重试' : step === 'review' ? '保存' : step === 'saved' ? '继续' : step === 'credential' ? '确认' : '下一步',
    'next',
  );
  if (form) hint('Tab', `字段 ${field + 1}/${step === 'credential' ? 4 : 3}`, 'field');
  hint('Esc', step === 'review' ? '修改' : step === 'saved' ? '完成' : '返回', 'back');
  if (step === 'credential' || step === 'review') hint('Ctrl+L', width < 45 ? '模型' : '模型列表', 'models');
  if (form) hint('Shift+Tab', '上一项', 'prev');
  if (pageScroll.max) hint(ascii ? 'PgDn' : '↑↓', `滚动 ${pageOffset + 1}/${pageLines.length}`, 'scroll');
  const onAction = (action: string) => {
    if (action === 'next') advance();
    if (action === 'back') back();
    if (action === 'models') openModels();
    if (action === 'field') moveField(1);
    if (action === 'prev') moveField(-1);
    if (action === 'scroll') pageScroll.move(pageOffset === pageScroll.max ? 0 : pageOffset + Math.max(1, bodyHeight - 1));
  };
  const count = Math.min(3, Math.max(1, Math.floor(bodyHeight / 2)));
  const first = Math.max(0, Math.min(field, 3 - count));
  const summary = form
    ? ` · ${field + 1}/${step === 'connection' ? 3 : 4}`
    : pageScroll.max
      ? ` · PgDn ${pageOffset + 1}–${pageOffset + bodyHeight}/${pageLines.length}`
      : '';
  return (
    <Box width={columns} flexDirection="column" height={rows} overflow="hidden" paddingX={inset}>
      {heading >= 2 && (!pinned || heading >= 3) ? (
        <Text bold color={accent} wrap="truncate-end">
          ROAST · 供应商配置
        </Text>
      ) : null}
      {heading >= 1 ? (
        <Text bold wrap="truncate-end">
          {title}
          {width >= 36 ? <Text color={theme.muted}>{summary}</Text> : null}
        </Text>
      ) : null}
      {pinned ? (
        <Text bold color={accent} wrap="truncate-end">
          {defaultLine}
        </Text>
      ) : heading >= 3 ? (
        <Text dimColor wrap="truncate-end">
          保存位置：{terminalText(settings.file)}
        </Text>
      ) : null}
      <Box flexDirection="column" height={bodyHeight} marginTop={gap} overflow="hidden" flexShrink={0}>
        {pageLines.slice(pageOffset, pageOffset + bodyHeight).map((line, i) => (
          <Text key={i} color={loaded.error ? theme.danger : step === 'saved' ? theme.success : undefined} wrap="truncate-end">
            {line || ' '}
          </Text>
        ))}
        {draft && step === 'connection' ? (
          <>
            {bodyHeight >= 7 ? (
              <Text dimColor wrap="truncate-end">
                {draft.driver}
                {note ? ` · ${note}` : ''}
              </Text>
            ) : null}
            {(['name', 'baseURL', 'model'] as const).map((name, index) =>
              index >= first && index < first + count ? (
                <Field
                  key={name}
                  label={['供应商 ID（字母 / 数字 / _ / -）', 'API 基础地址', '模型 ID（逗号分隔，留空自动获取）'][index]!}
                  showLabel={bodyHeight > 1}
                  value={draft[name]}
                  active={field === index}
                  onFocus={() => setField(index)}
                  acceptInput={() => stepRef.current === 'connection' && fieldRef.current === index}
                  onChange={(value) =>
                    update({
                      [name]: value,
                      ...(name === 'model' ? { reasoningEffort: draft.existing?.models?.[value]?.reasoningEffort } : {}),
                    })
                  }
                />
              ) : null,
            )}
          </>
        ) : null}
        {draft && step === 'credential' ? (
          <>
            {bodyHeight >= 5 || field === 0 ? (
              <Field
                label={`API Key${draft.auth === 'none' ? '（无密钥模式，不会保存或发送）' : draft.existing?.apiKeyRef ? '（留空保留已保存密钥）' : ''}`}
                secret
                showLabel={bodyHeight > 1}
                value={draft.apiKey}
                active={field === 0}
                onFocus={() => setField(0)}
                acceptInput={() => stepRef.current === 'credential' && fieldRef.current === 0}
                onChange={(apiKey) => update({ apiKey })}
              />
            ) : null}
            {bodyHeight >= 5 || field === 1 ? (
              <Choice
                label={width < 25 ? '推理强度' : 'Reasoning effort'}
                value={draft.reasoningEffort ?? '自动'}
                active={field === 1}
                onClick={() => changeOption(1, 1)}
              />
            ) : null}
            {bodyHeight >= 5 || field === 2 ? (
              <Choice
                label="设为默认模型"
                value={draft.makeDefault || !settings.default ? '是' : '否'}
                locked={!settings.default}
                active={field === 2}
                onClick={() => changeOption(2, 1)}
              />
            ) : null}
            {bodyHeight >= 5 || field === 3 ? (
              <Choice
                label="认证"
                value={draft.auth === 'none' ? '无密钥（本地接口）' : 'API Key'}
                active={field === 3}
                onClick={() => changeOption(3, 1)}
              />
            ) : null}
            {bodyHeight >= 6 ? (
              <Text dimColor wrap="truncate-end">
                {draft.auth === 'none'
                  ? '无密钥模式 · 草稿中的密钥不会保存或发送。'
                  : '密钥以明文保存在本机 credentials.json，不写入配置或会话记录。'}
              </Text>
            ) : null}
            {bodyHeight >= 7 ? (
              <Text dimColor wrap="truncate-end">
                推理强度按模型保存，需服务端支持。Ctrl+L 可选择多个模型。
              </Text>
            ) : null}
          </>
        ) : null}
      </Box>
      {errors.map((line, i) => (
        <Text key={i} color={theme.danger} wrap="truncate-end">
          {line}
        </Text>
      ))}
      {footer ? <KeyBar items={hints} columns={width} onAction={onAction} /> : null}
    </Box>
  );
}
