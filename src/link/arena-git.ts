import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { canonicalPath, isPathInside, isUncPath, resolveUserPath } from '../core/paths.js';
import type { PermissionEngine } from '../tools/permissions/engine.js';
import { applySnapshotChanges, type SnapshotContent, selectedChanges } from './relay.js';
import { type Tree as ArenaTree, allowed, blobBatches, gitEnvironment, gitExecutable, maxFile } from './relay-git.js';

export { changes, type Tree as ArenaTree } from './relay-git.js';

// Candidate directories are data. Never use their Git config, index, hooks or filters.
function git(cwd: string, args: string[], input?: string | Buffer, index?: string): Buffer {
  const out = spawnSync(
    gitExecutable(cwd),
    [
      '--no-pager',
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
      'color.ui=false',
      ...args,
    ],
    {
      cwd,
      input,
      windowsHide: true,
      maxBuffer: 160 * 1024 * 1024,
      timeout: 120_000,
      env: { ...gitEnvironment(), ...(index ? { GIT_INDEX_FILE: index } : {}) },
    },
  );
  if (out.error) throw out.error;
  if (out.status !== 0) throw new Error(`Arena Git 失败：${out.stderr.toString().trim() || out.signal}`);
  return out.stdout;
}

export function projectRoot(cwd: string): string {
  if (isUncPath(cwd)) throw new Error('Arena 只支持本地项目');
  const root = git(cwd, ['rev-parse', '--show-toplevel']).toString().trimEnd();
  if (canonicalPath(root) !== canonicalPath(cwd)) throw new Error('请从 Git 项目根目录运行 Arena');
  return canonicalPath(root);
}

const validHash = /^(?:[a-f\d]{40}|[a-f\d]{64})$/;
const decode = (data: Buffer) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data).split('\0').filter(Boolean);

function safeName(file: string): void {
  if (
    /[\\:\x00-\x1f\x7f]/.test(file) ||
    file.split('/').some((p) => !p || /[. ]$/.test(p) || /^\.git$/i.test(p) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p))
  )
    throw new Error(`不支持此路径：${JSON.stringify(file)}`);
}

// lstat each ancestor before touching a working file. Git entries may have changed
// into links or junctions since the baseline was created.
function regularFile(root: string, file: string) {
  const parts = file.split('/');
  let current = root;
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (i === parts.length - 1 && stat.isFile()) {
      if (stat.size > maxFile) throw new Error(`Arena 单文件超过 128 MiB：${file}`);
      return stat;
    }
    if (!stat.isDirectory() || i === parts.length - 1) throw new Error(`不支持链接、子模块或目录替换：${file}`);
  }
}

export function overlay(target: ArenaTree, donor: ArenaTree, match: (file: string) => boolean): void {
  for (const file of target.keys()) if (match(file)) target.delete(file);
  for (const [file, entry] of donor) if (match(file)) target.set(file, entry);
}

/** A private object database keeps dangling baselines and dirty worktrees replayable
 * even after source worktrees or refs have been removed and the project pruned. */
export class ArenaGit {
  private readonly db: string;
  private readonly index = path.join(tmpdir(), `roast-arena-${randomUUID()}.index`);
  constructor(
    readonly root: string,
    dir: string,
    private readonly permissions: PermissionEngine,
  ) {
    this.db = path.join(dir, 'frozen.git');
  }
  dispose(): void {
    rmSync(this.index, { force: true });
    rmSync(this.index + '.lock', { force: true });
  }
  private isolated(args: string[], input?: string | Buffer, worktree = this.root): Buffer {
    return git(this.root, [`--git-dir=${this.db}`, `--work-tree=${worktree}`, ...args], input, this.index);
  }
  private check(file: string, tool: 'read' | 'edit' | 'write', root = this.root): void {
    safeName(file);
    const decision = this.permissions.evaluate({
      kind: tool === 'read' ? 'read' : 'edit',
      tool,
      target: path.join(root, file),
      cwd: root,
    });
    if (
      decision.behavior === 'deny' ||
      decision.forced ||
      decision.reason === '命中 ask 规则' ||
      (tool === 'read' && decision.behavior !== 'allow')
    )
      throw new Error(`${file}：${decision.reason}`);
  }
  private readTree(hash: string, project: boolean): ArenaTree {
    if (!validHash.test(hash)) throw new Error('无效的树对象');
    const args = ['ls-tree', '-rlz', '--full-tree', hash, '--'];
    const files: ArenaTree = new Map();
    const names = new Set<string>();
    for (const entry of decode(project ? git(this.root, args) : this.isolated(args))) {
      const [header, file] = entry.split('\t');
      if (!file || entry.includes('\t', header!.length + 1)) throw new Error('不支持包含制表符的文件名');
      const [mode, type, oid, length] = header!.split(/ +/);
      if (!allowed(file)) continue;
      this.check(file, 'read');
      if (!mode || !['100644', '100755'].includes(mode) || type !== 'blob' || !oid || !validHash.test(oid))
        throw new Error(`不支持链接、子模块：${file}`);
      if (!Number.isSafeInteger(Number(length)) || Number(length) > maxFile) throw new Error(`Arena 单文件超过 128 MiB：${file}`);
      const key = process.platform === 'linux' ? file : file.normalize('NFC').toLowerCase();
      if (names.has(key)) throw new Error(`文件重名：${file}`);
      names.add(key);
      files.set(file, { mode, hash: oid, size: Number(length) });
    }
    return files;
  }
  tree(id: string): ArenaTree {
    return this.readTree(id, false);
  }
  private ref(name: string): ArenaTree {
    const tree = git(this.root, ['rev-parse', '--verify', '--end-of-options', `${name}^{tree}`])
      .toString()
      .trim();
    return this.readTree(tree, true);
  }
  private load(tree: ArenaTree): void {
    // update-index silently evicts colliding entries. A mixed selection must
    // never drop a file outside the paths the operator reviewed.
    const names = new Set<string>();
    for (const file of tree.keys()) {
      const key = process.platform === 'linux' ? file : file.normalize('NFC').toLowerCase();
      if (names.has(key)) throw new Error(`文件重名：${file}`);
      names.add(key);
    }
    for (const file of names) {
      for (let i = file.indexOf('/'); i >= 0; i = file.indexOf('/', i + 1)) {
        if (names.has(file.slice(0, i))) throw new Error(`文件和目录路径冲突：${file}`);
      }
    }
    this.isolated(['read-tree', '--empty']);
    const input = [...tree].map(([file, entry]) => `${entry.mode} ${entry.hash}\t${file}\0`).join('');
    this.isolated(['update-index', '-z', '--index-info'], input);
  }
  private freezeDirectory(source: string, baseline: string): string {
    if (lstatSync(source).isSymbolicLink() || isPathInside(source, this.db)) throw new Error('候选目录不能是链接或包含 Arena 数据目录');
    this.isolated(['read-tree', baseline], undefined, source);
    const list = () =>
      decode(
        this.isolated(
          ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.', ':!.roast', ':!node_modules', ':!logs'],
          undefined,
          source,
        ),
      ).filter(allowed);
    const names = list();
    const before = new Map<string, ReturnType<typeof regularFile>>();
    for (const file of names) {
      this.check(file, 'read');
      this.check(file, 'read', source);
      before.set(file, regularFile(source, file));
    }
    this.isolated(['update-index', '--add', '--remove', '-z', '--stdin'], names.map((file) => file + '\0').join(''), source);
    for (const [file, previous] of before) {
      const current = regularFile(source, file);
      if (
        current?.ino !== previous?.ino ||
        current?.ctimeMs !== previous?.ctimeMs ||
        current?.mtimeMs !== previous?.mtimeMs ||
        current?.size !== previous?.size
      )
        throw new Error(`冻结期间候选文件发生变化：${file}`);
    }
    if (list().some((file) => !before.has(file))) throw new Error('冻结期间候选目录新增了文件，请重试');
    return this.isolated(['write-tree']).toString().trim();
  }
  freeze(base: string, candidates: string[]): string[] {
    const format = git(this.root, ['rev-parse', '--show-object-format']).toString().trim();
    git(this.root, ['init', '--bare', '--quiet', '--template=', `--object-format=${format}`, this.db]);
    const info = path.join(this.db, 'info');
    mkdirSync(info, { recursive: true });
    writeFileSync(path.join(info, 'attributes'), '* -text -ident -filter -working-tree-encoding -eol\n');
    const inputs: (ArenaTree | string)[] = [this.ref(base)];
    for (const source of candidates) {
      if (isUncPath(source)) throw new Error('不支持 UNC 路径');
      // Link compare sends exact commit IDs. A lookalike folder cannot replace one.
      if (validHash.test(source)) {
        inputs.push(this.ref(source));
        continue;
      }
      const dir = resolveUserPath(this.root, source);
      const stat = lstatSync(dir, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) throw new Error('候选目录不能是链接');
      inputs.push(stat?.isDirectory() ? dir : this.ref(source));
    }
    const ids = new Set<string>();
    for (const tree of inputs) if (typeof tree !== 'string') for (const entry of tree.values()) ids.add(entry.hash);
    if (ids.size) git(this.root, ['pack-objects', '--quiet', path.join(this.db, 'objects', 'pack', 'pack')], [...ids].join('\n') + '\n');
    const trees: string[] = [];
    for (const tree of inputs) {
      if (typeof tree === 'string') trees.push(this.freezeDirectory(tree, trees[0]!));
      else {
        this.load(tree);
        trees.push(this.isolated(['write-tree']).toString().trim());
      }
    }
    return trees;
  }
  checkout(tree: ArenaTree, dir: string): void {
    this.load(tree);
    this.isolated(['checkout-index', '--all', `--prefix=${dir.replaceAll('\\', '/')}/`], undefined, dir);
  }
  patch(baseline: string, selection: ArenaTree): Buffer {
    this.load(selection);
    const after = this.isolated(['write-tree']).toString().trim();
    return this.isolated([
      'diff-tree',
      '-r',
      '-p',
      '--binary',
      '--full-index',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      baseline,
      after,
      '--',
    ]);
  }
  private contents(tree: ArenaTree) {
    const result = new Map<string, SnapshotContent>();
    for (const batch of blobBatches(tree)) {
      const output = this.isolated(['cat-file', '--batch'], batch.input);
      for (const [name, entry, bytes] of batch.decode(output)) result.set(name, { entry, bytes });
    }
    return result;
  }
  apply(base: ArenaTree, files: string[], selected: ArenaTree, beforeApply?: () => void): void {
    if (!files.length) return;
    for (const file of files) {
      this.check(file, 'edit');
      this.check(file, 'write');
    }
    const [from, to] = selectedChanges(base, selected, files);
    const originals = this.contents(from);
    const targets = this.contents(to);
    beforeApply?.();
    applySnapshotChanges(this.root, files, originals, targets);
  }
}
