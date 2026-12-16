// Benchmark tasks (docs/decisions/0043): a starting repository, an issue, and how the result is judged.
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

export const BENCH_DIR = join(import.meta.dirname, '..');
export const REPO_ROOT = join(BENCH_DIR, '../..');
export const TASKS_DIR = join(BENCH_DIR, 'tasks');
export const REPOS_DIR = join(BENCH_DIR, 'repos');
/** Clones of git repositories that tasks start from, one folder per commit. */
export const CACHE_DIR = process.env.BENCH_CACHE_DIR ?? join(REPO_ROOT, 'bench-results', '.cache');

/** States in which the factory waits for a person, and the replies the bench gives as that person. */
const Replies = z
  .object({
    needs_info: z.string().optional(),
    awaiting_human: z.string().optional(),
    escalated: z.string().optional(),
  })
  .strict()
  .default({});

/** A folder under repos/, or one commit of a git repository (a full SHA, so the start never moves). */
const RepoRef = z.union([
  z.string(),
  z.object({ git: z.string().min(1), ref: z.string().regex(/^[0-9a-f]{40}$/, 'a full commit SHA') }).strict(),
]);
export type RepoRef = z.infer<typeof RepoRef>;

const TaskFile = z
  .object({
    title: z.string().min(1),
    body: z.string().min(1),
    /** The kind a person would give the issue; reported next to the factory's triage, not scored. */
    kind: z.enum(['feature', 'bug', 'refactor', 'docs', 'ops', 'question', 'idea']),
    /**
     * change: the hidden tests and the project's own checks pass on the factory's integration branch.
     * answer: a factory comment contains every `answer_contains` string and no pull request is opened.
     * no_change: nothing under `source_paths` changes, the hidden tests pass, and nothing escalates.
     */
    expect: z.enum(['change', 'answer', 'no_change']),
    /** The issue is too vague to build: the factory must ask (needs_info) before any worker run. */
    must_ask: z.boolean().default(false),
    answer_contains: z.array(z.string()).default([]),
    replies: Replies,
    repo: RepoRef.default('textkit'),
    /** Where the project's code lives, for `no_change`. */
    source_paths: z.array(z.string()).default(['src/']),
    /** The project's check command, as a person would configure it. */
    checks: z.object({ test: z.string().nullable().default("node --test 'tests/*.test.js'") }).prefault({}),
    /** The starting repository (with setup/ applied) fails its own checks, as a red main branch does. */
    starts_red: z.boolean().default(false),
    /** Runs the hidden tests, with verify/ copied into the result's checkout. */
    verify: z.string().default("node --test 'verify/*.test.js'"),
    timeout_minutes: z.number().positive().default(45),
    /**
     * Docs/decisions/0053: what starts the work. `issue`: the bench opens the issue. `red_branch`: the bench pushes
     * setup/ to the default branch as a commit that breaks its checks, and the factory must open the issue itself.
     */
    trigger: z.enum(['issue', 'red_branch']).default('issue'),
    /**
     * Docs/decisions/0053: what the person does once the pull request is ready: comment in its conversation (the
     * factory must act on it, then the PR is ready again), then merge or close it. Absent: the bench stops there.
     */
    after_pr: z
      .object({
        comment: z.string().min(1).optional(),
        finish: z.enum(['merge', 'close', 'leave']).default('leave'),
      })
      .strict()
      .optional(),
    /**
     * Docs/decisions/0053: the task runs on a throwaway repository: on GitHub, only one whose name contains
     * `sandbox`, whose default branch the bench resets to the task's starting files first.
     */
    sandbox: z.boolean().default(false),
    /** Docs/decisions/0048: a reply decides something for later work; the factory must record a preference. */
    learns: z.boolean().default(false),
    /** Docs/decisions/0048: preferences recorded before the issue opens, as earlier issues would have left them. */
    preferences: z
      .array(z.object({ title: z.string().min(1), decision: z.string().min(1) }).strict())
      .default([]),
    /** Docs/decisions/0129: why the task can no longer run (its starting commit is gone); it is listed, not run. */
    retired: z.string().min(1).optional(),
  })
  .strict();

export type BenchTask = z.infer<typeof TaskFile> & {
  id: string;
  dir: string;
  /** The starting repository with setup/ applied. */
  repoFiles: Record<string, string>;
  /** The starting repository without setup/ (docs/decisions/0053: red_branch pushes setup/ on top of it). */
  baseFiles: Record<string, string>;
  /** Files setup/ adds or changes: a task with any cannot run on a real repository's default branch (0047). */
  setupFiles: Record<string, string>;
  verifyFiles: Record<string, string>;
  solutionFiles: Record<string, string>;
};

/** Every file under `dir` except `.git`, keyed by its path relative to `dir` (forward slashes). */
export function readTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      if (name === '.git') continue;
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[relative(dir, p).split('\\').join('/')] = readFileSync(p, 'utf8');
    }
  };
  walk(dir);
  return out;
}

export const isRemote = (repo: RepoRef): repo is { git: string; ref: string } => typeof repo !== 'string';

/** Where a git repository's commit is cached. */
export function cachePath(repo: { git: string; ref: string }, cacheDir = CACHE_DIR): string {
  const name = repo.git
    .replace(/^https?:\/\//, '')
    .replace(/\.git$/, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_');
  return join(cacheDir, `${name}@${repo.ref.slice(0, 12)}`);
}

/**
 * One commit of a git repository, cloned once into the cache. A private GitHub repository needs GH_TOKEN (from the
 * environment, else the repository's .env); it is given to this git command only, never to the factory or agents.
 */
export function fetchRepo(repo: { git: string; ref: string }, cacheDir = CACHE_DIR): string {
  const dest = cachePath(repo, cacheDir);
  if (existsSync(join(dest, '.done'))) return dest;
  const tmp = `${dest}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const token = process.env.GH_TOKEN ?? dotenvValue('GH_TOKEN');
  const auth =
    token && /^https:\/\/github\.com\//.test(repo.git)
      ? [
          '-c',
          'credential.helper=',
          '-c',
          'credential.helper=!f() { echo username=x-access-token; echo "password=$BENCH_GIT_TOKEN"; }; f',
        ]
      : [];
  const git = (...args: string[]) =>
    execFileSync('git', [...auth, ...args], {
      cwd: tmp,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(token ? { BENCH_GIT_TOKEN: token } : {}) },
    });
  try {
    git('init', '-q');
    git('fetch', '-q', '--depth', '1', repo.git, repo.ref);
    git('checkout', '-q', 'FETCH_HEAD');
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    const e = err as { stderr?: Buffer };
    const detail = e.stderr?.toString().trim() ?? String(err);
    // Docs/decisions/0129: a force-push or a history rewrite removed the pinned commit; refetching cannot help.
    const gone = /not our ref|couldn't find remote ref|no such remote ref/i.test(detail)
      ? ' The commit is no longer on the remote: pin the task to a commit that exists, or retire it (retired: <why>).'
      : '';
    throw new Error(`bench: cannot fetch ${repo.git}@${repo.ref}: ${detail}${gone}`);
  }
  rmSync(join(tmp, '.git'), { recursive: true, force: true });
  writeFileSync(join(tmp, '.done'), `${repo.git} ${repo.ref}\n`);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true });
  renameSync(tmp, dest);
  return dest;
}

export type LoadOptions = { tasksDir?: string; reposDir?: string; cacheDir?: string };

export function loadTask(id: string, o: LoadOptions = {}): BenchTask {
  const dir = join(o.tasksDir ?? TASKS_DIR, id);
  const parsed = TaskFile.safeParse(parseYaml(readFileSync(join(dir, 'task.yaml'), 'utf8')));
  if (!parsed.success)
    throw new Error(
      `bench task ${id}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  const t = parsed.data;
  if (t.retired) throw new Error(`bench task ${id} is retired: ${t.retired}`);
  if (t.expect === 'answer' && !t.answer_contains.length)
    throw new Error(`bench task ${id}: expect answer needs answer_contains`);
  if (t.trigger === 'red_branch' && !t.starts_red)
    throw new Error(`bench task ${id}: trigger red_branch needs starts_red (setup/ breaks the checks)`);
  if (t.after_pr && t.expect !== 'change') throw new Error(`bench task ${id}: after_pr needs expect change`);
  if (t.must_ask && !t.replies.needs_info)
    throw new Error(`bench task ${id}: must_ask needs replies.needs_info`);
  let repoDir: string;
  if (isRemote(t.repo)) repoDir = fetchRepo(t.repo, o.cacheDir);
  else {
    repoDir = join(o.reposDir ?? REPOS_DIR, t.repo);
    if (!existsSync(repoDir)) throw new Error(`bench task ${id}: no repository ${t.repo}`);
  }
  const { '.done': _marker, ...start } = readTree(repoDir);
  const setupFiles = readTree(join(dir, 'setup'));
  return {
    ...t,
    id,
    dir,
    repoFiles: { ...start, ...setupFiles },
    baseFiles: start,
    setupFiles,
    verifyFiles: readTree(join(dir, 'verify')),
    solutionFiles: readTree(join(dir, 'solution')),
  };
}

/** The repository a task starts from, read from task.yaml without fetching it. */
export function taskRepo(id: string, tasksDir = TASKS_DIR): RepoRef {
  const raw = parseYaml(readFileSync(join(tasksDir, id, 'task.yaml'), 'utf8')) as { repo?: unknown };
  return RepoRef.parse(raw.repo ?? 'textkit');
}

/** The tasks that can run; retired ones (docs/decisions/0129) are left out. */
export function listTaskIds(tasksDir = TASKS_DIR): string[] {
  return allTaskIds(tasksDir).filter((id) => !retiredReason(id, tasksDir));
}

/** Every task folder, retired or not. */
export function allTaskIds(tasksDir = TASKS_DIR): string[] {
  return readdirSync(tasksDir)
    .filter((n) => existsSync(join(tasksDir, n, 'task.yaml')))
    .sort();
}

/** Why a task is retired, read from task.yaml without loading it; null when it can run. */
export function retiredReason(id: string, tasksDir = TASKS_DIR): string | null {
  const raw = parseYaml(readFileSync(join(tasksDir, id, 'task.yaml'), 'utf8')) as { retired?: unknown };
  return typeof raw.retired === 'string' && raw.retired ? raw.retired : null;
}

/** Task ids from `--tasks a,b,prefix-*`; every task that can run when absent. */
export function selectTasks(
  arg: string | undefined,
  all = listTaskIds(),
  retired: (id: string) => string | null = (id) =>
    existsSync(join(TASKS_DIR, id, 'task.yaml')) ? retiredReason(id) : null,
): string[] {
  if (!arg) return all;
  const out: string[] = [];
  for (const pattern of arg
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)) {
    const hits = pattern.endsWith('*') ? all.filter((id) => id.startsWith(pattern.slice(0, -1))) : [pattern];
    const why = hits.length === 1 && !all.includes(hits[0]!) ? retired(hits[0]!) : null;
    if (why) throw new Error(`bench task ${hits[0]} is retired: ${why}`);
    if (!hits.length || hits.some((h) => !all.includes(h)))
      throw new Error(`no bench task matches ${pattern}${pattern.endsWith('*') ? ' that can run' : ''}`);
    for (const h of hits) if (!out.includes(h)) out.push(h);
  }
  return out;
}

export function loadTasks(ids?: string[], o: LoadOptions = {}): BenchTask[] {
  return (ids?.length ? ids : listTaskIds(o.tasksDir)).map((id) => loadTask(id, o));
}

export type VerifyResult = { ok: boolean; output: string };

/** Copies the hidden tests into `checkout` and runs the task's verify command there. */
export function runVerify(task: BenchTask, checkout: string, timeoutMs = 120_000): VerifyResult {
  if (!Object.keys(task.verifyFiles).length) return { ok: true, output: '(no hidden tests)' };
  cpSync(join(task.dir, 'verify'), join(checkout, 'verify'), { recursive: true });
  return runCommand(task.verify, checkout, timeoutMs);
}

/** The project's own checks in `checkout`; ok when the task names none. */
export function runProjectChecks(task: BenchTask, checkout: string, timeoutMs = 300_000): VerifyResult {
  return task.checks.test ? runCommand(task.checks.test, checkout, timeoutMs) : { ok: true, output: '' };
}

function runCommand(command: string, cwd: string, timeoutMs: number): VerifyResult {
  try {
    const output = execFileSync('sh', ['-c', command], {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, output: tail(output) };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message: string };
    return { ok: false, output: tail(`${e.stdout ?? ''}${e.stderr ?? ''}` || e.message) };
  }
}

export function tail(text: string, lines = 40): string {
  return text.trimEnd().split('\n').slice(-lines).join('\n');
}

/** Writes `files` (relative path → content) under `dir`. */
export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [p, content] of Object.entries(files)) {
    const full = join(dir, p);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

export type SelfCheck = { id: string; problems: string[] };

/**
 * Checks a task without any model: the starting repository passes its own checks (fails them when `starts_red`),
 * the hidden tests fail on it and pass with the reference solution (change), or pass on it (no_change), and the
 * solution passes the project's checks. A task that fails this would score noise.
 */
export function selfCheck(task: BenchTask): SelfCheck {
  const problems: string[] = [];
  const work = mkdtempSync(join(tmpdir(), `bench-check-${task.id}-`));
  try {
    const base = join(work, 'base');
    writeFiles(base, task.repoFiles);
    if (task.checks.test) {
      const own = runProjectChecks(task, base);
      if (task.starts_red && own.ok)
        problems.push('starts_red, but the starting repository passes its checks');
      if (!task.starts_red && !own.ok)
        problems.push(`the starting repository fails its own checks:\n${own.output}`);
    }
    if (task.expect === 'change') {
      if (!Object.keys(task.verifyFiles).length) problems.push('expect change needs hidden tests in verify/');
      if (!Object.keys(task.solutionFiles).length) problems.push('expect change needs a reference solution/');
      if (runVerify(task, base).ok) problems.push('the hidden tests already pass on the starting repository');
      const solved = join(work, 'solved');
      writeFiles(solved, { ...task.repoFiles, ...task.solutionFiles });
      const v = runVerify(task, solved);
      if (!v.ok) problems.push(`the hidden tests fail on the reference solution:\n${v.output}`);
      const checks = runProjectChecks(task, solved);
      if (!checks.ok) problems.push(`the reference solution fails the project checks:\n${checks.output}`);
    } else if (task.expect === 'no_change') {
      const v = runVerify(task, base);
      if (!v.ok) problems.push(`the hidden tests fail on the starting repository:\n${v.output}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return { id: task.id, problems };
}

/**
 * One value from the repository's .env. The bench does not load the whole file: agents see the operator's GH_*
 * variables (docs/decisions/0035), and a benchmark run has no business holding a real GitHub token.
 */
export function dotenvValue(name: string): string | undefined {
  const file = join(REPO_ROOT, '.env');
  if (!existsSync(file)) return undefined;
  const line = readFileSync(file, 'utf8')
    .split('\n')
    .find((l) => l.startsWith(`${name}=`));
  return (
    line
      ?.slice(name.length + 1)
      .trim()
      .replace(/^["']|["']$/g, '') || undefined
  );
}
