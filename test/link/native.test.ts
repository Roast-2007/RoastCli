import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { trustProject } from '../../src/core/config.js';
import { LinkJournal } from '../../src/link/journal.js';
import { race } from '../../src/link/runner.js';
import { tempWorkspace } from '../fixtures/workspace.js';

it('races two native sessions from the same dirty tree, isolating their edits and metering each run', async () => {
  const ws = tempWorkspace(),
    home = tempWorkspace();
  const server = createServer(async (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) body += chunk;
    const id = /Hive Link task (t\d+)\./.exec(body)?.[1];
    const done = JSON.parse(body).messages.some((message: { role: string }) => message.role === 'tool');
    const args = JSON.stringify({ path: 'candidate.txt', content: id });
    const delta = done
      ? { content: '完成 ' + id }
      : { tool_calls: [{ index: 0, id: 'call_' + id, type: 'function', function: { name: 'write', arguments: args } }] };
    const usage = { prompt_tokens: 10, completion_tokens: 5 };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: null }] }) + '\n\n');
    res.end(
      'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: done ? 'stop' : 'tool_calls' }], usage }) + '\n\ndata: [DONE]\n\n',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    vi.stubEnv('ROAST_HOME', home.dir);
    vi.stubEnv('ROASTCLI_CONFIG', '');
    vi.stubEnv('GIT_CONFIG_GLOBAL', home.file('gitconfig', '[core]\n autocrlf = false\n'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    home.file(
      'config.json',
      JSON.stringify({
        providers: {
          mock: {
            driver: 'openai-compat',
            auth: 'none',
            baseURL: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
            models: { m: { pricing: { input: 1, output: 2 } } },
          },
        },
        default: 'mock:m',
        swarm: { worktrees: false },
      }),
    );
    const git = (...args: string[]) => execFileSync('git', args, { cwd: ws.dir });
    git('init', '-q');
    const base = ws.file('base.txt', 'initial\r\n');
    git('add', 'base.txt');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'init');
    ws.file('base.txt', 'dirty\r\n');
    trustProject(ws.dir);
    const journal = new LinkJournal(ws.dir, 'native');
    const results = await race(journal, ['roast', 'roast'], '把任务编号写入 candidate.txt', { approve: true, write: true, timeout: 30 });
    const attempts = results.map((e) => {
      if (!('type' in e) || e.type !== 'task') throw new Error(JSON.stringify(e));
      const { task, run } = e;
      expect(task).toMatchObject({ state: 'done', report: '完成 ' + task.id });
      expect(run).toMatchObject({ harness: 'roast', sessionId: expect.any(String), usage: { input: 20, output: 10 } });
      expect(run?.costUsd).toBeCloseTo(0.00004, 10);
      expect(readFileSync(join(task.workspace!, 'base.txt'), 'utf8')).toBe('dirty\r\n');
      expect(readFileSync(join(task.workspace!, 'candidate.txt'), 'utf8')).toBe(task.id);
      return e;
    });
    expect(attempts[0]!.task.base).toBeTruthy();
    expect(attempts[1]!.task.base).toBe(attempts[0]!.task.base);
    expect(attempts[1]!.task.commit).not.toBe(attempts[0]!.task.commit);
    expect(attempts[1]!.run?.sessionId).not.toBe(attempts[0]!.run?.sessionId);
    expect(readFileSync(base, 'utf8')).toBe('dirty\r\n');
    expect(existsSync(join(ws.dir, 'candidate.txt'))).toBe(false);
  } finally {
    server.closeAllConnections();
    server.close();
    vi.unstubAllEnvs();
  }
}, 60_000);
