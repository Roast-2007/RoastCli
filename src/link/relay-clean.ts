import { lstatSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { roastHome } from '../core/config.js';
import { canonicalPath, isPathInside, isUncPath } from '../core/paths.js';
import { blobs, git, manifest, oid, readGuard, repoRoot, text, type Tree } from './relay-git.js';

interface Lease {
  root: string;
  commit: string;
  pid: number;
  identity: string;
}
const active = new Map<string, Lease>();

function identity(dir: string) {
  const st = lstatSync(dir, { bigint: true });
  if (!st.isDirectory()) throw new Error('工作树路径无效');
  return [st.dev, st.ino, st.birthtimeNs].join('/');
}

export function registerRelay(root: string, dir: string, commit: string) {
  const lease = { root: canonicalPath(root), commit, pid: process.pid, identity: identity(dir) };
  writeFileSync(dir + '.json', JSON.stringify(lease), { flag: 'wx', mode: 0o600 });
  active.set(dir, lease);
}

/** 只允许创建这个工作树的进程释放占用。写失败时保留旧 PID，退出后再回收。 */
export function releaseRelay(dir: string): void {
  const lease = active.get(dir);
  if (!lease) return;
  active.delete(dir);
  try {
    writeFileSync(dir + '.release', JSON.stringify({ ...lease, pid: 0 }), { flag: 'wx', mode: 0o600 });
    renameSync(dir + '.release', dir + '.json');
  } catch {
    /* A live PID always prevents removal. */
  }
}

function inUse(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 0) return true;
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

// git status 默认会漏掉忽略项、空目录和被假定不变的文件。逐项对比冻结清单。
function verifyDirectory(dir: string, tree: Tree) {
  const directories = new Set<string>();
  for (const name of tree.keys()) {
    for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1)) directories.add(name.slice(0, i));
  }
  const stack = [''];
  const missing = new Set(tree.keys());
  while (stack.length) {
    const p = stack.pop()!;
    for (const item of readdirSync(path.join(dir, p), { withFileTypes: true })) {
      if (!p && item.name === '.git' && item.isFile()) continue;
      const name = p ? p + '/' + item.name : item.name;
      if (item.isDirectory() && directories.has(name)) stack.push(name);
      else if (!item.isFile() || !missing.delete(name)) throw new Error('有新增内容或链接');
    }
  }
  if (missing.size) throw new Error('工作树有缺失文件');
}

async function removeIfIdle(root: string, dir: string, lease: Lease) {
  if (inUse(lease.pid) || active.has(dir)) throw new Error('工作树仍被占用');
  if (identity(dir) !== lease.identity || !lstatSync(path.join(dir, '.git')).isFile()) throw new Error('工作树路径无效');
  await repoRoot(root, dir);
  const commit = oid(lease.commit);
  const log = text(await git(dir, ['reflog', 'show', '--format=%H', 'HEAD'])).trim();
  if (log && log.split('\n').some((id) => id !== commit)) throw new Error('有其他本地提交');
  const configs = text(await git(dir, ['config', '--name-only', '--list']));
  if (/^filter\./im.test(configs)) throw new Error('仓库配置了 Git 过滤器，请手工检查');
  const tree = await manifest(root, commit);
  const guard = readGuard(root, dir);
  for (const name of tree.keys()) guard(name);
  verifyDirectory(dir, tree);
  for await (const [name, entry, bytes] of blobs(root, tree)) {
    const file = path.join(dir, name);
    const st = lstatSync(file);
    if (
      !st.isFile() ||
      st.size !== bytes.length ||
      !readFileSync(file).equals(bytes) ||
      (process.platform !== 'win32' && !!(st.mode & 0o100) !== (entry.mode === '100755'))
    )
      throw new Error('工作树有文件改动');
  }
  const staged = await git(dir, ['diff-index', '--cached', '--name-only', '-z', '--no-ext-diff', '--no-textconv', commit, '--']);
  if (staged.length) throw new Error('有已暂存改动');
  const trees = text(await git(root, ['worktree', 'list', '--porcelain', '-z'])).split('\0\0');
  if (
    !trees.some((t) => {
      const [location, head, mode] = t.split('\0');
      return (
        location?.startsWith('worktree ') &&
        !isUncPath(location.slice(9)) &&
        canonicalPath(location.slice(9)) === canonicalPath(dir) &&
        head === 'HEAD ' + commit &&
        mode === 'detached'
      );
    })
  )
    throw new Error('工作树已切换分支或提交');
  if (identity(dir) !== lease.identity) throw new Error('工作树路径已变化');
  verifyDirectory(dir, tree);
  await git(root, ['worktree', 'remove', dir]);
  unlinkSync(dir + '.json');
}

/** 只看当前项目在 ROAST_HOME 登记过的工作树。绝不 force，保留用于回放的 Git 引用。 */
export async function pruneRelay(root: string) {
  await repoRoot(root);
  const removed: string[] = [];
  const kept: { path: string; reason: string }[] = [];
  const storage = path.resolve(roastHome(), 'relay');
  if (isUncPath(storage) || isPathInside(root, storage)) throw new Error('接力目录必须在本机项目目录之外');
  const stat = lstatSync(storage, { throwIfNoEntry: false });
  if (!stat) return { removed, kept };
  if (!stat.isDirectory()) throw new Error('无效的接力目录');
  for (const name of readdirSync(storage)) {
    if (!/^wt-[a-zA-Z0-9]{6}\.json$/.test(name)) continue;
    const file = path.join(storage, name);
    const dir = file.slice(0, -5);
    try {
      const info = lstatSync(file);
      if (!info.isFile() || info.size > 16384) throw new Error('无法确认工作树归属');
      const lease = JSON.parse(readFileSync(file, 'utf8')) as Lease;
      if (lease.root !== canonicalPath(root)) continue;
      await removeIfIdle(root, dir, lease);
      removed.push(dir);
    } catch (error) {
      kept.push({ path: dir, reason: error instanceof Error ? error.message : '工作树检查失败' });
    }
  }
  return { removed, kept };
}
