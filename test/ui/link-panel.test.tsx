import { render } from 'ink';
import { describe, expect, it, vi } from 'vitest';
import { createSession } from '../../src/agent/session.js';
import { ConfigSchema, trustProject } from '../../src/core/config.js';
import { displayWidth } from '../../src/core/text-width.js';
import { LinkClient } from '../../src/link/client.js';
import { LinkJournal } from '../../src/link/journal.js';
import { remember } from '../../src/link/memory.js';
import { ProviderRegistry } from '../../src/providers/adapter.js';
import { LinkPanel } from '../../src/ui/components/LinkPanel.js';
import { createUiController } from '../../src/ui/controller.js';
import { Deck } from '../../src/ui/hive/Deck.js';
import type { EditorState } from '../../src/ui/input/editor.js';
import { createUiStore } from '../../src/ui/store/store.js';
import { ScriptedProvider } from '../fixtures/scripted-provider.js';
import { tempWorkspace } from '../fixtures/workspace.js';
import { Input, Terminal, tick } from './hive/fixture.js';

const enter = '\r',
  esc = '\x1b',
  down = '\x1b[B',
  refresh = '\x12';

async function panel(width = 64, rows = 16, deny: string[] = [], deck = false) {
  const ws = tempWorkspace();
  ws.file('.roast/config.json', JSON.stringify({ permissions: { deny: [] } }));
  trustProject(ws.dir);
  const alice = LinkClient.join(new LinkJournal(ws.dir, 'demo'), 'alice', 'roast');
  const bob = LinkClient.join(new LinkJournal(ws.dir, 'demo'), 'bob', 'codex', ['评审']);
  const provider = new ScriptedProvider([]);
  const providers = new ProviderRegistry();
  providers.register('p', provider);
  const session = await createSession({
    cwd: ws.dir,
    link: alice,
    providers,
    disallowedTools: deny,
    config: ConfigSchema.parse({
      providers: { p: { driver: 'openai-compat', auth: 'none' } },
      default: 'p:m',
      ui: { motion: 'reduced' },
      swarm: { worktrees: false },
    }),
  });
  const store = createUiStore();
  const controller = createUiController(session, store, { exit() {} });
  const tty = new Terminal(width, rows),
    stdin = new Input();
  const draft: { state?: EditorState } = {};
  const element = deck ? (
    <Deck session={session} store={store} controller={controller} inputDraft={draft} onExit={() => {}} />
  ) : (
    <LinkPanel session={session} store={store} controller={controller} height={rows - 1} />
  );
  const view = render(element, {
    stdout: tty as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    interactive: true,
    alternateScreen: true,
    incrementalRendering: false,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  const frame = () => tty.frame();
  await vi.waitFor(() => expect(frame()).toContain(deck ? '输入目标' : 'Hive Link'), { timeout: 5000 });
  const keys = async (...input: string[]) => {
    for (const key of input) {
      stdin.write(key);
      await tick();
      await view.waitUntilRenderFlush();
    }
    return frame();
  };
  const compose = async (text: string) => {
    expect(await keys('peers', enter, 'bob', enter)).toContain('发送消息');
    expect(await keys(down, enter)).toContain('下一步确认');
    expect(await keys(text, enter)).toContain('确认发给 @bob');
  };
  return {
    ws,
    alice,
    bob,
    controller,
    draft,
    session,
    store,
    provider,
    tty,
    keys,
    compose,
    close: async () => {
      const exited = view.waitUntilExit();
      view.unmount();
      await exited;
      view.cleanup();
      controller.dispose();
      await session.shutdown();
      alice.close();
      bob.close();
    },
  };
}

describe('Hive Link 房间面板', { timeout: 20000 }, () => {
  it('按键名过滤黑板和经验，按任务过滤费用，进入详情时复查最新策略', async () => {
    const f = await panel(80, 20);
    try {
      const deny = ['hive_board(internal)', 'hive_recall(internal)', 'hive_tasks(t1)'];
      const update = () => f.ws.file('.roast/config.json', JSON.stringify({ permissions: { deny } }));
      update();
      f.bob.change(() => ({ type: 'board', key: 'internal', value: 'secret-board', version: 1 }));
      f.bob.change(() => ({ type: 'board', key: 'open', value: 'visible-board', version: 1 }));
      f.bob.change(() => ({
        type: 'memory',
        entry: { key: 'internal', text: 'secret-fact', author: 'bob', files: [], checkedAt: new Date().toISOString() },
      }));
      f.bob.delegate({ to: 'alice', goal: 'secret-task' });
      f.bob.change(() => ({ type: 'usage', taskId: 't1', attempt: 1, run: { harness: 'secret-driver', costUsd: 0.12 } }));
      const home = await f.keys(refresh);
      expect(home).toContain('黑板 · 1');
      expect(home).toContain('共享经验 · 0');
      expect(home).toContain('任务 · 0');
      expect(home).toContain('费用未知');
      expect(await f.keys('board', enter)).toContain('visible-board');
      deny.push('hive_board(open)');
      update();
      expect(await f.keys(enter)).toContain('读取受限');
      expect(await f.keys(refresh)).not.toContain('visible-board');
      expect(f.tty.chunks.join('')).not.toMatch(/secret-|internal/);
      expect(f.provider.requests).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  it('蜂群界面打开房间后只由面板接收按键，返回时保留输入草稿', async () => {
    const f = await panel(60, 18, [], true);
    try {
      const text = '暂存 👩‍💻 e\u0301';
      await f.keys(text);
      expect(f.draft.state?.lines).toEqual([text]);
      expect(await f.keys('\x10', 'link', enter)).toContain('在线成员');
      expect(await f.keys('peers', enter, 'bob')).toContain('@bob');
      await f.keys(esc, esc);
      await vi.waitFor(() => expect(f.store.getState().meta.overlay).toBeNull());
      expect(f.draft.state?.lines).toEqual([text]);
      f.controller.runCommand('/link');
      await vi.waitFor(() => expect(f.tty.frame()).toContain('在线成员'), { timeout: 3000 });
      await f.keys(esc);
      expect(f.draft.state?.lines).toEqual([text]);
      expect(f.provider.requests).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  it('窄屏搜索定向信件与广播，刷新保留筛选，详情隔离终端控制码和模型历史', async () => {
    const f = await panel(36, 10);
    try {
      const attack = '\x1b]52;c;Q0xJUA==\x07';
      f.bob.change(() => ({ type: 'message', to: 'other', text: 'hidden' }));
      f.alice.change(() => ({ type: 'message', to: '*', text: 'own' }));
      f.bob.change(() => ({ type: 'message', to: 'alice', text: 'hello🐝' }));
      const list = await f.keys('inbox', enter);
      expect(list).toContain('hello🐝');
      expect(list).not.toMatch(/hidden|own/);
      expect(await f.keys('new')).toContain('没有匹配项');
      f.bob.change(() => ({ type: 'message', to: '*', text: attack + 'new\u202e🐝 ' + '中文'.repeat(30) + '\nend' }));
      const current = await f.keys(refresh);
      expect(current).toContain('广播');
      expect(current).not.toContain('hello');
      expect(await f.keys(enter)).toContain('new🐝');
      const end = await f.keys('G');
      expect(end).toContain('end');
      expect(end.split('\n').every((s) => displayWidth(s) <= f.tty.columns)).toBe(true);
      expect(await f.keys(esc, esc)).toContain('Hive Link');
      expect(f.tty.chunks.join('')).not.toMatch(/Q0xJUA==|\u202e/);
      expect(f.session.loop.committer.state.messages).toEqual([]);
      expect(f.provider.requests).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  it('任务与黑板可按内容筛选，打开经验记录时重新核验关联文件，Arena 区分未执行与实际测试', async () => {
    const f = await panel();
    try {
      f.bob.delegate({ to: 'alice', goal: '实现接口', acceptance: '合同不变' });
      f.bob.delegate({ to: '*', goal: '后续工作', dependsOn: ['t1'] });
      f.bob.change(() => ({ type: 'board', key: 'api', version: 3, value: 'baseline contract' }));
      f.ws.file('main.ts', '1');
      const entry = remember(f.ws.dir, 'bob', '构建', '本机编译', ['main.ts']);
      f.bob.change(() => ({ type: 'memory', entry }));
      for (const executed of [true, false]) {
        f.bob.change(() => ({
          type: 'arena',
          arenaId: executed ? 'tested' : 'frozen',
          executed,
          recommendation: executed ? 't1' : null,
          entries: [{ id: 't1', commit: 'abcdef', passed: 3, total: 4 }],
        }));
      }
      expect(await f.keys('tasks', enter)).toContain('等待上游');
      expect(await f.keys('实现', enter)).toContain('合同不变');
      expect(await f.keys(esc, esc, 'board', enter, 'contract', enter)).toContain('baseline contract');
      await f.keys(esc, esc, 'recall', enter);
      f.ws.file('main.ts', '2');
      const fact = await f.keys(enter);
      expect(fact).toContain('过期');
      expect(fact).toContain('main.ts');
      const frozen = await f.keys(esc, esc, 'arena', enter, enter);
      expect(frozen).toContain('未运行');
      expect(frozen).not.toContain('3/4');
      expect(await f.keys(esc, down, enter)).toContain('通过 3/4');
      expect(f.provider.requests).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  it('按任务和尝试次数合并费用，存在未知费用时不展示部分总额', async () => {
    const f = await panel();
    try {
      const usage = (attempt: number, costUsd: number | null) =>
        f.bob.change(() => ({
          type: 'usage',
          taskId: 't1',
          attempt,
          run: { harness: 'codex', costUsd, usage: { input: 30, output: 8 } },
        }));
      usage(1, null);
      usage(1, 0.12);
      usage(2, null);
      expect(await f.keys(refresh)).toContain('费用未知');
      const runs = await f.keys('cost', enter);
      expect(runs.match(/t1\/1/g)).toHaveLength(1);
      expect(runs).toContain('$0.12');
      const unknown = await f.keys(enter);
      expect(unknown).toContain('房间合计 · 费用未知');
      expect(unknown).toContain('输入 30');
      usage(2, 0.34);
      expect(await f.keys(esc, esc)).toContain('$0.46');
    } finally {
      await f.close();
    }
  });

  it('消息先预览再确认，返回编辑保留内容，输入命令文本只发一条房间消息', async () => {
    const f = await panel();
    try {
      const draft = '/model 不执行 👩‍💻';
      await f.compose(draft);
      expect(await f.keys(enter)).toContain(draft);
      expect(await f.keys(esc, esc)).toContain(draft);
      expect(f.bob.state().events.filter((e) => e.type === 'message')).toHaveLength(0);
      await f.keys('!', enter, down, enter);
      expect(f.bob.state().events.filter((e) => e.type === 'message')).toMatchObject([{ from: 'alice', to: 'bob', text: draft + '!' }]);
      expect(f.store.getState().meta.toast?.text).toContain('已发送给 @bob');
      expect(f.session.loop.committer.state.messages).toEqual([]);
      expect(f.provider.requests).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  it('窄屏长消息先展示可滚动的完整预览，取消后不写入房间', async () => {
    const f = await panel(36, 10);
    try {
      const text = '消息👩‍💻'.repeat(45) + 'the-end';
      const preview = await f.keys('peers', enter, 'bob', enter, down, enter, text, enter);
      expect(preview).toContain('消息预览');
      expect(preview).toContain('房间可见');
      expect(await f.keys('G')).toContain('the-end');
      expect(await f.keys(enter)).toContain('查看全文');
      expect(await f.keys(down, down, enter)).toContain('查看成员资料');
      expect(f.bob.state().events.some((e) => e.type === 'message')).toBe(false);
      expect(f.provider.requests).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  it.each(['plan', 'deny', 'policy', 'trust', 'reconnect'] as const)('最终确认时复查 %s，失败不能产生消息', async (mode) => {
    const f = await panel(64, 14, mode === 'deny' ? ['hive_send', 'hive_board'] : []);
    let other: LinkClient | undefined;
    try {
      if (mode === 'deny') expect(f.tty.frame()).toContain('黑板 · 权限受限');
      await f.compose('do not send');
      if (mode === 'plan') f.session.permissions.setMode('plan');
      if (mode === 'policy') f.ws.file('.roast/config.json', JSON.stringify({ permissions: { deny: ['hive_send'] } }));
      if (mode === 'trust') f.ws.file('.roast/config.json', JSON.stringify({ hooks: { Stop: [{ command: 'changed' }] } }));
      if (mode === 'reconnect') {
        f.bob.close();
        other = LinkClient.join(f.alice.journal, 'bob', 'other');
      }
      const errors = { plan: 'plan', deny: 'deny', policy: 'deny', trust: '信任', reconnect: '离线' };
      expect(await f.keys(down, enter)).toContain(errors[mode]);
      if (mode === 'trust') f.ws.file('.roast/config.json', JSON.stringify({ permissions: { deny: [] } }));
      expect(f.alice.journal.read().events.filter((e) => e.type === 'message')).toHaveLength(0);
      expect(f.provider.requests).toHaveLength(0);
    } finally {
      other?.close();
      await f.close();
    }
  });
});
