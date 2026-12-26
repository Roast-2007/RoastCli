import { useInput } from 'ink';
import type { UiStore } from '../store/store.js';
import { useViewport } from '../viewport.js';
import { useTerminal } from '../terminal.js';
import { MessagePanel } from '../components/MessagePanel.js';
import { missionTabOrder, TABS } from './tabs.js';
export function deckHelpText(columns: number, ascii: boolean) {
  const tabs = missionTabOrder(columns < 112, columns < 70)
    .map((tab, index) => `${index + 1} ${TABS[tab]}`)
    .join(' · ');
  const diagram =
    columns < 70
      ? '蜂群 | 任务区 | 信号'
      : ascii
        ? ' + 蜂群 + 任务区 + 信号 +\n +------+--------+------+ '
        : ' ┌ 蜂群 ┬ 任务区 ┬ 信号 ┐\n └──────┴────────┴──────┘';
  return `${diagram}
点击面板，或 F6 / Shift+F6 切换焦点 · Esc 回到输入框

设置     /hive 蜂群设置 · 直接输入搜索 · ↑↓ 选择 · Enter 打开 · Esc 逐层返回
策略     /strategy 切换协作方式 · ←→ 调整并行数 · Enter 应用
输入框   Enter 发起任务 / 运行中插话 · @成员 文本 指挥成员 · Ctrl+P 命令面板 · Tab 补全
面板     Tab / Shift+Tab 切换面板 · ↑↓ j/k 选择或滚动 · PgUp/PgDn · g/G
成员     Enter 看输出 · Space 菜单 · m 发指示 · p 暂停/继续 · 2 秒内按两次 x 取消 · d 改动
任务区   ←→ 或 [ ] 切页 · 鼠标点击页签
快捷键   ${tabs}
计划页   标题换行与待办 · Enter / 双击 展开计划、验收和依赖
计划详情 双击成员看输出 · 其他行双击 / Esc 返回原计划位置
输出页   Markdown 与工具摘要 · 双击窗格 / Enter 全屏阅读 · 单击思考行展开 / 收起
查找     Ctrl+F 搜索选中成员的输出 · Enter 跳到原文 · Esc 返回
全屏输出 ↑↓ j/k · PgUp/PgDn b/f · g/G Home/End · 滚轮 · Esc / 双击正文返回
工具详情 双击工具查看该调用 · Ctrl+O 最近工具 · ←→ [ ] 切换 · Esc/Ctrl+O 关闭
鼠标     单击选择/聚焦 · 双击打开 · 右键菜单 · 滚轮滚动指针下的面板
         /mouse off 关闭鼠标以便拖选文字 · 开启时按住 Shift 拖动也能选择
全局     Ctrl+G 切换 Hive/对话 · Shift+Tab 权限模式（输入框中）· Ctrl+O 工具输出 · Ctrl+T 思考全文
         Esc 中断 · Esc×2 回退菜单 · Ctrl+C 清空草稿 / 两次退出
命令     /hive  /strategy  /agents  /board  /model  /mode  /status  /mouse  /help`;
}
export function DeckHelp({ store, height }: { store: UiStore; height: number }) {
  const { columns } = useViewport(),
    { ascii } = useTerminal();
  const close = () => store.setMeta({ overlay: null });
  useInput((input) => {
    if (input === '?') close();
  });
  return <MessagePanel title="帮助 · HIVE Deck" text={deckHelpText(columns, ascii)} height={height} onClose={close} />;
}
