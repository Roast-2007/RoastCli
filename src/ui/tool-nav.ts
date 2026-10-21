import type { AgentView, ToolView } from './store/reducer.js';
/** 显示顺序稳定，同一个调用以最新状态为准。 */
export function toolsOf(view: AgentView): ToolView[] {
  const tools = new Map<string, ToolView>();
  for (const item of view.items)
    for (const tool of item.kind === 'tool' ? [item.tool] : item.kind === 'tool-group' ? item.tools : []) tools.set(tool.callId, tool);
  for (const tool of view.tools) tools.set(tool.callId, tool);
  return [...tools.values()];
}
export function latestTool(view: AgentView): ToolView | undefined {
  if (view.tools[0]) return view.tools[0];
  for (let i = view.items.length - 1; i >= 0; i--) {
    const item = view.items[i]!;
    if (item.kind === 'tool') return item.tool;
    if (item.kind === 'tool-group') return item.tools.at(-1);
  }
  return undefined;
}
/** 运行中的 agent 此刻在做什么：工具名、思考中或输出中 */
export function activityOf(view: AgentView | undefined): string | undefined {
  if (!view?.running) return undefined;
  return view.tools.at(-1)?.name ?? (view.reasoning.trim() ? '思考中' : view.pending.trim() ? '输出中' : undefined);
}
