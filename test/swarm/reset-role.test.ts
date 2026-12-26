import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { createSession } from '../../src/agent/session.js';
import { loadConfig } from '../../src/core/config.js';
import { ProviderRegistry } from '../../src/providers/adapter.js';
import { textScript, toolCallScript } from '../fixtures/chunks.js';
import { ScriptedProvider, type Script } from '../fixtures/scripted-provider.js';
import { tempWorkspace } from '../fixtures/workspace.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

async function open(queenScripts: Script[]) {
  const home = tempWorkspace();
  const ws = tempWorkspace();
  vi.stubEnv('ROAST_HOME', home.dir);
  vi.stubEnv('ROASTCLI_CONFIG', '');
  const project = JSON.stringify({ swarm: { models: { scout: 'q:legacy' }, efforts: { scout: 'high' } } });
  const projectFile = ws.file('.roast/config.json', project);
  home.file(
    'config.json',
    JSON.stringify({
      default: 'p:main',
      providers: {
        p: { driver: 'openai-compat', auth: 'none', models: { main: {} } },
        q: { driver: 'openai-compat', auth: 'none', models: { legacy: {}, small: {} } },
      },
      swarm: { worktrees: false },
    }),
  );
  const providers = new ProviderRegistry();
  const p = new ScriptedProvider(queenScripts),
    q = new ScriptedProvider([textScript('investigation complete')]);
  providers.register('p', p);
  providers.register('q', q);
  const session = await createSession({ cwd: ws.dir, config: loadConfig(ws.dir)!, providers });
  session.switchModel('p:main', 'medium');
  const ask = async (text: string) => {
    const index = p.requests.length;
    for await (const _ of session.loop.run(text)) {
    }
    return p.requests[index]!;
  };
  return { session, ask, ws, projectFile, project, p, q };
}

it('refreshes Queen routing and the system prefix on lock and reset, overriding the project route after reload', async () => {
  const { session, ask, ws, projectFile, project, p, q } = await open([
    textScript('before'),
    textScript('locked'),
    textScript('inherited scout'),
    toolCallScript('route', 'configure_swarm', { models: { scout: 'q:small' } }),
    textScript('configured'),
  ]);
  try {
    const before = await ask('check the existing role');
    expect(before.system).toContain('User role routes: scout=q:legacy');
    session.setSwarmModel('scout', 'inherit');
    expect(loadConfig(ws.dir)!.swarm.models?.scout).toBe('inherit');
    const locked = await ask('check inherited routing');
    expect(locked.system?.match(/^User role routes: .*$/gm)).toEqual(['User role routes: scout=inherit']);
    expect(locked.cacheKey).not.toBe(before.cacheKey);
    expect(locked.cacheBoundary).toBeUndefined();
    expect(() => session.swarm.configureModels('main', { scout: 'q:small' })).toThrow('用户指定');
    expect(session.swarm.spawn('main', { role: 'scout', task: 'override', model: 'q:small' })).toMatchObject({ ok: false });
    expect(session.swarm.spawn('main', { role: 'scout', task: 'inherit' }).ok).toBe(true);
    await session.swarm.whenIdle();
    expect(p.requests.at(-1)).toMatchObject({ model: 'main', reasoningEffort: 'medium' });
    expect(q.requests).toHaveLength(0);

    session.clearSwarmModel('scout');
    for (const config of [session.config, loadConfig(ws.dir)!]) {
      expect(config.swarm.models?.scout).toBeUndefined();
      expect(config.swarm.efforts?.scout).toBeUndefined();
    }
    expect(readFileSync(projectFile, 'utf8')).toBe(project);
    const automatic = await ask('choose a scout for this task');
    expect(automatic.system?.match(/^User role routes: .*$/gm)).toEqual(['User role routes: none; Queen chooses']);
    expect(automatic.cacheKey).not.toBe(locked.cacheKey);
    expect(automatic.cacheBoundary).toBeUndefined();
    expect(session.swarm.spawn('main', { role: 'scout', task: 'use Queen selection' }).ok).toBe(true);
    await session.swarm.whenIdle();
    expect(q.requests).toHaveLength(1);
    expect(q.requests[0]!.model).toBe('small');
    expect(q.requests[0]!.reasoningEffort).toBeUndefined();
    expect(loadConfig(ws.dir)!.swarm.models?.scout).toBeUndefined();
    expect(() => session.clearSwarmModel('queen')).toThrow('Queen');
  } finally {
    await session.shutdown();
  }
});

it('keeps a fixed role effort when a spawn requests different reasoning', async () => {
  const { session, p, q } = await open([]);
  try {
    session.setSwarmModel('scout', 'q:small', 'low');
    expect(session.swarm.spawn('main', { role: 'scout', task: 'investigate', reasoningEffort: 'high' }).ok).toBe(true);
    await session.swarm.whenIdle();
    expect(q.requests[0]).toMatchObject({ model: 'small', reasoningEffort: 'low' });
    expect(p.requests).toHaveLength(0);
  } finally {
    await session.shutdown();
  }
});

it('prevents a per-spawn effort override from bypassing explicit inheritance', async () => {
  const { session, p } = await open([textScript('inherited scout')]);
  try {
    session.setSwarmModel('scout', 'inherit');
    const attempt = session.swarm.spawn('main', { role: 'scout', task: 'override effort', reasoningEffort: 'high' });
    await session.swarm.whenIdle();
    if (attempt.ok) expect(p.requests[0]).toMatchObject({ model: 'main', reasoningEffort: 'medium' });
    else expect(attempt.reason).toContain('用户指定');
  } finally {
    await session.shutdown();
  }
});
