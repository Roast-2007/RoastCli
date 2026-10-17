import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { probeKittyKeyboard } from '../../src/ui/terminal-capabilities.js';

class Input extends PassThrough {
  isTTY = true;
  isRaw = false;
  modes: boolean[] = [];
  setRawMode(enabled: boolean) {
    this.modes.push(enabled);
    this.isRaw = enabled;
  }
}
afterEach(() => vi.useRealTimers());

function probe(answer: (stdin: Input) => void, raw = false) {
  const stdin = new Input();
  stdin.isRaw = raw;
  const stdout = {
    isTTY: true,
    write: vi.fn((bytes: string) => {
      expect(stdin.isRaw).toBe(true);
      expect(bytes).toBe('\x1b[?u\x1b[c');
      answer(stdin);
    }),
  };
  return { stdin, stdout, result: probeKittyKeyboard({ stdin, stdout, term: 'xterm-256color' }) };
}

describe('startup keyboard capability probe', () => {
  it.each([
    ['\x1b[?0u\x1b[?62;22c', true],
    ['\x1b[?62;22c', false],
  ] as const)('consumes replies without echo or leftovers: %j', async (reply, supported) => {
    const p = probe((stdin) => stdin.write(reply));
    expect(await p.result).toBe(supported);
    expect(p.stdin.read()).toBeNull();
    expect(p.stdin.modes).toEqual([true, false]);
    expect(p.stdin.listenerCount('data')).toBe(0);
  });
  it('times out without a reply and restores an already raw input', async () => {
    vi.useFakeTimers();
    const p = probe(() => {}, true),
      completed = vi.fn();
    void p.result.then(completed);
    await vi.advanceTimersByTimeAsync(224);
    expect(completed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await p.result).toBe(false);
    expect(p.stdin.modes).toEqual([true, true]);
    expect(p.stdin.listenerCount('data')).toBe(0);
  });
  it('recognizes replies fragmented at every byte boundary', async () => {
    vi.useFakeTimers();
    const p = probe((stdin) => {
      [...Buffer.from('\x1b[?31u\x1b[?62;22c')].forEach((byte, i) => setTimeout(() => stdin.write(Buffer.from([byte])), i * 3));
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(await p.result).toBe(true);
    expect(p.stdin.read()).toBeNull();
  });
  it('unshifts interleaved keys byte for byte, including split Unicode and escape keys', async () => {
    vi.useFakeTimers();
    const user = Buffer.from('中\x1b[A文');
    const p = probe((stdin) => {
      const chunks = [
        user.subarray(0, 1),
        Buffer.from('\x1b[?'),
        Buffer.from('0u'),
        user.subarray(1, 5),
        Buffer.from('\x1b[?62;'),
        Buffer.concat([Buffer.from('22c'), user.subarray(5)]),
      ];
      chunks.forEach((chunk, i) => setTimeout(() => stdin.write(chunk), i * 5));
    });
    await vi.advanceTimersByTimeAsync(30);
    expect(await p.result).toBe(true);
    expect(p.stdin.read()).toEqual(user);
    expect(p.stdin.read()).toBeNull();
  });
  it('keeps keys when the sentinel never arrives', async () => {
    vi.useFakeTimers();
    const p = probe((stdin) => stdin.write('z\x1b[?0u'));
    await vi.advanceTimersByTimeAsync(225);
    expect(await p.result).toBe(true);
    expect(p.stdin.read()).toEqual(Buffer.from('z'));
  });
  it('does not query pipes, dumb terminals or inputs without working raw mode', async () => {
    const stdin = new Input(),
      stdout = { isTTY: true, write: vi.fn() };
    stdin.isTTY = false;
    expect(await probeKittyKeyboard({ stdin, stdout })).toBe(false);
    stdin.isTTY = true;
    expect(await probeKittyKeyboard({ stdin, stdout, term: 'dumb' })).toBe(false);
    stdout.isTTY = false;
    expect(await probeKittyKeyboard({ stdin, stdout })).toBe(false);
    stdout.isTTY = true;
    stdin.setRawMode = () => {
      throw new Error('raw input unavailable (e.g. conhost)');
    };
    expect(await probeKittyKeyboard({ stdin, stdout })).toBe(false);
    expect(stdout.write).not.toHaveBeenCalled();
    expect(stdin.listenerCount('data')).toBe(0);
  });
});
