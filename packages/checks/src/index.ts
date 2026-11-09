import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathGlobs } from '@factory/contracts';
import { changedFiles, diffStat } from '@factory/workspace';
import { execa } from 'execa';
import picomatch from 'picomatch';

export type CheckName =
  | 'build'
  | 'test'
  | 'lint'
  | 'typecheck'
  | 'diff_size'
  | 'forbidden_paths'
  | 'role_rules'
  | `custom:${string}`;
export type CheckOutcome = {
  name: CheckName;
  ok: boolean;
  summary: string;
  detail: Record<string, unknown> | null;
  logPath: string | null;
  required: boolean;
};

export type ChecksConfig = {
  build?: string | null;
  test?: string | null;
  lint?: string | null;
  typecheck?: string | null;
  /** -1: no limit (docs/decisions/0065). */
  max_diff_lines: number;
  custom: Array<{ id: string; command: string; required: boolean }>;
};

export type ChecksInput = {
  cwd: string;
  /** Ref the task branched from (integration head at task start). */
  baseRef: string;
  config: ChecksConfig;
  allowedPaths: string[];
  forbiddenPaths: string[];
  /** Codex runs only (decision 0025): the role's denies and the commands the run executed. */
  roleRules?: { denies: RoleDenies; commands: string[] };
  logDir: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

/** The deny rules a role sets, as `roleDenies` in @factory/harness parses them. */
export type RoleDenies = {
  deniedPaths: string[];
  deniedCommands: Array<{ command: string; prefix: boolean }>;
};

const TAIL_LINES = 60;

export function tail(text: string, lines = TAIL_LINES): string {
  return text.split('\n').slice(-lines).join('\n');
}

/** Where and how one command check runs. */
export type CommandRunOptions = Pick<ChecksInput, 'cwd' | 'logDir' | 'timeoutMs' | 'signal'>;

/** Runs one configured command check (docs/decisions/0029: bisect probes one check at many commits). */
export function runCommandCheck(check: CommandCheck, opts: CommandRunOptions): Promise<CheckOutcome> {
  return runCommand(check.name, check.command, opts, check.required);
}

async function runCommand(
  name: CheckName,
  command: string,
  input: CommandRunOptions,
  required: boolean,
): Promise<CheckOutcome> {
  const r = await execa(command, {
    cwd: input.cwd,
    shell: true,
    reject: false,
    all: true,
    timeout: input.timeoutMs ?? 15 * 60_000,
    cancelSignal: input.signal,
    env: { CI: '1', FORCE_COLOR: '0' },
  });
  const log = String(r.all ?? '');
  mkdirSync(input.logDir, { recursive: true });
  const logPath = join(input.logDir, `${name.replace(':', '-')}.log`);
  writeFileSync(logPath, `$ ${command}\n${log}\n[exit ${r.exitCode}]\n`);
  const ok = r.exitCode === 0;
  const summary = ok
    ? `${command} passed`
    : r.timedOut
      ? `${command} timed out`
      : `${command} failed (exit ${r.exitCode})`;
  return { name, ok, summary, detail: { exit_code: r.exitCode ?? null, tail: tail(log) }, logPath, required };
}

/**
 * Files outside every allowed glob, or inside any forbidden glob, fail the task (section 14).
 * An empty allowed list means "no restriction" (read-only roles never change files).
 */
export function pathViolations(changed: string[], allowed: string[], forbidden: string[]): string[] {
  const isAllowed = allowed.length ? picomatch(pathGlobs(allowed), { dot: true }) : () => true;
  const isForbidden = forbidden.length ? picomatch(pathGlobs(forbidden), { dot: true }) : () => false;
  return changed.filter((f) => !isAllowed(f) || isForbidden(f));
}

/** The simple commands in one shell line, without a `bash -lc '…'` wrapper or leading `VAR=value` words. */
export function shellParts(line: string): string[] {
  let cmd = line.trim();
  const wrapped = /^(?:\S*\/)?(?:bash|sh|zsh)\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(cmd);
  if (wrapped) cmd = wrapped[2]!;
  return cmd
    .split(/&&|\|\||;|\||\n/)
    .map((part) => {
      const words = part.trim().split(/\s+/).filter(Boolean);
      while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) words.shift();
      return words.join(' ');
    })
    .filter(Boolean);
}

/** Changed files the role may not change, and executed commands it may not run. */
export function roleRuleViolations(
  denies: RoleDenies,
  changed: string[],
  commands: string[],
): { files: string[]; commands: string[] } {
  const isDenied = denies.deniedPaths.length
    ? picomatch(pathGlobs(denies.deniedPaths), { dot: true })
    : () => false;
  const ran = commands.filter((line) =>
    shellParts(line).some((part) =>
      denies.deniedCommands.some((d) => part === d.command || (d.prefix && part.startsWith(`${d.command} `))),
    ),
  );
  return { files: changed.filter((f) => isDenied(f)), commands: ran };
}

/** Deterministic checks for one task cycle, in the worktree, against the task's base. */
export async function runChecks(input: ChecksInput): Promise<CheckOutcome[]> {
  const out: CheckOutcome[] = [];
  const changed = await changedFiles(input.cwd, input.baseRef);
  const stat = await diffStat(input.cwd, input.baseRef);

  const violations = pathViolations(changed, input.allowedPaths, input.forbiddenPaths);
  out.push({
    name: 'forbidden_paths',
    ok: violations.length === 0,
    summary: violations.length
      ? `${violations.length} file(s) outside allowed paths: ${violations.slice(0, 5).join(', ')}`
      : `${changed.length} changed file(s) within allowed paths`,
    detail: { changed, violations },
    logPath: null,
    required: true,
  });
  const rules = input.roleRules;
  if (rules && (rules.denies.deniedPaths.length || rules.denies.deniedCommands.length)) {
    const v = roleRuleViolations(rules.denies, changed, rules.commands);
    const broken = [
      ...(v.files.length ? [`changed ${v.files.slice(0, 5).join(', ')}`] : []),
      ...(v.commands.length ? [`ran ${v.commands.slice(0, 5).join('; ')}`] : []),
    ];
    out.push({
      name: 'role_rules',
      ok: broken.length === 0,
      summary: broken.length
        ? `The role does not allow this: ${broken.join('; ')}`
        : `No denied file changed and no denied command run (${rules.commands.length} command(s))`,
      detail: { ...v, denies: rules.denies },
      logPath: null,
      required: true,
    });
  }
  const lines = stat.added + stat.removed;
  const max = input.config.max_diff_lines;
  const limited = max >= 0;
  out.push({
    name: 'diff_size',
    ok: !limited || lines <= max,
    summary: `${lines} changed lines (${limited ? `max ${max}` : 'no limit'}) in ${stat.files} file(s)`,
    detail: { ...stat },
    logPath: null,
    required: true,
  });

  for (const c of commandChecks(input.config))
    out.push(await runCommand(c.name, c.command, input, c.required));
  return out;
}

export type CommandCheck = { name: CheckName; command: string; required: boolean };

/** The configured command checks, in the order runChecks runs them. */
export function commandChecks(config: ChecksConfig): CommandCheck[] {
  const out: CommandCheck[] = [];
  for (const name of ['build', 'typecheck', 'lint', 'test'] as const) {
    const cmd = config[name];
    if (cmd) out.push({ name, command: cmd, required: true });
  }
  for (const c of config.custom)
    out.push({ name: `custom:${c.id}`, command: c.command, required: c.required });
  return out;
}

export const allRequiredOk = (checks: Array<Pick<CheckOutcome, 'ok' | 'required'>>): boolean =>
  checks.every((c) => c.ok || !c.required);
