import { useInput } from 'ink';
import type { Session } from '../../agent/session.js';
import type { UiController } from '../controller.js';
import type { OverlayKind, UiStore } from '../store/store.js';
import { SelectPanel } from './SelectPanel.js';

type Destination = OverlayKind | 'provider' | 'chat';
interface Props {
  session: Session;
  store: UiStore;
  controller: UiController;
  height: number;
  deck?: boolean;
  find?: { target: string };
}

/** Keep the palette local. A search must never launch a turn or mutate the workspace. */
export function Palette({ session, store, controller, height, deck, find }: Props) {
  const close = () => store.setMeta({ overlay: null });
  useInput((input, key) => {
    if (key.ctrl && input === 'p' && key.eventType !== 'release') close();
  });
  const menus: [Destination, string, string][] = [
    ['swarm', '蜂群设置   /hive', '策略、角色模型与成员管理 · swarm settings'],
    ['hive-models', '角色模型   /hive models', '分配模型、推理强度或恢复自动选择 · agent models'],
    ['strategy', '策略与并行数   /strategy', '选择任务的协作方式和人数 · parallelism'],
    [
      'link',
      '互联房间   /link',
      session.link
        ? `${session.link.journal.room} · @${session.link.name} · 收件箱、接力与 Arena`
        : '连接 Codex、Claude Code 等外部工具 · Hive Link',
    ],
    ['agents', '蜂群成员   /agents', '查看进度、报告，向成员发送指示'],
    ['ui', '界面与动效   /ui', '预览主题、动画、符号、按键提示和鼠标 · appearance motion hints mouse'],
    ['model', '主会话模型   /model', `${session.providerName}:${session.model} · Queen · 推理强度`],
    ['mode', '权限模式   /mode', '检查和切换工具权限 · Shift+Tab'],
    ['sessions', '恢复会话   /resume', '打开当前目录的会话历史 · sessions history'],
    ['cost', '用量与费用   /cost', '按轮次、成员和模型查看 token 与费用'],
    ['context', '上下文   /context', '查看占用，管理大型工具结果 · context'],
    ['board', '蜂群黑板   /board', '查看成员共享的信息 · blackboard'],
    ['todo', '待办计划   /todo', '查看主会话的任务清单 · plan'],
    ['memory', '记忆   /memory', '浏览已保存的项目说明'],
    ['skills', '技能   /skills', '查看可用技能和说明'],
    ['mcp', '工具服务   /mcp', '检查 MCP 连接和工具'],
    ['logs', '会话日志   /logs', '查看日志路径与诊断信息'],
    ['theme', '配色主题   /theme', '更换终端配色 · color'],
    ['provider', '供应商   /provider', '打开供应商配置向导 · config'],
    ['help', '快捷键与命令   /help', '查看按键说明和帮助 · F1'],
  ];
  if (deck) menus.splice(6, 0, ['chat', '切换到对话   /chat', '保留蜂群工作台草稿 · Ctrl+G']);
  if (find) menus.splice(4, 0, ['find', '查找输出   Ctrl+F', deck ? '在选中成员的输出中定位文字 · find' : '在当前对话中定位文字 · find']);
  return (
    <SelectPanel
      title="命令面板 · Ctrl+P"
      height={height}
      searchable
      fuzzy
      entries={menus.map(([id, label, detail]) => ({ id, label, detail }))}
      footer="↑↓ 选择 · Enter 打开 · Esc 返回"
      onClose={close}
      onSelect={({ id }) => {
        const target = menus.find(([key]) => key === id)?.[0];
        if (!target) return;
        if (target === 'provider' || target === 'chat' || (target === 'swarm' && !deck)) {
          close();
          controller.runCommand(target === 'swarm' ? '/hive' : `/${target}`);
        } else store.setMeta({ overlay: target });
      }}
    />
  );
}
