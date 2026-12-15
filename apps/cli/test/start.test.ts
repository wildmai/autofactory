// The embedded Postgres lifecycle and `factory start` in-process (docs/decisions/0016).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEST_DATABASE_URL, resetTestDb } from '@factory/db/testing';
import { FAKE_HARNESS_DIR } from '@factory/fake-harness';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { readEnvFile } from '../src/home';
import { startEmbeddedPostgres } from '../src/postgres';
import { printer } from '../src/print';
import { type RunningFactory, startFactory } from '../src/start';
import { runUninstall } from '../src/uninstall';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

async function query(url: string, sql: string): Promise<unknown[]> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return (await c.query(sql)).rows;
  } finally {
    await c.end();
  }
}

describe('embedded Postgres', () => {
  it('initialises, starts, is found again while running, and stops', async () => {
    const dir = tmp('factory-pg-');
    const port = 17000 + Math.floor(Math.random() * 2000);
    const opts = { dataDir: join(dir, 'postgres'), port, password: 'pw:/@x', logFile: join(dir, 'pg.log') };
    const a = await startEmbeddedPostgres(opts);
    try {
      expect(a.reused).toBe(false);
      expect(await query(a.url, 'select current_database() as db')).toEqual([{ db: 'factory' }]);
      expect(readFileSync(opts.logFile, 'utf8')).toContain('database system is ready to accept connections');
      // A CLI that crashed leaves the server running; the next start adopts it.
      const b = await startEmbeddedPostgres(opts);
      expect(b.reused).toBe(true);
      expect(b.url).toBe(a.url);
    } finally {
      await a.stop();
    }
    await expect(query(a.url, 'select 1')).rejects.toThrow();
    await a.stop(); // stopping twice is harmless
    const restarted = await startEmbeddedPostgres(opts);
    try {
      expect(restarted.reused).toBe(false);
      expect(await query(restarted.url, 'select 1 as ok')).toEqual([{ ok: 1 }]);
    } finally {
      await restarted.stop();
    }
  }, 90_000);

  it('factory uninstall stops the server and deletes its data (0041)', async () => {
    const home = tmp('factory-uninstall-');
    writeFileSync(join(home, 'factory.env'), 'FACTORY_ADMIN_TOKEN=x\n');
    const port = 19000 + Math.floor(Math.random() * 500);
    const a = await startEmbeddedPostgres({
      dataDir: join(home, 'postgres'),
      port,
      password: 'pw',
      logFile: join(home, 'logs', 'postgres.log'),
    });
    await runUninstall({
      home,
      settings: {},
      yes: true,
      port: 1,
      unitFile: join(home, 'no-such.service'),
      out: printer(() => {}),
    });
    await expect(query(a.url, 'select 1')).rejects.toThrow();
    expect(existsSync(home)).toBe(false);
  }, 120_000);
});

describe('startFactory', () => {
  let f: RunningFactory | null = null;
  afterAll(async () => {
    await f?.stop();
  });

  it('sets up its home, ignores an ambient DATABASE_URL, imports every project folder and serves the console', async () => {
    await (await resetTestDb()).close();
    const home = tmp('factory-start-');
    // Docs/decisions/0057: one instance, a folder per project. The slug is the folder's name.
    const project = (slug: string, yaml: string) => {
      mkdirSync(join(home, 'projects', slug), { recursive: true });
      writeFileSync(join(home, 'projects', slug, 'factory.yaml'), yaml);
    };
    project('demo', 'project: { name: Demo }\nbindings:\n  github: { owner: acme, repo: demo }\n');
    project(
      'blog',
      'project: { slug: blog, name: Blog }\nbindings:\n  github: { owner: acme, repo: blog }\n',
    );
    project(
      'wrong',
      'project: { slug: other, name: Other }\nbindings:\n  github: { owner: acme, repo: o }\n',
    );
    const lines: string[] = [];
    f = await startFactory({
      home,
      port: 0,
      logFormat: 'json',
      out: printer((s) => lines.push(s)),
      env: {
        DATABASE_URL: 'postgres://not:used@127.0.0.1:1/nope',
        FACTORY_DATABASE_URL: TEST_DATABASE_URL,
        FACTORY_FAKE_HARNESS: FAKE_HARNESS_DIR,
        LOG_LEVEL: 'info',
        // Docs/decisions/0072: the agent files go to this Claude config, never the developer's own. 0128: a home other
        // than ~/.factory writes them only when asked to.
        CLAUDE_CONFIG_DIR: join(home, 'claude'),
        FACTORY_CLAUDE_AGENT_FILES: '1',
      },
    });
    expect(readFileSync(join(home, 'claude', 'agents', 'factory-supervisor.md'), 'utf8')).toContain(
      'name: factory-supervisor',
    );
    expect(lines.join('\n')).toContain('with new secrets');
    expect(f.database).toEqual({ embedded: false, url: TEST_DATABASE_URL });
    // No FACTORY_GITHUB_TOKEN, so nothing is bound (verification would call GitHub; setup.test.ts covers binding).
    expect(f.projects.map((p) => [p.project.slug, p.action, p.bound])).toEqual([
      ['blog', 'created', []],
      ['demo', 'created', []],
    ]);
    expect(lines.join('\n')).toContain('its project.slug is "other", but the folder is "wrong"');

    expect(readEnvFile(join(home, 'factory.env')).FACTORY_ADMIN_TOKEN).toBeUndefined();
    expect(f.signInUrl).toBe(f.url);
    printer((s) => lines.push(s)).banner(f, { envFile: join(home, 'factory.env') });
    expect(lines.join('\n')).not.toContain('Sign in');
    expect((await f.app.server!.inject({ method: 'GET', url: '/api/projects' })).statusCode).toBe(200);
    const server = f.app.server!;
    expect((await server.inject({ method: 'GET', url: '/health' })).json()).toMatchObject({ ok: true });
    const page = await server.inject({ method: 'GET', url: '/settings' });
    if (existsSync(join(import.meta.dirname, '../../console/dist/index.html'))) {
      expect(page.statusCode).toBe(200);
      expect(page.headers['content-type']).toContain('text/html');
    }
    const logs = await server.inject({
      method: 'GET',
      url: '/api/logs',
    });
    expect(logs.json().map((r: { msg: string }) => r.msg)).toContain('harness versions');
    expect(readFileSync(f.logFile!, 'utf8')).toContain('"msg":"harness versions"');
  }, 60_000);

  it('requires login and prints sign-in links when an admin token is configured', async () => {
    await f?.stop();
    const home = tmp('factory-start-auth-');
    const token = 'configured-admin-token';
    f = await startFactory({
      home,
      port: 0,
      out: printer(() => {}),
      env: {
        FACTORY_DATABASE_URL: TEST_DATABASE_URL,
        FACTORY_ADMIN_TOKEN: token,
        FACTORY_FAKE_HARNESS: FAKE_HARNESS_DIR,
        FACTORY_CLAUDE_AGENT_FILES: '0',
        LOG_LEVEL: 'silent',
      },
    });
    expect(f.signInUrl).toBe(`${f.url}/#token=${encodeURIComponent(token)}`);
    expect((await f.app.server!.inject({ method: 'GET', url: '/api/projects' })).statusCode).toBe(401);
    const lines: string[] = [];
    const out = printer((line) => lines.push(line));
    out.banner(f, { envFile: join(home, 'factory.env') });
    expect(lines.join('\n')).toContain(`Sign in   ${f.signInUrl}`);
    out.banner({ ...f, publicUrl: 'https://factory.example.com' }, { envFile: join(home, 'factory.env') });
    expect(lines.join('\n')).toContain(`https://factory.example.com/#token=${token}`);
  });
});
