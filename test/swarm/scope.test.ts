import path from 'node:path';
import { symlinkSync, existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { scopeGuardHook } from '../../src/swarm/scope.js';
import { roleGuardHook } from '../../src/swarm/tools.js';
import { PermissionEngine } from '../../src/tools/permissions/engine.js';
import { permissionHook, READ_ONLY_ROLE_KEY } from '../../src/tools/permissions/hook.js';
import { InteractionBroker } from '../../src/core/interaction.js';
import { executeTool } from '../../src/tools/executor.js';
import { writeTool, bashTool } from '../../src/tools/index.js';
import { makeCtx, textOf } from '../tools/helpers.js';
import { tempWorkspace } from '../fixtures/workspace.js';
describe('领地守卫只收紧权限', () => {
  it.each(['deny', 'plan', 'scout'] as const)('scope 内写入依然受 %s 限制', async (kind) => {
    const ws = tempWorkspace(),
      ctx = makeCtx(ws.dir);
    const engine = new PermissionEngine({
      allow: [],
      ask: [],
      deny: kind === 'deny' ? ['write'] : [],
      mode: kind === 'plan' ? 'plan' : 'yolo',
    });
    if (kind === 'scout') ctx.services.set(READ_ONLY_ROLE_KEY, 'scout');
    const result = await executeTool(writeTool, { path: 'src/a.txt', content: 'no' }, ctx, {
      preExecute: [
        scopeGuardHook(() => ['src/**'], ws.dir, ws.dir),
        roleGuardHook(kind === 'scout' ? 'scout' : 'worker'),
        permissionHook({ engine, broker: new InteractionBroker() }),
      ],
      postExecute: [],
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(kind === 'scout' ? '只读' : kind === 'plan' ? 'plan' : 'deny');
    expect(existsSync(path.join(ws.dir, 'src/a.txt'))).toBe(false);
  });
  it('解析符号链接后拒绝逃逸，动态 scope 只改变领地，bash 不做领地判断', async () => {
    const ws = tempWorkspace(),
      outside = tempWorkspace(),
      ctx = makeCtx(ws.dir);
    ws.file('src/a.txt', 'a');
    symlinkSync(outside.dir, path.join(ws.dir, 'src/link'), process.platform === 'win32' ? 'junction' : 'dir');
    let scope = ['src/**'];
    const guard = scopeGuardHook(() => scope, ws.dir, ws.dir);
    expect((await guard(writeTool, { path: 'src/link/escape.txt', content: 'no' }, ctx)).action).toBe('deny');
    expect((await guard(writeTool, { path: 'docs/a.txt', content: 'no' }, ctx)).action).toBe('deny');
    scope = ['src/**', 'docs/**'];
    expect((await guard(writeTool, { path: 'docs/a.txt', content: 'yes' }, ctx)).action).toBe('allow');
    expect((await guard(bashTool, { command: 'printf x > outside.txt' }, ctx)).action).toBe('allow');
  });
});
