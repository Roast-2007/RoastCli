import { cleanup, render } from 'ink-testing-library';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { displayWidth } from '../../src/core/text-width.js';
import { ProviderWizard } from '../../src/ui/providers/ProviderWizard.js';
import { tempWorkspace } from '../fixtures/workspace.js';

const size = vi.hoisted(() => ({ columns: 40, rows: 10 }));
const caret = vi.hoisted(() => vi.fn());
vi.mock('ink', async (original) => ({
  ...(await original<typeof import('ink')>()),
  useWindowSize: () => size,
  useCursor: () => ({ setCursorPosition: caret }),
}));
afterEach(() => {
  cleanup();
  Object.assign(size, { columns: 40, rows: 10 });
  vi.unstubAllEnvs();
  caret.mockClear();
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 30));
describe('small provider wizard', () => {
  it('缩放保持长中文草稿、光标位置和当前字段，中文输入法候选框对齐显示列', async () => {
    vi.stubEnv('ROAST_HOME', tempWorkspace().dir);
    vi.stubEnv('ROASTCLI_CONFIG', '');
    const cwd = tempWorkspace().dir;
    const wizard = () => <ProviderWizard cwd={cwd} onExit={() => {}} />;
    const screen = render(wizard());
    const text = '测试'.repeat(12);
    await tick();
    for (const input of ['\r', '\r', '\x1b[6~', '\x15', text + '尾', '\x1b[D']) {
      screen.stdin.write(input);
      await tick();
    }
    for (const [columns, rows] of [
      [24, 7],
      [95, 23],
    ] as const) {
      Object.assign(size, { columns, rows });
      screen.rerender(wizard());
      await tick();
      const lines = screen.lastFrame()!.split('\n');
      expect(lines.length).toBeLessThan(rows);
      expect(lines.every((line) => displayWidth(line) <= columns)).toBe(true);
      expect(screen.lastFrame()).toContain('模型 ID');
      const y = lines.findIndex((line) => line.includes('尾'));
      expect(y).toBeGreaterThan(0);
      const line = lines[y]!;
      expect(caret.mock.lastCall?.[0]).toEqual({ x: displayWidth(line.slice(0, line.indexOf('尾'))), y });
    }
    screen.stdin.write('中');
    await tick();
    expect(screen.lastFrame()).toContain(text + '中尾');
  });

  it('always shows the selected connection field and the navigation footer', async () => {
    const before = process.env['ROAST_HOME'];
    process.env['ROAST_HOME'] = tempWorkspace().dir;
    try {
      const screen = render(<ProviderWizard cwd={tempWorkspace().dir} onExit={() => {}} />);
      await tick();
      screen.stdin.write('\r');
      await tick();
      screen.stdin.write('\r');
      await tick();
      screen.stdin.write('\t');
      await tick();
      screen.stdin.write('\t');
      await tick();
      expect(screen.lastFrame()).toContain('模型 ID');
      expect(screen.lastFrame()).toContain('Enter');
      expect(screen.lastFrame()!.split('\n').length).toBeLessThan(10);
      screen.unmount();
    } finally {
      if (before === undefined) delete process.env['ROAST_HOME'];
      else process.env['ROAST_HOME'] = before;
    }
  });
  it('keeps credentials, review pages, validation errors and saved navigation visible', async () => {
    const before = process.env['ROAST_HOME'];
    process.env['ROAST_HOME'] = tempWorkspace('roast-long-provider-configuration-directory-to-force-review-path-wrapping-').dir;
    try {
      const screen = render(<ProviderWizard cwd={tempWorkspace().dir} onExit={() => {}} />);
      const press = async (key: string) => {
        screen.stdin.write(key);
        await tick();
        expect(screen.lastFrame()!.split('\n').length).toBeLessThan(10);
      };
      await tick();
      await press('\r');
      await press('\r');
      await press('\r');
      await press('\r');
      await press('\r');
      expect(screen.lastFrame()).toContain('API Key');
      await press('test-secret');
      await press('\t');
      expect(screen.lastFrame()).toContain('Reasoning effort');
      await press('\u001b[C');
      expect(screen.lastFrame()).toContain('none');
      await press('\t');
      expect(screen.lastFrame()).toContain('设为默认');
      await press('\r');
      expect(screen.lastFrame()).toContain('确认并保存');
      expect(screen.lastFrame()).toContain('默认模型：deepseek:deepseek-chat');
      expect(screen.lastFrame()).toContain('Enter 保存');
      await press('\u001b[6~');
      expect(screen.lastFrame()).toContain('Reasoning effort');
      await press('\u001b[6~');
      expect(screen.lastFrame()).toContain('默认模型');
      await press('G');
      expect(screen.lastFrame()).toContain('默认模型：deepseek:deepseek-chat');
      expect(screen.lastFrame()).toContain('下一次启动生效');
      expect(screen.lastFrame()!.replace(/\s+/g, '')).toContain('config.json');
      expect(screen.lastFrame()).not.toContain('test-secret');
      await press('\r');
      expect(screen.lastFrame()).toContain('保存成功');
      expect(screen.lastFrame()).toContain('Esc 完成');
      screen.unmount();
    } finally {
      if (before === undefined) delete process.env['ROAST_HOME'];
      else process.env['ROAST_HOME'] = before;
    }
  });
});
