// Section 9 "Tool rules for Codex roles" and docs/decisions/0025: Codex has no per-tool allowlist, so a role's
// Claude Code deny rules become words in the prompt and a check after the run.
import type { ResolvedRole } from './types';

export function supervisorWriteConfigured(
  role: Pick<ResolvedRole, 'id' | 'harness' | 'workspace' | 'permissions'>,
): boolean {
  return (
    role.id === 'supervisor' &&
    role.harness === 'claude_code' &&
    role.workspace !== 'readonly_checkout' &&
    ['default', 'acceptEdits'].includes(role.permissions.claude.permission_mode)
  );
}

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
 * Docs/decisions/0037: the Claude Code tools every role may use unless its owner removes them. Read-only tools need
 * no rule; they are listed so the console shows the whole set.
 */
export const COMMON_TOOLS = [
  'Read',
  'Grep',
  'Glob',
  'Edit',
  'Write',
  'NotebookEdit',
  'Bash',
  'WebFetch',
  'WebSearch',
  'Task',
  'Skill',
];

/**
 * Docs/decisions/0062: a worker whose owner turned every permission check off, for testing. Claude Code runs it
 * with `--permission-mode bypassPermissions` (what `--dangerously-skip-permissions` sets) and Codex with
 * `--sandbox danger-full-access`; the role's tool rules are kept but not applied. Control roles never are.
 */
export function isUnrestricted(
  role: {
    group: 'control' | 'worker';
    harness: 'claude_code' | 'codex';
    permissions: { claude: { permission_mode: string }; codex: { sandbox: string } };
  },
  /** The CLI the run uses, which can differ from the role's (a harness fallback). */
  harness: 'claude_code' | 'codex' = role.harness,
): boolean {
  if (role.group === 'control') return false;
  return harness === 'codex'
    ? role.permissions.codex.sandbox === 'danger-full-access'
    : role.permissions.claude.permission_mode === 'bypassPermissions';
}

/** A tool call the CLI refused, with the rule that would allow it (docs/decisions/0037). */
export type ToolRefusal = { tool: string; detail: string; rule: string };

export const refusalText = (r: Pick<ToolRefusal, 'tool' | 'detail'>): string =>
  `${r.tool}${r.detail ? `: ${r.detail}` : ''}`;

/** CLIs whose first word is a subcommand: `Bash(git status:*)`, not `Bash(git:*)`. */
const SUBCOMMAND_CLIS = new Set([
  'git',
  'gh',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'docker',
  'kubectl',
  'cargo',
  'go',
  'pip',
  'pip3',
  'uv',
  'poetry',
  'dotnet',
  'mvn',
  'gradle',
]);

/**
 * The rule a person would add to allow a refused call: `Bash(git push:*)` for `git push origin main`, `Bash(node:*)`
 * for `node -e "…"`, the bare tool name otherwise. Only the first command of a compound one is named.
 */
export function suggestRule(tool: string, input: Record<string, unknown>): string {
  if (tool !== 'Bash' || typeof input.command !== 'string') return tool;
  const words = (input.command.split(/&&|\|\||;|\||\n/)[0] ?? '')
    .trim()
    .split(/\s+/)
    .filter((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
  const [prog, sub] = words;
  if (!prog || !/^[A-Za-z0-9./_-]+$/.test(prog)) return 'Bash';
  const name = prog.replace(/^.*\//, '');
  return sub && SUBCOMMAND_CLIS.has(name) && /^[a-z][a-z0-9:_-]*$/i.test(sub)
    ? `Bash(${prog} ${sub}:*)`
    : `Bash(${prog}:*)`;
}

/** A rule that can sit in --allowedTools: a tool name, optionally with an argument, and no comma or newline. */
export const isToolRule = (rule: string): boolean => /^[A-Za-z_][\w-]*(\([^,\n]+\))?$/.test(rule.trim());

/**
 * Whether `general` matches everything `specific` does: `Bash` covers `Bash(git push:*)`, `Bash(git:*)` covers
 * `Bash(git push:*)` and `Bash(git push)`, and an equal rule covers itself.
 */
export function ruleCovers(general: string, specific: string): boolean {
  const g = /^(\w[\w-]*)(?:\((.*)\))?$/s.exec(general.trim());
  const s = /^(\w[\w-]*)(?:\((.*)\))?$/s.exec(specific.trim());
  if (!g || !s || g[1] !== s[1]) return false;
  if (g[2] === undefined) return true;
  if (s[2] === undefined) return false;
  if (g[2] === s[2]) return true;
  if (g[1] !== 'Bash' || !g[2].endsWith(':*')) return false;
  const prefix = g[2].slice(0, -2).trim();
  const cmd = s[2].replace(/:\*$/, '').trim();
  return cmd === prefix || cmd.startsWith(`${prefix} `);
}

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
