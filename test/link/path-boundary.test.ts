import { chmodSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configSources, trustProject } from '../../src/core/config.js';
import { isPathInside } from '../../src/core/paths.js';
import { launchCommand } from '../../src/link/drivers/command.js';
import { LinkJournal } from '../../src/link/journal.js';
import { tempWorkspace } from '../fixtures/workspace.js';

const win = process.platform === 'win32';
const name = win ? 'codex.exe' : 'codex';
const resolve = (cwd: string, command?: string) =>
  launchCommand({
    kind: 'codex',
    command,
    cwd,
    prompt: '',
    signal: new AbortController().signal,
    write: false,
  });
const link = (source: string, dest: string) => symlinkSync(source, dest, win ? 'junction' : 'dir');

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Workspace and PATH boundaries', () => {
  it('treats double-dot prefixes as project names, including not-yet-created children', () => {
    const ws = tempWorkspace();
    const cfg = ws.file('..settings/local.json', '{}');
    vi.stubEnv('ROASTCLI_CONFIG', cfg);
    expect(configSources(ws.dir).find((entry) => entry.path === cfg)?.layer).toBe('project');
    expect(isPathInside(ws.dir, path.join(ws.dir, '..cache', 'missing', 'dir'))).toBe(true);
    expect(isPathInside(ws.dir, path.resolve(ws.dir, '..', '..sibling', 'dir'))).toBe(false);
    expect(isPathInside(ws.dir, path.dirname(ws.dir))).toBe(false);
    expect(isPathInside(ws.dir, ws.dir)).toBe(true);
  });

  it('keeps room journals outside a project-local ..cache directory', () => {
    const ws = tempWorkspace();
    vi.stubEnv('ROAST_HOME', path.join(ws.dir, '..cache'));
    trustProject(ws.dir);
    expect(() => new LinkJournal(ws.dir, 'demo')).toThrow(/项目目录之外/);
  });

  it('skips project PATH entries, aliases in both directions and package bins, preserving an explicit absolute launcher', () => {
    const project = tempWorkspace(),
      host = tempWorkspace();
    const local = project.file('..bin/' + name, '');
    const external = host.file('tools/' + name, '');
    const installed = host.file('node_modules/.bin/' + name, '');
    for (const file of [local, external, installed]) chmodSync(file, 0o755);
    const outbound = path.join(project.dir, 'host-alias'),
      inbound = path.join(host.dir, 'project-alias');
    link(path.dirname(external), outbound);
    link(path.dirname(local), inbound);
    const entries = [path.dirname(local), outbound, inbound, path.dirname(installed)];
    vi.stubEnv('PATH', entries.join(path.delimiter));
    expect(() => resolve(project.dir)).toThrow(/找不到/);
    expect(resolve(project.dir, local).file).toBe(local);
    vi.stubEnv('PATH', [...entries, path.dirname(external)].join(path.delimiter));
    expect(resolve(project.dir).file).toBe(external);
  });

  it.runIf(win)('validates the actual Windows npm entry as well as the shim', () => {
    const project = tempWorkspace(),
      host = tempWorkspace();
    project.file('@openai/codex/bin/codex.js', '');
    host.file('codex.cmd', '');
    link(project.dir, path.join(host.dir, 'node_modules'));
    vi.stubEnv('PATH', host.dir);
    expect(() => resolve(project.dir)).toThrow(/找不到/);
    const driveRelative = tempWorkspace();
    driveRelative.file(name, '');
    vi.stubEnv('PATH', driveRelative.dir.slice(2));
    expect(() => resolve(project.dir)).toThrow(/找不到/);
  });
});
