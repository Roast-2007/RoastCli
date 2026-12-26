import { render } from 'ink';
import { describe, expect, it, vi } from 'vitest';
import { createSession } from '../../src/agent/session.js';
import { ConfigSchema, trustProject } from '../../src/core/config.js';
import { displayWidth } from '../../src/core/text-width.js';
import { LinkClient } from '../../src/link/client.js';
import { LinkJournal } from '../../src/link/journal.js';
import { ProviderRegistry } from '../../src/providers/adapter.js';
import { createUiController } from '../../src/ui/controller.js';
import { Deck } from '../../src/ui/hive/Deck.js';
import type { EditorState } from '../../src/ui/input/editor.js';
import { createUiStore } from '../../src/ui/store/store.js';
import { textScript } from '../fixtures/chunks.js';
import { ScriptedProvider } from '../fixtures/scripted-provider.js';
import { tempWorkspace } from '../fixtures/workspace.js';
import { Input, Terminal } from './hive/fixture.js';

async function setup(join = true, disallowedTools: string[] = []) {
  const ws = tempWorkspace();
  ws.file('.roast/config.json', JSON.stringify({ permissions: { deny: [] } }));
  trustProject(ws.dir);
  const link = LinkClient.join(new LinkJournal(ws.dir, 'cli'), 'alice', 'roast');
  const peer = LinkClient.join(new LinkJournal(ws.dir, 'cli'), 'bob', 'codex', ['评审']);
  const provider = new ScriptedProvider([textScript('ok')]);
  const providers = new ProviderRegistry();
  providers.register('p', provider);
  const config = ConfigSchema.parse({
    providers: { p: { driver: 'openai-compat', auth: 'none' } },
    default: 'p:m',
    ui: { motion: 'reduced' },
    swarm: { worktrees: false },
  });
  const session = await createSession({ cwd: ws.dir, providers, config, link: join ? link : undefined, disallowedTools });
  const store = createUiStore();
  const watch = vi.spyOn(link, 'timeline');
  const controller = createUiController(session, store, { exit() {} });
  const command = (line: string) => {
    controller.submit(line, line);
    store.flush();
    const item = store.getState().agents.main!.items.at(-1);
    if (item?.kind !== 'notice') throw new Error('未收到命令提示 ' + line);
    return item.text;
  };
  return {
    ws,
    session,
    provider,
    store,
    watch,
    controller,
    peer,
    command,
    send: (to: string, text: string) => peer.change(() => ({ type: 'message', to, text })),
    close: async () => {
      controller.dispose();
      await session.shutdown();
      link.close();
      peer.close();
    },
  };
}

describe('Hive Link 终端', { timeout: 15_000 }, () => {
  it('会话禁读时不订阅收件箱，斜杠命令也不能披露取回的详情', async () => {
    const f = await setup(true, ['hive_inbox', 'hive_tasks', 'hive_peers']);
    try {
      f.send('alice', 'secret-notice');
      f.peer.delegate({ to: 'alice', goal: 'secret-task' });
      for (const name of ['inbox', 'tasks', 'peers']) expect(f.command('/link ' + name)).toContain('deny');
      expect(f.watch).not.toHaveBeenCalled();
      expect(JSON.stringify(f.store.getState())).not.toMatch(/secret-/);
      expect(f.provider.requests).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  it('等待消息期间更新按成员及任务设置的 deny，允许的通知仍能到达', async () => {
    const f = await setup();
    const charlie = LinkClient.join(f.peer.journal, 'charlie', 'custom');
    try {
      expect(f.watch).toHaveBeenCalledTimes(1);
      const deny = ['hive_inbox(bob)', 'hive_tasks(t1)', 'hive_peers(bob)'];
      f.ws.file('.roast/config.json', JSON.stringify({ permissions: { deny } }));
      charlie.change(() => ({ type: 'message', to: 'alice', text: 'open-message' }));
      f.send('alice', 'secret-message');
      charlie.delegate({ to: 'alice', goal: 'secret-task' });
      await vi.waitFor(() => expect(f.store.getState().meta.toast?.text).toContain('open-message'), { timeout: 5000 });
      expect(f.command('/link inbox')).toContain('open-message');
      expect(f.command('/link peers')).not.toContain('@bob');
      expect(f.command('/link tasks')).not.toContain('secret-');
      expect(JSON.stringify(f.store.getState().meta)).not.toContain('secret-');
      expect(f.provider.requests).toHaveLength(0);
    } finally {
      charlie.close();
      await f.close();
    }
  });

  it('普通会话仅显示接入说明，不订阅房间', async () => {
    const f = await setup(false);
    try {
      expect(f.command('/link')).toContain('roast --link');
      expect(f.watch).not.toHaveBeenCalled();
      expect(f.provider.requests).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  it('列出成员和任务，收件箱只显示最近的目标消息和广播，查询结果不写入模型历史', async () => {
    const f = await setup();
    try {
      f.controller.runCommand('/link');
      expect(f.store.getState().meta.overlay).toBe('link');
      f.store.setMeta({ overlay: null });
      const peers = f.command('/link peers');
      expect(peers).toContain('cli');
      expect(peers).toContain('@bob · codex');
      expect(peers).toContain('评审');
      f.send('alice', 'old-message');
      for (let i = 0; i < 19; i++) f.send('alice', 'peer-message-' + i);
      f.send('*', '\x1b[31m开会 🐝\x1b[0m');
      f.send('other', 'not-for-alice');
      f.session.link!.change(() => ({ type: 'message', to: '*', text: 'my-broadcast' }));
      const inbox = f.command('/link inbox');
      expect(inbox).toContain('peer-message-0');
      expect(inbox).toContain('开会 🐝');
      expect(inbox).not.toMatch(/old-message|not-for-alice|my-broadcast|\x1b/);
      f.peer.delegate({ to: 'alice', goal: '额外任务\x1b[2J' });
      const tasks = f.command('/link tasks');
      expect(tasks).toContain('t1 · queued · @alice · 额外任务');
      expect(tasks).not.toContain('\x1b');
      expect(f.provider.requests).toHaveLength(0);
      f.controller.submit('只回复 ok', '只回复 ok');
      await f.controller.whenIdle();
      expect(f.provider.requests).toHaveLength(1);
      expect(JSON.stringify(f.provider.requests[0]!.messages)).toContain('只回复 ok');
      expect(JSON.stringify([f.provider.requests, f.session.displayEvents()])).not.toMatch(/peer-message-|额外任务|开会|not-for-alice/);
    } finally {
      await f.close();
    }
  });

  it('模型流式输出中到达的外部通知不会变成插话或触发新请求', async () => {
    const f = await setup();
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const stream = f.provider.stream.bind(f.provider);
    vi.spyOn(f.provider, 'stream').mockImplementation(async function* (request) {
      for await (const chunk of stream(request)) {
        yield chunk;
        if (chunk.type === 'text-delta') await gate;
      }
    });
    try {
      f.controller.submit('继续', '继续');
      await vi.waitFor(() => expect(f.provider.requests).toHaveLength(1), { timeout: 3000 });
      f.send('alice', 'peer-stream-notice');
      await vi.waitFor(() => expect(f.store.getState().meta.toast?.text).toContain('peer-stream-notice'), { timeout: 5000 });
      expect(f.controller.isRunning()).toBe(true);
      expect(f.store.getState().meta.queued).toEqual([]);
      resume();
      await f.controller.whenIdle();
      expect(f.provider.requests).toHaveLength(1);
      expect(JSON.stringify(f.session.displayEvents())).not.toContain('peer-stream-notice');
    } finally {
      resume();
      await f.controller.whenIdle();
      await f.close();
    }
  });

  it('窄屏接收外部信号时保留草稿、清除控制序列、按完整字素截断，关闭时中断订阅', async () => {
    const f = await setup();
    const tty = new Terminal(56, 18),
      stdin = new Input();
    const draft: { state?: EditorState } = {};
    const view = render(<Deck session={f.session} store={f.store} controller={f.controller} inputDraft={draft} onExit={() => {}} />, {
      stdout: tty as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      interactive: true,
      alternateScreen: true,
      incrementalRendering: false,
      patchConsole: false,
      exitOnCtrlC: false,
    });
    try {
      await vi.waitFor(() => expect(tty.frame()).toContain('输入目标'), { timeout: 5000 });
      const pending = '未发送 👩‍💻 e\u0301';
      stdin.write(pending);
      await vi.waitFor(() => expect(draft.state?.lines).toEqual([pending]), { timeout: 3000 });
      const attack = '\x1b]52;c;Q0xJUA==\x07';
      f.send('alice', attack + 'X' + '🐝'.repeat(80) + '\r\nend');
      await vi.waitFor(() => expect(tty.frame()).toContain('Link @bob'), { timeout: 5000 });
      const toast = f.store.getState().meta.toast!.text;
      expect(toast).toContain('X🐝');
      expect(toast).not.toMatch(/[\r\n\x07\x1b]|[\uD800-\uDFFF]/u);
      expect(displayWidth(toast)).toBeLessThanOrEqual(120);
      expect(tty.chunks.join('')).not.toContain(attack);
      expect(
        tty
          .frame()
          .split('\n')
          .every((line) => displayWidth(line) <= tty.columns),
      ).toBe(true);
      f.peer.delegate({ to: 'alice', goal: '新任务' });
      await vi.waitFor(() => expect(f.store.getState().meta.toast?.text).toContain('t1 · queued'), { timeout: 5000 });
      const state = f.store.getState();
      expect(state.meta.signals?.filter((s) => s.text.startsWith('Link @'))).toHaveLength(1);
      expect(state.meta.queued).toEqual([]);
      expect(state.meta.messages).toEqual([]);
      expect(draft.state?.lines).toEqual([pending]);
      expect(f.provider.requests).toHaveLength(0);
      expect(f.session.loop.committer.state.messages).toEqual([]);
      const signal = f.watch.mock.calls.at(-1)?.[1];
      expect(signal?.aborted).toBe(false);
      f.controller.dispose();
      expect(signal?.aborted).toBe(true);
    } finally {
      view.unmount();
      await view.waitUntilExit();
      view.cleanup();
      await f.close();
    }
  });

  it('项目信任丢失时停止展示新消息，并提示断开', async () => {
    const f = await setup();
    try {
      f.ws.file('.roast/config.json', JSON.stringify({ hooks: { Stop: [{ command: 'changed' }] } }));
      await vi.waitFor(
        () => expect(f.store.getState().meta.signals?.some((s) => s.tone === 'warn' && s.text.includes('已断开'))).toBe(true),
        { timeout: 5000 },
      );
      expect(f.provider.requests).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
});
