import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
  logDir: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

const TAIL_LINES = 60;

export function tail(text: string, lines = TAIL_LINES): string {
  return text.split('\n').slice(-lines).join('\n');
}

async function runCommand(
  name: CheckName,
  command: string,
  input: ChecksInput,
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
  const isAllowed = allowed.length ? picomatch(allowed, { dot: true }) : () => true;
  const isForbidden = forbidden.length ? picomatch(forbidden, { dot: true }) : () => false;
  return changed.filter((f) => !isAllowed(f) || isForbidden(f));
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
  const lines = stat.added + stat.removed;
  out.push({
    name: 'diff_size',
    ok: lines <= input.config.max_diff_lines,
    summary: `${lines} changed lines (${
      Number.isSafeInteger(input.config.max_diff_lines + 1)
        ? `max ${input.config.max_diff_lines}`
        : 'no limit'
    }) in ${stat.files} file(s)`,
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
