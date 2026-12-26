import type { Session } from '../../agent/session.js';
import { saveConfigPatch } from '../../cli/provider-settings.js';
import type { RoastConfig } from '../../core/config.js';
import type { UiController } from '../controller.js';
import type { UiStore } from '../store/store.js';
import { DEFAULT_THEME, THEMES } from '../theme.js';
import { SelectPanel } from './SelectPanel.js';

type Preference = NonNullable<RoastConfig['ui']>;
type Props = { session: Session; store: UiStore; controller: UiController; height: number };
const themes = Object.keys(THEMES);
const captions: Record<string, string> = {
  aurora: '极光青紫',
  ember: '余烬橙',
  daylight: '浅色终端',
  mono: '单色',
  full: '完整',
  compact: '精简',
  off: '关闭',
  reduced: '减少动态效果',
  hive: 'Hive 蜂群',
  chat: 'Chat 对话',
};
const menus = [
  { id: 'theme', name: '主题', values: themes, detail: '切换配色 · ROAST_THEME 和 NO_COLOR 优先' },
  { id: 'motion', name: '动画', values: ['full', 'reduced'], detail: '简化启动、面板过渡与等待动画 · ROAST_REDUCED_MOTION=1 优先' },
  { id: 'hints', name: '操作提示', values: ['full', 'compact', 'off'], detail: '完整显示首屏引导和按键条，精简仅保留按键条' },
  { id: 'mouse', name: '鼠标', values: [true, false], detail: '开启后可点击和滚动，按住 Shift 拖选文字' },
  { id: 'ascii', name: '简易符号', values: [false, true], detail: '切换边框与状态图标，适合部分字体缺字的终端 · ROAST_ASCII=1 优先' },
  { id: 'home', name: '启动界面', values: ['hive', 'chat'], detail: '下次启动进入蜂群工作台或对话' },
] as const;
const display = (value: string | boolean) => (typeof value === 'boolean' ? (value ? '开启' : '关闭') : (captions[value] ?? value));
export function PreferencesPanel({ session, store, controller, height }: Props) {
  const baseline = () => {
    const { theme, mouse } = store.getState().meta,
      ui = session.config.ui;
    return {
      theme: theme ?? ui?.theme ?? DEFAULT_THEME.name,
      motion: ui?.motion ?? 'full',
      hints: ui?.hints ?? 'full',
      mouse: mouse ?? ui?.mouse ?? true,
      ascii: ui?.ascii ?? false,
      home: ui?.home ?? 'hive',
    };
  };
  const values = { ...baseline(), ...store.getState().meta.preview };
  const adjust = (id: string, delta: number) => {
    const menu = menus.find((option) => option.id === id);
    if (!menu) return;
    const current = store.getState().meta.preview ?? {};
    const choices: readonly (string | boolean)[] = menu.values;
    const value = choices[(choices.indexOf(current[menu.id] ?? baseline()[menu.id]) + delta + choices.length) % choices.length];
    const next: Preference = { ...current, [menu.id]: value };
    if (value === baseline()[menu.id]) delete next[menu.id];
    store.setMeta({ preview: next });
  };
  const changes = Object.keys(store.getState().meta.preview ?? {}).length;
  const close = () => store.setMeta({ overlay: null, preview: undefined });
  const save = () => {
    const patch = store.getState().meta.preview;
    if (!patch || !Object.keys(patch).length) return close();
    saveConfigPatch(session.log.header.cwd, { ui: patch });
    session.config.ui = { ...session.config.ui, ...patch };
    store.setMeta((m) => ({ theme: patch.theme ?? m.theme, mouse: patch.mouse ?? m.mouse, preview: undefined, overlay: null }));
    controller.toast('界面偏好已保存', 'success');
  };
  return (
    <SelectPanel
      title="界面与动效 · 预览"
      height={height}
      entries={[
        ...menus.map(({ id, name, detail }) => ({
          id,
          label: `${name} · ${display(values[id])}${values[id] !== baseline()[id] ? ' *' : ''}`,
          detail,
        })),
        { id: 'save', label: changes ? `保存更改 · ${changes} 项` : '完成', detail: 'Ctrl+S 保存变更并退出，Esc 放弃全部预览' },
      ]}
      footer="←→ 调整 · Enter 切换 · Ctrl+S 保存 · Esc 取消"
      onAdjust={({ id }, delta) => adjust(id, delta)}
      onSave={save}
      onClose={close}
      onSelect={({ id }) => (id === 'save' ? save() : adjust(id, 1))}
    />
  );
}
