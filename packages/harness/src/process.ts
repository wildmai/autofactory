import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { execa } from 'execa';

export type SpawnOptions = {
  cwd: string;
  env: Record<string, string>;
  stdinFile?: string;
  timeoutMs: number;
  /** Time between SIGTERM and SIGKILL; section 8.4 says 10 s. */
  killGraceMs?: number;
  signal: AbortSignal;
  onLine: (line: string) => void;
};

export type SpawnResult = { exitCode: number | null; timedOut: boolean; aborted: boolean; stderr: string };

const STDERR_LIMIT = 64_000;

// Resolve Claude's npm wrapper to its native binary: raw Windows spawn skips .cmd, unlike the version probe.
// Otherwise a newer npm CLI can be probed while an older standalone installation actually runs.
export function cliCommand(bin: string, argv: string[], env?: Record<string, string>): [string, string[]] {
  if (bin.endsWith('.mjs')) return [process.execPath, [bin, ...argv]];
  if (process.platform !== 'win32' || bin.toLowerCase() !== 'claude') return [bin, argv];
  const found = execFileSync('where.exe', [bin], { env, encoding: 'utf8', windowsHide: true })
    .trim()
    .split(/\r?\n/)
    .find((path) => /\.(?:exe|com|cmd)$/i.test(path));
  if (!found) throw new Error('Claude Code was not found on PATH.');
  if (extname(found).toLowerCase() !== '.cmd') return [found, argv];
  const manifest = join(dirname(found), 'node_modules', '@anthropic-ai', 'claude-code', 'package.json');
  if (existsSync(manifest)) {
    const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as { bin?: string | { claude?: string } };
    const entry = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.claude;
    if (entry) {
      const target = join(dirname(manifest), entry);
      if (existsSync(target))
        return target.endsWith('.exe') ? [target, argv] : [process.execPath, [target, ...argv]];
    }
  }
  throw new Error(
    `Cannot resolve the native Claude Code binary behind ${found}; use an explicit binary path.`,
  );
}

/**
 * Spawns a CLI in its own process group, streams stdout line by line, and on timeout or abort sends
 * SIGTERM to the whole group, then SIGKILL after the grace period. Uses node:child_process directly
 * because the group kill needs the raw pid and exit events (docs/decisions/0002). Windows has no process
 * groups: there the whole process tree is ended with taskkill (docs/decisions/0032).
 */
export function spawnStreaming(bin: string, argv: string[], opts: SpawnOptions): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const stdinFd = opts.stdinFile ? openSync(opts.stdinFile, 'r') : null;
    const [command, args] = cliCommand(bin, argv, opts.env);
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      windowsHide: true,
      stdio: [stdinFd ?? 'ignore', 'pipe', 'pipe'],
    });
    if (stdinFd !== null) closeSync(stdinFd);

    let exited = false;
    let timedOut = false;
    let aborted = false;
    let stderr = '';
    let killTimer: NodeJS.Timeout | undefined;

    const killGroup = () => {
      if (child.pid === undefined || exited) return;
      signalGroup(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => {
        if (child.pid !== undefined) signalGroup(child.pid, 'SIGKILL');
      }, opts.killGraceMs ?? 10_000);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, opts.timeoutMs);
    const onAbort = () => {
      aborted = true;
      killGroup();
    };
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });

    const rl = createInterface({ input: child.stdout!, crlfDelay: Number.POSITIVE_INFINITY });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      // A failing handler loses this line, not the run, and never the process (docs/decisions/0034).
      try {
        opts.onLine(line);
      } catch {}
    });
    child.stderr!.on('data', (chunk: Buffer) => {
      if (stderr.length < STDERR_LIMIT) stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', () => {
      exited = true;
    });
    // 'close' fires after stdout is drained, so every line has been delivered.
    child.on('close', (code) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal.removeEventListener('abort', onAbort);
      resolve({ exitCode: code, timedOut, aborted, stderr });
    });
  });
}

export function signalGroup(
  pid: number,
  sig: NodeJS.Signals,
  platform: NodeJS.Platform = process.platform,
  taskkill: (args: string[]) => void = (args) => {
    spawnSync('taskkill', args, { windowsHide: true, stdio: 'ignore' });
  },
): void {
  // process.kill(-pid) throws on Windows, so a run that hung there was never stopped. taskkill /T ends the
  // CLI and everything it started; it has no graceful step, so SIGTERM and SIGKILL both force it.
  if (platform === 'win32') {
    taskkill(['/pid', String(pid), '/T', '/F']);
    return;
  }
  try {
    process.kill(-pid, sig);
  } catch {
    // group already gone
  }
}

/** Runs a short command and returns trimmed stdout; used for --version probes. */
export async function capture(bin: string, argv: string[], env?: Record<string, string>): Promise<string> {
  const [command, args] = cliCommand(bin, argv, env);
  const r = await execa(command, args, { env, extendEnv: env === undefined, timeout: 30_000 });
  return String(r.stdout).trim();
}
