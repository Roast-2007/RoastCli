import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import picomatch from 'picomatch';
import { z } from 'zod';
import { isProjectTrusted, roastHome } from '../core/config.js';
import { isPathInside, isUncPath } from '../core/paths.js';
import { terminalText } from '../core/terminal-text.js';
import { copyDependencies } from '../swarm/dependencies.js';
import { runForeground } from '../tools/bash/run.js';
import { resolveShell } from '../tools/bash/shell.js';
import { PermissionEngine } from '../tools/permissions/engine.js';
import { loadPermissionRules } from '../tools/permissions/settings.js';
import { ArenaGit, type ArenaTree, changes, overlay, projectRoot } from './arena-git.js';
import { DEFAULT_TEST_PATHS } from './challenge.js';
import { LinkClient, nameSchema } from './client.js';
import { LinkJournal } from './journal.js';
import { allowed } from './relay-git.js';

const candidateName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,31}$/);
const text = z
  .string()
  .min(1)
  .max(4096)
  .refine((s) => !!s.trim() && !/[\x00-\x1f\x7f]/.test(s));
const options = z.object({
  base: text,
  linkRoom: nameSchema.optional(),
  candidates: z
    .array(z.object({ name: candidateName, source: text }))
    .min(2)
    .max(8),
  checks: z.array(text).max(5).default([]),
  testPaths: z
    .array(text)
    .min(1)
    .max(32)
    .default([...DEFAULT_TEST_PATHS]),
  withDeps: z.boolean().default(false),
  timeoutMs: z.number().int().min(1).max(3_600_000).default(120_000),
});
type Settings = z.infer<typeof options>;
export interface ArenaRequest {
  cwd: string;
  approveTests?: boolean;
  signal?: AbortSignal;
  onProgress?: (line: string) => void;
}
export type ArenaInput = z.input<typeof options> & ArenaRequest;
export type ArenaChoice = { cwd: string; id: string; candidate: string; take?: { name: string; glob: string }[]; yes?: boolean };

type Plan = Settings & { version: 1; root: string; nonce: string; trees: string[] };
export interface ArenaCell {
  implementation: string;
  suite: string;
  results: { command: string; status: 'passed' | 'failed' | 'timeout' | 'error'; exitCode: number | null; output: string; ms: number }[];
}
interface ArenaAssessment {
  scores: { implementation: string; passed: number; total: number; durationMs: number; peakMemoryBytes: number | null }[];
  recommendation: string | null;
  recommendationReason: string;
}
export interface ArenaReport extends Settings, ArenaAssessment {
  id: string;
  entries: { name: string; tree: string; changed: string[]; tests: string[] }[];
  cells: ArenaCell[];
  contrasts: { suite: string; command: string; passed: string[]; failed: string[] }[];
  executedAt?: string;
}

// Recompute from the individual command outcomes on both run and show. Older
// result records work without migration and cannot provide a cached winner.
export function assessArena(entries: ArenaReport['entries'], checks: string[], cells: ArenaCell[]): ArenaAssessment {
  const scores = entries.map(({ name }) => {
    const runs = cells.filter((c) => c.implementation === name).flatMap((c) => c.results);
    return {
      implementation: name,
      passed: runs.filter((r) => r.status === 'passed' && r.exitCode === 0).length,
      total: runs.length,
      durationMs: runs.reduce((ms, r) => ms + r.ms, 0),
      // The shell runner does not measure peak memory across the process tree.
      peakMemoryBytes: null,
    };
  });
  const undecided = (reason: string) => ({ scores, recommendation: null, recommendationReason: reason });
  if (!cells.length) return undecided('尚未运行检查');
  const tested = new Set(entries.filter((e) => e.tests.length).map((e) => e.name));
  if (!tested.size) return undecided('没有匹配的测试文件');
  const expected = new Set(entries.flatMap((row) => entries.map((col) => row.name + '/' + col.name)));
  for (const cell of cells) {
    if (
      !expected.delete(cell.implementation + '/' + cell.suite) ||
      cell.results.length !== checks.length ||
      cell.results.some((r, i) => r.command !== checks[i] || !Number.isFinite(r.ms) || r.ms < 0)
    )
      return undecided('检查矩阵与冻结计划不符');
    if (cell.results.some((r) => r.status === 'timeout' || r.status === 'error')) return undecided('存在超时或执行错误，请排查后重跑');
    if (cell.results.some((r) => (r.status === 'passed' ? r.exitCode !== 0 : r.status !== 'failed' || !r.exitCode)))
      return undecided('检查状态与退出码不符');
  }
  if (expected.size || !checks.length) return undecided('检查矩阵不完整');
  const winners = scores.filter((s) => s.passed === s.total);
  if (winners.length > 1) return undecided('多个实现通过全部检查，无法区分');
  const winner = winners[0];
  if (!winner || winner.implementation === 'base') return undecided('没有候选通过全部检查');
  const counterexamples = new Set(
    cells.filter((c) => tested.has(c.suite) && c.results.some((r) => r.status === 'failed')).map((c) => c.implementation),
  );
  if (counterexamples.size !== entries.length - 1) return undecided('部分差异仅出现在没有测试文件的列');
  return {
    scores,
    recommendation: winner.implementation,
    recommendationReason: `唯一通过全部 ${winner.total} 项检查的实现，基线及其余候选均有失败用例`,
  };
}

// A timeout, signal or missing executable provides no evidence about correctness.
function contrasts(report: ArenaReport): ArenaReport['contrasts'] {
  const differences: ArenaReport['contrasts'] = [];
  for (const { name: suite } of report.entries) {
    const column = report.cells.filter((c) => c.suite === suite);
    for (const [i, command] of report.checks.entries()) {
      const passed = column.filter((c) => c.results[i]?.status === 'passed').map((c) => c.implementation);
      const failed = column.filter((c) => c.results[i]?.status === 'failed').map((c) => c.implementation);
      if (passed.length && failed.length) differences.push({ suite, command, passed, failed });
    }
  }
  return differences;
}

function context(cwd: string) {
  const root = projectRoot(cwd);
  if (!isProjectTrusted(root)) throw new Error('Arena 需要信任此项目，请先检查仓库后运行 roast trust');
  const rules = loadPermissionRules(root);
  const permissions = new PermissionEngine({ ...rules, mode: rules.defaultMode ?? 'default' });
  // A run can last hours. Changes to read permissions invalidate the approval
  // of frozen files as well as the command being run.
  const verify = () => {
    if (!isProjectTrusted(root) || JSON.stringify(loadPermissionRules(root)) !== JSON.stringify(rules))
      throw new Error('Arena 的项目权限已经变化，请重新检查 roast trust 和权限规则后重跑');
  };
  const storage = path.resolve(roastHome(), 'arena');
  if (isUncPath(storage) || isPathInside(root, storage) || lstatSync(storage, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Arena 数据目录需位于项目外的本地用户目录');
  return { root, storage, permissions, verify, pathRules: !!(rules.ask.length || rules.deny.length) };
}

function authorize(settings: Settings, root: string, permissions: PermissionEngine): void {
  if (!settings.checks.length) throw new Error('没有指定 --check，不能运行测试');
  if (permissions.mode === 'plan') throw new Error('plan 模式不运行候选测试');
  for (const command of settings.checks) {
    const decision = permissions.evaluate({ kind: 'execute', tool: 'bash', target: command, cwd: root });
    if (decision.behavior === 'deny' || decision.forced || decision.reason === '命中 ask 规则')
      throw new Error(`${command}：${decision.reason}`);
  }
  if (settings.withDeps) {
    const decision = permissions.evaluate({ kind: 'read', tool: 'read', target: path.join(root, 'node_modules'), cwd: root });
    if (decision.behavior !== 'allow') throw new Error(`node_modules：${decision.reason}`);
  }
}

// The run ID binds path, inputs and commands. Never store a user's approval in the run.
function digest(raw: string): string {
  return createHash('sha256').update(raw).digest('hex').slice(0, 32);
}

function frozen(cwd: string, id: string) {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error('无效的 Arena 记录编号');
  const { root, storage, permissions, verify, pathRules } = context(cwd);
  const dir = path.join(storage, id);
  for (const name of ['', 'plan.json', 'frozen.git']) {
    if (lstatSync(path.join(dir, name)).isSymbolicLink()) throw new Error('Arena 数据目录不能包含链接');
  }
  const raw = readFileSync(path.join(dir, 'plan.json'), 'utf8');
  if (digest(raw) !== id) throw new Error('Arena 记录已变更，拒绝使用');
  const plan = JSON.parse(raw) as Plan;
  if (plan.root !== root || plan.version !== 1) throw new Error('Arena 记录与项目不符');
  const settings = options.parse(plan);
  const names = ['base', ...settings.candidates.map((c) => c.name)];
  const tests = picomatch(settings.testPaths, { dot: true, nonegate: true });
  const repo = new ArenaGit(root, dir, permissions);
  const trees = new Map(names.map((name, i) => [name, repo.tree(plan.trees[i]!)]));
  const base = trees.get('base')!;
  const entries = [...trees].map(([name, tree], i) => ({
    name,
    tree: plan.trees[i]!,
    changed: changes(base, tree),
    tests: [...tree.keys()].filter((file) => tests(file)),
  }));
  const report: ArenaReport = { id, ...settings, entries, cells: [], contrasts: [], ...assessArena(entries, settings.checks, []) };
  return { repo, trees, base, tests, report, dir, approval: { permissions, verify, pathRules } };
}

// Link comparisons remain tied to their frozen task commits even if a task
// is handed off or edited while the checks run. Never relay shell output.
function recordComparison(cwd: string, report: ArenaReport) {
  if (!report.linkRoom) return;
  const journal = new LinkJournal(cwd, report.linkRoom);
  LinkClient.operator(journal).change(() => ({
    type: 'arena',
    arenaId: report.id,
    executed: !!report.cells.length,
    recommendation: report.recommendation,
    entries: report.candidates.map(({ name, source }) => {
      const score = report.scores.find((s) => s.implementation === name);
      return { id: name, commit: source, passed: score?.passed ?? 0, total: score?.total ?? 0 };
    }),
  }));
}

export async function runArena(input: ArenaInput): Promise<ArenaReport> {
  const settings = options.parse(input);
  const names = new Set(['base']);
  for (const { name } of settings.candidates) {
    if (names.has(name.toLowerCase())) throw new Error(`候选名重复或使用了保留名：${name}`);
    names.add(name.toLowerCase());
  }
  input.signal?.throwIfAborted();
  const { root, storage, permissions } = context(input.cwd);
  if (input.approveTests) authorize(settings, root, permissions);
  mkdirSync(storage, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(path.join(storage, 'prepare-'));
  const repo = new ArenaGit(root, dir, permissions);
  let id: string;
  try {
    const trees = repo.freeze(
      settings.base,
      settings.candidates.map((c) => c.source),
    );
    const plan: Plan = { ...settings, nonce: randomUUID(), version: 1, root, trees };
    const raw = JSON.stringify(plan);
    id = digest(raw);
    writeFileSync(path.join(dir, 'plan.json'), raw, { flag: 'wx', mode: 0o600 });
    renameSync(dir, path.join(storage, id));
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  } finally {
    repo.dispose();
  }
  if (input.approveTests) return replayArena({ ...input, id });
  const report = showArena(input.cwd, id);
  recordComparison(input.cwd, report);
  return report;
}

export function showArena(cwd: string, id: string): ArenaReport {
  const { report, dir } = frozen(cwd, id);
  const results = path.join(dir, 'results.json');
  if (existsSync(results)) {
    if (lstatSync(results).isSymbolicLink()) throw new Error('Arena 结果不能是链接');
    const { cells, executedAt, id: savedId } = JSON.parse(readFileSync(results, 'utf8')) as ArenaReport;
    if (savedId !== undefined && savedId !== id) throw new Error('Arena 结果与冻结计划不符，请重跑');
    Object.assign(report, { cells, executedAt }, assessArena(report.entries, report.checks, cells));
    report.contrasts = contrasts(report);
  }
  return report;
}

type Approval = ReturnType<typeof frozen>['approval'];

async function copyArenaDependencies(root: string, cwd: string, tree: ArenaTree, approval: Approval, signal: AbortSignal) {
  const deps = path.join(root, 'node_modules');
  if (!lstatSync(deps, { throwIfNoEntry: false })) return;
  const read = (file: string) => {
    signal.throwIfAborted();
    const relative = path.relative(root, file);
    if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep))
      throw new Error('Arena 不复制指向项目外的依赖链接');
    const nested = relative
      .split(path.sep)
      .filter((p) => p.toLowerCase() !== 'node_modules')
      .join('/');
    if (nested && !allowed(nested)) throw new Error('Arena 不复制依赖中的敏感路径：' + relative);
    const decision = approval.permissions.evaluate({ kind: 'read', tool: 'read', target: file, cwd: root });
    if (decision.behavior !== 'allow') throw new Error(`${relative}：${decision.reason}`);
  };
  // A directory link exposes descendants under two names. A policy may deny
  // node_modules/pkg/file.js even when .pnpm/.../pkg/file.js is allowed.
  const copied = approval.pathRules ? new Set<string>() : undefined;
  const aliases = new Map<string, string[]>();
  const key = (file: string) => (process.platform === 'win32' ? file.toLowerCase() : file);
  await copyDependencies(deps, path.join(cwd, 'node_modules'), root, cwd, (file, viaLink) => {
    read(file);
    if (!copied) return;
    copied.add(file);
    if (!viaLink || key(file) === key(viaLink)) return;
    const links = aliases.get(key(file));
    if (links) links.push(viaLink);
    else aliases.set(key(file), [viaLink]);
  });
  if (!copied || !aliases.size) return;
  // In-repo workspace links can also point to a file in the frozen checkout.
  for (const file of tree.keys()) copied.add(path.join(root, file));
  for (const file of copied) {
    for (let dir = path.dirname(file); dir.length > root.length; dir = path.dirname(dir)) {
      for (const alias of aliases.get(key(dir)) ?? []) read(path.join(alias, path.relative(dir, file)));
    }
  }
}

async function check(
  repo: ArenaGit,
  tree: ArenaTree,
  command: string,
  settings: Settings,
  signal: AbortSignal,
  approval: Approval,
): Promise<ArenaCell['results'][number]> {
  signal.throwIfAborted();
  approval.verify();
  const work = mkdtempSync(path.join(tmpdir(), 'roast-arena-'));
  try {
    const cwd = path.join(work, 'project');
    const home = path.join(work, 'home');
    mkdirSync(cwd);
    mkdirSync(home);
    repo.checkout(tree, cwd);
    if (settings.withDeps) await copyArenaDependencies(repo.root, cwd, tree, approval, signal);
    signal.throwIfAborted();
    const env: Record<string, string> = {};
    for (const name of Object.keys(process.env)) {
      if (
        !/^(?:Path|PATHEXT|SystemRoot|WINDIR|SystemDrive|COMSPEC|ProgramFiles(?:\(x86\))?|PROCESSOR_ARCHITECTURE|LANG|PNPM_HOME)$/i.test(
          name,
        )
      )
        env[name] = '';
    }
    Object.assign(env, { HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home, CI: 'true', GIT_CEILING_DIRECTORIES: work });
    // Git for Windows shares the first live Bash process's /tmp mount. A
    // short-lived cell must not become that mount. Set the cell's TEMP and
    // TMP inside Bash instead, before running the exact approved command.
    const gitBash = process.platform === 'win32' && resolveShell().kind === 'bash';
    if (gitBash) env.TEMP = env.TMP = tmpdir();
    approval.verify();
    const started = performance.now();
    const res = await runForeground({
      cwd,
      command: gitBash ? 'export TMP="$TMPDIR" TEMP="$TMPDIR"\n' + command : command,
      env,
      timeoutMs: settings.timeoutMs,
      signal,
      input: '',
    });
    signal.throwIfAborted();
    const output = res.kind === 'spawn-error' ? res.message : res.output;
    return {
      command,
      status:
        res.kind === 'exited'
          ? res.code === 0
            ? 'passed'
            : res.code === null || [126, 127, 9009].includes(res.code)
              ? 'error'
              : 'failed'
          : res.kind === 'timeout'
            ? 'timeout'
            : 'error',
      exitCode: res.kind === 'exited' ? res.code : null,
      output: terminalText(output).slice(-4000),
      ms: Math.round(performance.now() - started),
    };
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function replayArena(request: ArenaRequest & { id: string }): Promise<ArenaReport> {
  if (!request.approveTests) throw new Error('请审阅候选代码与命令，明确传入 --approve-tests 才能重跑');
  const signal = request.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const { repo, report, dir, trees, tests, approval } = frozen(request.cwd, request.id);
  authorize(report, repo.root, approval.permissions);
  let count = 0;
  const total = trees.size ** 2 * report.checks.length;
  try {
    for (const [implementation, code] of trees) {
      for (const [suite, donor] of trees) {
        const combined = new Map(code);
        overlay(combined, donor, tests);
        const cell: ArenaCell = { implementation, suite, results: [] };
        for (const command of report.checks) {
          signal.throwIfAborted();
          request.onProgress?.(`Arena ${report.id} · ${++count}/${total}  ${implementation} × ${suite}  ${command}`);
          cell.results.push(await check(repo, combined, command, report, signal, approval));
        }
        report.cells.push(cell);
      }
    }
    report.executedAt = new Date().toISOString();
    Object.assign(report, assessArena(report.entries, report.checks, report.cells));
    report.contrasts = contrasts(report);
    const pending = path.join(dir, randomUUID() + '.tmp');
    writeFileSync(pending, JSON.stringify({ id: report.id, cells: report.cells, executedAt: report.executedAt }), {
      mode: 0o600,
      flag: 'wx',
    });
    renameSync(pending, path.join(dir, 'results.json'));
    recordComparison(request.cwd, report);
    return report;
  } finally {
    repo.dispose();
  }
}

/** Later --take entries replace the complete matching slice (including deletions). */
export function applyArena(choice: ArenaChoice) {
  const { repo, trees, base, report, approval } = frozen(choice.cwd, choice.id);
  const lookup = (name: string) => {
    const tree = trees.get(name);
    if (!tree) throw new Error(`未找到候选：${name}`);
    return tree;
  };
  try {
    const selected = new Map(lookup(choice.candidate));
    for (const { name, glob } of choice.take ?? []) {
      const donor = lookup(name);
      const match = picomatch(text.parse(glob), { dot: true, nonegate: true });
      if (![...selected.keys(), ...donor.keys()].some((file) => match(file))) throw new Error(`未找到匹配路径：${glob}`);
      overlay(selected, donor, match);
    }
    const files = changes(base, selected);
    const patch = repo.patch(report.entries[0]!.tree, selected);
    if (choice.yes) {
      approval.verify();
      repo.apply(base, files, selected, approval.verify);
    }
    return { id: choice.id, candidate: choice.candidate, files, patch: patch.toString('utf8'), applied: !!choice.yes && files.length > 0 };
  } finally {
    repo.dispose();
  }
}
