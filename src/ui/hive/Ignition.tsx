import { useLayoutEffect, useMemo, useRef } from 'react';
import { useInput, useStdout } from 'ink';
import path from 'node:path';
import type { Session } from '../../agent/session.js';
import { useTheme } from '../theme.js';
import { gitBranch } from '../status-info.js';
import { isTerminalReply } from '../terminal-replies.js';
import { isMouseInput, parseMouse } from '../mouse.js';
import { hiveGeometry } from './honeycomb.js';
import { IGNITION_MS, ignitionCells, ignitionPalette, type IgnitionCells } from './ignition-frame.js';
import { BSU, ESU, colorDepth, paintCells, sgrPalette } from './ignition-paint.js';
export { ROAST_LOGO } from './wordmark.js';
export { ignitionSize } from './honeycomb.js';
export { IGNITION_MS } from './ignition-frame.js';
/** One cell-diff write per tick, paced by wall time. 16ms is also one Windows timer tick (~64fps there). */
export const IGNITION_FRAME_MS = 16;
/** A resize repaint clears the screen after a debounce; repaint whole frames until it has settled. */
const RESIZE_SETTLE_MS = 300;
/** Closes the handoff update if no workspace frame follows (Ink normally closes it at once). */
const HANDOFF_ESU_MS = 120;
const HIDE_CURSOR = '\x1b[?25l';
export function Ignition({ session, height, columns, onDone, onExit, onShortcut }: { session: Session; height: number; columns: number; onDone(text?: string): void; onExit(): void; onShortcut?(kind:'palette'|'help'):void }) {
  const theme = useTheme(), { stdout } = useStdout(), finished = useRef(false), exiting = useRef(false);
  const callback = useRef(onDone); callback.current = onDone;
  const done = (text?: string) => { if (!finished.current || text) { finished.current = true; callback.current(text); } };
  const branch = useMemo(() => gitBranch(session.log.header.cwd), [session]);
  const facts = `${session.providerName}:${session.model} · ${path.basename(session.log.header.cwd)}${branch ? ` ⎇ ${branch}` : ''} · ${session.config.swarm.maxAgents} agents · worktree ${session.config.swarm.worktrees === false ? '关' : '开'}`;
  const sgr = useMemo(() => sgrPalette(ignitionPalette(theme), colorDepth(stdout)), [theme, stdout]);
  // Size changes only swap geometry; the clock below keeps running.
  const scene = useRef({ geometry: hiveGeometry(columns, height), facts, sgr });
  scene.current = { geometry: hiveGeometry(columns, height), facts, sgr };
  useLayoutEffect(() => {
    let started: number | undefined, cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    let previous: IgnitionCells | undefined, fullUntil = 0;
    const paint = () => {
      if (cancelled || finished.current) return;
      const elapsed = started === undefined ? 0 : Date.now() - started;
      // A slow terminal still owes the previous frame: skip this one, the next diff covers it.
      if (!(stdout as { writableNeedDrain?: boolean }).writableNeedDrain && (!previous || started !== undefined)) {
        const { geometry, facts, sgr } = scene.current;
        const next = ignitionCells(geometry, Math.min(IGNITION_MS, elapsed), facts);
        const bytes = paintCells(Date.now() < fullUntil ? undefined : previous, next, sgr);
        previous = next;
        if (bytes) {
          stdout.write(BSU + HIDE_CURSOR + bytes + ESU, () => { if (!cancelled) started ??= Date.now(); });
          // Non-TTY output (including Ink test streams) may not implement write callbacks.
          if (!stdout.isTTY) started ??= Date.now();
        }
      }
      if (started !== undefined && Date.now() - started >= IGNITION_MS) return done();
      // The frame clock also decides completion; no deadline runs before the first write.
      timer = setTimeout(paint, started === undefined ? IGNITION_FRAME_MS : Math.min(IGNITION_FRAME_MS, Math.max(1, IGNITION_MS - (Date.now() - started))));
    };
    const resized = () => { fullUntil = Date.now() + RESIZE_SETTLE_MS; };
    stdout.on('resize', resized);
    paint();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      stdout.off('resize', resized);
      if (exiting.current) return;
      // Layout cleanup runs before Ink renders the next tree in this commit. Ink has
      // written nothing while the splash was mounted, so its first workspace frame
      // is a full write from the cursor: start it from a cleared, homed screen inside
      // one synchronized update. No cell of the last splash frame can survive.
      stdout.write(`${BSU}\x1b[0m\x1b[2J\x1b[H`);
      setTimeout(() => stdout.write(ESU), HANDOFF_ESU_MS);
    };
  }, [stdout]);
  useInput((input, key) => {
    if (key.eventType === 'release' || isTerminalReply(input)) return;
    if (isMouseInput(input)) {
      if (parseMouse(input).some(event => event.kind === 'press' && event.button === 'left')) done();
      return;
    }
    if (key.ctrl && input === 'c') {
      exiting.current = true;
      return onExit();
    }
    if(onShortcut && ((key.ctrl && input==='p') || ['OP','[11~','[57364u'].includes(input))){
      done();
      return onShortcut(key.ctrl?'palette':'help');
    }
    done(input && !key.ctrl && !key.meta && !key.return && !key.escape && !key.tab && !key.upArrow && !key.downArrow && !key.leftArrow && !key.rightArrow ? input : undefined);
  });
  return null;
}
