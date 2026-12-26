import { chmodSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { launchCommand } from '../../../src/link/drivers/command.js';
import { type HarnessInput, runHarness } from '../../../src/link/drivers/index.js';
import { tempWorkspace } from '../../fixtures/workspace.js';

// 真实 stdin / stdout 管道，用 Node 模拟各 CLI。fixture 和 cwd 故意带中文及空格。
function fixture(kind: HarnessInput['kind'], code: string) {
  const ws = tempWorkspace('roast link ');
  const script = ws.file(
    '模拟 agent.cjs',
    [
      "const fs = require('node:fs');",
      'const send = (frame) => console.log(JSON.stringify(frame));',
      "const lines = require('node:readline').createInterface({input: process.stdin, crlfDelay: Infinity});",
      "fs.writeFileSync('argv', JSON.stringify(process.argv.slice(2)));",
      "lines.on('line', line => fs.appendFileSync('requests', line + '\\n'));",
      code,
    ].join('\n'),
  );
  const progress: string[] = [];
  const ctl = new AbortController();
  const input: HarnessInput = {
    kind,
    command: process.execPath,
    args: [script],
    cwd: ws.dir,
    prompt: '目标 & echo $HOME\n第二行',
    write: false,
    signal: ctl.signal,
    onProgress: (text) => progress.push(text),
  };
  const read = (file: string) => readFileSync(path.join(ws.dir, file), 'utf8');
  const requests = () =>
    read('requests')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  const args = (): string[] => JSON.parse(read('argv'));
  return { input, ctl, progress, read, requests, args };
}

describe('Codex app-server', () => {
  it('keeps usage from interrupted turns after an interrupt acknowledgement, rejecting late text', async () => {
    const f = fixture(
      'codex',
      `
      lines.on('line',line=>{
        const {id,method}=JSON.parse(line);
        const notify=(method,params)=>send({method,params:{threadId:'t',turnId:'u',...params}});
        if(method==='initialize') send({id,result:{}});
        if(method==='thread/start') send({id,result:{thread:{id:'t'},approvalPolicy:'on-request',sandbox:{type:'readOnly'}}});
        if(method==='turn/start'){
          send({id,result:{turn:{id:'u'}}});
          notify('item/agentMessage/delta',{delta:'starting'});
        }
        if(method==='turn/interrupt'){
          send({id,result:{}});
          notify('item/agentMessage/delta',{delta:'late'});
          notify('thread/tokenUsage/updated',{tokenUsage:{total:{inputTokens:29,outputTokens:7}}});
          notify('turn/completed',{turn:{id:'u',status:'interrupted'}});
          lines.close();process.stdin.pause();
        }
      });
    `,
    );
    const onUsage = vi.fn(),
      onProgress = vi.fn(() => f.ctl.abort());
    await expect(runHarness({ ...f.input, onUsage, onProgress })).rejects.toMatchObject({ name: 'AbortError' });
    expect(onProgress).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledWith({ sessionId: 't', usage: { input: 29, output: 7 } });
  });
  it.each([false, true])('negotiates the sandbox, declines elevation and commits exactly one final answer (write=%s)', async (write) => {
    const f = fixture(
      'codex',
      `
      lines.on('line', line => {
        const {method,id,params} = JSON.parse(line);
        if (method === 'initialize') send({id, result:{userAgent:'codex'}});
        if (method === 'thread/start') send({id, result:{thread:{id:'t-1'},approvalPolicy:'on-request',
          sandbox:{type:params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite'}}});
        if (method === 'turn/start') {
          send({id,result:{turn:{id:'u-1'}}});
          const sendTurn = (method, p) => send({method,params:{threadId:'t-1',turnId:'u-1',...p}});
          sendTurn('item/agentMessage/delta', {delta:'部分'});
          sendTurn('item/reasoning/textDelta', {delta:'private'});
          sendTurn('item/completed',{item:{type:'agentMessage',text:'依据',phase:'partial_answer'}});
          sendTurn('item/completed',{item:{type:'agentMessage',text:'结论',phase:'final_answer'}});
          sendTurn('item/completed',{threadId:'stray',item:{type:'agentMessage',text:'wrong'}});
          sendTurn('item/completed',{item:{type:'agentMessage',text:'progress',phase:'commentary'}});
          sendTurn('thread/tokenUsage/updated',{tokenUsage:{total:{inputTokens:29,cachedInputTokens:5,outputTokens:7}}});
          send({id:91,method:'item/fileChange/requestApproval',params:{}});
          send({id:92,method:'item/permissions/requestApproval',params:{}});
          send({id:93,method:'item/commandExecution/requestApproval',params:{}});
          send({id:94,method:'unknown',params:{}});
        }
        if (id===94) send({method:'turn/completed',params:{threadId:'t-1',turn:{id:'u-1',status:'completed'}}});
      });
    `,
    );
    const result = await runHarness({ ...f.input, write });
    expect(result).toEqual({ text: '依据\n\n结论', sessionId: 't-1', usage: { input: 29, output: 7 } });
    expect(f.args()).toEqual(['app-server']);
    expect(f.progress).toEqual(['部分']);
    const [, ready, open, turn, edit, permissions, exec, unsupported] = f.requests();
    expect(ready).toEqual({ method: 'initialized', params: {} });
    expect(open.params).toMatchObject({ cwd: f.input.cwd, approvalPolicy: 'on-request', sandbox: write ? 'workspace-write' : 'read-only' });
    expect(turn.params).toMatchObject({
      threadId: 't-1',
      input: [{ type: 'text', text: f.input.prompt }],
      sandboxPolicy: { type: write ? 'workspaceWrite' : 'readOnly', networkAccess: false },
    });
    if (write) expect(turn.params.sandboxPolicy.writableRoots).toEqual([f.input.cwd]);
    expect(edit.result).toEqual({ decision: 'decline' });
    expect(permissions.result.permissions).toEqual({});
    expect(exec.result).toEqual({ decision: 'decline' });
    expect(unsupported.error.code).toBe(-32601);
  });

  it('does not send the prompt after a downgraded sandbox', async () => {
    const f = fixture(
      'codex',
      `
      lines.on('line', line => {
        const {id,method}=JSON.parse(line);
        if (method==='initialize') send({id,result:{}});
        if (method==='thread/start') send({id,result:{thread:{id:'t'},sandbox:{type:'dangerFullAccess'}}});
      });
    `,
    );
    await expect(runHarness(f.input)).rejects.toThrow('沙箱');
    expect(f.read('requests')).not.toContain('turn/start');
  });
});

describe('Claude Code', () => {
  it('keeps a reported bill but rejects the output after a model change in the same chunk',async()=>{
    const f=fixture('claude',`
      lines.on('close',()=>{
        const frames=[
          {type:'system',subtype:'init',model:'claude-haiku-5-5[1M]'},
          {type:'assistant',message:{model:'claude-other'}},
          {type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'late'}}},
          {type:'result',subtype:'success',is_error:false,result:'late',total_cost_usd:0.08,usage:{input_tokens:7,output_tokens:2}},
        ];
        process.stdout.write(frames.map(v=>JSON.stringify(v)).join('\\n')+'\\n');
      });
    `);
    const onUsage=vi.fn(),onProgress=vi.fn();
    await expect(runHarness({...f.input,model:'haiku',onUsage,onProgress})).rejects.toThrow(/指定模型/);
    expect(onUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({model:'claude-other',costUsd:0.08,usage:{input:7,output:2}}));
    expect(onProgress).not.toHaveBeenCalled();
  });
  it('retains final Claude billing delivered in the same read as an interrupted stream', async () => {
    const f = fixture(
      'claude',
      `
      lines.on('close',()=>{
        const frames=[
          {type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'start'}}},
          {type:'result',subtype:'success',is_error:false,result:'late',session_id:'s',total_cost_usd:0.07,usage:{input_tokens:11,output_tokens:2}},
          {type:'result',subtype:'success',is_error:false,result:'duplicate',session_id:'s',total_cost_usd:3}
        ];
        process.stdout.write(frames.map(frame=>JSON.stringify(frame)).join('\\n')+'\\n');
      });
    `,
    );
    const onUsage = vi.fn();
    await expect(runHarness({ ...f.input, onUsage, onProgress: () => f.ctl.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledWith({ sessionId: 's', costUsd: 0.07, usage: { input: 11, output: 2 } });
  });
  it.each([true, false])(
    'passes multiline prompts via stdin, limits tools, separates thought and delta, counts cache once (write=%s)',
    async (write) => {
      const f = fixture(
        'claude',
        `
      lines.on('close', () => {
        send({type:'stream_event',event:{type:'content_block_delta',delta:{type:'thinking_delta',text:'thought'}}});
        send({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'进度'}}});
        send({type:'assistant',message:{content:[{type:'text',text:'ignored'}]}});
        send({type:'result',subtype:'success',is_error:false,result:'结论',session_id:'abc',total_cost_usd:0.23,
          usage:{input_tokens:20,output_tokens:7,cache_read_input_tokens:10,cache_creation_input_tokens:2}});
      });
    `,
      );
      expect(await runHarness({ ...f.input, write })).toEqual({
        text: '结论',
        sessionId: 'abc',
        costUsd: 0.23,
        usage: { input: 32, output: 7 },
      });
      const args = f.args();
      expect(args).toContain('stream-json');
      expect(args).toContain('--strict-mcp-config');
      expect(args[args.indexOf('--tools') + 1]).toBe(write ? 'Read,Glob,Grep,Edit,Write' : 'Read,Glob,Grep');
      expect(args[args.indexOf('--permission-mode') + 1]).toBe(write ? 'acceptEdits' : 'dontAsk');
      expect(args).not.toContain(f.input.prompt);
      expect(f.read('requests').trim()).toBe(f.input.prompt);
      expect(f.progress).toEqual(['进度']);
    },
  );

  it('preserves only reported final charges when the run fails', async () => {
    const f = fixture(
      'claude',
      `
      lines.on('close',()=>{
        send({type:'assistant',usage:{input_tokens:1,output_tokens:1}});
        send({type:'result',subtype:'error_max_turns',is_error:true,result:'partial',session_id:'x',
          total_cost_usd:0.08,usage:{input_tokens:12,cache_read_input_tokens:5,output_tokens:8}});
      });
    `,
    );
    const onUsage = vi.fn();
    await expect(runHarness({ ...f.input, onUsage })).rejects.toThrow('未成功');
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledWith({ sessionId: 'x', costUsd: 0.08, usage: { input: 17, output: 8 } });
  });
});

function acpFixture(session: object, stopReason = 'end_turn') {
  return fixture(
    'acp',
    `
    lines.on('line', line=>{
      const {method,id,params}=JSON.parse(line);
      const reply = (result) => send({jsonrpc:'2.0',id,result});
      if(method==='initialize') reply({protocolVersion:1});
      if(method==='session/new') reply({sessionId:'s', ...${JSON.stringify(session)}});
      if(method==='session/set_mode') reply({});
      if(method==='session/set_config_option') reply({configOptions:[{id:'mode',currentValue:params.value}]});
      if(method==='session/prompt'){
        const update=(sessionId,sessionUpdate,text,more={})=>send({jsonrpc:'2.0',method:'session/update',params:{sessionId,update:{sessionUpdate,content:{type:'text',text},...more}}});
        update('s','agent_message_chunk','结');
        update('s','agent_thought_chunk','private');
        update('s','agent_message_chunk','child',{_meta:{'opencode/child-session':'other'}});
        update('other','agent_message_chunk','stray');
        update('s','agent_message_chunk','论');
        update('s','usage_update','',{used:3000,cost:{amount:0.09,currency:'USD'}});
        send({jsonrpc:'2.0',id:'perm',method:'session/request_permission',params:{sessionId:'s'}});
        send({jsonrpc:'2.0',id:'tool',method:'terminal/create',params:{sessionId:'s'}});
        reply({stopReason:${JSON.stringify(stopReason)},usage:{inputTokens:25,outputTokens:7}});
      }
    });
  `,
  );
}

describe('Agent Client Protocol', () => {
  it('keeps final usage without accepting permission requests or progress after cancellation', async () => {
    const f = acpFixture({ modes: { currentModeId: 'plan', availableModes: [{ id: 'plan' }] } }, 'cancelled');
    const onUsage = vi.fn(),
      onProgress = vi.fn(() => f.ctl.abort());
    await expect(runHarness({ ...f.input, onUsage, onProgress })).rejects.toMatchObject({ name: 'AbortError' });
    expect(onProgress).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledWith({ sessionId: 's', usage: { input: 25, output: 7 }, costUsd: undefined });
    expect(f.requests().map((r) => r.method)).toEqual(['initialize', 'session/new', 'session/prompt', 'session/cancel']);
  });
  it('selects OpenCode plan, rejects tool requests and ignores other sessions', async () => {
    const f = acpFixture({
      configOptions: [{ id: 'mode', category: 'mode', currentValue: 'build', options: [{ value: 'build' }, { value: 'plan' }] }],
    });
    expect(await runHarness(f.input)).toEqual({ text: '结论', sessionId: 's', usage: { input: 25, output: 7 }, costUsd: 0.09 });
    const [init, create, mode, prompt, permission, tool] = f.requests();
    expect(init.params.clientCapabilities).toEqual({});
    expect(create.params).toEqual({ cwd: f.input.cwd, mcpServers: [] });
    expect(mode).toMatchObject({ method: 'session/set_config_option', params: { sessionId: 's', configId: 'mode', value: 'plan' } });
    expect(prompt.params).toEqual({ sessionId: 's', prompt: [{ type: 'text', text: f.input.prompt }] });
    expect(permission.result).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(tool.error.code).toBe(-32601);
    expect(f.progress.join('')).toBe('结论');
  });
  it('supports legacy modes but fails closed when no read mode exists', async () => {
    const legacy = acpFixture({ modes: { currentModeId: 'code', availableModes: [{ id: 'read-only' }] } });
    await runHarness(legacy.input);
    expect(legacy.requests()[2]).toMatchObject({ method: 'session/set_mode', params: { modeId: 'read-only' } });
    const unsafe = acpFixture({});
    await expect(runHarness(unsafe.input)).rejects.toThrow('只读');
    expect(unsafe.read('requests')).not.toContain('session/prompt');
  });
  it('fails without end_turn and passes explicit write to the existing agent mode', async () => {
    const f = acpFixture({}, 'max_tokens');
    const onUsage = vi.fn();
    await expect(runHarness({ ...f.input, write: true, onUsage })).rejects.toThrow('未正常结束');
    expect(onUsage).toHaveBeenCalledWith({ sessionId: 's', costUsd: undefined, usage: { input: 25, output: 7 } });
    expect(f.requests()[2].method).toBe('session/prompt');
  });
  it('does not treat write authorization as permission to use an unrestricted default mode', async () => {
    const f = acpFixture({ configOptions: [{ id: 'mode', category: 'mode', currentValue: 'bypassPermissions' }] });
    await expect(runHarness({ ...f.input, write: true })).rejects.toThrow('批准');
    expect(f.read('requests')).not.toContain('session/prompt');
  });
  it('notifies the ACP server on cancellation and rejects late success', async () => {
    const f = fixture(
      'acp',
      `
      lines.on('line',line=>{
        const {id,method}=JSON.parse(line);
        const reply=(result)=>send({jsonrpc:'2.0',id,result});
        if(method==='initialize') reply({protocolVersion:1});
        if(method==='session/new') reply({sessionId:'s'});
        if(method==='session/prompt') send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'partial'}}}});
        if(method==='session/cancel') process.exit(0);
      });
    `,
    );
    await expect(runHarness({ ...f.input, write: true, onProgress: () => f.ctl.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.requests().at(-1)).toEqual({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's' } });
  });
});

describe('trusted custom JSONL and process boundaries', () => {
  it('accepts split UTF-8 and a final line without newline while filtering terminal escapes and environment', async () => {
    const f = fixture(
      'custom',
      `
      lines.on('close',()=>{
        if (process.env.ROAST_HOME || process.env.OPENAI_API_KEY) process.exit(42);
        send({type:'progress',text:'\\u001b[2K已读'});
        for (const byte of Buffer.from(JSON.stringify({type:'result',text:'回答',sessionId:'x',costUsd:-1,usage:{input:10}}))) process.stdout.write(Buffer.from([byte]));
      });
    `,
    );
    vi.stubEnv('OPENAI_API_KEY', 'do-not-copy');
    try {
      const result = await runHarness(f.input);
      expect(result).toEqual({ text: '回答', sessionId: 'x' });
      expect(f.progress).toEqual(['已读']);
      expect(f.requests()).toEqual([{ type: 'task', prompt: f.input.prompt, cwd: f.input.cwd, write: false }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.each([
    ["console.log('broken')", 'JSONL'],
    ["send({type:'error',message:'private'})", '报告任务失败'],
    ["send({type:'progress',text:'unfinished'})", '未返回完成'],
    ["send({type:'result',text:'done'});process.exitCode=1", '异常退出'],
    ["send({type:'result',text:'done'});send({type:'result',text:'other'})", '继续输出'],
  ])('rejects invalid completion %s', async (code, reason) => {
    const f = fixture('custom', "lines.on('close',()=>{" + code + '});');
    await expect(runHarness(f.input)).rejects.toThrow(reason);
  });
  it('respects cancellation before spawning and timeouts while hanging', async () => {
    const f = fixture('custom', 'setInterval(()=>{},60000)');
    f.ctl.abort();
    await expect(runHarness(f.input)).rejects.toMatchObject({ name: 'AbortError' });
    expect(existsSync(path.join(f.input.cwd, 'argv'))).toBe(false);
    await expect(runHarness({ ...f.input, signal: AbortSignal.timeout(120) })).rejects.toMatchObject({ name: 'TimeoutError' });
  });
  it('refuses permission overrides and relative commands', () => {
    const f = fixture('custom', '');
    expect(() => launchCommand({ ...f.input, command: './wrong' })).toThrow('绝对路径');
    expect(() => launchCommand({ ...f.input, kind: 'claude', args: ['--dangerously-skip-permissions'] })).toThrow('权限');
    expect(() => launchCommand({ ...f.input, kind: 'codex', args: ['--config'] })).toThrow('额外选项');
  });
  it('never auto-selects a repository binary even at the start of PATH', () => {
    const inside = tempWorkspace('bad bin ');
    const outside = tempWorkspace('trusted bin ');
    const name = process.platform === 'win32' ? 'codex.exe' : 'codex';
    chmodSync(inside.file(name, ''), 0o755);
    const trusted = outside.file(name, '');
    chmodSync(trusted, 0o755);
    const input = { ...fixture('codex', '').input, command: undefined, args: undefined, cwd: inside.dir };
    vi.stubEnv('PATH', [inside.dir, outside.dir].join(path.delimiter));
    try {
      expect(launchCommand(input)).toEqual({ file: trusted, args: ['app-server'] });
      vi.stubEnv('PATH', inside.dir);
      expect(() => launchCommand(input)).toThrow('找不到');
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.runIf(process.platform === 'win32')('resolves Windows npm shims directly without cmd.exe', () => {
    const ws = tempWorkspace('global npm ');
    ws.file('opencode.cmd', 'unused');
    ws.file('codex.cmd', 'unused');
    const js = ws.file('node_modules/@openai/codex/bin/codex.js', '');
    const exe = ws.file('node_modules/@opencode/cli/bin/opencode.exe', '');
    const input = { ...fixture('codex', '').input, command: undefined, args: undefined };
    vi.stubEnv('PATH', ws.dir);
    try {
      expect(launchCommand(input)).toEqual({ file: process.execPath, args: [js, 'app-server'] });
      expect(launchCommand({ ...input, kind: 'acp' })).toEqual({ file: exe, args: ['acp'] });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
