import type { Command } from 'commander';
import { terminalText } from '../core/terminal-text.js';
import { applyArena, replayArena, runArena, showArena, type ArenaReport } from './arena-run.js';

export { applyArena, replayArena, runArena, showArena };
export type { ArenaCell, ArenaChoice, ArenaInput, ArenaReport, ArenaRequest } from './arena-run.js';

function failureSummary(text: string) {
  const lines = text
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  const start = lines.findIndex((s) => /^(?:\w*Error\b|FAIL\b|expected\b|assertion failed|失败|错误)/i.test(s));
  if (start === -1) return lines.slice(-2).join('\n');
  return lines
    .slice(start, start + 2)
    .filter((s) => !s.startsWith('at '))
    .join('\n');
}

export function formatArena(report: ArenaReport, details = false): string {
  const lines = [`Hive Arena  ${report.id}`, `基线 ${report.base}   测试范围 ${report.testPaths.join(' · ')}`];
  for (const e of report.entries)
    lines.push(
      `${e.name}  ${e.tree.slice(0, 12)}  改动 ${e.changed.length}  测试文件 ${e.tests.length}${details ? '\n  ' + e.changed.join('\n  ') : ''}`,
    );
  if (report.entries.every((e) => !e.tests.length)) lines.push('没有匹配的测试文件，各列使用同一实现。可指定 --test-path 调整测试范围。');
  if (report.checks.length)
    lines.push(
      `每条检查超时 ${report.timeoutMs} ms · ${report.withDeps ? '复制当前项目 node_modules' : '不复制依赖'} · 共 ${report.entries.length ** 2 * report.checks.length} 次执行`,
    );
  for (const check of report.checks) lines.push(`检查  ${check}`);
  if (!report.cells.length) {
    lines.push('已冻结，未执行任何测试。');
    if (report.checks.length) lines.push(`审阅后可运行 roast arena replay ${report.id} --approve-tests`);
  } else {
    const width = Math.max(8, ...report.entries.map((e) => e.name.length)) + 2;
    lines.push(
      '',
      '行是实现，列是测试来源',
      ' '.repeat(width) +
        report.entries
          .map((e) => e.name.padEnd(width))
          .join('')
          .trimEnd(),
    );
    const failures: string[] = [];
    for (const { name } of report.entries) {
      const cells = report.cells.filter((c) => c.implementation === name);
      const row = report.entries.map(({ name: suite }) => {
        const matching = cells.filter((cell) => cell.suite === suite);
        const cell = matching[0];
        if (matching.length !== 1 || !cell || cell.results.length !== report.checks.length) return 'MISSING'.padEnd(width);
        const failed = cell.results.filter((r) => r.status !== 'passed');
        for (const r of failed) {
          failures.push(`${name} × ${cell.suite}  ${r.command}  ${r.status} ${r.exitCode ?? ''}`);
          if (r.output) failures.push(details ? r.output : failureSummary(r.output));
        }
        const status = failed.some((r) => r.status === 'timeout')
          ? 'TIMEOUT'
          : failed.some((r) => r.status === 'error')
            ? 'ERROR'
            : failed.length
              ? 'FAIL'
              : 'PASS';
        return status.padEnd(width);
      });
      lines.push(name.padEnd(width) + row.join('').trimEnd());
    }
    lines.push('', '检查汇总 · 峰值内存不可用');
    for (const score of report.scores) {
      lines.push(`${score.implementation.padEnd(width)}通过 ${score.passed}/${score.total}  累计 ${score.durationMs} ms`);
    }
    lines.push(`${report.recommendation ? '推荐 ' + report.recommendation : '暂不推荐'} · ${report.recommendationReason}`);
    if (report.contrasts.length) {
      lines.push('', '能区分实现的检查');
      for (const d of report.contrasts) lines.push(`${d.suite} · ${d.command}  通过 ${d.passed.join(', ')}  失败 ${d.failed.join(', ')}`);
    }
    if (failures.length) lines.push('', '失败证据', ...failures);
    lines.push('', `查看各项记录  roast arena show ${report.id} --json`);
  }
  lines.push(`预览补丁  roast arena apply ${report.id} ${report.recommendation ?? '<候选名>'}`);
  return terminalText(lines.join('\n')) + '\n';
}

const append = (value: string, all: string[] = []) => [...all, value];
function split(raw: string) {
  const at = raw.indexOf('=');
  if (at <= 0 || at === raw.length - 1) throw new Error('请使用 名称=来源 或 名称=路径模式');
  return { name: raw.slice(0, at), source: raw.slice(at + 1) };
}

async function execute(opts: { json?: boolean; details?: boolean }, action: (signal: AbortSignal) => ArenaReport | Promise<ArenaReport>) {
  const ctrl = new AbortController();
  const stop = () => ctrl.abort();
  process.once('SIGINT', stop);
  try {
    const result = await action(ctrl.signal);
    process.stdout.write(opts.json ? JSON.stringify(result) + '\n' : formatArena(result, opts.details));
  } catch (error) {
    if (!ctrl.signal.aborted) throw error;
    process.exitCode = 130;
    process.stderr.write('已中断 Arena，保留上次完整运行结果。\n');
  } finally {
    process.off('SIGINT', stop);
  }
}

export function registerArena(program: Command): void {
  const arena = program.command('arena').description('冻结多份实现和测试，交叉验证并选择补丁');
  const approval = '本次允许在临时目录执行全部候选代码与测试（具有当前系统权限，请先审阅）';
  const progress = (line: string) => {
    if (process.stderr.isTTY) process.stderr.write(terminalText(line) + '\n');
  };
  arena
    .command('run')
    .description('冻结基线与 2–8 个候选，默认只展示')
    .option('--base <ref>', '统一基线', 'HEAD')
    .requiredOption('--candidate <name=source>', '命名的完整目录或 Git 引用，可重复', append)
    .option('--test-path <glob>', '将匹配的路径作为独立测试，可重复', append)
    .option('--check <command>', '每个组合都运行的命令，可重复', append)
    .option('--with-deps', '为每次检查复制主目录 node_modules')
    .option('--timeout-ms <ms>', '每次检查的超时毫秒数，默认 120000', Number)
    .option('--approve-tests', approval)
    .option('--json', '输出 JSON')
    .action((opts) =>
      execute(opts, (signal) =>
        runArena({
          cwd: process.cwd(),
          base: opts.base,
          candidates: opts.candidate.map(split),
          testPaths: opts.testPath,
          checks: opts.check,
          withDeps: opts.withDeps,
          timeoutMs: opts.timeoutMs,
          approveTests: opts.approveTests,
          onProgress: opts.json ? undefined : progress,
          signal,
        }),
      ),
    );
  arena
    .command('show <id>')
    .description('查看冻结记录和上次完整运行结果')
    .option('--details', '列出改动路径与失败输出')
    .option('--json', '输出 JSON')
    .action((id, opts) => execute(opts, () => showArena(process.cwd(), id)));
  arena
    .command('replay <id>')
    .description('用原来的代码、测试和命令重跑矩阵')
    .option('--approve-tests', approval)
    .option('--json', '输出 JSON')
    .action((id, opts) =>
      execute(opts, (signal) =>
        replayArena({
          cwd: process.cwd(),
          id,
          approveTests: opts.approveTests,
          signal,
          onProgress: opts.json ? undefined : progress,
        }),
      ),
    );
  arena
    .command('apply <id> <candidate>')
    .description('预览候选补丁，明确确认后写入工作区')
    .option('--take <name=glob>', '用指定来源覆盖一组路径，按顺序执行，可重复', append)
    .option('--yes', '确认将本次选择的全部文件应用到项目')
    .option('--json', '输出 JSON')
    .action((id: string, candidate: string, opts: { take?: string[]; yes?: boolean; json?: boolean }) => {
      const take = opts.take?.map(split).map(({ name, source }) => ({ name, glob: source }));
      const result = applyArena({ cwd: process.cwd(), id, candidate, take, yes: opts.yes });
      const summary = !result.files.length ? '无改动' : result.applied ? '已应用' : '仅预览。审阅后加 --yes 应用';
      process.stdout.write(
        opts.json ? JSON.stringify(result) + '\n' : terminalText(`${result.patch}\n${summary}（${result.files.length} 个文件）\n`),
      );
    });
}
