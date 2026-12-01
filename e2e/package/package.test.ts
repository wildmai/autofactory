// `pnpm e2e:package` (docs/decisions/0016): pack the npm package, install the tarball with npm into a temporary
// prefix, and run the installed `factory` the way a user would: doctor, start on the embedded Postgres with a project
// file, read the console without login, the system checks and the logs, then stop with SIGINT. Needs the npm registry.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { packNpm } from '../../scripts/pack-npm';

const dir = mkdtempSync(join(tmpdir(), 'factory-package-'));
const prefix = join(dir, 'prefix');
const home = join(dir, 'home');
const installedRoot = join(
  prefix,
  ...(process.platform === 'win32' ? [] : ['lib']),
  'node_modules',
  'autofactory',
);
const bin =
  process.platform === 'win32' ? join(installedRoot, 'dist', 'factory.js') : join(prefix, 'bin', 'factory');
const port = 17400 + Math.floor(Math.random() * 500);
const pgPort = port + 1000;
const base = `http://127.0.0.1:${port}`;
let child: ChildProcess | null = null;
let stderr = '';

const run = (args: string[]) =>
  execFileSync(
    process.platform === 'win32' ? process.execPath : bin,
    process.platform === 'win32' ? [bin, ...args] : args,
    { cwd: dir, encoding: 'utf8', env: cleanEnv() },
  );

// Windows process.kill terminates Node without delivering its signal handlers.
// The fixture forwards that same signal event over IPC to exercise the installed shutdown path.
const signalStop = () => (process.platform === 'win32' ? child!.send('SIGINT') : child!.kill('SIGINT'));

/** The user's shell: no FACTORY_* from the test run, and a DATABASE_URL the CLI must ignore. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('FACTORY_')));
  return { ...env, DATABASE_URL: 'postgres://someone-else@127.0.0.1:1/their_app' };
}

const listening = (p: number) =>
  new Promise<boolean>((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port: p });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });

async function waitFor(fn: () => boolean | Promise<boolean>, what: string, ms = 120_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await Promise.resolve(fn()).catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out waiting for ${what}\n${stderr}`);
}

afterAll(async () => {
  if (child && child.exitCode === null) {
    signalStop();
    await new Promise((r) => child!.once('exit', r));
  }
});

describe('npm package', () => {
  it('installs the tarball and runs the installed factory', async () => {
    const tarball = await packNpm({ skipConsoleBuild: process.env.SKIP_CONSOLE_BUILD === '1' });
    const npmArgs = ['install', '-g', '--prefix', prefix, '--no-audit', '--no-fund', tarball];
    execFileSync(
      process.platform === 'win32' ? process.execPath : 'npm',
      process.platform === 'win32'
        ? [join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'), ...npmArgs]
        : npmArgs,
      {
        stdio: 'inherit',
      },
    );
    expect(run(['version']).trim()).toMatch(/^\d+\.\d+\.\d+$/);
    expect(run(['help'])).toContain('factory doctor');
    const doctor = run(['doctor', '--home', home]);
    expect(doctor).toContain('Node.js');
    expect(doctor).toContain('Embedded PostgreSQL 16');

    const config = join(dir, 'factory.yaml');
    writeFileSync(
      config,
      'project: { slug: pkg, name: Pkg }\nbindings:\n  github: { owner: acme, repo: pkg }\nbudgets: { daily_usd: 0, per_work_item_usd: 0 }\n',
    );
    const launcher = join(dir, 'start.mjs');
    writeFileSync(
      launcher,
      "import { pathToFileURL } from 'node:url';\nprocess.on('message', m => { if (m === 'SIGINT') process.emit('SIGINT'); });\nconst entry = process.argv[2]; process.argv.splice(1, 1); await import(pathToFileURL(entry).href);\n",
    );
    const startArgs = [
      '--home',
      home,
      '--port',
      String(port),
      '--pg-port',
      String(pgPort),
      '--no-open',
      '--config',
      config,
    ];
    child = spawn(
      process.platform === 'win32' ? process.execPath : bin,
      process.platform === 'win32' ? [launcher, bin, ...startArgs] : startArgs,
      { cwd: dir, env: cleanEnv(), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
    );
    child.stderr!.on('data', (d) => {
      stderr += String(d);
    });
    await waitFor(() => stderr.includes('Factory is running'), 'the banner');
    expect(stderr).toContain('embedded Postgres 16');
    expect(stderr).toContain('pkg (created)');

    expect(run(['token', '--home', home])).toContain('Console login is disabled');
    const page = await fetch(`${base}/runs`);
    expect(page.headers.get('content-type')).toContain('text/html');
    const html = await page.text();
    expect(html).toContain('<div id="root">');
    // The installed console must serve its entry, stylesheet and preloaded Markdown chunk.
    const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^\"]+)"/g)].map((match) => match[1]!);
    expect(assets.length).toBeGreaterThan(0);
    for (const path of assets) {
      const response = await fetch(`${base}${path}`);
      expect(response.status, path).toBe(200);
      expect(response.headers.get('content-type'), path).toMatch(
        path.endsWith('.css') ? /css/ : /javascript/,
      );
    }

    const api = async <T>(path: string): Promise<T> => {
      const response = await fetch(`${base}${path}`);
      expect(response.status).toBe(200);
      return (await response.json()) as T;
    };
    const system = await api<{ configDir: string; checks: Array<{ id: string }> }>('/api/system');
    expect(system.configDir).toContain(join(installedRoot, 'assets'));
    expect(system.checks.map((c) => c.id)).toContain('git');
    const projects =
      await api<
        Array<{ slug: string; config: { budgets: { daily_usd: number; per_work_item_usd: number } } }>
      >('/api/projects');
    expect(projects.map((p) => p.slug)).toEqual(['pkg']);
    expect(projects[0]!.config.budgets).toMatchObject({ daily_usd: 0, per_work_item_usd: 0 });
    const roles = await api<Array<{ id: string }>>('/api/roles');
    expect(roles.map((r) => r.id)).toContain('supervisor');
    const logs = await api<Array<{ msg: string }>>('/api/logs');
    expect(logs.map((l) => l.msg)).toContain('harness versions');
    expect(readFileSync(join(home, 'logs', 'factory.log'), 'utf8')).toContain('harness versions');
    expect(run(['logs', '--home', home, '--json', '-n', '50'])).toContain('"msg":"harness versions"');

    signalStop();
    const code = await new Promise<number | null>((r) => child!.once('exit', r));
    expect(code).toBe(0);
    // Postgres stopped with the CLI.
    await expect(fetch(`${base}/health`)).rejects.toThrow();
    expect(await listening(pgPort)).toBe(false);
  }, 600_000);
});
