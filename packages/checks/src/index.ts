import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathGlobs } from '@factory/contracts';
import { changedFiles } from '@factory/workspace';
import { execa } from 'execa';
import picomatch from 'picomatch';
import { focusedTestCommand } from './test-scope';

export type CheckName =
  | 'build'
  | 'test'
  | 'lint'
  | 'typecheck'
  | 'forbidden_paths'
  | 'role_rules'
  | 'contract_alignment'
  | 'execution_evidence'
  | 'task_todos'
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
  custom: Array<{ id: string; command: string; required: boolean; cache?: boolean }>;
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
  /** Docs/decisions/0074: passes by tree; a command that passed on this tree is not run again. */
  cache?: CheckCache;
  /** Docs/decisions/0077: the commands' environment (the agents' filtered one); absent, the process's own. */
  env?: Record<string, string>;
  /** Command checks made optional before they run (a bug's reproduce task expects its test to fail, 0044). */
  optional?: string[];
  /** Intermediate TODO verification; omitted for final candidate and integration gates. */
  testScope?: { required: boolean };
  onTestScope?: (selection: {
    scope: 'deferred' | 'focused' | 'full';
    command: string;
    changed: string[];
    reason: string;
  }) => Promise<void>;
};

/** Docs/decisions/0074: where passed command checks are remembered, by git tree and command. */
export type CheckCache = {
  get(tree: string, command: string): Promise<{ summary: string } | null>;
  put(tree: string, command: string, summary: string): Promise<void>;
};

/** The deny rules a role sets, as `roleDenies` in @factory/harness parses them. */
export type RoleDenies = {
  deniedPaths: string[];
  deniedCommands: Array<{ command: string; prefix: boolean }>;
};

const TAIL_LINES = 60;

/**
 * Docs/decisions/0066: checks the factory no longer runs. Rows stored under these names (the change-size limit,
 * `diff_size`) are history: they never block a task, never feed rework, and are not shown as results.
 */
export const RETIRED_CHECKS: ReadonlySet<string> = new Set(['diff_size']);
export const isRetiredCheck = (name: string): boolean => RETIRED_CHECKS.has(name);

export function tail(text: string, lines = TAIL_LINES): string {
  return text.split('\n').slice(-lines).join('\n');
}

/** Where and how one command check runs. */
export type CommandRunOptions = Pick<
  ChecksInput,
  'cwd' | 'logDir' | 'timeoutMs' | 'signal' | 'env' | 'cache'
>;

/** Runs one configured command check (docs/decisions/0029: bisect probes one check at many commits). */
export async function runCommandCheck(check: CommandCheck, opts: CommandRunOptions): Promise<CheckOutcome> {
  const tree = opts.cache && check.cache !== false ? await cleanTree(opts.cwd) : null;
  return cachedCommand(check.name, check.command, opts, check.required, tree);
}

/**
 * Docs/decisions/0074: the tree of a checkout with nothing uncommitted or untracked, else null (its files are not
 * what the tree says, so a pass on it cannot be stored or reused).
 */
export async function cleanTree(cwd: string): Promise<string | null> {
  const status = await execa('git', ['status', '--porcelain'], { cwd, reject: false });
  if (status.exitCode !== 0 || String(status.stdout).trim()) return null;
  const tree = await execa('git', ['rev-parse', 'HEAD^{tree}'], { cwd, reject: false });
  return tree.exitCode === 0 ? String(tree.stdout).trim() : null;
}

async function cachedCommand(
  name: CheckName,
  command: string,
  input: CommandRunOptions,
  required: boolean,
  tree: string | null,
): Promise<CheckOutcome> {
  const environment = { ...(input.env ?? process.env), CI: '1', FORCE_COLOR: '0' };
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([process.version, process.platform, process.arch, Object.entries(environment).sort()]),
    )
    .digest('hex');
  const cacheKey = JSON.stringify(['check-evidence-v2', name, command, fingerprint]);
  const hit = tree && input.cache ? await input.cache.get(tree, cacheKey).catch(() => null) : null;
  if (hit)
    return {
      name,
      ok: true,
      summary: `${command} passed (cached: the same files passed before)`,
      detail: { exit_code: 0, tail: '', cached: true, tree },
      logPath: null,
      required,
    };
  const out = await runCommand(name, command, input, required);
  // A check that changes its inputs cannot establish a pass for the original candidate.
  if (out.ok && tree && input.cache && (await cleanTree(input.cwd)) === tree)
    await input.cache.put(tree, cacheKey, out.summary).catch(() => {});
  return out;
}

/** A check not run because a required one before it failed (docs/decisions/0074); it never counts as failed. */
export const isSkippedCheck = (c: { detail?: unknown }): boolean =>
  (c.detail as { skipped?: boolean } | null | undefined)?.skipped === true;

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
    // Docs/decisions/0077: given an environment, only that one (never the orchestrator's secrets).
    ...(input.env ? { extendEnv: false } : {}),
    env: { ...input.env, CI: '1', FORCE_COLOR: '0' },
  });
  const log = String(r.all ?? '');
  mkdirSync(input.logDir, { recursive: true });
  const logPath = join(input.logDir, `${name.replace(':', '-')}.log`);
  writeFileSync(logPath, `$ ${command}\n${log}\n[exit ${r.exitCode}]\n`);
  const counts = [...log.matchAll(/^(?:#|ℹ) tests (\d+)\s*$/gm)];
  const missing =
    process.platform === 'win32' &&
    (r.exitCode === 9009 ||
      (r.exitCode === 1 &&
        /(?:is not recognized as an internal or external command|不是内部或外部命令)/.test(
          String(r.stderr),
        )));
  const exitCode = missing ? 127 : (r.exitCode ?? null);
  const empty =
    name === 'test' &&
    r.exitCode === 0 &&
    ((counts.length > 0 && counts.every((count) => Number(count[1]) === 0)) ||
      /No test files found, exiting with code 0\b/i.test(log));
  const ok = r.exitCode === 0 && !empty;
  const summary = empty
    ? `${command} ran zero tests`
    : ok
      ? `${command} passed`
      : r.timedOut
        ? `${command} timed out`
        : `${command} failed (exit ${exitCode})`;
  return {
    name,
    ok,
    summary,
    detail: {
      exit_code: exitCode,
      tail: tail(log),
      ...(missing ? { process_exit_code: r.exitCode } : {}),
      ...(empty ? { status: 'no_tests' } : {}),
    },
    logPath,
    required,
  };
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
  const optional = new Set(input.optional ?? []);
  let failedFirst: string | null = null;
  for (const c of commandChecks(input.config)) {
    const required = c.required && !optional.has(c.name);
    if (c.name === 'test' && input.testScope && !input.testScope.required) {
      await input.onTestScope?.({
        scope: 'deferred',
        command: c.command,
        changed,
        reason: 'This step has no test criterion; the final candidate runs the full suite.',
      });
      out.push({
        name: c.name,
        ok: false,
        summary: `${c.command} deferred: this step has no test criterion; the final candidate runs the full suite`,
        detail: { exit_code: null, skipped: true, scope: 'deferred', changed },
        logPath: null,
        required: false,
      });
      continue;
    }
    // Docs/decisions/0074: after a required failure, the rest would only report on code that is already sent back.
    if (failedFirst) {
      out.push({
        name: c.name,
        ok: false,
        summary: `${c.command} not run: ${failedFirst} failed first`,
        detail: { exit_code: null, tail: '', skipped: true },
        logPath: null,
        required: false,
      });
      continue;
    }
    const focused =
      c.name === 'test' && input.testScope ? await focusedTestCommand(input.cwd, c.command, changed) : null;
    const scope = focused ? 'focused' : 'full';
    const reason = focused
      ? 'Verify changed test files for this intermediate step; the final candidate runs the full suite.'
      : input.testScope
        ? 'The test runner or affected test files could not be narrowed reliably.'
        : 'Verify the final candidate against the configured suite.';
    if (c.name === 'test')
      await input.onTestScope?.({ scope, command: focused ?? c.command, changed, reason });
    const r = await runCommandCheck({ ...c, command: focused ?? c.command, required }, input);
    if (c.name === 'test')
      r.detail = {
        ...r.detail,
        scope,
        command: focused ?? c.command,
        changed,
        reason,
      };
    out.push(r);
    if (!r.ok && required) failedFirst = c.name;
  }
  return out;
}

export type CommandCheck = { name: CheckName; command: string; required: boolean; cache?: boolean };

/** The configured command checks, in the order runChecks runs them. */
export function commandChecks(config: ChecksConfig): CommandCheck[] {
  const out: CommandCheck[] = [];
  for (const name of ['build', 'typecheck', 'lint', 'test'] as const) {
    const cmd = config[name];
    if (cmd) out.push({ name, command: cmd, required: true });
  }
  for (const c of config.custom)
    out.push({
      name: `custom:${c.id}`,
      command: c.command,
      required: c.required,
      ...(c.cache === false ? { cache: false } : {}),
    });
  return out;
}

export const allRequiredOk = (checks: Array<Pick<CheckOutcome, 'ok' | 'required'>>): boolean =>
  checks.every((c) => c.ok || !c.required);
