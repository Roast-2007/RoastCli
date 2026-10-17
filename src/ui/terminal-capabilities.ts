import type { Readable } from 'node:stream';

interface ProbeInput extends Readable {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?(enabled: boolean): unknown;
}
interface ProbeOutput {
  isTTY?: boolean;
  write(bytes: string): unknown;
}

/** Probe before Ink owns stdin, in raw mode so replies cannot be echoed or line buffered. */
export function probeKittyKeyboard({
  stdin = process.stdin,
  stdout = process.stdout,
  term = process.env['TERM'],
  timeoutMs = 225,
}: {
  stdin?: ProbeInput;
  stdout?: ProbeOutput;
  term?: string;
  timeoutMs?: number;
} = {}): Promise<boolean> {
  if (!stdin.isTTY || !stdout.isTTY || !stdin.setRawMode || term === 'dumb') return Promise.resolve(false);
  const wasRaw = stdin.isRaw === true,
    wasFlowing = stdin.readableFlowing === true;
  return new Promise((resolve) => {
    let received = Buffer.alloc(0),
      settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdin.pause();
      stdin.off('data', onData);
      // Latin-1 gives a reversible one-byte mapping, even across split UTF-8 keys.
      const replies = received.toString('latin1');
      const supported = /\x1b\[\?\d+u/.test(replies);
      const keys = Buffer.from(replies.replace(/\x1b\[\?(?:\d+u|[\d;]*c)/g, ''), 'latin1');
      if (keys.length) stdin.unshift(keys);
      try {
        stdin.setRawMode!(wasRaw);
      } catch {
        /* A disconnected terminal may already be gone. */
      }
      if (wasFlowing) stdin.resume();
      resolve(supported);
    };
    const onData = (chunk: Buffer | string) => {
      received = Buffer.concat([received, typeof chunk === 'string' ? Buffer.from(chunk) : chunk]);
      // DA1 is sent after the kitty query: its reply is the end-of-probe sentinel.
      if (/\x1b\[\?[\d;]*c/.test(received.toString('latin1'))) finish();
    };
    try {
      // Node's raw TTY input is also Ink's input transport on Windows. If raw mode
      // is unavailable, don't send queries that could be echoed as cooked input.
      stdin.setRawMode!(true);
      stdin.on('data', onData);
      stdin.resume();
      timer = setTimeout(finish, timeoutMs);
      stdout.write('\x1b[?u\x1b[c');
    } catch {
      finish();
    }
  });
}

let keyboardMode: Promise<'enabled' | 'disabled'> | undefined;
/** One process-wide result shared by trust, provider setup and the workspace. */
export function kittyKeyboardMode(): Promise<'enabled' | 'disabled'> {
  return (keyboardMode ??= probeKittyKeyboard().then((supported) => (supported ? 'enabled' : 'disabled')));
}
