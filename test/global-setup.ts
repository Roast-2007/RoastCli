import { lstatSync, mkdtempSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  interface ProvidedContext {
    roastTestRoot: string;
  }
}

// 并行的 Git Bash 实例会共享第一个进程的 /tmp 挂载。整次测试退出后再清理这个根目录。
export default function setup(project: TestProject) {
  const parent = realpathSync.native(tmpdir());
  const root = mkdtempSync(path.join(tmpdir(), 'roast-test-'));
  const owned = lstatSync(root, { bigint: true });
  project.provide('roastTestRoot', root);
  return async () => {
    // 不按名称扫描，不跟随替换后的链接或目录。
    const current = lstatSync(root, { bigint: true, throwIfNoEntry: false });
    if (!current) return;
    if (
      !current.isDirectory() ||
      current.dev !== owned.dev ||
      current.ino !== owned.ino ||
      realpathSync.native(root) !== path.join(parent, path.basename(root))
    ) {
      throw new Error(`临时目录已被替换，跳过清理 ${root}`);
    }
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  };
}
