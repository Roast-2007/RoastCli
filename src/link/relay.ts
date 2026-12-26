import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { roastHome } from '../core/config.js';
import { canonicalPath, isPathInside, isUncPath } from '../core/paths.js';
import { registerRelay } from './relay-clean.js';
import { allowed, blobs, changes, type Entry, git, manifest, maxFile, oid, readGuard, repoRoot, type Tree, text } from './relay-git.js';

export { pruneRelay, releaseRelay } from './relay-clean.js';

export interface RelaySnapshot {
  base: string;
  commit: string;
  files: string[];
}

const ref = (commit: string) => `refs/roast/relay/${oid(commit)}`;
const executable = (mode: number) => (mode & 0o100) !== 0;

/** 检查每一层，避免主工作区里原有路径被链接重定向。不解析链接目标。 */
function inspect(root: string, name: string) {
  const parts = name.split('/');
  let current = root;
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return;
    if (i < parts.length - 1 && stat.isDirectory()) continue;
    if (i < parts.length - 1 || !stat.isFile()) throw new Error(`接力不跟踪链接、子模块或特殊文件：${name}`);
    if (stat.size > maxFile) throw new Error(`接力文件超过 128 MiB：${name}`);
    return stat;
  }
}

function inventory(root: string, source: string, list: string) {
  const checkRead = readGuard(root, source);
  const files = [];
  for (const row of list.split('\0')) {
    if (!row) continue;
    const untracked = row.startsWith('? ');
    const tab = row.indexOf('\t');
    const name = untracked ? row.slice(2) : row.slice(tab + 1);
    if (!allowed(name)) continue;
    if (!untracked && (tab === -1 || !/^[HS] (100644|100755) [a-f0-9]+ 0$/.test(row.slice(0, tab))))
      throw new Error(`请先处理链接、子模块或未解决的冲突：${name}`);
    checkRead(name);
    const stat = inspect(source, name);
    if (!stat && row.startsWith('S ')) throw new Error(`稀疏检出缺少 ${name}，请在完整工作树中接力`);
    if (!stat) continue;
    const exec = process.platform === 'win32' ? !untracked && row.startsWith('100755 ', 2) : executable(stat.mode);
    files.push({ name, mode: exec ? '100755' : '100644', stat });
  }
  return files;
}

/** 按磁盘字节生成快照。不用 git add，避免 .gitattributes 的转换规则和外部 clean 过滤器。 */
export async function captureRelay(
  root: string,
  source: string,
  base = 'HEAD',
  constraint?: { start: RelaySnapshot; validate(changed: string[], tree: Tree): void },
): Promise<RelaySnapshot> {
  await repoRoot(root, source);
  const parent = oid(text(await git(root, ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`])).trim());
  const list = ['ls-files', '-t', '--cached', '--stage', '--others', '--exclude-standard', '-z'];
  const paths = text(await git(source, list));
  const files = inventory(root, source, paths);
  const hashes = text(
    await git(source, ['hash-object', '-w', '--stdin-paths', '--no-filters'], files.map((f) => './' + f.name + '\n').join('')),
  )
    .trim()
    .split('\n');
  const records = files.map(({ name, mode, stat }, i) => {
    const current = inspect(source, name);
    if (
      !current ||
      current.ino !== stat.ino ||
      current.ctimeMs !== stat.ctimeMs ||
      current.size !== stat.size ||
      current.mtimeMs !== stat.mtimeMs
    ) {
      throw new Error(`接力快照期间文件发生变化，请重试：${name}`);
    }
    return `${mode} ${oid(hashes[i] ?? '')}\t${name}\0`;
  });
  if (text(await git(source, list)) !== paths) throw new Error('接力快照期间文件列表发生变化，请重试');
  const temp = mkdtempSync(path.join(tmpdir(), 'roast-relay-'));
  try {
    const index = path.join(temp, 'index');
    await git(root, ['update-index', '-z', '--index-info'], records.join(''), index);
    const tree = oid(text(await git(root, ['write-tree'], '', index)).trim());
    const current = await manifest(root, tree);
    // Rejected challenges must not leave a permanent Relay ref or a commit.
    if (constraint) {
      const changed = changes(await resolveSnapshot(root, constraint.start), current);
      constraint.validate(changed, current);
      if (!changed.length) return constraint.start;
    }
    const names = changes(await manifest(root, parent, true), current);
    const commit = oid(text(await git(root, ['commit-tree', tree, '-p', parent, '-m', 'Roast Hive Relay'])).trim());
    await git(root, ['update-ref', '--no-deref', ref(commit), commit]);
    return { base: parent, commit, files: names };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** 从本地登记的快照重新取得清单。不得信任交接报告中的 files、base 或任意提交 ID。 */
async function resolveSnapshot(root: string, snapshot: RelaySnapshot) {
  const name = ref(snapshot.commit);
  const ids = text(await git(root, ['rev-parse', name, name + '^1']))
    .trim()
    .split('\n');
  if (ids[0] !== snapshot.commit || ids[1] !== oid(snapshot.base)) throw new Error('接力快照不属于此仓库或基线不匹配');
  return manifest(root, snapshot.commit);
}

/** 每次接管都从冻结的快照派生新的工作树；不复用上一次可能仍在使用的目录。 */
export async function checkoutRelay(root: string, snapshot: RelaySnapshot): Promise<string> {
  await repoRoot(root);
  const tree = await resolveSnapshot(root, snapshot);
  const home = path.resolve(roastHome());
  const storage = path.join(home, 'relay');
  if (isUncPath(home) || lstatSync(storage, { throwIfNoEntry: false })?.isSymbolicLink() || isPathInside(root, storage)) {
    throw new Error('接力需要位于项目之外的本地 ROAST_HOME');
  }
  mkdirSync(storage, { recursive: true, mode: 0o700 });
  const worktree = mkdtempSync(path.join(storage, 'wt-'));
  if (canonicalPath(path.dirname(worktree)) !== canonicalPath(storage)) throw new Error('接力目录不在 ROAST_HOME 内');
  let added = false;
  try {
    await git(root, ['worktree', 'add', '--no-checkout', '--detach', worktree, snapshot.commit]);
    added = true;
    await git(worktree, ['read-tree', snapshot.commit]);
    const checkRead = readGuard(root, worktree);
    for (const name of tree.keys()) checkRead(name);
    for await (const [name, entry, bytes] of blobs(root, tree)) {
      const file = path.join(worktree, name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, bytes, { flag: 'wx', mode: entry.mode === '100755' ? 0o755 : 0o644 });
    }
    registerRelay(root, worktree, snapshot.commit);
    return worktree;
  } catch (e) {
    if (added) await git(root, ['worktree', 'remove', '--force', worktree]).catch(() => undefined);
    else rmSync(worktree, { recursive: true, force: true });
    throw e;
  }
}

async function compare(root: string, before: RelaySnapshot | undefined, after: RelaySnapshot) {
  await repoRoot(root);
  const to = await resolveSnapshot(root, after);
  const from = before ? await resolveSnapshot(root, before) : await manifest(root, after.base, true);
  return { from, to, names: changes(from, to) };
}

export async function relayChanges(root: string, before: RelaySnapshot, after: RelaySnapshot): Promise<string[]> {
  return (await compare(root, before, after)).names;
}

/** 限量预览。按变更路径生成 diff，不能把原本在基线中跟踪的 .env 等文件作为删除展示。 */
export async function relayDiff(root: string, after: RelaySnapshot, before?: RelaySnapshot): Promise<string> {
  const { names, to } = await compare(root, before, after);
  // Git 路径参数也会匹配同名目录的后代。目录替换成文件时，不能把此前目录里的敏感文件作为删除泄露。
  const paths = [...names.filter((n) => to.has(n)), ...names.filter((n) => !to.has(n))];
  const chunks = [];
  let remaining = 256 * 1024;
  for (let i = 0; i < paths.length; ) {
    const exists = to.has(paths[i]!);
    const batch = [];
    let length = 0;
    while (i < paths.length && length < 8000 && to.has(paths[i]!) === exists) {
      const name = paths[i++]!;
      batch.push(name);
      length += name.length + 4;
    }
    const out = await git(
      root,
      [
        'diff-tree',
        '-p',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        '--no-color',
        exists ? '--diff-filter=AMT' : '--diff-filter=D',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        before?.commit ?? after.base,
        after.commit,
        '--',
        ...batch,
      ],
      '',
      undefined,
      remaining + 1,
    );
    chunks.push(out.subarray(0, remaining));
    remaining -= out.length;
    if (remaining <= 0) {
      chunks.push(Buffer.from('\n… 接力补丁预览已截断，请审阅原始快照。'));
      break;
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface SnapshotContent {
  entry: Entry;
  bytes: Buffer;
}

export function selectedChanges(from: Tree, to: Tree, names: string[]) {
  if (names.reduce((total, n) => total + (from.get(n)?.size ?? 0) + (to.get(n)?.size ?? 0), 0) > 256 * 1024 * 1024)
    throw new Error('回写前后文件合计超过 256 MiB');
  const select = (tree: Tree) => {
    const selected: Tree = new Map();
    for (const name of names) {
      const entry = tree.get(name);
      if (entry) selected.set(name, entry);
    }
    return selected;
  };
  return [select(from), select(to)] as const;
}

async function load(root: string, tree: Tree) {
  const result = new Map<string, SnapshotContent>();
  for await (const [name, entry, bytes] of blobs(root, tree)) result.set(name, { entry, bytes });
  return result;
}

function check(root: string, name: string, expected?: SnapshotContent) {
  const info = inspect(root, name);
  if (!info && !expected) return;
  if (
    !info ||
    !expected ||
    (process.platform !== 'win32' && executable(info.mode) !== (expected.entry.mode === '100755')) ||
    !readFileSync(path.join(root, name)).equals(expected.bytes)
  ) {
    throw new Error(`工作区与基线冲突，请重新审阅：${name}`);
  }
  return info.mode;
}

function replace(root: string, name: string, expected?: SnapshotContent, next?: SnapshotContent, restoreMode?: number) {
  const current = check(root, name, expected);
  const mode = restoreMode ?? current;
  const dest = path.join(root, name);
  if (!next) return unlinkSync(dest);
  mkdirSync(path.dirname(dest), { recursive: true });
  const temp = path.join(path.dirname(dest), `.roast-relay-${randomUUID()}.tmp`);
  try {
    const perm = mode === undefined ? 0o644 : mode & 0o777;
    const exec = next.entry.mode === '100755';
    const permissions = exec === executable(perm) ? perm : exec ? perm | ((perm & 0o444) >> 2) | 0o100 : perm & 0o666;
    writeFileSync(temp, next.bytes, { flag: 'wx', mode: permissions });
    if (mode !== undefined && process.platform !== 'win32') chmodSync(temp, permissions);
    check(root, name, expected);
    if (expected) renameSync(temp, dest);
    else linkSync(temp, dest); // 排他创建，不能覆盖检查之后新出现的文件。
  } finally {
    rmSync(temp, { force: true });
  }
}

/** 须由上层逐路径审核授权。只回写两个冻结版本之间的变化，绝不 stage 或改动 HEAD。 */
export async function applyRelay(root: string, before: RelaySnapshot, after: RelaySnapshot, beforeApply?: () => void): Promise<void> {
  const { from, to, names } = await compare(root, before, after);
  const [original, target] = selectedChanges(from, to, names);
  const originals = await load(root, original);
  const targets = await load(root, target);
  beforeApply?.();
  applySnapshotChanges(root, names, originals, targets);
}

/** 两类快照共用同一回写流程，先检查整批，再逐项校验和写入。 */
export function applySnapshotChanges(
  root: string,
  names: string[],
  original: Map<string, SnapshotContent>,
  target: Map<string, SnapshotContent>,
) {
  const modes = new Map<string, number | undefined>();
  for (const name of names) {
    if (!allowed(name)) throw new Error(`不能写入受保护路径：${name}`);
    modes.set(name, check(root, name, original.get(name)));
  }
  const applied: string[] = [];
  try {
    for (const name of names) {
      replace(root, name, original.get(name), target.get(name));
      applied.push(name);
    }
  } catch (error) {
    const failed = [];
    for (const name of applied.reverse()) {
      try {
        replace(root, name, target.get(name), original.get(name), modes.get(name));
      } catch {
        failed.push(name);
      }
    }
    if (failed.length) throw new Error(`写入出错，以下文件未能安全回滚：${failed.join(', ')}`, { cause: error });
    throw error;
  }
}
