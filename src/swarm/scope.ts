import path from 'node:path';
import picomatch from 'picomatch';
import { canonicalPath } from '../core/paths.js';
import { permissionRequestOf } from '../tools/permissions/hook.js';
import type { PreExecuteHook } from '../tools/tool.js';

/** Runs after the worktree guard; returning allow only continues the ordinary permission chain. */
export function scopeGuardHook(scopes: () => string[] | undefined, queenCwd: string, workCwd: string): PreExecuteHook {
  return (tool, args, ctx) => {
    const scope = scopes();
    const { kind, target } = permissionRequestOf(tool, args, ctx);
    if (!scope || tool.name === 'bash' || kind !== 'edit' || tool.permission?.targetKind === 'label' || !target) return { action: 'allow' };
    const relative = path.relative(canonicalPath(workCwd), canonicalPath(target)).split(path.sep).join('/');
    if (picomatch(scope, { dot: true })(relative) && !relative.startsWith('../') && !path.isAbsolute(relative)) return { action: 'allow' };
    return {
      action: 'deny',
      reason: `${relative} 不在 scope 内（相对 ${queenCwd}）。请 send_message(to: "parent", kind: "question") 申请扩大范围，由 Queen 用 plan_tasks update 放宽 scope。`,
    };
  };
}
