import { useRef } from 'react';
import { Box, Text, useInput, useBoxMetrics, type DOMElement } from 'ink';
import type { InteractionRequest } from '../../core/interaction.js';
import { displayWidth } from '../../core/text-width.js';
import { useTheme } from '../theme.js';
import { useTerminal } from '../terminal.js';
import { absoluteOrigin } from '../input/cursor.js';
import { parseMouse } from '../mouse.js';
export interface KeyHint {
  key: string;
  label: string;
  action: string;
}
export interface KeyContext {
  screen: 'hive' | 'chat';
  focus?: string;
  running?: boolean;
  reading?: boolean;
  detail?: boolean;
  zoom?: boolean;
  output?: boolean;
  plan?: boolean;
  card?: InteractionRequest;
  tabs?: number;
}
const item = (key: string, label: string, action: string): KeyHint => ({ key, label, action });
export function keyHints(context: KeyContext): KeyHint[] {
  const { screen, focus = 'input', running, reading, detail, card } = context;
  if (card) {
    if (card.kind === 'question')
      return card.options?.length
        ? [item('↑↓', '选择', 'approval-next'), item('Enter', '回答', 'answer'), item('Esc', '跳过', 'skip')]
        : [];
    const remember = !card.forced && card.suggestedRule !== undefined;
    return [
      item('Y', '允许一次', 'approve:0'),
      item('Esc', '拒绝', `approve:${remember ? 3 : 1}`),
      item('↑↓ Enter', '选择', 'approval-next'),
      ...(remember ? [item('授权规则：', card.suggestedRules?.join(', ') ?? card.suggestedRule!, 'approval-next')] : []),
    ];
  }
  if (detail)
    return [
      item('←', '上一个', 'tool-previous'),
      item('→', '下一个', 'tool-next'),
      item('↑↓', '滚动', 'tool-scroll'),
      item('Esc/Ctrl+O', '关闭', 'tool-close'),
    ];
  if (context.zoom)
    return [
      ...(context.plan
        ? [item('双击成员', '看输出', 'output')]
        : [item('双击工具', '详情', 'tool-open'), item('Ctrl+T', '思考', 'thinking')]),
      item('↑↓', '滚动', 'scroll'),
      item('PgUp/PgDn', '翻页', 'page'),
      item('g/G', '顶/底', 'top'),
      item('Esc', '返回', 'zoom-close'),
    ];
  if (screen === 'chat') {
    if (reading)
      return [
        item('↑↓', '滚动', 'read-scroll'),
        item('PgUp/PgDn', '翻页', 'read-page'),
        item('End/Esc', '返回输入', 'read-close'),
        item('Ctrl+F', '查找', 'find'),
        item('Ctrl+P', '搜索', 'palette'),
        item('Ctrl+T', '思考', 'thinking'),
      ];
    if (running)
      return [
        item('Esc', '中断', 'interrupt'),
        item('Enter', '排队插话', 'submit'),
        item('Ctrl+P', '搜索', 'palette'),
        item('Shift+↑↓', '阅读', 'read-page'),
        item('Ctrl+O', '工具输出', 'tool-open'),
        item('Ctrl+T', '思考', 'thinking'),
      ];
    return [
      item('Enter', '发送', 'submit'),
      item('Ctrl+P', '搜索', 'palette'),
      item('Shift+Enter', '换行', 'newline'),
      item('Ctrl+F', '查找', 'find'),
      item('/', '命令', 'commands'),
      item('@', '文件', 'mention'),
      item('Ctrl+G', 'Hive', 'switch'),
      item('?', '帮助', 'help'),
    ];
  }
  if (focus === 'colony')
    return [
      item('↑↓', '选择', 'select-next'),
      item('Enter', '看输出', 'output'),
      item('Space', '菜单', 'menu'),
      item('/hive', '设置', 'hive-settings'),
      item('Ctrl+P', '搜索', 'palette'),
      item('m', '指示', 'steer'),
      item('p', '暂停', 'pause'),
      item('x×2', '取消', 'cancel'),
      item('d', '改动', 'diff'),
      item('Esc', '返回输入', 'input'),
    ];
  if (focus === 'mission')
    return [
      ...(context.output ? [item('双击/Enter', '全屏输出', 'zoom-open'), item('Ctrl+T', '思考', 'thinking')] : []),
      ...(context.plan ? [item('Enter/双击', '展开计划', 'plan-open')] : []),
      item('←→', '切页', 'tab-next'),
      item('↑↓', '滚动', 'scroll'),
      item('PgUp/PgDn', '翻页', 'page'),
      item('g/G', '顶/底', 'top'),
      item('Tab', '下一栏', 'focus-next'),
      item('Esc', '返回输入', 'input'),
    ];
  if (focus === 'signals')
    return [
      item('↑↓', '滚动', 'scroll'),
      item('Enter', '打开', 'signal'),
      item('Tab', '下一栏', 'focus-next'),
      item('Esc', '返回输入', 'input'),
    ];
  return running
    ? [
        item('Enter', '插话', 'submit'),
        item('Esc', '中断', 'interrupt'),
        item('Ctrl+P', '搜索', 'palette'),
        item('/hive', '设置', 'hive-settings'),
        item('@', '指挥成员', 'mention'),
        item('点击/F6', '面板', 'focus-next'),
        item('Ctrl+O', '工具输出', 'tool-open'),
        item('?', '帮助', 'help'),
      ]
    : [
        item('Enter', '发起任务', 'submit'),
        item('/hive', '设置', 'hive-settings'),
        item('Ctrl+P', '搜索', 'palette'),
        item('@', '指挥成员', 'mention'),
        item('/', '命令', 'commands'),
        item('点击/F6', '面板', 'focus-next'),
        item('Ctrl+G', '对话', 'switch'),
        item('?', '帮助', 'help'),
      ];
}
/** Whole items only; lower-priority items disappear from the right. */
export function fitKeyHints(items: KeyHint[], columns: number) {
  const shown: (KeyHint & { x: number; width: number })[] = [];
  let x = 0;
  for (const hint of items) {
    const width = displayWidth(`${hint.key} ${hint.label}`);
    if (x + width > columns) break;
    shown.push({ ...hint, x, width });
    x += width + 2;
  }
  return shown;
}
export function KeyBar({ items, columns, onAction }: { items: KeyHint[]; columns: number; onAction?(action: string): void }) {
  const theme = useTheme(),
    { mouse } = useTerminal(),
    box = useRef<DOMElement>(null);
  useBoxMetrics(box);
  const shown = fitKeyHints(items, columns);
  useInput(
    (input) => {
      if (!onAction || mouse === false) return;
      const origin = absoluteOrigin(box.current);
      if (!origin) return;
      for (const event of parseMouse(input)) {
        if (event.kind !== 'press' || event.button !== 'left' || event.shift || event.y !== origin.y) continue;
        const hint = shown.find((hint) => event.x >= origin.x + hint.x && event.x < origin.x + hint.x + hint.width);
        if (hint) onAction(hint.action);
      }
    },
    { isActive: Boolean(onAction) },
  );
  return (
    <Box ref={box} height={1} flexShrink={0}>
      <Text wrap="truncate-end">
        {shown.map((hint, index) => (
          <Text key={`${hint.action}-${index}`}>
            {index ? '  ' : ''}
            <Text color={theme.accent} bold>
              {hint.key}
            </Text>
            <Text color={theme.muted}> {hint.label}</Text>
          </Text>
        ))}
      </Text>
    </Box>
  );
}
