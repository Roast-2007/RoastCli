import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import { roastHome, trustProject } from '../../src/core/config.js';
import { tempWorkspace } from '../fixtures/workspace.js';

const entry = fileURLToPath(new URL('../../src/entrypoints/cli.ts', import.meta.url));
const loader = new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url).href;
const clients = new Set<Client>();

afterEach(async () => {
  await Promise.allSettled([...clients].map((client) => client.close()));
  clients.clear();
});

/** 每个 MCP 客户端启动独立的 CLI，只有项目与测试专用的 ROAST_HOME 相同。 */
async function connect(cwd: string, name: string, room = 'shared', readOnly = false) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      '--import',
      loader,
      entry,
      'link',
      '--room',
      room,
      'serve',
      '--name',
      name,
      '--harness',
      name + '-cli',
      '--capability',
      'review',
      ...(readOnly ? ['--read-only'] : []),
    ],
    cwd,
    env: { ROAST_HOME: roastHome(), ROASTCLI_CONFIG: '', ROAST_DIAGNOSTICS: '0' },
    stderr: 'pipe',
  });
  let errors = '';
  transport.stderr?.on('data', (data) => {
    errors += data.toString();
  });
  const client = new Client({ name: 'mock-' + name, version: '1.0.0' });
  clients.add(client);
  try {
    await client.connect(transport);
  } catch (error) {
    throw new Error(errors || 'MCP 初始化失败', { cause: error });
  }
  const call = async (action: string, args: Record<string, unknown> = {}) => {
    const out = CallToolResultSchema.parse(await client.callTool({ name: 'hive_' + action, arguments: args }));
    const item = out.content[0];
    if (item?.type !== 'text') throw new Error('缺少 MCP 文本结果');
    if (out.isError) throw new Error(item.text);
    return JSON.parse(item.text);
  };
  return {
    name,
    call,
    client,
    tools: async () => (await client.listTools()).tools,
    close: async () => {
      await client.close();
      clients.delete(client);
    },
  };
}

describe('roast link serve over independent MCP transports', () => {
  it('delivers incremental mail, grants one competing claim, hands off with context, reports and leaves on EOF', async () => {
    const { dir } = tempWorkspace('roast link 项目 ');
    trustProject(dir);
    const [alice, bob] = await Promise.all([connect(dir, 'alice'), connect(dir, 'bob')]);
    expect((await alice.call('peers')).peers).toEqual(
      expect.arrayContaining([
        { name: 'alice', harness: 'alice-cli', capabilities: ['review'] },
        { name: 'bob', harness: 'bob-cli', capabilities: ['review'] },
      ]),
    );
    const after = (await bob.call('inbox')).cursor;
    const pending = bob.call('inbox', { after, wait: 5 });
    const sent = await alice.call('send', { to: 'bob', text: '请看这个边界\n字符 🐝' });
    const inbox = await pending;
    expect(inbox.events).toEqual([sent]);
    expect(inbox.cursor).toBe(sent.seq);
    expect((await bob.call('inbox', { after: inbox.cursor })).events).toEqual([]);
    await expect(bob.call('send', { from: 'user', to: 'alice', text: '冒用身份' })).rejects.toThrow();
    await bob.call('send', { to: 'alice', text: '收到', replyTo: sent.seq });
    expect((await alice.call('inbox')).events).toMatchObject([{ from: 'bob', replyTo: sent.seq }]);
    const task = await alice.call('delegate', { to: '*', goal: '补回归测试', acceptance: '断言可复现' });
    const { id } = task.task;
    const results = await Promise.allSettled([alice.call('claim', { id }), bob.call('claim', { id })]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const [owner, next] = results[0]?.status === 'fulfilled' ? [alice, bob] : [bob, alice];
    expect(await next.call('tasks', { id })).toMatchObject({ owner: owner.name, state: 'running', attempt: 1 });
    const packet = { report: '已复现', decisions: '固定时钟', failedAttempts: '真实网络不稳定', checks: '失败 1 次', todo: '修复原因' };
    await owner.call('handoff', { id, to: next.name, ...packet });
    await expect(owner.call('report', { id, status: 'done', report: '过期结果' })).rejects.toThrow();
    expect((await next.call('claim', { id })).task).toMatchObject({ ...packet, attempt: 2, owner: next.name });
    await next.call('report', { id, status: 'done', report: '已修复', checks: '用例通过' });
    expect(await alice.call('tasks', { id })).toMatchObject({ state: 'done', owner: next.name, report: '已修复', checks: '用例通过' });
    expect((await bob.call('replay', { task: id })).events.map((e: { action: string }) => e.action)).toEqual([
      'delegate',
      'claim',
      'handoff',
      'claim',
      'report',
    ]);
    await bob.close();
    expect((await alice.call('peers')).peers.map((p: { name: string }) => p.name)).toEqual(['alice']);
    expect((await alice.call('replay')).events.at(-1)).toMatchObject({ type: 'left', from: 'bob' });
  }, 45_000);

  it('isolates rooms, denies direct invocation of hidden tools and checks trust on every request', async () => {
    const ws = tempWorkspace('roast-stdio-');
    trustProject(ws.dir);
    const [writer, viewer, other] = await Promise.all([
      connect(ws.dir, 'alice'),
      connect(ws.dir, 'viewer', 'shared', true),
      connect(ws.dir, 'alice', 'separate'),
    ]);
    const tools = await viewer.tools();
    const resources = await viewer.client.listResources();
    expect((await viewer.client.listResourceTemplates()).resourceTemplates).toEqual([]);
    const guide = await viewer.client.readResource({ uri: resources.resources[0]!.uri });
    expect(guide.contents[0]).toMatchObject({ text: expect.stringContaining('hive_peers') });
    expect(JSON.stringify(guide)).not.toContain('hive_send');
    await expect(viewer.client.readResource({uri:'file:///unrelated'})).rejects.toThrow();
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.every((tool) => tool.annotations?.readOnlyHint)).toBe(true);
    expect(tools.map((tool) => tool.name)).not.toContain('hive_send');
    await expect(viewer.call('send', { to: 'alice', text: 'hidden' })).rejects.toThrow();
    await expect(writer.call('run', { command: 'invalid' })).rejects.toThrow();
    await writer.call('publish', { key: 'api', value: 'v2', version: 0 });
    await writer.call('send', { to: '*', text: '房间内部消息' });
    expect(await viewer.call('board', { key: 'api' })).toMatchObject({ from: 'alice', value: 'v2', version: 1 });
    expect(await other.call('board')).toEqual([]);
    expect((await other.call('inbox')).events).toEqual([]);
    ws.file('.roast/config.json', JSON.stringify({ permissions: { allow: ['hive_send'] } }));
    await expect(writer.call('send', { to: 'viewer', text: '已失去信任' })).rejects.toThrow(/信任/);
    await expect(viewer.call('peers')).rejects.toThrow(/信任/);
  }, 45_000);
});
