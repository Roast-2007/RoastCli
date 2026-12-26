/** Offline end-to-end demo. Run node scripts/smoke-link.mjs after pnpm build. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const temp = mkdtempSync(path.join(tmpdir(), 'roast-link-demo-'));
const cwd = path.join(temp, 'demo');
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
  ROAST_HOME: path.join(temp, 'home'),
  ROASTCLI_CONFIG: '',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};
const exec = (file, args) => execFileSync(file, args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 60000 }).trim();
const roast = (...args) => exec(process.execPath, [cli, ...args]);
const link = (...args) => JSON.parse(roast('link', '--json', ...args));
const git = (...args) =>
  exec('git', [
    '-c',
    'user.name=Demo',
    '-c',
    'user.email=demo@example.org',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.autocrlf=false',
    '-c',
    'core.hooksPath=/dev/null',
    ...args,
  ]);
const clients = [];
async function connect(name) {
  const server = link('config', name, '--format', 'claude').mcpServers['roast-link'];
  const toml = roast('link', 'config', name, '--format', 'codex');
  assert.deepEqual(toml.split(/\r?\n/), [
    '[mcp_servers.roast-link]',
    'command = ' + JSON.stringify(server.command),
    'args = ' + JSON.stringify(server.args),
  ]);
  const opencode = link('config', name, '--format', 'opencode', '--read-only', '--snapshots');
  assert.deepEqual(opencode.mcp.servers['roast-link'].command, [server.command, ...server.args, '--read-only', '--snapshots']);
  const client = new Client({ name, version: '1.0.0' });
  clients.push(client);
  await client.connect(
    new StdioClientTransport({ ...server, cwd, env: { ROAST_HOME: env.ROAST_HOME, ROASTCLI_CONFIG: '' }, stderr: 'inherit' }),
  );
  return async (action, args = {}) => {
    const out = await client.callTool({ name: 'hive_' + action, arguments: args });
    assert.equal(out.isError, false, out.content[0].text);
    return JSON.parse(out.content[0].text);
  };
}
try {
  mkdirSync(path.join(cwd, 'test'), { recursive: true });
  const file = path.join(cwd, 'value.cjs');
  writeFileSync(file, 'module.exports = 0;\n');
  writeFileSync(path.join(cwd, 'test/check.cjs'), "require('node:assert')(require('../value.cjs') >= 0);\n");
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'baseline');
  const head = git('rev-parse', 'HEAD'),
    index = git('write-tree');
  roast('trust');
  const [queen, author] = await Promise.all([connect('queen'), connect('author')]);
  assert.equal((await queen('peers')).peers.length, 2);
  await queen('delegate', { to: 'author', goal: 'Make value strictly positive.' });
  await author('claim', { id: 't1' });
  await author('publish', { key: 'contract', value: 'integer > 0', version: 0 });
  await author('handoff', { id: 't1', to: 'first', report: 'check positive values', failedAttempts: 'zero is invalid' });
  assert.equal((await queen('board', { key: 'contract' })).value, 'integer > 0');
  await queen('remember', { key: 'contract', files: ['value.cjs'], text: 'must be positive' });
  console.log('MCP · queen → author → first');
  const script = path.join(temp, 'offline.cjs');
  writeFileSync(
    script,
    `
    const fs=require('node:fs');
    const job=JSON.parse(fs.readFileSync(0,'utf8'));
    if(!job.write||!job.prompt.includes('zero is invalid'))process.exit(1);
    fs.writeFileSync('value.cjs','module.exports = '+process.argv[2]+';\\n');
    fs.writeFileSync('test/check.cjs',"require('node:assert')(require('../value.cjs') > 0);\\n");
    console.log(JSON.stringify({type:'result',text:'candidate '+process.argv[2],costUsd:0}));
  `,
  );
  const run = (id, peer, value) =>
    link(
      'run',
      'custom',
      '--task',
      id,
      '--as',
      peer,
      '--command',
      process.execPath,
      '--arg',
      script,
      '--arg',
      value,
      '--write',
      '--approve',
    );
  const first = run('t1', 'first', '0');
  const start = link('replay', '--task', 't1').events.find((e) => e.action === 'start');
  assert.ok(start.seq < first.seq);
  link('fork', 't1', 'second', '--at', String(start.seq));
  run('t2', 'second', '1');
  assert.equal(link('status').costUsd, 0);
  const arena = link('compare', 't1', 't2', '--check', 'node test/check.cjs');
  assert.equal(arena.cells.length, 0);
  for (const task of ['t1', 't2']) {
    const replay = await queen('replay', { task });
    assert.equal(replay.events.at(-1).arenaId, arena.id);
  }
  const evidence = JSON.parse(roast('arena', 'replay', arena.id, '--approve-tests', '--json'));
  assert.equal(evidence.cells.length, 9);
  assert.equal(evidence.recommendation, 't2');
  const verified = (await author('replay', { task: 't2' })).events.at(-1);
  assert.equal(verified.recommendation, 't2');
  assert.equal(verified.entries.find((e) => e.id === 't2').passed, 3);
  assert.equal(evidence.cells.find((c) => c.implementation === 't1' && c.suite === 't2').results[0].status, 'failed');
  assert.ok(evidence.cells.filter((c) => c.implementation === 't2').every((c) => c.results[0].status === 'passed'));
  const matrix = roast('arena', 'show', arena.id);
  assert.match(matrix, /AssertionError/);
  console.log(matrix);
  const preview = link('apply', 't2');
  assert.match(preview.diff, /module.exports = 1/);
  assert.equal(readFileSync(file, 'utf8'), 'module.exports = 0;\n');
  link('apply', 't2', '--confirm', preview.commit);
  assert.equal(readFileSync(file, 'utf8'), 'module.exports = 1;\n');
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('write-tree'), index);
  assert.equal((await queen('recall'))[0].stale, true);
  console.log('已在临时仓库应用 t2，原始 HEAD 和暂存区未变，关联记忆已标记过期。');
} finally {
  await Promise.allSettled(clients.map((c) => c.close()));
  rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
}
