import { describe, expect, it, vi } from 'vitest';
import { displayWidth } from '../../../src/core/text-width.js';
import { missionTabs } from '../../../src/ui/hive/tabs.js';
import { deckFixture, tick } from './fixture.js';

const left = '\x1b[D',
  right = '\x1b[C',
  down = '\x1b[B',
  esc = '\x1b',
  enter = '\r',
  f6 = '\x1b[17~';

function click(frame: string, label: string, button = 0) {
  const lines = frame.split('\n');
  const y = lines.findIndex((line) => line.includes(label));
  expect(y).toBeGreaterThanOrEqual(0);
  const x = displayWidth(lines[y]!.split(label)[0]!);
  return `\x1b[<${button};${x + 1};${y + 1}M`;
}

describe('Hive settings and navigation', () => {
  it('searches the selected output from any pane and jumps to its original context',async()=>{
    const f=await deckFixture(90,22);
    try{
      f.store.addNotice('main',Array.from({length:64},(_,i)=>i===15?'定位标记':'文字-'+i).join('\n'));
      await f.send('保留草稿');
      await f.send('\x06');
      await f.send('定位');
      expect(f.tty.frame()).toContain('定位标记');
      await f.send(enter);
      expect(f.tty.frame()).toContain('文字-14');
      expect(f.tty.frame()).not.toContain('文字-63');
      await f.send('G');
      expect(f.tty.frame()).toContain('文字-63');
      await f.send(esc);
      expect(f.draft.state?.lines).toEqual(['保留草稿']);
    }finally{await f.close()}
  });
  it('keeps the selected tab visible and clickable at every width, without numbered labels', () => {
    for (const width of [4, 5, 9, 14, 19, 22, 28, 34, 40, 48, 75]) {
      for (const tab of [0, 1, 2, 3, 4, 5, 6]) {
        const tabs = missionTabs(width, tab, false, false, true);
        expect(tabs.some((item) => item.tab === tab)).toBe(true);
        const text = tabs.map((item) => item.text).join('│');
        expect(text).not.toMatch(/\d/);
        if (width >= 6) expect(tabs.find((item) => item.tab === tab)?.text).toMatch(/^\[.+\]$/);
        expect(displayWidth(text)).toBeLessThanOrEqual(width);
        for (const item of tabs) expect(displayWidth(text.split(item.text)[0]!)).toBe(item.x);
      }
    }
  });

  it('keeps the visible tab labels aligned with the mouse after scrolling long output', async () => {
    const f = await deckFixture(100, 24, { ascii: true });
    try {
      f.store.pushEvent('main', { type: 'text-delta', text: Array.from({ length: 90 }, (_, i) => `output-${i}`).join('\n') });
      f.store.flush();
      f.session.swarm.board.write('/notice', '正确的黑板', { author: 'main' });
      await f.send(f6);
      await f.send('\t');
      await f.send(right);
      await f.send('g');
      expect(f.tty.frame()).toContain('已上翻');
      expect(f.tty.frame()).toContain('[输出]');
      await f.send(click(f.tty.frame(), '黑板'));
      expect(f.tty.frame()).toContain('[黑板]');
      expect(f.tty.frame()).toContain('正确的黑板');
    } finally {
      await f.close();
    }
  });
  it('switches between every narrow tab, resizes into split view, and leaves editor arrows alone', async () => {
    const f = await deckFixture(39, 18);
    try {
      f.store.setMeta({
        messages: [{ id: 'msg', from: 'main', to: 'broadcast', subject: 'hello', kind: 'info', body: '蜜蜂来信', refs: [], hop: 0, at: 1 }],
      });
      f.session.swarm.board.write('/relay', '黑板原文', { author: 'main' });
      await f.send('草稿👩‍💻');
      await f.send(f6);
      await f.send(right);
      await f.send(left);
      expect(f.tty.frame()).toContain('/relay');
      await f.send(left);
      await f.send(left);
      expect(f.tty.frame()).toContain('黑板原文');
      await f.send(left);
      expect(f.tty.frame()).toContain('蜜蜂来信');
      f.tty.columns = 96;
      f.tty.emit('resize');
      await tick();
      await f.send(left);
      expect(f.tty.frame()).toContain('/relay');
      expect(f.tty.frame()).not.toContain('蜜蜂来信');
      await f.send(right);
      expect(f.tty.frame()).toContain('蜜蜂来信');
      await f.send(esc);
      await f.send(left);
      await f.send('！');
      expect(f.draft.state?.lines).toEqual(['草稿！👩‍💻']);
    } finally {
      await f.close();
    }
  });

  it('previews and applies one count using real mouse coordinates without sending the saved draft', async () => {
    const f = await deckFixture(58, 20);
    try {
      await f.send('保留🐝草稿');
      f.controller.runCommand('/hive');
      await vi.waitFor(() => expect(f.tty.frame()).toContain('蜂群设置'));
      await f.send('并行数');
      await f.send(enter);
      await f.send('调研');
      await f.send(enter);
      expect(f.tty.frame()).toContain('3 个 scout');
      await f.send(click(f.tty.frame(), '[+]'));
      expect(f.tty.frame()).toContain('4 个 scout');
      f.tty.columns = 19;
      f.tty.rows = 6;
      f.tty.emit('resize');
      await vi.waitFor(() => {
        const frame = f.tty.frame();
        expect(frame).toContain('4 个 scout');
        expect(frame.split('\n').every((line) => displayWidth(line) <= 19)).toBe(true);
      });
      f.tty.columns = 58;
      f.tty.rows = 20;
      f.tty.emit('resize');
      await vi.waitFor(() => expect(f.tty.frame()).toContain('[应用]'));
      await f.send(click(f.tty.frame(), '[-]', 64));
      expect(f.tty.frame()).toContain('5 个 scout');
      expect(f.store.getState().meta.n).toBe(3);
      await f.send(click(f.tty.frame(), '[应用]'));
      expect(f.store.getState().meta).toMatchObject({ strategy: 'research', n: 5, overlay: 'swarm' });
      expect(f.tty.frame()).toContain('并行 5');
      const submit = vi.spyOn(f.controller, 'submit').mockImplementation(() => {});
      await f.send('发起任务');
      await f.send(enter);
      await f.send('整理引用');
      await f.send(enter);
      expect(submit).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'mission', goal: '整理引用', n: 5, strategy: expect.objectContaining({ name: 'research' }) }),
        '/hive research 5 整理引用',
      );
      expect(f.store.getState().meta.overlay).toBeNull();
      expect(f.draft.state?.lines).toEqual(['保留🐝草稿']);
    } finally {
      await f.close();
    }
  });

  it('restores a suspended instruction after a question without routing question keystrokes to the recipient', async () => {
    const f = await deckFixture(88, 24);
    try {
      const steer = vi.spyOn(f.controller, 'steerAgent').mockReturnValue('已发送给主会话');
      await f.send(f6);
      await f.send('m');
      await f.send('只检查中文🐝');
      expect(f.tty.frame()).toContain('只检查中文');
      const response = f.session.broker.request(
        { kind: 'question', agentId: 'main', question: '切换到哪一项？', options: ['默认值', '另一项'] },
        new AbortController().signal,
      );
      await vi.waitFor(() => expect(f.tty.frame()).toContain('切换到哪一项'));
      expect(f.tty.frame()).not.toContain('只检查中文');
      await f.send(down);
      await f.send(enter);
      expect(await response).toEqual({ kind: 'question', answer: '另一项' });
      expect(steer).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(f.tty.frame()).toContain('只检查中文'));
      await f.send(enter);
      expect(steer).toHaveBeenCalledExactlyOnceWith('main', '只检查中文🐝');
    } finally {
      await f.close();
    }
  });
  it('steers a live worker without replacing the draft, handles disappearance and keeps restored members read-only', async () => {
    const f = await deckFixture(80, 24);
    try {
      const root = f.store.getState().meta.swarm[0]!;
      const worker = {
        ...root,
        id: 'w1',
        parentId: 'main',
        depth: 1,
        role: 'worker' as const,
        state: 'running' as const,
        brief: '实现功能',
      };
      const restored = { ...worker, id: 'w2', restored: true, state: 'done' as const, brief: '历史任务' };
      const steer = vi.spyOn(f.controller, 'steerAgent').mockReturnValue('已发送给 w1');
      f.store.setMeta({ swarm: [root, worker, restored] });
      await f.send('尚未发送的草稿');
      await f.send(f6);
      await f.send(down);
      await f.send('m');
      expect(f.tty.frame()).toContain('发送指示 · w1');
      await f.send('核对边界');
      await f.send(enter);
      expect(steer).toHaveBeenCalledWith('w1', '核对边界');
      expect(f.draft.state?.lines).toEqual(['尚未发送的草稿']);
      await f.send(' ');
      expect(f.tty.frame()).toContain('暂停执行');
      f.store.setMeta({ swarm: [root, restored] });
      await vi.waitFor(() => expect(f.store.getState().focus).toBe('main'));
      await f.send(down);
      await f.send(' ');
      expect(f.tty.frame()).toContain('历史成员');
      expect(f.tty.frame()).toContain('查看完整任务与报告');
      expect(f.tty.frame()).not.toMatch(/暂停执行|取消任务|发送指示/);
      await f.send(esc);
      await f.send('m');
      expect(steer).toHaveBeenCalledTimes(1);
      expect(f.draft.state?.lines).toEqual(['尚未发送的草稿']);
    } finally {
      await f.close();
    }
  });
});
