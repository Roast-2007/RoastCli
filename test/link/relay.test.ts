import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { captureForTask } from '../../src/link/challenge.js';
import { remember } from '../../src/link/memory.js';
import {
  applyRelay,
  applySnapshotChanges,
  captureRelay,
  checkoutRelay,
  pruneRelay,
  relayChanges,
  relayDiff,
  releaseRelay,
} from '../../src/link/relay.js';
import { allowed, gitExecutable } from '../../src/link/relay-git.js';
import { tempWorkspace } from '../fixtures/workspace.js';

function setup() {
  const ws = tempWorkspace('roast-relay-test-');
  const root = ws.dir;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
  git('init', '-q');
  ws.file('src/消息.txt', 'hello\n');
  ws.file('old.txt', 'obsolete\n');
  ws.file('.gitignore', 'private/\n');
  ws.file('config/.env.local', 'tracked-private-stuff\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'one');
  return { ws, root, git };
}

describe('接力快照', () => {
  it('出题验收始终使用原始候选，拒收后不新增私有快照引用', async () => {
    const { root, ws, git } = setup();
    const existing = ws.file('test/keep.js', 'keep');
    const start = await captureRelay(root, root);
    const task = { challengeOf: 't1', challengeStart: start, before: start };
    const refs = () => git('for-each-ref', '--format=%(refname)', 'refs/roast/relay/');
    const initial = refs();
    await expect(captureForTask(root, root, { challengeOf: 't1' })).rejects.toThrow('缺少');
    await expect(captureForTask(root, root, task)).rejects.toThrow('新增或修改');
    expect(await captureForTask(root, root, task, start.base, true)).toEqual(start);
    unlinkSync(existing);
    ws.file('app.spec.js', 'new');
    await expect(captureForTask(root, root, task)).rejects.toThrow('不能删除');
    ws.file('test/keep.js', 'keep');
    ws.file('src/消息.txt', 'modified implementation');
    await expect(captureForTask(root, root, task, start.base, true)).rejects.toThrow('只接收测试文件');
    expect(refs()).toBe(initial);
    ws.file('src/消息.txt', 'hello\n');
    const accepted = await captureForTask(root, root, task);
    expect(await relayChanges(root, start, accepted)).toEqual(['app.spec.js']);
  }, 45_000);

  it('只从项目外的绝对 PATH 目录解析 Git，忽略候选目录和 npm 的 .bin', () => {
    const project = tempWorkspace();
    const tools = tempWorkspace();
    const binary = process.platform === 'win32' ? 'git.exe' : 'git';
    const local = project.file('tools/' + binary, '');
    const shim = tools.file('node_modules/.bin/' + binary, '');
    const trusted = tools.file('bin/' + binary, '');
    for (const file of [local, shim, trusted]) chmodSync(file, 0o755);
    const alias = path.join(project.dir, 'redirect');
    symlinkSync(path.dirname(trusted), alias, process.platform === 'win32' ? 'junction' : 'dir');
    const blocked = ['.', 'tools', path.dirname(local), alias, path.dirname(shim)];
    try {
      vi.stubEnv('PATH', blocked.join(path.delimiter));
      expect(() => gitExecutable(project.dir)).toThrow('PATH');
      vi.stubEnv('PATH', [...blocked, path.dirname(trusted)].join(path.delimiter));
      expect(gitExecutable(project.dir)).toBe(trusted);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('写入途中发现并发修改，恢复已删除文件的字节和权限，保留另一文件的新内容', () => {
    const ws = tempWorkspace();
    const initial = ws.file('a', 'private\r\n');
    const later = ws.file('b', 'before');
    if (process.platform !== 'win32') chmodSync(initial, 0o600);
    const content = (text: string) => ({ bytes: Buffer.from(text), entry: { size: Buffer.byteLength(text), hash: '', mode: '100644' } });
    const before = new Map([
      ['a', content('private\r\n')],
      ['b', content('before')],
    ]);
    const after = new Map([['b', content('after')]]);
    const get = after.get.bind(after);
    vi.spyOn(after, 'get').mockImplementation((name) => {
      if (name === 'b' && !existsSync(initial)) writeFileSync(later, 'concurrent');
      return get(name);
    });
    expect(() => applySnapshotChanges(ws.dir, ['a', 'b'], before, after)).toThrow('冲突');
    expect(readFileSync(initial, 'utf8')).toBe('private\r\n');
    if (process.platform !== 'win32') expect(statSync(initial).mode & 0o777).toBe(0o600);
    expect(readFileSync(later, 'utf8')).toBe('concurrent');
  });
  it('区分稀疏检出和真正删除，避免交接时误报项目文件被删除', async () => {
    const { root, git } = setup();
    git('update-index', '--skip-worktree', 'old.txt');
    unlinkSync(path.join(root, 'old.txt'));
    await expect(captureRelay(root, root)).rejects.toThrow('稀疏检出');
    git('update-index', '--no-skip-worktree', 'old.txt');
    expect((await captureRelay(root, root)).files).toEqual(['old.txt']);
  }, 30_000);

  it('跨平台拒绝设备名、控制字符与 Git 短路径别名，保留普通近似名', () => {
    for (const name of ['aux.log.txt', 'dir/NUL', 'lpt².txt', 'CONOUT$', 'git~2/config', 'a\tb', 'a\x7fb']) {
      expect(() => allowed(name)).toThrow('路径');
    }
    for (const name of ['src/auxiliary.ts', 'console', 'com10.js', 'git~dir/test.js']) expect(allowed(name)).toBe(true);
  });

  it('保留未暂存、已暂存及未跟踪的原始字节；独立接管、再接力和审批回写不动 HEAD 或索引', async () => {
    const { ws, root, git } = setup();
    const head = git('rev-parse', 'HEAD');
    ws.file('src/消息.txt', 'staged\n');
    git('add', 'src/消息.txt');
    const index = readFileSync(path.join(root, '.git/index'));
    const dirty = Buffer.from('hello\r\nuncommitted\r\n');
    writeFileSync(path.join(root, 'src/消息.txt'), dirty);
    ws.file('.gitattributes', '*.txt text eol=lf filter=block\n');
    git('config', 'filter.block.required', 'true');
    git('config', 'filter.block.clean', 'exit 1');
    git('config', 'filter.block.smudge', 'exit 1');
    git('config', 'core.hooksPath', '.hooks');
    const hook = ws.file('.hooks/post-checkout', '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    git('config', 'core.autocrlf', 'true');
    ws.file('notes from first.txt', 'keep\r\n');
    for (const name of [
      '.roast/log.jsonl',
      '.npmrc',
      'private/secret',
      'node_modules/pkg/file',
      'account.pem',
      'config/.env.local',
      '.codex/config.toml',
      '.mcp.json',
      '.opencode/plugins/example.ts',
      'opencode.jsonc',
    ])
      ws.file(name, 'private-stuff');
    const initial = await captureRelay(root, root);
    expect(initial.base).toBe(head);
    expect(initial.files).toEqual(['.gitattributes', '.hooks/post-checkout', 'notes from first.txt', 'src/消息.txt']);
    expect(await relayDiff(root, initial)).not.toContain('private-stuff');
    git('gc', '--prune=now', '--quiet');
    const child = await checkoutRelay(root, JSON.parse(JSON.stringify(initial)));
    expect(readFileSync(path.join(child, 'src/消息.txt'))).toEqual(dirty);
    expect(readFileSync(path.join(child, 'notes from first.txt'), 'utf8')).toBe('keep\r\n');
    expect(existsSync(path.join(child, 'config/.env.local'))).toBe(false);
    expect(existsSync(path.join(child, '.roast'))).toBe(false);
    const bytes = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0, 10]);
    writeFileSync(path.join(child, 'src/消息.txt'), 'done\r\n');
    writeFileSync(path.join(child, 'report.bin'), bytes);
    unlinkSync(path.join(child, 'old.txt'));
    const result = await captureRelay(root, child, initial.base);
    const fork = await checkoutRelay(root, initial);
    expect(readFileSync(path.join(fork, 'src/消息.txt'))).toEqual(dirty);
    expect(await relayChanges(root, initial, { ...result, files: [] })).toEqual(['old.txt', 'report.bin', 'src/消息.txt']);
    expect(await relayDiff(root, result, initial)).not.toContain('notes from first');
    writeFileSync(path.join(child, 'report.bin'), 'later edit');
    ws.file('notes from first.txt', 'unrelated change');
    const preApplyIndex = readFileSync(path.join(root, '.git/index'));
    await applyRelay(root, initial, result);
    expect(readFileSync(path.join(root, 'src/消息.txt'), 'utf8')).toBe('done\r\n');
    expect(readFileSync(path.join(root, 'report.bin'))).toEqual(bytes);
    expect(readFileSync(path.join(root, 'notes from first.txt'), 'utf8')).toBe('unrelated change');
    expect(existsSync(path.join(root, 'old.txt'))).toBe(false);
    expect(existsSync(hook)).toBe(true);
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(readFileSync(path.join(root, '.git/index'))).toEqual(preApplyIndex);
    expect(index).toEqual(preApplyIndex);
  }, 60_000);

  it('任何文件有冲突都不部分写入，不追随改动后的父目录链接', async () => {
    const { ws, root } = setup();
    const before = await captureRelay(root, root);
    const tree = await checkoutRelay(root, before);
    writeFileSync(path.join(tree, 'a.txt'), 'new\n');
    writeFileSync(path.join(tree, 'src/消息.txt'), 'updated\n');
    const after = await captureRelay(root, tree, before.commit);
    const refuse = vi.fn(() => {
      throw new Error('回写前审批已撤回');
    });
    await expect(applyRelay(root, before, after, refuse)).rejects.toThrow('审批已撤回');
    expect(refuse).toHaveBeenCalledOnce();
    expect(existsSync(path.join(root, 'a.txt'))).toBe(false);
    expect(readFileSync(path.join(root, 'src/消息.txt'), 'utf8')).toBe('hello\n');
    const safe = ws.file('src/消息.txt', 'new local edits');
    await expect(applyRelay(root, before, after)).rejects.toThrow('冲突');
    expect(existsSync(path.join(root, 'a.txt'))).toBe(false);
    expect(readFileSync(safe, 'utf8')).toBe('new local edits');
    const external = tempWorkspace();
    const other = external.file('消息.txt', 'hello\n');
    rmSync(path.join(root, 'src'), { recursive: true });
    symlinkSync(external.dir, path.join(root, 'src'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(applyRelay(root, before, after)).rejects.toThrow('链接');
    await expect(captureRelay(root, root)).rejects.toThrow('链接');
    expect(readFileSync(other, 'utf8')).toBe('hello\n');
    expect(existsSync(path.join(root, 'a.txt'))).toBe(false);
  }, 30_000);

  it('拒绝来自其他仓库的来源、伪造的快照和指向项目内的接力目录', async () => {
    const { root } = setup();
    const other = setup();
    const snapshot = await captureRelay(root, root);
    await expect(captureRelay(root, other.root)).rejects.toThrow('同一仓库');
    await expect(checkoutRelay(other.root, snapshot)).rejects.toThrow();
    await expect(relayDiff(root, { ...snapshot, base: snapshot.commit })).rejects.toThrow('基线');
    await expect(checkoutRelay(root, { ...snapshot, commit: '--help' })).rejects.toThrow('Git 对象 ID');
    vi.stubEnv('ROAST_HOME', path.join(root, 'local-home'));
    try {
      await expect(checkoutRelay(root, snapshot)).rejects.toThrow('ROAST_HOME');
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it('大补丁预览在传输前截断，排除 Git 环境变量对捕获范围的影响', async () => {
    const { root, ws, git } = setup();
    ws.file('example.txt', 'abc\n'.repeat(100000));
    const head = git('rev-parse', 'HEAD');
    vi.stubEnv('GIT_DIR', path.join(tempWorkspace().dir, 'bad'));
    try {
      expect(remember(root, 'peer', 'key', 'note', []).revision).toBe(head);
      const snapshot = await captureRelay(root, root);
      const preview = await relayDiff(root, snapshot);
      expect(preview).toContain('已截断');
      expect(preview.length).toBeLessThan(270000);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it('清理只删除本仓库已释放、无暂存、无忽略文件、无提交、原始字节干净的接力副本', async () => {
    const { root } = setup();
    const snapshot = await captureRelay(root, root);
    const tree = await checkoutRelay(root, snapshot);
    expect((await pruneRelay(root)).kept).toContainEqual({ path: tree, reason: expect.stringContaining('占用') });
    releaseRelay(tree);
    const ignored = path.join(tree, '.env');
    writeFileSync(ignored, 'local key');
    expect((await pruneRelay(root)).removed).toEqual([]);
    expect(readFileSync(ignored, 'utf8')).toBe('local key');
    unlinkSync(ignored);
    const file = path.join(tree, 'old.txt');
    writeFileSync(file, 'different');
    expect((await pruneRelay(root)).removed).toEqual([]);
    execFileSync('git', ['add', 'old.txt'], { cwd: tree });
    writeFileSync(file, 'obsolete\n');
    expect((await pruneRelay(root)).removed).toEqual([]);
    execFileSync('git', ['-c', 'core.autocrlf=false', 'add', 'old.txt'], { cwd: tree });
    expect(await pruneRelay(root)).toEqual({ removed: [tree], kept: [] });
    expect(existsSync(tree)).toBe(false);
    const fork = await checkoutRelay(root, snapshot);
    expect(readFileSync(path.join(fork, 'old.txt'), 'utf8')).toBe('obsolete\n');
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'local'],
      { cwd: fork },
    );
    releaseRelay(fork);
    expect((await pruneRelay(root)).removed).toEqual([]);
    expect(existsSync(fork)).toBe(true);
  }, 60_000);

  it('拒绝读取的规则同时保护项目、接力副本、历史快照和已删除的基线文件', async () => {
    const { root, ws, git } = setup();
    const before = await captureRelay(root, root);
    const tree = await checkoutRelay(root, before);
    ws.file('.roast/config.json', JSON.stringify({ permissions: { deny: ['read(src/**)'] } }));
    await expect(captureRelay(root, root)).rejects.toThrow('deny');
    await expect(captureRelay(root, tree)).rejects.toThrow('deny');
    await expect(checkoutRelay(root, before)).rejects.toThrow('deny');
    await expect(relayDiff(root, before)).rejects.toThrow('deny');
    git('rm', '-q', 'src/消息.txt');
    await expect(captureRelay(root, root)).rejects.toThrow('deny');
  }, 30_000);

  it('用同名文件替换含敏感文件的目录时，预览也不应显示原敏感数据', async () => {
    const { root, ws } = setup();
    rmSync(path.join(root, 'config'), { recursive: true });
    ws.file('config', 'replacement');
    const next = await captureRelay(root, root);
    const preview = await relayDiff(root, next);
    expect(preview).toContain('replacement');
    expect(preview).not.toContain('tracked-private-stuff');
    expect(preview).not.toContain('.env.local');
  }, 30_000);
});
