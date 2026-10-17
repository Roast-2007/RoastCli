import { describe, expect, it } from 'vitest';
import { isTerminalReply } from '../../src/ui/terminal-replies.js';

describe('terminal reply guard', () => {
  it('recognizes whole replies and batches with or without the ESC Ink removes', () => {
    for (const reply of [
      '[?0u',
      '[?31u',
      '[?62;22c',
      '[>0;276;0c',
      '[?2026;1$y',
      '[12;34R',
      '[1;2R',
      '[I',
      '[O',
      ']10;rgb:ffff/0000/0000\x07',
      ']11;rgb:0000/0000/0000\x1b\\',
    ]) {
      expect(isTerminalReply(reply), reply).toBe(true);
      expect(isTerminalReply(`\x1b${reply}`), reply).toBe(true);
      expect(isTerminalReply(`\x1b${reply}\x1b[?0u`), reply).toBe(true);
    }
  });
  it('leaves real keys, Unicode, text, mouse packets and kitty key events alone', () => {
    for (const input of [
      '',
      'z',
      ']',
      '\x1b]',
      '\x1b[93;3u',
      '中文👩‍💻',
      '\x1b[A',
      '[97u',
      '[97;1:3u',
      '[<64;2;2M',
      'x[?0u',
      '[?0uabc',
      'hello [I world',
      ']10;unfinished',
    ]) {
      expect(isTerminalReply(input), input).toBe(false);
    }
  });
});
