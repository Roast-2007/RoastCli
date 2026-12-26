import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import { roastHome, trustProject } from '../../src/core/config.js';
import { type ArenaCell, applyArena, formatArena, registerArena, replayArena, runArena, showArena } from '../../src/link/arena.js';
import { ArenaGit } from '../../src/link/arena-git.js';
import { assessArena } from '../../src/link/arena-run.js';
import { registerLink } from '../../src/link/cli.js';
import { LinkClient } from '../../src/link/client.js';
import { LinkJournal } from '../../src/link/journal.js';
import { captureRelay } from '../../src/link/relay.js';
import { tempWorkspace } from '../fixtures/workspace.js';

function fixture() {
  const repo = tempWorkspace('hive-arena-project-');
  const a = tempWorkspace('hive-arena-candidate-');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.autocrlf=false',
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      {
        cwd: repo.dir,
        encoding: 'utf8',
        windowsHide: true,
      },
    ).trim();
  git('init', '-q');
  const suite = (min: number) =>
    `const fs = require('node:fs');
    const path = require('node:path');
    const tmp = fs.realpathSync(require('node:os').tmpdir());
    if (tmp !== fs.realpathSync(path.resolve('..','home')) || fs.existsSync(path.join(tmp,'sentinel'))) process.exit(11);
    fs.writeFileSync(path.join(tmp,'sentinel'),'isolated');
    if (fs.existsSync('scratch') || process.env.ARENA_PRIVATE_ENV || fs.existsSync('.env')) process.exit(10);
    fs.writeFileSync('scratch','x');
    const n = require('../n.cjs');
    if (n < ${min}) { console.log('expected >= ${min}'); process.exit(7); }\n`;
  repo.file('n.cjs', 'module.exports=0;\r\n');
  repo.file('test/check.cjs', suite(0));
  git('add', '-A');
  git('commit', '-qm', 'baseline');
  const base = git('rev-parse', 'HEAD');
  git('worktree', 'add', '-q', '--detach', a.dir, base);
  a.file('n.cjs', 'module.exports=1;\r\n');
  a.file('test/check.cjs', suite(1));
  a.file('.env', 'ignore=true');
  a.file('new.txt', 'untracked\r\n');
  repo.file('n.cjs', 'module.exports=2;\r\n');
  repo.file('test/check.cjs', suite(2));
  git('add', '-A');
  git('commit', '-qm', 'candidate');
  const b = git('rev-parse', 'HEAD');
  git('checkout', '-q', '--detach', base);
  repo.file('keep.txt', 'staged');
  git('add', 'keep.txt');
  repo.file('keep.txt', 'dirty');
  const cwd = repo.dir;
  const input = {
    cwd,
    base,
    candidates: [
      { name: 'a', source: a.dir },
      { name: 'b', source: b },
    ],
    checks: ['node test/check.cjs'],
  };
  return { git, repo, a, input, cwd, b };
}

describe('Hive Arena', () => {
  it('按命令汇总而不按单元格计数，缺少有效反例、平局、空测试和不完整矩阵均不推荐', () => {
    const entries = ['base', 'a', 'b'].map((name) => ({ name, tree: name, tests: ['test/example.js'], changed: [] }));
    const checks = ['node --test', 'npm run lint'];
    const cells: ArenaCell[] = entries.flatMap(({ name: implementation }) =>
      entries.map(({ name: suite }) => ({
        implementation,
        suite,
        results: checks.map((command, n) => {
          const fail = implementation !== 'b' && suite === 'b' && n === 0;
          return { command, status: fail ? ('failed' as const) : ('passed' as const), exitCode: fail ? 1 : 0, output: '', ms: n ? 20 : 10 };
        }),
      })),
    );
    const result = assessArena(entries, checks, cells);
    expect(result.recommendation).toBe('b');
    expect(result.scores.map((s) => [s.implementation, s.passed, s.total, s.durationMs, s.peakMemoryBytes])).toEqual([
      ['base', 5, 6, 90, null],
      ['a', 5, 6, 90, null],
      ['b', 6, 6, 90, null],
    ]);
    expect(
      assessArena(
        entries.map((e) => ({ ...e, tests: [] })),
        checks,
        cells,
      ).recommendation,
    ).toBeNull();
    expect(
      assessArena(
        entries.map((e) => (e.name === 'b' ? { ...e, tests: [] } : e)),
        checks,
        cells,
      ).recommendation,
    ).toBeNull();
    expect(assessArena(entries, checks, cells.slice(1)).recommendation).toBeNull();
    expect(assessArena(entries, checks, [cells[1]!, ...cells.slice(1)]).recommendation).toBeNull();
    for (const status of ['timeout', 'error', 'passed'] as const) {
      const copy = structuredClone(cells);
      const losing = copy.find((c) => c.implementation === 'a' && c.suite === 'b')!.results[0]!;
      Object.assign(losing, { status, exitCode: status === 'passed' ? 0 : null, ms: 1 });
      expect(assessArena(entries, checks, copy).recommendation).toBeNull();
    }
    const baseline = cells.find((c) => c.implementation === 'base' && c.suite === 'b')!.results[0]!;
    Object.assign(baseline, { status: 'passed', exitCode: 0 });
    expect(assessArena(entries, checks, cells).recommendation).toBeNull();
  });

  it('交叉替换整套测试，重放使用冻结对象，不复用候选目录和上一个组合的副作用', async () => {
    const { input, cwd, a, git, repo } = fixture();
    trustProject(cwd);
    const before = git('status', '--porcelain');
    const report = await runArena(input);
    expect(report.cells).toEqual([]);
    expect(report.recommendation).toBeNull();
    expect(report.entries[1]?.changed).toEqual(['n.cjs', 'new.txt', 'test/check.cjs']);
    expect(formatArena(report)).toContain('未执行');
    const { id } = report;
    await expect(replayArena({ id, cwd })).rejects.toThrow('--approve-tests');
    a.file('n.cjs', 'throw Error("not frozen");');
    a.file('test/check.cjs', 'throw Error("not frozen");');
    vi.stubEnv('ARENA_PRIVATE_ENV', 'not forwarded');
    try {
      const replay = await replayArena({ id, cwd, approveTests: true });
      expect(replay.cells.map((cell) => cell.results[0]?.exitCode)).toEqual([0, 7, 7, 0, 0, 7, 0, 0, 0]);
      expect(replay.contrasts).toEqual([
        { suite: 'a', command: input.checks[0], passed: ['a', 'b'], failed: ['base'] },
        { suite: 'b', command: input.checks[0], passed: ['b'], failed: ['base', 'a'] },
      ]);
      expect(formatArena(replay, true)).toContain('expected >= 2');
      expect(replay.recommendation).toBe('b');
      expect(replay.scores.map((s) => s.passed)).toEqual([1, 2, 3]);
      expect(replay.scores[2]?.durationMs).toBeGreaterThan(0);
      expect(formatArena(replay)).toContain('推荐 b');
      expect(formatArena(replay)).toContain('峰值内存不可用');
      expect(formatArena(replay)).toContain(`通过 3/3  累计 ${replay.scores[2]?.durationMs} ms`);
      expect(showArena(cwd, id)).toEqual(replay);
      expect(git('status', '--porcelain')).toBe(before);
      expect(existsSync(path.join(a.dir, 'scratch'))).toBe(false);
      expect(existsSync(path.join(cwd, 'scratch'))).toBe(false);
      const revoke = vi.fn(() => repo.file('.roast/config.json', JSON.stringify({ permissions: { allow: ['read'] } })));
      await expect(replayArena({ id, cwd, approveTests: true, onProgress: revoke })).rejects.toThrow('trust');
      expect(revoke).toHaveBeenCalledOnce();
      trustProject(cwd);
      expect(showArena(cwd, id)).toEqual(replay);
      const user = tempWorkspace();
      const config = user.file('permissions.json', '{}');
      vi.stubEnv('ROASTCLI_CONFIG', config);
      const deny = vi.fn(() => writeFileSync(config, JSON.stringify({ permissions: { deny: ['read(n.cjs)'] } })));
      await expect(replayArena({ cwd, id, approveTests: true, onProgress: deny })).rejects.toThrow('权限已经变化');
      expect(deny).toHaveBeenCalledOnce();
      writeFileSync(config, '{}');
      const evidence = path.join(roastHome(), 'arena', id, 'results.json');
      const saved = JSON.parse(readFileSync(evidence, 'utf8'));
      expect(saved.id).toBe(id);
      writeFileSync(evidence, JSON.stringify({ ...saved, id: '0'.repeat(32) }));
      expect(() => showArena(cwd, id)).toThrow('结果与冻结计划不符');
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it('独立目录支持删除和新增，按字节冻结，拒绝跟随目录链接', async () => {
    const { cwd, input, b } = fixture();
    trustProject(cwd);
    const plain = tempWorkspace('arena-plain-');
    plain.file('.gitattributes', '*.txt text eol=lf');
    plain.file('added.txt', 'one\r\ntwo\r\n');
    const request = {
      ...input,
      candidates: [
        { name: 'plain', source: plain.dir },
        { name: 'other', source: b },
      ],
    };
    const report = await runArena(request);
    const choice = { id: report.id, cwd, candidate: 'plain' };
    expect(applyArena(choice).files).toEqual(['.gitattributes', 'added.txt', 'n.cjs', 'test/check.cjs']);
    applyArena({ ...choice, yes: true });
    expect(readFileSync(path.join(cwd, 'added.txt'), 'utf8')).toBe('one\r\ntwo\r\n');
    expect(existsSync(path.join(cwd, 'n.cjs'))).toBe(false);
    symlinkSync(cwd, path.join(plain.dir, 'test'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(runArena(request)).rejects.toThrow('链接');
  }, 45_000);

  it('组合文件与同名目录时拒绝整份补丁，不能偷偷替换已有文件', async () => {
    const { cwd, input, a } = fixture();
    trustProject(cwd);
    const other = tempWorkspace();
    other.file('new.txt/child.txt', 'conflicting');
    const { id } = await runArena({
      ...input,
      candidates: [
        { name: 'a', source: a.dir },
        { name: 'other', source: other.dir },
      ],
    });
    expect(() => applyArena({ id, cwd, candidate: 'a', take: [{ name: 'other', glob: 'new.txt/child.txt' }], yes: true })).toThrow(
      '路径冲突',
    );
    expect(existsSync(path.join(cwd, 'new.txt'))).toBe(false);
  }, 45_000);

  it('显式授权的矩阵保留超时状态，不把超时认成测试失败或通过', async () => {
    const { cwd, input } = fixture();
    trustProject(cwd);
    const report = await runArena({ ...input, approveTests: true, timeoutMs: 50, checks: ['node -e "setTimeout(()=>{},30000)"'] });
    expect(report.cells).toHaveLength(9);
    expect(report.cells.every((cell) => cell.results[0]?.status === 'timeout')).toBe(true);
    expect(report.contrasts).toEqual([]);
    expect(report.recommendation).toBeNull();
    expect(formatArena(report)).toContain('暂不推荐');
    expect(formatArena(report)).toContain('TIMEOUT');
  }, 60_000);

  it('组合两个候选，基线冲突或任意被拒绝路径阻止整个补丁，成功保留 CRLF、二进制、已有暂存与未提交改动', async () => {
    const { git, input, a, repo, cwd } = fixture();
    trustProject(cwd);
    const binary = Buffer.from([0, 245, 92, 0, 42]);
    writeFileSync(a.file('你好.bin', ''), binary);
    const { id } = await runArena(input);
    const choice = {
      id,
      cwd,
      candidate: 'b',
      take: [
        { name: 'a', glob: '*.bin' },
        { name: 'a', glob: 'test/**' },
      ],
    };
    const preview = applyArena(choice);
    expect(preview.files).toEqual(['n.cjs', 'test/check.cjs', '你好.bin']);
    expect(preview.applied).toBe(false);
    expect(preview.patch).toContain('GIT binary patch');
    const original = path.join(cwd, 'n.cjs');
    expect(readFileSync(original, 'utf8')).toBe('module.exports=0;\r\n');
    repo.file('n.cjs', 'concurrent');
    expect(() => applyArena({ ...choice, yes: true })).toThrow('冲突');
    expect(existsSync(path.join(cwd, '你好.bin'))).toBe(false);
    repo.file('n.cjs', 'module.exports=0;\r\n');
    repo.file('.roast/config.json', JSON.stringify({ permissions: { deny: ['edit(test/**)'] } }));
    trustProject(cwd);
    expect(() => applyArena({ ...choice, yes: true })).toThrow('deny');
    expect(readFileSync(original, 'utf8')).toBe('module.exports=0;\r\n');
    repo.file('.roast/config.json', JSON.stringify({ permissions: { ask: ['edit(test/**)'] } }));
    trustProject(cwd);
    expect(() => applyArena({ ...choice, yes: true })).toThrow('ask');
    repo.file('.roast/config.json', '{}');
    trustProject(cwd);
    // Simulate an operator changing the rules after preview authorization,
    // while the batch is being prepared for writing.
    const apply = ArenaGit.prototype.apply;
    const preparing = vi.spyOn(ArenaGit.prototype, 'apply').mockImplementationOnce(function (this: ArenaGit, ...args) {
      repo.file('.roast/config.json', JSON.stringify({ permissions: { deny: ['write(test/**)'] } }));
      trustProject(cwd);
      return apply.call(this, ...args);
    });
    try {
      expect(() => applyArena({ ...choice, yes: true })).toThrow('权限已经变化');
      expect(readFileSync(original, 'utf8')).toBe('module.exports=0;\r\n');
      expect(existsSync(path.join(cwd, '你好.bin'))).toBe(false);
    } finally {
      preparing.mockRestore();
    }
    repo.file('.roast/config.json', '{}');
    trustProject(cwd);
    const index = git('write-tree');
    const head = git('rev-parse', 'HEAD');
    if (process.platform !== 'win32') chmodSync(original, 0o650);
    expect(applyArena({ ...choice, yes: true }).applied).toBe(true);
    if (process.platform !== 'win32') expect(statSync(original).mode & 0o777).toBe(0o650);
    expect(git('write-tree')).toBe(index);
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(readFileSync(path.join(cwd, 'keep.txt'), 'utf8')).toBe('dirty');
    expect(readFileSync(original, 'utf8')).toBe('module.exports=2;\r\n');
    expect(readFileSync(path.join(cwd, '你好.bin'))).toEqual(binary);
    expect(readFileSync(path.join(cwd, 'test/check.cjs'), 'utf8')).toContain('n < 1');
  }, 60_000);

  it('项目、候选和测试命令授权独立，篡改检查命令或使用其他仓库均不能重放', async () => {
    const { input, cwd, repo } = fixture();
    await expect(runArena(input)).rejects.toThrow('trust');
    repo.file('.roast/config.json', JSON.stringify({ permissions: { deny: ['bash(node:*)'] } }));
    trustProject(cwd);
    await expect(runArena({ ...input, approveTests: true })).rejects.toThrow('deny');
    await expect(runArena({ ...input, candidates: [input.candidates[0]!, input.candidates[0]!] })).rejects.toThrow('重复');
    const { id } = await runArena(input);
    await expect(replayArena({ cwd, id, approveTests: true })).rejects.toThrow('deny');
    const user = tempWorkspace();
    vi.stubEnv('ROASTCLI_CONFIG', user.file('settings.json', JSON.stringify({ permissions: { defaultMode: 'plan' } })));
    try {
      await expect(replayArena({ cwd, id, approveTests: true })).rejects.toThrow('plan');
      expect(() => applyArena({ cwd, id, candidate: 'a', yes: true })).toThrow('plan');
    } finally {
      vi.unstubAllEnvs();
    }
    const other = fixture();
    trustProject(other.cwd);
    expect(() => showArena(other.cwd, id)).toThrow('不符');
    expect(() => showArena(cwd, '../oops')).toThrow('无效');
    const file = path.join(roastHome(), 'arena', id, 'plan.json');
    writeFileSync(file, readFileSync(file, 'utf8').replace('node test/check.cjs', 'node other.cjs'));
    await expect(replayArena({ cwd, id, approveTests: true })).rejects.toThrow('变更');
  }, 45_000);

  it('Link compare 按共同起点读取接力快照，拒绝不同起点，提交同名目录不能冒充快照', async () => {
    const { cwd, a, repo } = fixture();
    trustProject(cwd);
    const original = await captureRelay(cwd, cwd);
    const other = await captureRelay(cwd, a.dir);
    repo.file(`${other.commit}/trap.cjs`, 'throw new Error()');
    const journal = new LinkJournal(cwd, 'arena');
    const user = LinkClient.operator(journal);
    user.delegate({ to: '*', goal: 'a' }, original);
    user.delegate({ to: '*', goal: 'b' }, original);
    user.delegate({ to: '*', goal: 'c' }, other);
    for (const id of ['t1', 't2', 't3']) {
      user.change((s) => ({
        type: 'task',
        action: 'finish',
        task: {
          ...s.task(id),
          state: 'done',
          snapshot: id === 't1' ? original : other,
        },
      }));
    }
    const cli = new Command();
    registerLink(cli);
    const current = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      const prefix = ['link', '--room', 'arena', '--json', 'compare'];
      await cli.parseAsync([...prefix, 't1', 't2', '--check', 'node test/check.cjs'], { from: 'user' });
      const report = JSON.parse(write.mock.calls[0]![0].toString());
      expect(report.entries.map((e: { name: string }) => e.name)).toEqual(['base', 't1', 't2']);
      expect(report.entries[2].changed).toContain('n.cjs');
      expect(report.entries[2].changed).not.toContain('trap.cjs');
      expect(report.cells).toEqual([]);
      expect(report.recommendation).toBeNull();
      expect(report.scores[1]).toMatchObject({ implementation: 't1', passed: 0, total: 0, durationMs: 0, peakMemoryBytes: null });
      expect(report.checks).toEqual(['node test/check.cjs']);
      await expect(cli.parseAsync([...prefix, 't1', 't3'], { from: 'user' })).rejects.toThrow('起点');
    } finally {
      current.mockRestore();
      write.mockRestore();
    }
  }, 60_000);

  it('依赖副本拒绝被禁止的子路径和指向项目外的链接，且不会运行检查', async () => {
    const { cwd, input, repo } = fixture();
    trustProject(cwd);
    repo.file('node_modules/pkg/file.js', 'blocked');
    const { id } = await runArena({ ...input, withDeps: true });
    repo.file('.roast/config.json', JSON.stringify({ permissions: { deny: ['read(node_modules/pkg/file.js)'] } }));
    trustProject(cwd);
    await expect(replayArena({ cwd, id, approveTests: true })).rejects.toThrow('deny');
    const nested = repo.file('node_modules/.pnpm/alias/node_modules/alias/secret.js', 'blocked via alias');
    symlinkSync(path.dirname(nested), path.join(cwd, 'node_modules', 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    repo.file('.roast/config.json', JSON.stringify({ permissions: { deny: ['read(node_modules/alias/secret.js)'] } }));
    trustProject(cwd);
    await expect(replayArena({ cwd, id, approveTests: true })).rejects.toThrow('deny');
    repo.file('.roast/config.json', '{}');
    trustProject(cwd);
    const external = tempWorkspace('arena-external-dep-');
    external.file('local.txt', 'must stay private');
    symlinkSync(external.dir, path.join(cwd, 'node_modules', 'external'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(replayArena({ cwd, id, approveTests: true })).rejects.toThrow('项目外');
    expect(showArena(cwd, id).cells).toHaveLength(0);
  }, 45_000);

  it('临时目录有独立依赖副本，命令找不到时不会误报反例', async () => {
    const { cwd, input, repo } = fixture();
    trustProject(cwd);
    const marker = repo.file('node_modules/.pnpm/pkg/node_modules/pkg/proof.txt', 'owned');
    symlinkSync(path.dirname(marker), path.join(cwd, 'node_modules', 'pkg'), process.platform === 'win32' ? 'junction' : 'dir');
    const report = await runArena({
      ...input,
      withDeps: true,
      approveTests: true,
      checks: [
        "node -e \"const fs=require('node:fs'),p='node_modules/pkg/proof.txt';if(fs.readFileSync(p,'utf8')!=='owned')process.exit(2);fs.writeFileSync(p,'dirty')\"",
        'roast_does_not_exist_for_arena_check',
      ],
    });
    expect(readFileSync(marker, 'utf8')).toBe('owned');
    for (const c of report.cells) expect(c.results.map((r) => r.status)).toEqual(['passed', 'error']);
    expect(report.contrasts).toEqual([]);
  }, 90_000);

  it('CLI 识别重复选项并预览按路径选中的文件，任务取消不启动命令', async () => {
    const { cwd, a, b } = fixture();
    trustProject(cwd);
    const cli = new Command();
    registerArena(cli);
    const current = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      await cli.parseAsync(
        [
          'arena',
          'run',
          '--base',
          'HEAD',
          '--candidate',
          `a=${a.dir}`,
          '--candidate',
          `b=${b}`,
          '--json',
          '--test-path',
          'test/**',
          '--check',
          'node test/check.cjs',
        ],
        { from: 'user' },
      );
      const { id } = JSON.parse(write.mock.calls[0]![0].toString());
      await cli.parseAsync(['arena', 'apply', id, 'base', '--take', 'a=new.txt', '--json'], { from: 'user' });
      expect(JSON.parse(write.mock.calls[1]![0].toString()).files).toEqual(['new.txt']);
      expect(existsSync(path.join(cwd, 'new.txt'))).toBe(false);
      await expect(replayArena({ cwd, id, approveTests: true, signal: AbortSignal.abort() })).rejects.toThrow();
    } finally {
      current.mockRestore();
      write.mockRestore();
    }
  }, 45_000);
});
