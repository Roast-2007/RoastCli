import { useEffect, useState } from 'react';
import { useTerminal } from './terminal.js';

// Group focus, border and selection changes on the same render tick. No
// background animation clock survives the last transition.
const transitions = new Set<(time: number) => void>();
let clock: ReturnType<typeof setInterval> | undefined;
function transition(tick: (time: number) => void) {
  transitions.add(tick);
  clock ??= setInterval(() => {
    const time = Date.now();
    for (const advance of transitions) advance(time);
  }, 32);
  clock.unref?.();
  return () => {
    transitions.delete(tick);
    if (!transitions.size) {
      clearInterval(clock);
      clock = undefined;
    }
  };
}

/** Short color transitions never change geometry or delay keyboard input. */
export function useEntrance(identity: unknown, duration = 160): number {
  const { motion } = useTerminal();
  const [frame, setFrame] = useState({ identity, progress: motion ? 0 : 1 });
  useEffect(() => {
    if (!motion || duration <= 0) return;
    const started = Date.now();
    setFrame({ identity, progress: 0 });
    const stop = transition((now) => {
      const progress = Math.max(0, Math.min(1, (now - started) / duration));
      setFrame({ identity, progress });
      if (progress === 1) stop();
    });
    return stop;
  }, [identity, motion, duration]);
  return !motion || duration <= 0 ? 1 : frame.identity === identity ? frame.progress : 0;
}

export function motionColor(from: string | undefined, to: string | undefined, progress: number): string | undefined {
  if (!from || !to || !/^#[\da-f]{6}$/i.test(from) || !/^#[\da-f]{6}$/i.test(to)) return to;
  const p = 1 - (1 - Math.max(0, Math.min(1, progress))) ** 3;
  const channels = [1, 3, 5].map((offset) => {
    const a = parseInt(from.slice(offset, offset + 2), 16),
      b = parseInt(to.slice(offset, offset + 2), 16);
    return Math.round(a + (b - a) * p)
      .toString(16)
      .padStart(2, '0');
  });
  return `#${channels.join('')}`;
}
