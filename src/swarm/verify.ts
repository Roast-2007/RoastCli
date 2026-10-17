import type { SessionEvent } from '../session/events.js';
import { isReadOnlyRoleCommand, parseCommand, tokenizeCommand } from '../tools/permissions/bash-parse.js';

// Preserve quoted whitespace and environment prefixes: only insignificant whitespace changes identity.
const normalized = (s: string): string =>
  tokenizeCommand(s)
    .map((t) => t.raw)
    .join(' ');
export class VerifyGate {
  private readonly calls = new Map<string, { name: string; args: unknown }>();
  private readonly passed = new Set<string>();
  modified = false;
  constructor(
    private readonly mutates: (name: string, args: unknown) => boolean = (name) =>
      ['write', 'edit', 'multi_edit', 'rename_symbol', 'merge_worktree'].includes(name),
    private readonly commands: () => readonly string[] = () => [],
  ) {}
  observe(event: SessionEvent): void {
    if (event.type === 'tool/call') this.calls.set(event.callId, { name: event.name, args: event.args });
    if (event.type !== 'tool/result') return;
    const call = this.calls.get(event.callId);
    this.calls.delete(event.callId);
    if (!call || event.metadata?.['denied']) return;
    const args = call.args as { command?: string; run_in_background?: boolean } | undefined;
    const actual = event.metadata?.['command'];
    const command =
      call.name === 'bash'
        ? typeof actual === 'string'
          ? actual
          : typeof args?.command === 'string'
            ? args.command
            : undefined
        : undefined;
    const declared = new Set(this.commands().map(normalized));
    const checks =
      command &&
      (declared.has(normalized(command)) ||
        parseCommand(command).segments.every((s) => declared.has(normalized(s)) || isReadOnlyRoleCommand(s)));
    if (command ? !isReadOnlyRoleCommand(command) && !checks : this.mutates(call.name, call.args)) {
      this.passed.clear();
      this.modified = true;
    }
    if (!command || args?.run_in_background || event.isError || event.metadata?.['exitCode'] !== 0) return;
    this.passed.add(normalized(command));
    const parsed = parseCommand(command);
    // Accept top-level segments only when the whole invocation has exitCode 0.
    if (!parsed.hasSubshell) for (const segment of parsed.segments) this.passed.add(normalized(segment));
  }
  missing(commands: readonly string[]): string[] {
    return commands.filter((c) => !this.passed.has(normalized(c)));
  }
}
