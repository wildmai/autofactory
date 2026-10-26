// `pnpm e2e:package` (docs/decisions/0016): pack the npm package, install the tarball with npm into a temporary
// prefix, and run the installed `factory` the way a user would: doctor, start on the embedded Postgres with a project
// file, sign in, read the console, the system checks and the logs, then stop with SIGINT. Needs the npm registry.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { packNpm } from '../../scripts/pack-npm';

const dir = mkdtempSync(join(tmpdir(), 'factory-package-'));
const prefix = join(dir, 'prefix');
const home = join(dir, 'home');
const bin = join(prefix, 'bin', 'factory');
const port = 17400 + Math.floor(Math.random() * 500);
const pgPort = port + 1000;
const base = `http://127.0.0.1:${port}`;
let child: ChildProcess | null = null;
let stderr = '';

const run = (args: string[]) => execFileSync(bin, args, { cwd: dir, encoding: 'utf8', env: cleanEnv() });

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
    child.kill('SIGINT');
    await new Promise((r) => child!.once('exit', r));
  }
});

describe('npm package', () => {
  it('installs the tarball and runs the installed factory', async () => {
    const tarball = await packNpm({ skipConsoleBuild: process.env.SKIP_CONSOLE_BUILD === '1' });
    execFileSync('npm', ['install', '-g', '--prefix', prefix, '--no-audit', '--no-fund', tarball], {
      stdio: 'inherit',
    });
    expect(run(['version']).trim()).toMatch(/^\d+\.\d+\.\d+$/);
    expect(run(['help'])).toContain('factory doctor');
    const doctor = run(['doctor', '--home', home]);
    expect(doctor).toContain('Node.js');
    expect(doctor).toContain('Embedded PostgreSQL 16');

    const config = join(dir, 'factory.yaml');
    writeFileSync(
      config,
      'project: { slug: pkg, name: Pkg }\nbindings:\n  github: { owner: acme, repo: pkg }\n',
    );
    child = spawn(
      bin,
      ['--home', home, '--port', String(port), '--pg-port', String(pgPort), '--no-open', '--config', config],
      { cwd: dir, env: cleanEnv(), stdio: ['ignore', 'ignore', 'pipe'] },
    );
    child.stderr!.on('data', (d) => {
      stderr += String(d);
    });
    await waitFor(() => stderr.includes('Factory is running'), 'the banner');
    expect(stderr).toContain('embedded Postgres 16');
    expect(stderr).toContain('pkg (created)');

    const token = run(['token', '--home', home]).split('\n')[0]!;
    const page = await fetch(`${base}/runs`);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(await page.text()).toContain('<div id="root">');

    const login = await fetch(`${base}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const api = async <T>(path: string) =>
      (await (await fetch(`${base}${path}`, { headers: { cookie } })).json()) as T;
    const system = await api<{ configDir: string; checks: Array<{ id: string }> }>('/api/system');
    expect(system.configDir).toContain(join(prefix, 'lib', 'node_modules', 'autofactory', 'assets'));
    expect(system.checks.map((c) => c.id)).toContain('git');
    const projects = await api<Array<{ slug: string }>>('/api/projects');
    expect(projects.map((p) => p.slug)).toEqual(['pkg']);
    const roles = await api<Array<{ id: string }>>('/api/roles');
    expect(roles.map((r) => r.id)).toContain('supervisor');
    const logs = await api<Array<{ msg: string }>>('/api/logs');
    expect(logs.map((l) => l.msg)).toContain('harness versions');
    expect(readFileSync(join(home, 'logs', 'factory.log'), 'utf8')).toContain('harness versions');
    expect(run(['logs', '--home', home, '--json', '-n', '50'])).toContain('"msg":"harness versions"');

    child.kill('SIGINT');
    const code = await new Promise<number | null>((r) => child!.once('exit', r));
    expect(code).toBe(0);
    // Postgres stopped with the CLI.
    await expect(fetch(`${base}/health`)).rejects.toThrow();
    expect(await listening(pgPort)).toBe(false);
  }, 600_000);
});
