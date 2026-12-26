import { Box, Text } from 'ink';
import { useTheme } from '../theme.js';
import { useTerminal } from '../terminal.js';
import { displayWidth, truncateDisplay } from '../../core/text-width.js';
import { terminalText } from '../../core/terminal-text.js';
export const EMPTY_GUIDES = [
  'Queen 制定计划后显示在这里（黑板 /mission/plan）',
  '选中的成员还没有输出 · 在蜂群栏点击其他成员',
  '选中写代码的成员（worker / lead）查看它的改动',
  '成员之间的消息',
  '成员共享的中间结果',
  '本任务的 token 与费用',
  '审批请求、成员消息和黑板更新会显示在这里',
];
function GuideText({ text }: { text: string }) {
  const theme = useTheme();
  return (
    <>
      {text.split(/(Ctrl\+P|Enter|@成员|\/hive|\/strategy|\?)/g).map((part, index) => (
        <Text key={index} color={index % 2 ? theme.accent : theme.muted}>
          {part}
        </Text>
      ))}
    </>
  );
}
export function MissionGuide({ height, width, strategy }: { height: number; width: number; strategy: string }) {
  const theme = useTheme(),
    { ascii } = useTerminal();
  const compact = width < 40;
  const showTitle = height >= 5;
  const labelWidth = width >= 24 ? 6 : 0;
  const lines = [
    { key: '目标', text: compact ? '输入目标，Enter 发起' : '在下方写下目标，按 Enter 发起任务' },
    { key: '设置', text: compact ? '/hive 策略与模型' : '/hive 选择策略、角色模型和成员' },
    { key: '命令', text: compact ? 'Ctrl+P 搜索' : 'Ctrl+P 搜索命令，保留当前草稿' },
    { key: '指挥', text: compact ? '@成员 发指示' : '@成员 发送指示，Enter 展开计划' },
    { key: '策略', text: '/strategy 更换 · ? 全部操作' },
  ].slice(0, Math.max(0, height - (showTitle ? 2 : 0)));
  const lineWidth = Math.min(width, Math.max(0, ...lines.map((line) => displayWidth(line.text) + labelWidth)));
  return (
    <Box height={height} flexDirection="column" justifyContent="center" alignItems="center" overflow="hidden">
      {showTitle ? (
        <Box height={2}>
          <Text color={theme.accent} bold wrap="truncate-end" aria-label={`HIVE · ${terminalText(strategy)}`}>
            {truncateDisplay(`${ascii ? '*' : '⬡'} HIVE · ${terminalText(strategy)}`, width)}
          </Text>
        </Box>
      ) : null}
      <Box width={lineWidth} flexDirection="column">
        {lines.map((line) => (
          <Text key={line.key} color={theme.muted} wrap="truncate-end">
            {labelWidth ? (
              <Text color={theme.accent} bold>
                {line.key}
                {'  '}
              </Text>
            ) : null}
            <GuideText text={truncateDisplay(line.text, Math.max(0, lineWidth - labelWidth))} />
          </Text>
        ))}
      </Box>
    </Box>
  );
}
