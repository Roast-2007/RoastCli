import { describe, expect, it } from 'vitest';
import { VerifyGate } from '../../src/swarm/verify.js';

describe('验证门禁的执行证据', () => {
  it('按 bash 实际执行的 metadata.command 判定，不把 hook 改写前的命令当作成功验证', () => {
    const gate = new VerifyGate();
    gate.observe({ type: 'tool/call', callId: 'b', name: 'bash', args: { command: 'pnpm test' }, turn: 1, step: 1, at: '' });
    gate.observe({
      type: 'tool/result',
      callId: 'b',
      name: 'bash',
      isError: false,
      content: [],
      durationMs: 1,
      metadata: { exitCode: 0, command: 'pwd' },
      turn: 1,
      step: 1,
      at: '',
    });
    expect(gate.missing(['pnpm test', 'pwd'])).toEqual(['pnpm test']);
  });

  it('后台启动和没有 exitCode 的结果不算完成，子 shell 不冒充顶层验证分段', () => {
    const gate = new VerifyGate();
    for (const [id, command, args, metadata] of [
      ['background', 'pnpm test', { run_in_background: true }, { exitCode: 0 }],
      ['unknown', 'pnpm lint', {}, {}],
      ['subshell', 'echo "$(pnpm typecheck)"', {}, { exitCode: 0 }],
    ] as const) {
      gate.observe({ type: 'tool/call', callId: id, name: 'bash', args: { command, ...args }, turn: 1, step: 1, at: '' });
      gate.observe({
        type: 'tool/result',
        callId: id,
        name: 'bash',
        isError: false,
        content: [],
        durationMs: 1,
        metadata,
        turn: 1,
        step: 1,
        at: '',
      });
    }
    expect(gate.missing(['pnpm test', 'pnpm lint', 'pnpm typecheck'])).toEqual(['pnpm test', 'pnpm lint', 'pnpm typecheck']);
  });
});
