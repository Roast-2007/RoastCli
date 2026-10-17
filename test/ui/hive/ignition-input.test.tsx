import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from 'ink';
import { App } from '../../../src/ui/App.js';
import { Deck } from '../../../src/ui/hive/Deck.js';
import { Ignition, IGNITION_MS } from '../../../src/ui/hive/Ignition.js';
import { hiveGeometry } from '../../../src/ui/hive/honeycomb.js';
import { createSession, type Session } from '../../../src/agent/session.js';
import { ConfigSchema } from '../../../src/core/config.js';
import { createUiStore } from '../../../src/ui/store/store.js';
import { createUiController } from '../../../src/ui/controller.js';
import { ProviderRegistry } from '../../../src/providers/adapter.js';
import { ScriptedProvider } from '../../fixtures/scripted-provider.js';
import { tempWorkspace } from '../../fixtures/workspace.js';
import type { EditorState } from '../../../src/ui/input/editor.js';
import { Terminal, Input, tick } from './fixture.js';
import { screenOf } from './vt.js';

const HANDOFF = '\x1b[?2026h\x1b[0m\x1b[2J\x1b[H';
const replies = ['\x1b[?0u', '[?0u', '\x1b[?62;22c', '[?62;22c', '\x1b[>0;276;0c', '\x1b[?2026;1$y', '\x1b[12;34R', '\x1b[I', '\x1b[O'];
const ignored = [...replies, '\x1b[<64;2;2M', '\x1b[<65;2;2M', '\x1b[<0;2;2m', '\x1b[97;1:3u', '\x1b[99;5:3u'];
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('Ignition input and first-frame clock', { timeout: 20_000 }, () => {
  it.each(['hive', 'chat'] as const)('keeps %s animated and its draft clean until a printable key arrives', async (home) => {
    vi.stubEnv('TERM', 'xterm-256color');
    vi.stubEnv('ROAST_REDUCED_MOTION', '0');
    const providers = new ProviderRegistry();
    providers.register('p', new ScriptedProvider([]));
    const session = await createSession({
      cwd: tempWorkspace().dir,
      providers,
      config: ConfigSchema.parse({
        providers: { p: { driver: 'openai-compat', auth: 'none' } },
        default: 'p:m',
        ui: { motion: 'full' },
        swarm: { worktrees: false },
      }),
    });
    const store = createUiStore(),
      controller = createUiController(session, store, { exit() {} });
    const tty = new Terminal(80, 24),
      stdin = new Input(),
      draft: { seed?: number; state?: EditorState } = {};
    const props = { session, store, controller, inputDraft: draft, startup: true };
    const instance = render(home === 'hive' ? <Deck {...props} onExit={() => {}} /> : <App {...props} fullScreen />, {
      stdout: tty as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      interactive: true,
      alternateScreen: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });
    try {
      await tick(30);
      expect(tty.chunks.join('')).toContain('\x1b[?1006h');
      for (const input of ignored) {
        stdin.write(input);
        await tick(20);
        expect(tty.chunks.join(''), input).not.toContain(HANDOFF);
        expect(draft.state?.lines.join('') ?? '', input).toBe('');
      }
      stdin.write('z');
      await vi.waitFor(() => expect(draft.state?.lines.join('')).toBe('z'));
      expect(tty.chunks.join('')).toContain(HANDOFF);
      // The same packets arriving after handoff must not pollute the live editor.
      for (const input of ignored) {
        stdin.write(input);
        await tick(20);
      }
      expect(draft.state?.lines.join('')).toBe('z');
      stdin.write(']\\');
      await tick(30);
      expect(draft.state?.lines.join('')).toBe('z]\\');
      expect(store.getState().agents.main!.items).toEqual([]);
    } finally {
      instance.unmount();
      await instance.waitUntilExit();
      instance.cleanup();
      controller.dispose();
      await session.shutdown();
    }
  });
  it('allows a left press to skip without passing mouse bytes as draft text', async () => {
    const session = {
      log: { header: { cwd: process.cwd() } },
      config: { swarm: { maxAgents: 12 } },
      providerName: 'p',
      model: 'm',
    } as Session;
    const tty = new Terminal(),
      stdin = new Input(),
      done = vi.fn();
    const instance = render(<Ignition session={session} height={39} columns={120} onDone={done} onExit={() => {}} />, {
      stdout: tty as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
      exitOnCtrlC: false,
    });
    try {
      await tick(30);
      stdin.write('\x1b[<0;20;10M');
      await tick(30);
      expect(done).toHaveBeenCalledExactlyOnceWith(undefined);
    } finally {
      instance.unmount();
      await instance.waitUntilExit();
      instance.cleanup();
    }
  });
  it.each(['blocking', 'buffered'] as const)('plays a full timeline after a slow %s first write', async (kind) => {
    vi.useFakeTimers();
    const tty = new Terminal(),
      stdin = new Input(),
      done = vi.fn();
    let first = true,
      flushed: (() => void) | undefined;
    const write = tty.write.bind(tty);
    tty.write = (bytes, callback) => {
      if (first && bytes.includes('\x1b[?2026h')) {
        first = false;
        if (kind === 'blocking') vi.setSystemTime(Date.now() + 750);
        else {
          write(bytes);
          flushed = callback;
          return false;
        }
      }
      return write(bytes, callback);
    };
    const session = {
      log: { header: { cwd: process.cwd() } },
      config: { swarm: { maxAgents: 12 } },
      providerName: 'p',
      model: 'm',
    } as Session;
    const instance = render(<Ignition session={session} height={39} columns={120} onDone={done} onExit={() => {}} />, {
      stdout: tty as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
      exitOnCtrlC: false,
    });
    try {
      if (kind === 'buffered') {
        await vi.advanceTimersByTimeAsync(IGNITION_MS + 500);
        expect(done).not.toHaveBeenCalled();
        flushed!();
      }
      await vi.advanceTimersByTimeAsync(16);
      // Slow first writes must not consume the reveal phase either.
      const geometry = hiveGeometry(120, 39),
        shown = screenOf(tty.chunks, 120, 39);
      for (let row = 0; row < geometry.logo.length; row++) {
        expect(shown[geometry.block.y + row]!.slice(geometry.block.x, geometry.block.x + geometry.block.w).trim()).toBe('');
      }
      await vi.advanceTimersByTimeAsync(IGNITION_MS - 17);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toHaveBeenCalledExactlyOnceWith(undefined);
    } finally {
      instance.unmount();
      instance.cleanup();
    }
  });
});
