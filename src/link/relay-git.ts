import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';
import { canonicalPath, isPathInside, isUncPath } from '../core/paths.js';
import { PermissionEngine } from '../tools/permissions/engine.js';
import { loadPermissionRules } from '../tools/permissions/settings.js';

const identity = {
  GIT_AUTHOR_NAME: 'Roast',
  GIT_AUTHOR_EMAIL: 'relay@roast.local',
  GIT_COMMITTER_NAME: 'Roast',
  GIT_COMMITTER_EMAIL: 'relay@roast.local',
};
const options = [
  '--no-pager',
  '--no-replace-objects',
  '--literal-pathspecs',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.autocrlf=false',
  '-c',
  'core.longpaths=true',
  '-c',
  'core.quotepath=false',
  '-c',
  'gc.auto=0',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'submodule.recurse=false',
];

// Windows 默认会先搜索子进程工作目录；npm 还会把项目的 node_modules/.bin 加入 PATH。
// 快照和项目在信任检查前都只能是数据，不能决定要启动哪个 Git。
export function gitExecutable(cwd: string): string {
  const win = process.platform === 'win32';
  const search = process.env.PATH ?? (win ? '' : '/usr/bin:/bin');
  const roots = [...new Set([cwd, process.cwd()])];
  for (const folder of search.split(path.delimiter)) {
    const dir = folder.replace(/^"|"$/g, '');
    if (
      !path.isAbsolute(dir) ||
      isUncPath(dir) ||
      (win && !/^[a-z]:[\\/]/i.test(dir)) ||
      /[\\/]node_modules[\\/]\.bin(?:[\\/]|$)/i.test(dir)
    )
      continue;
    const file = path.join(dir, win ? 'git.exe' : 'git');
    // Reject a project path before stat can follow a junction out of the project.
    if (
      roots.some((root) => {
        const rel = path.relative(root, file);
        return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
      })
    )
      continue;
    try {
      if (!statSync(file, { throwIfNoEntry: false })?.isFile() || roots.some((root) => isPathInside(root, file))) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // Skip an inaccessible PATH entry and continue searching.
    }
  }
  throw new Error('请安装 Git 并将项目外的 Git 可执行文件目录加入 PATH');
}

// 继承的 GIT_DIR、GIT_WORK_TREE 或 GIT_INDEX_FILE 都可能把操作指向另一个仓库。
export function gitEnvironment(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  return Object.assign(env, {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
  });
}

export function git(cwd: string, args: string[], input = '', index?: string, previewLimit?: number): Promise<Buffer> {
  const env = Object.assign(gitEnvironment(), identity);
  if (index) env['GIT_INDEX_FILE'] = index;
  return new Promise((resolve, reject) => {
    const child = execFile(
      gitExecutable(cwd),
      [...options, ...args],
      {
        env,
        cwd,
        encoding: 'buffer',
        timeout: 120_000,
        maxBuffer: previewLimit ?? 160 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (!err || (previewLimit && err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && stdout.length >= previewLimit)) {
          resolve(stdout);
        } else reject(new Error(`git ${args[0]} 失败：${stderr.toString().trim() || err.code || '执行超时'}`));
      },
    );
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') reject(error);
    });
    child.stdin?.end(input);
  });
}

export function text(bytes: Buffer): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

export function oid(value: string): string {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)) throw new Error('接力快照缺少完整的 Git 对象 ID');
  return value;
}

export async function repoRoot(root: string, source = root): Promise<void> {
  if (isUncPath(root) || isUncPath(source)) throw new Error('接力要求本地 Git 工作区');
  const top = text(await git(root, ['rev-parse', '--show-toplevel'])).trimEnd();
  if (canonicalPath(top) !== canonicalPath(root)) throw new Error('接力请使用 Git 工作区根目录');
  if (canonicalPath(source) === canonicalPath(root)) return;
  const trees = text(await git(root, ['worktree', 'list', '--porcelain', '-z']));
  const listed = trees
    .split('\0')
    .some((line) => line.startsWith('worktree ') && !isUncPath(line.slice(9)) && canonicalPath(line.slice(9)) === canonicalPath(source));
  if (listed) {
    const common = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
    const a = text(await git(root, common)).trimEnd();
    const b = text(await git(source, common)).trimEnd();
    if (
      canonicalPath(a) === canonicalPath(b) &&
      canonicalPath(text(await git(source, ['rev-parse', '--show-toplevel'])).trimEnd()) === canonicalPath(source)
    )
      return;
  }
  throw new Error('接力来源必须是同一仓库已登记的工作树根目录');
}

// 始终在读取文件内容前过滤；已跟踪的私密路径也不能出现在对外展示的补丁中。
const privateEntry =
  /^(?:\.git|\.roast|\.claude|\.agents|\.codex|\.opencode|opencode\.jsonc?|\.ssh|\.aws|\.gnupg|\.kube|\.env.*|\.npmrc|\.netrc|\.pypirc|\.mcp\.json|\.git-credentials|roastcli\.config\.json|credentials\.json|id_(?:rsa|ed25519|dsa|ecdsa)|.*\.(?:pem|key|p12|pfx|log)|node_modules|logs)$/i;
export function allowed(name: string): boolean {
  const parts = name.split('/');
  if (parts.some((p) => privateEntry.test(p))) return false;
  if (
    path.isAbsolute(name) ||
    /[\\:\x00-\x1f\x7f]/.test(name) ||
    parts.some(
      (p) =>
        !p || /[. ]$/.test(p) || /^git~\d+$/i.test(p) || /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(p),
    )
  ) {
    throw new Error(`接力不支持该文件路径：${JSON.stringify(name)}`);
  }
  return true;
}

// 始终用发起项目的策略。工作树中没有 .roast 配置，不能以副本的默认权限替代。
export function readGuard(root: string, source = root) {
  const rules = loadPermissionRules(root);
  const engine = new PermissionEngine({ ...rules, mode: rules.defaultMode ?? 'default' });
  const dirs = root === source ? [root] : [root, source];
  return (name: string) => {
    for (const cwd of dirs) {
      const result = engine.evaluate({ cwd, tool: 'read', kind: 'read', target: path.resolve(cwd, name) });
      if (result.behavior !== 'allow') throw new Error(`接力不可读取 ${name}，${result.reason}`);
    }
  };
}

export interface Entry {
  mode: string;
  hash: string;
  size: number;
}
export type Tree = Map<string, Entry>;
export const maxFile = 128 * 1024 * 1024;

export async function manifest(root: string, commit: string, base = false): Promise<Tree> {
  const result: Tree = new Map();
  const check = readGuard(root);
  for (const row of text(await git(root, ['ls-tree', '-rlz', '--full-tree', oid(commit)])).split('\0')) {
    if (!row) continue;
    const name = row.slice(row.indexOf('\t') + 1);
    const [mode, type, hash, length] = row.slice(0, row.indexOf('\t')).split(/ +/);
    if (!allowed(name) || (base && mode !== '100644' && mode !== '100755')) continue;
    check(name);
    if ((mode !== '100644' && mode !== '100755') || type !== 'blob' || !hash || !Number.isSafeInteger(Number(length))) {
      throw new Error(`接力快照存在不支持的文件类型：${name}`);
    }
    result.set(name, { mode, hash: oid(hash), size: Number(length) });
  }
  return result;
}

export function changes(before: Tree, after: Tree): string[] {
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((name) => {
      const from = before.get(name),
        to = after.get(name);
      return from?.hash !== to?.hash || from?.mode !== to?.mode;
    })
    .sort();
}

// Relay 与 Arena 读取不同对象库，都使用原始字节，跳过 smudge、eol 和编码转换。
export function* blobBatches(tree: Tree) {
  const entries = [...tree];
  for (let start = 0; start < entries.length; ) {
    let end = start,
      size = 0;
    while (end < entries.length && size < 8 * 1024 * 1024) {
      const next = entries[end++]![1];
      if (next.size > maxFile) throw new Error('接力文件超过 128 MiB');
      size += next.size + 100;
    }
    const batch = entries.slice(start, end);
    yield {
      input: batch.map(([, entry]) => entry.hash + '\n').join(''),
      *decode(output: Buffer): Generator<[string, Entry, Buffer]> {
        let offset = 0;
        for (const [name, entry] of batch) {
          const newline = output.indexOf(10, offset);
          if (
            newline === -1 ||
            output.toString('ascii', offset, newline) !== `${entry.hash} blob ${entry.size}` ||
            output[newline + entry.size + 1] !== 10
          )
            throw new Error('快照对象不完整');
          yield [name, entry, output.subarray(newline + 1, newline + 1 + entry.size)];
          offset = newline + entry.size + 2;
        }
      },
    };
    start = end;
  }
}

export async function* blobs(root: string, tree: Tree): AsyncGenerator<[string, Entry, Buffer]> {
  for (const batch of blobBatches(tree)) yield* batch.decode(await git(root, ['cat-file', '--batch'], batch.input));
}
