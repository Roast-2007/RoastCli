import picomatch from 'picomatch';
import type { LinkTask } from './journal.js';
import { captureRelay } from './relay.js';

export const DEFAULT_TEST_PATHS = ['**/{test,tests,__tests__}/**', '**/*.{test,spec}.*'];
const isTest = picomatch(DEFAULT_TEST_PATHS, { dot: true, nonegate: true });

// Validate against the original frozen candidate even after a handoff or retry.
// A rejected submission stays in the checkout, never in the deliverable task.
export async function captureForTask(
  root: string,
  source: string,
  task: Pick<LinkTask, 'before' | 'challengeStart' | 'challengeOf'>,
  base = task.before?.base,
  partial = false,
) {
  const start = task.challengeStart;
  if (task.challengeOf && !start) throw new Error('出题任务缺少原始候选快照');
  if (!start) return captureRelay(root, source, base);
  return captureRelay(root, source, base, {
    start,
    validate(changed, tree) {
      const other = changed.find((file) => !isTest(file));
      if (other) throw new Error('出题任务只接收测试文件，请还原 ' + other);
      if (!changed.length && !partial) throw new Error('出题任务需要新增或修改测试');
      if (changed.some((file) => !tree.has(file))) throw new Error('出题任务不能删除现有测试文件');
    },
  });
}
