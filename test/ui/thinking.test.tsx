import { describe, expect, it } from 'vitest';
import { render } from 'ink';
import { App } from '../../src/ui/App.js';
import { createSession } from '../../src/agent/session.js';
import { ConfigSchema } from '../../src/core/config.js';
import { ProviderRegistry } from '../../src/providers/adapter.js';
import { createUiStore, type UiStore } from '../../src/ui/store/store.js';
import { createUiController } from '../../src/ui/controller.js';
import { createOutputRows, type OutputRow } from '../../src/ui/output-rows.js';
import { applyEvent, emptyAgentView, replayView } from '../../src/ui/store/reducer.js';
import {
  THINKING_LINGER_MS,
  lingeringThoughts,
  thinkingOpen,
  thinkingState,
  toggleThinkingAll,
  toggleThinkingItem,
} from '../../src/ui/thinking.js';
import { ScriptedProvider } from '../fixtures/scripted-provider.js';
import { tempWorkspace } from '../fixtures/workspace.js';
import { displayWidth } from '../../src/core/text-width.js';
import { deckFixture, Input, Terminal, tick } from './hive/fixture.js';

const LONG = Array.from({ length: 30 }, (_, i) => `第 ${i} 步推理：检查 reducer 与渲染的边界`).join('\n');
const text = (rows: OutputRow[]) => rows.map((row) => row.spans.map((part) => part.text).join('')).join('\n');
const press = (x: number, y: number) => `\x1b[<0;${x + 1};${y + 1}M`;

function thought(store: UiStore, body: string, agent = 'main') {
  store.pushEvent(agent, { type: 'reasoning-delta', text: body });
  store.pushEvent(agent, { type: 'text-delta', text: '结论。\n\n' });
  store.pushEvent(agent, { type: 'stream-commit' });
  store.flush();
}

describe('思考过程的显示', () => {
  it('records duration for live thinking but not for replayed history', () => {
    let view = applyEvent(emptyAgentView(), { type: 'reasoning-delta', text: '想' }, 1000);
    view = applyEvent(view, { type: 'reasoning-delta', text: '一想' }, 2500);
    view = applyEvent(view, { type: 'text-delta', text: '答' }, 4200);
    expect(view.items[0]).toMatchObject({ kind: 'reasoning', text: '想一想', durationMs: 3200, endedAt: 4200 });
    expect(view.reasoningStartedAt).toBeUndefined();
    const reset = applyEvent(applyEvent(emptyAgentView(), { type: 'reasoning-delta', text: 'x' }, 1), { type: 'stream-reset' }, 2);
    expect(reset.reasoningStartedAt).toBeUndefined();
    const replayed = replayView([
      { type: 'turn/start', turn: 1, at: new Date(0).toISOString(), seq: 1, agentId: 'main' },
      {
        type: 'assistant/message',
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: '旧的思考' },
            { type: 'text', text: '旧回答' },
          ],
        },
        at: new Date(0).toISOString(),
        seq: 2,
        agentId: 'main',
      },
    ] as never);
    const item = replayed.items.find((entry) => entry.kind === 'reasoning');
    expect(item).toMatchObject({ text: '旧的思考' });
    expect(item && 'durationMs' in item).toBe(false);
  });

  it('streams a tail, lingers briefly, then folds into one clickable row that expands to the full text', () => {
    const output = createOutputRows();
    let view = applyEvent(emptyAgentView(), { type: 'turn-start', turn: 1 }, 0);
    view = applyEvent(view, { type: 'reasoning-delta', text: LONG }, 0);
    const live = text(output(view, 60, false));
    expect(live).toContain('✻ 思考中 · ');
    expect(live).toContain('第 29 步推理');
    expect(live).not.toContain('第 20 步推理');
    expect(text(output(view, 60, false, 0, 0, true)).split('\n')).toHaveLength(3);

    view = applyEvent(view, { type: 'text-delta', text: '答案\n\n' }, 6300);
    const id = view.items.find((item) => item.kind === 'reasoning')!.id;
    const lingering = output(view, 60, false, 1, 0, false, { lingering: new Set([id]) });
    expect(text(lingering)).toContain('▾ 思考 · 6.3s');
    expect(text(lingering)).toContain('第 29 步推理');
    expect(lingering.filter((row) => row.thinkId === id)).toHaveLength(7);

    const closed = output(view, 60, false);
    const folded = closed.filter((row) => row.thinkId === id);
    expect(folded).toHaveLength(1);
    expect(text(folded)).toMatch(/^▸ 思考 · 6\.3s · \d+ 字 {2}第 0 步推理/);
    expect(text(closed)).not.toContain('第 29 步推理');

    const open = output(view, 60, false, 1, 0, false, { open: () => true });
    expect(text(open)).toContain('▾ 思考 · 6.3s');
    for (let i = 0; i < 30; i++) expect(text(open)).toContain(`第 ${i} 步推理`);
    expect(open.filter((row) => row.thinkId === id).length).toBeGreaterThan(30);
    // 收起后回到同一行
    expect(output(view, 60, false).find((row) => row.thinkId === id)).toEqual(folded[0]);
    // 窄屏和 ASCII 仍是一行
    expect(text(output(view, 12, true).filter((row) => row.thinkId === id))).toBe('> 思考 · 6.…');
  });

  it('toggles one thought or all of them and reports lingering ids until they expire', () => {
    const base = thinkingState({}, undefined);
    expect(thinkingOpen(base, 'main', 3)).toBe(false);
    expect(thinkingOpen(thinkingState({}, 'expand'), 'main', 3)).toBe(true);
    const one = toggleThinkingItem(base, 'main', 3);
    expect(thinkingOpen(one, 'main', 3)).toBe(true);
    expect(thinkingOpen(one, 'w1', 3)).toBe(false);
    expect(thinkingOpen(toggleThinkingItem(one, 'main', 3), 'main', 3)).toBe(false);
    const all = toggleThinkingAll(one);
    expect(all).toEqual({ expand: true, toggled: [] });
    expect(thinkingOpen(toggleThinkingItem(all, 'main', 3), 'main', 3)).toBe(false);

    const view = applyEvent(
      applyEvent(emptyAgentView(), { type: 'reasoning-delta', text: 'a' }, 0),
      { type: 'text-delta', text: 'b' },
      500,
    );
    expect(lingeringThoughts(view, 600)).toEqual({ ids: [1], until: 500 + THINKING_LINGER_MS });
    expect(lingeringThoughts(view, 500 + THINKING_LINGER_MS).ids).toEqual([]);
  });

  it('expands a folded thought in Chat by clicking it and toggles every thought with Ctrl+T', async () => {
    const providers = new ProviderRegistry();
    providers.register('p', new ScriptedProvider([]));
    const session = await createSession({
      cwd: tempWorkspace().dir,
      providers,
      config: ConfigSchema.parse({
        providers: { p: { driver: 'openai-compat', auth: 'none' } },
        default: 'p:m',
        logsDir: 'logs',
        ui: { motion: 'reduced' },
      }),
    });
    const store = createUiStore(),
      controller = createUiController(session, store, { exit() {} });
    const tty = new Terminal(90, 30),
      stdin = new Input();
    const instance = render(<App session={session} store={store} controller={controller} fullScreen />, {
      stdout: tty as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      interactive: true,
      alternateScreen: true,
      incrementalRendering: false,
      patchConsole: false,
      exitOnCtrlC: false,
    });
    const send = async (data: string) => {
      stdin.write(data);
      await tick();
      await instance.waitUntilRenderFlush();
    };
    try {
      await tick();
      thought(store, LONG);
      await tick(THINKING_LINGER_MS + 100);
      await instance.waitUntilRenderFlush();
      expect(tty.frame()).toContain('▸ 思考');
      expect(tty.frame()).not.toContain('第 29 步推理');
      const y = tty
        .frame()
        .split('\n')
        .findIndex((line) => line.includes('▸ 思考'));
      await send(press(4, y));
      expect(tty.frame()).toContain('▾ 思考');
      expect(tty.frame()).toContain('第 0 步推理');
      expect(tty.frame()).toContain('阅读 ·');
      await send(press(4, y));
      expect(tty.frame()).toContain('▸ 思考');
      await send('\x14');
      expect(store.getState().meta.thinking).toEqual({ expand: true, toggled: [] });
      expect(tty.frame()).toContain('▾ 思考');
      await send('\x14');
      expect(tty.frame()).toContain('▸ 思考');
    } finally {
      instance.unmount();
      await instance.waitUntilExit();
      instance.cleanup();
      controller.dispose();
      await session.shutdown();
    }
  });

  it('expands a member thought in the Deck output pane with a single click', async () => {
    const f = await deckFixture();
    try {
      thought(f.store, LONG);
      await tick(THINKING_LINGER_MS + 100);
      await f.send('\x1b[17~');
      await f.send('2');
      const y = f.tty
        .frame()
        .split('\n')
        .findIndex((line) => line.includes('▸ 思考'));
      expect(y, f.tty.frame()).toBeGreaterThan(0);
      const line = f.tty.frame().split('\n')[y]!;
      const x = displayWidth(line.slice(0, line.indexOf('▸ 思考')));
      await f.send(press(x, y));
      expect(f.tty.frame()).toContain('▾ 思考');
      expect(f.store.getState().meta.thinking?.toggled).toEqual(['main:1']);
    } finally {
      await f.close();
    }
  });
});
