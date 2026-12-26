/**
 * 各文件独占 ROAST_HOME，测试和子进程的临时文件在本次运行的根目录内统一回收。
 */
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { inject } from 'vitest';

const root = inject('roastTestRoot');
for (const name of process.platform === 'win32' ? ['TMP', 'TEMP'] : ['TMPDIR']) process.env[name] = root;
process.env['ROAST_HOME'] = mkdtempSync(path.join(root, 'roast-test-home-'));
