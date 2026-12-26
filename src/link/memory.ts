import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isPathInside, isUncPath } from '../core/paths.js';
import { checkPolicy, type MemoryEntry } from './journal.js';
import { allowed, gitEnvironment, gitExecutable } from './relay-git.js';

function fingerprint(root: string, file: string) {
  if (!file || isUncPath(file) || !allowed(file)) {
    throw new Error('记忆只能关联项目内的普通相对路径');
  }
  let target = root;
  for (const part of file.split('/')) {
    target = path.join(target, part);
    if (lstatSync(target).isSymbolicLink()) throw new Error('不能跟踪符号链接');
  }
  const st = lstatSync(target);
  if (!st.isFile() || st.size > 8 * 1024 * 1024 || !isPathInside(root, target)) throw new Error('需要 8 MiB 以内的项目文件');
  checkPolicy(root, { tool: 'read', kind: 'read', target });
  return createHash('sha256').update(readFileSync(target)).digest('hex');
}
function head(root: string) {
  try {
    return execFileSync(gitExecutable(root), ['rev-parse', '--verify', 'HEAD'], {
      cwd: root,
      env: gitEnvironment(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
      timeout: 3000,
    }).trim();
  } catch {
    return undefined;
  }
}
export function remember(root: string, author: string, key: string, text: string, files: string[], verifiedBy?: string): MemoryEntry {
  return {
    author,
    key,
    text,
    files: files.map((file) => ({ path: file, digest: fingerprint(root, file) })),
    revision: head(root),
    checkedAt: new Date().toISOString(),
    verifiedBy,
  };
}
export function recall(root: string, entry: MemoryEntry) {
  const changed = entry.files
    .filter((f) => {
      try {
        return f.digest !== fingerprint(root, f.path);
      } catch {
        return true;
      }
    })
    .map((f) => f.path);
  return { ...entry, files: entry.files.map((f) => f.path), changed, stale: changed.length > 0 };
}
