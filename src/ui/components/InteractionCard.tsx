import { parseMouse } from '../mouse.js';
import { absoluteOrigin } from '../input/cursor.js';
import { useViewport } from '../viewport.js';
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Box, Text, useInput, useBoxMetrics, type DOMElement } from 'ink';
import type { InteractionRequest, InteractionResponse } from '../../core/interaction.js';
import { terminalText } from '../../core/terminal-text.js';
import { wrapDisplay } from '../../core/text-width.js';
import { useTheme } from '../theme.js';
import { useTerminal, useGlyphs } from '../terminal.js';
import { InputBox, type InputActions } from '../input/InputBox.js';
import { isTerminalReply } from '../terminal-replies.js';
import { textOf } from '../input/editor.js';
import { useScroll } from '../scroll.js';
import { motionColor, useEntrance } from '../motion.js';

export interface ApprovalActions {
  choose(index: number): void;
  next(): void;
  confirm(): void;
  skip(): void;
}
interface Props {
  actions?: RefObject<ApprovalActions | null>;
  request: InteractionRequest;
  onRespond(response: InteractionResponse): void;
  onInterrupt?(): void;
  /** 卡片已显示（帮我审批从此开始倒计时） */
  onShown?(): void;
  /** 用户开始操作卡片（暂停倒计时） */
  onHold?(): void;
  maxHeight?: number;
}

/** 帮我审批的倒计时：剩余秒数；未开始时为总时长，暂停时为 null */
function useCountdown(request: InteractionRequest): number | null | undefined {
  const total = request.kind === 'permission' ? request.countdownMs : undefined;
  const ticking = total !== undefined && request.deadline !== undefined && !request.paused;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [ticking]);
  if (total === undefined) return undefined;
  if (request.paused) return null;
  return Math.max(0, Math.ceil(((request.deadline ?? now + total) - now) / 1000));
}

export function InteractionCard({ request, onRespond, onInterrupt, onShown, onHold, maxHeight = 16, actions }: Props) {
  const theme = useTheme();
  const { ascii, mouse } = useTerminal();
  const glyph = useGlyphs();
  const { columns } = useViewport();
  const box = useRef<DOMElement>(null);
  useBoxMetrics(box);
  const [selected, setSelected] = useState(0);
  const [draft, setDraft] = useState('');
  const [full, setFull] = useState(false);
  const selectionRef = useRef(0),
    draftRef = useRef(''),
    responded = useRef(false);
  const editor = useRef<InputActions | null>(null);
  const respond = (response: InteractionResponse) => {
    if (!responded.current) {
      responded.current = true;
      onRespond(response);
    }
  };
  const seconds = useCountdown(request);
  const hold = () => {
    if (typeof seconds === 'number') onHold?.();
  };
  // 每张卡只在首次显示时通知一次；broker 侧也只开始一次倒计时。卡片未作答就被移走（切换界面、换到另一条审批）时暂停倒计时
  const holdRef = useRef(onHold);
  holdRef.current = onHold;
  useEffect(() => {
    onShown?.();
    return () => {
      if (!responded.current) holdRef.current?.();
    };
  }, [request.id]);
  const border = maxHeight >= 8 && columns >= 8;
  const remember = request.kind === 'permission' && !request.forced && request.suggestedRule !== undefined;
  const permissionOptions = remember ? ['允许本次', '本会话始终允许', '本项目始终允许', '拒绝 (Esc)'] : ['允许本次', '拒绝 (Esc)'];
  const options = request.kind === 'permission' ? permissionOptions : (request.options ?? []);
  const answer = (index: number) => {
    if (request.kind === 'question') return respond({ kind: 'question', answer: options[index]! });
    if (index === options.length - 1) return respond({ kind: 'permission', decision: 'deny' });
    respond({
      kind: 'permission',
      decision: 'allow',
      ...(remember && index > 0 ? { remember: index === 1 ? ('session' as const) : ('project' as const) } : {}),
    });
  };
  const question = request.kind === 'question';
  const inner = Math.max(1, maxHeight - (border ? 2 : 0));
  const header = inner >= (question ? 5 : 3) ? 1 : 0,
    footer = inner >= (question ? 3 : 2) ? 1 : 0;
  const inputHeight = question ? (inner >= 9 ? 3 : 1) : 0;
  const optionsHeight = Math.min(
    options.length,
    Math.max(0, inner - header - footer - inputHeight - (inner >= (question ? 2 : 4) ? 1 : 0)),
  );
  const detailHeight = Math.max(0, inner - header - footer - optionsHeight - inputHeight);
  const skip = () => respond(question ? { kind: 'question', answer: '（用户未作答）' } : { kind: 'permission', decision: 'deny' });
  const step = (delta: number) => {
    if (!optionsHeight || draftRef.current) return;
    selectionRef.current = (selectionRef.current + delta + options.length) % options.length;
    setSelected(selectionRef.current);
  };
  const confirm = () => {
    if (draftRef.current) editor.current?.enter();
    else if (optionsHeight) answer(selectionRef.current);
  };
  const preview = !question ? (request.preview ?? []) : [];
  const content = question
    ? request.question
    : full
      ? `${request.fullDetail ?? request.detail ?? request.title}\n原因：${request.reason}`
      : `${request.title}\n${request.detail ?? ''}\n原因：${request.reason}${remember ? `\n授权规则：${request.suggestedRule}` : ''}${preview.length ? `\n${preview.slice(0, 12).join('\n')}${preview.length > 12 ? `\n… 另 ${preview.length - 12} 行，Ctrl+O 查看` : ''}` : ''}`;
  const detail = wrapDisplay(terminalText(content), Math.max(1, columns - (border ? 4 : 0)));
  const scroll = useScroll(detail.length, detailHeight),
    { start } = scroll;
  useInput((input, key) => {
    if (responded.current || key.eventType === 'release' || isTerminalReply(input)) return;
    const events = parseMouse(input);
    if (events.length) {
      const origin = absoluteOrigin(box.current);
      if (mouse === false || !origin) return;
      for (const event of events) {
        if (event.x < origin.x || event.x >= origin.x + columns || event.y < origin.y || event.y >= origin.y + maxHeight) continue;
        if (event.kind === 'wheel' || event.kind === 'press') hold();
        if (event.kind === 'wheel') {
          scroll.move(scroll.position() + (event.delta ?? 0));
          continue;
        }
        if (event.kind !== 'press' || event.button !== 'left' || event.shift) continue;
        const row = event.y - origin.y - Number(border) - header - detail.slice(start, start + detailHeight).length;
        if (row >= 0 && row < optionsHeight) answer(firstOption + row);
      }
      return;
    }
    hold();
    if (key.ctrl && input === 'o') {
      setFull((value) => !value);
      scroll.move(0);
      return;
    }
    if (key.ctrl && input === 'c' && onInterrupt) return onInterrupt();
    if (key.escape || (key.ctrl && input === 'c')) return skip();
    if (key.pageUp || key.pageDown) return scroll.onKey(input, key);
    if (key.upArrow || key.downArrow || key.tab) return step(key.upArrow || key.shift ? -1 : 1);
    if (key.return && !key.shift && !key.meta && !draftRef.current && optionsHeight) return answer(selectionRef.current);
    if (!question && !key.ctrl && !key.meta) {
      if (input === '1' || input === 'y' || input === 'Y') return answer(0);
      if (remember && (input === '2' || input === '3')) return answer(Number(input) - 1);
      if (input === '4' || input === 'n' || input === 'N') return answer(options.length - 1);
    }
  });
  useLayoutEffect(() => {
    if (!actions) return;
    actions.current = {
      choose: (index) => {
        if (index >= 0 && index < options.length) answer(index);
      },
      next: () => {
        hold();
        step(1);
      },
      confirm,
      skip,
    };
    return () => {
      actions.current = null;
    };
  });
  const firstOption = Math.max(0, selected - optionsHeight + 1);
  const color = request.kind === 'permission' ? (request.forced ? theme.danger : theme.warn) : theme.info;
  const accent = motionColor(theme.border, color, useEntrance(request.id));
  const countdown =
    seconds === undefined ? '' : `${glyph.warning} 帮我审批：${seconds === null ? '倒计时已暂停，请选择' : `${seconds} 秒后自动拒绝`}`;
  const heading = question
    ? '需要你的回答'
    : countdown ||
      (request.forced ? `${glyph.warning} ${request.reason.startsWith('高危操作') ? '高危操作' : '操作'}需要确认` : '需要你的授权');
  return (
    <Box
      ref={box}
      width={columns}
      height={maxHeight}
      overflow="hidden"
      flexDirection="column"
      borderStyle={border ? (ascii ? 'classic' : 'round') : undefined}
      borderColor={accent}
      paddingX={border ? 1 : 0}
      flexShrink={0}
    >
      {header ? (
        <Text bold color={color} wrap="truncate-end">
          {heading}
          {request.agentId !== 'main' ? `（agent ${request.agentId}）` : ''}
        </Text>
      ) : null}
      {detail.slice(start, start + detailHeight).map((line, i) => (
        <Text key={i} wrap="truncate-end">
          {line || ' '}
        </Text>
      ))}
      {options.slice(firstOption, firstOption + optionsHeight).map((option, i) => {
        const active = firstOption + i === selected && !draft;
        return (
          <Text key={i} bold={active} color={active ? theme.accent : undefined} wrap="truncate-end">
            {active ? `${glyph.pointer} ` : '  '}
            {terminalText(option).replace(/\s+/g, ' ')}
          </Text>
        );
      })}
      {question ? (
        <InputBox
          actions={editor}
          active={!responded.current}
          acceptInput={() => !responded.current}
          placeholder={optionsHeight ? '或直接输入其他回答' : '输入回答后回车'}
          initialHistory={[]}
          deps={{ commands: [], files: () => [] }}
          maxHeight={inputHeight}
          onStateChange={(s) => {
            draftRef.current = textOf(s);
            setDraft(draftRef.current);
          }}
          onSubmit={(answer) => respond({ kind: 'question', answer })}
        />
      ) : null}
      {footer ? (
        <Text dimColor wrap="truncate-end">
          {question
            ? `${optionsHeight && !draft ? '↑↓ 选择 · ' : ''}Enter 回答 · Esc 跳过`
            : `↑↓ 选择 · Enter 确认 · Esc 拒绝 · ${typeof seconds === 'number' ? '任意键暂停 · ' : ''}Ctrl+O 详情`}
          {detail.length > detailHeight ? ` · PgUp/PgDn 详情 ${start + 1}/${detail.length}` : ''}
        </Text>
      ) : null}
    </Box>
  );
}
