// Section 9 "Tool rules for Codex roles" and docs/decisions/0025: Codex has no per-tool allowlist, so a role's
// Claude Code deny rules become words in the prompt and a check after the run.

/** The part of a role's `tools.deny` a check can verify after a Codex run. */
export type RoleDenies = {
  /** Globs from `Edit(...)` / `Write(...)` denies; `**` when the tool itself is denied. */
  deniedPaths: string[];
  /** `Bash(cmd:*)` denies `cmd` with any arguments (`prefix`); `Bash(cmd)` only that exact command. */
  deniedCommands: Array<{ command: string; prefix: boolean }>;
};

export const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** The tool name a rule is about: `Edit` for `Edit(src/**)`, `Bash` for `Bash(gh repo view:*)`. */
export const ruleTool = (rule: string): string => rule.trim().replace(/\(.*$/s, '');

/**
 * Network tools need no rule: Codex runs without network (`network_access: false`, or a read-only sandbox). A bare
 * `Bash` deny is left out: Codex reads files through the shell, so it cannot work without one.
 */
export function roleDenies(deny: string[]): RoleDenies {
  const paths = new Set<string>();
  const commands: RoleDenies['deniedCommands'] = [];
  for (const rule of deny) {
    const m = /^(\w+)(?:\((.*)\))?$/.exec(rule.trim());
    if (!m) continue;
    const [, tool, arg] = m as unknown as [string, string, string | undefined];
    if (WRITE_TOOLS.has(tool)) paths.add(arg ? arg.replace(/^\.?\//, '') : '**');
    else if (tool === 'Bash' && arg?.trim()) {
      const prefix = arg.endsWith(':*');
      commands.push({ command: (prefix ? arg.slice(0, -2) : arg).trim(), prefix });
    }
  }
  return { deniedPaths: [...paths], deniedCommands: commands };
}

/** The prompt section that tells a Codex agent what its role may not do. Empty when nothing is denied. */
export function codexRulesSection(deny: string[]): string {
  const { deniedPaths, deniedCommands } = roleDenies(deny);
  if (!deniedPaths.length && !deniedCommands.length) return '';
  const lines = [
    '## Role rules',
    '',
    'This run cannot block these, so the factory checks them after the run and fails the task if one is broken.',
  ];
  if (deniedPaths.includes('**')) lines.push('- Do not change any file.');
  else if (deniedPaths.length) lines.push(`- Do not change files matching: ${deniedPaths.join(', ')}`);
  for (const c of deniedCommands)
    lines.push(`- Do not run \`${c.command}\`${c.prefix ? ' (with any arguments)' : ''}`);
  return lines.join('\n');
}

/** Every shell command a Codex run executed, from its `--json` transcript. */
export function codexCommands(transcript: string): string[] {
  const out: string[] = [];
  for (const line of transcript.split('\n')) {
    if (!line.trim()) continue;
    let e: { type?: string; item?: { type?: string; command?: unknown } };
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type !== 'item.completed' || e.item?.type !== 'command_execution') continue;
    const cmd = e.item.command;
    if (typeof cmd === 'string') out.push(cmd);
    else if (Array.isArray(cmd)) out.push(cmd.map(String).join(' '));
  }
  return out;
}
