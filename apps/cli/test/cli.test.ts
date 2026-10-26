import { appendFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseFactoryConfig } from '@factory/registry';
import { describe, expect, it } from 'vitest';
import {
  databaseUrlFrom,
  ensureEnvFile,
  loadSettings,
  readEnvFile,
  resolveHome,
  writeEnvValues,
} from '../src/home';
import { type Ask, projectYaml, runInit, slugify } from '../src/init';
import { logFormatter, runLogs } from '../src/logs';
import { parseCli } from '../src/main';
import { findAssets } from '../src/paths';
import { platformPackage } from '../src/postgres';
import { printer } from '../src/print';
import { SERVICE_NAME, runService, serviceUnit } from '../src/service';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const quiet = printer(() => {});

describe('parseCli', () => {
  it('defaults to start and reads options', () => {
    expect(parseCli([])).toMatchObject({ command: 'start' });
    const p = parseCli(['--port', '7400', '--no-open', '--log-format', 'json', '--config', 'f.yaml']);
    expect(p.values).toMatchObject({ port: '7400', 'no-open': true, 'log-format': 'json', config: 'f.yaml' });
    expect(parseCli(['logs', '-f', '-n', '20']).values).toMatchObject({ follow: true, lines: '20' });
    expect(parseCli(['doctor', '--help']).command).toBe('help');
    expect(parseCli(['-v']).command).toBe('version');
  });

  it('rejects unknown commands, options and bad values', () => {
    expect(() => parseCli(['deploy'])).toThrow(/Unknown command/);
    expect(() => parseCli(['--colour'])).toThrow();
    expect(() => parseCli(['--port', 'abc'])).toThrow(/number/);
    expect(() => parseCli(['--log-level', 'loud'])).toThrow(/log-level/);
    expect(() => parseCli(['--log-format', 'xml'])).toThrow(/pretty or json/);
  });

  it('takes an action only for service (0024)', () => {
    expect(parseCli(['service', 'install'])).toMatchObject({ command: 'service', action: 'install' });
    expect(() => parseCli(['service'])).toThrow(/needs an action/);
    expect(() => parseCli(['logs', 'extra'])).toThrow(/Unexpected argument/);
  });
});

describe('factory service (0024)', () => {
  it('writes a unit that restarts the same command, with the PATH and home it was installed with', () => {
    const unit = serviceUnit({
      command: ['/usr/bin/node', '--import', 'file:///a b/loader.mjs', '/src/bin.ts'],
      home: '/h/.factory',
      path: '/usr/bin:/h/.local/bin',
    });
    expect(unit).toContain(
      'ExecStart=/usr/bin/node --import "file:///a b/loader.mjs" /src/bin.ts start --no-open --log-format json',
    );
    expect(unit).toContain('Environment=FACTORY_HOME=/h/.factory');
    expect(unit).toContain('Environment=PATH=/usr/bin:/h/.local/bin');
    expect(unit).toContain('Restart=always');
    expect(serviceUnit({ command: ['/n'], home: '/h/100%', path: '' })).toContain('FACTORY_HOME=/h/100%%');
  });

  it('installs and uninstalls through systemctl --user', () => {
    const calls: string[] = [];
    const run = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args].join(' '));
      return '';
    };
    const unitFile = join(tmp('svc-'), 'user', SERVICE_NAME);
    runService('install', { home: '/h', out: quiet, run, unitFile, command: ['/usr/bin/node', '/b.js'] });
    expect(readFileSync(unitFile, 'utf8')).toContain('ExecStart=/usr/bin/node /b.js start');
    expect(calls).toEqual([
      'systemctl --user daemon-reload',
      `systemctl --user enable --now ${SERVICE_NAME}`,
    ]);
    calls.length = 0;
    runService('uninstall', { home: '/h', out: quiet, run, unitFile });
    expect(calls).toEqual([
      `systemctl --user disable --now ${SERVICE_NAME}`,
      'systemctl --user daemon-reload',
    ]);
    expect(() => statSync(unitFile)).toThrow();
    expect(() => runService('restart', { home: '/h', out: quiet, run, unitFile })).toThrow(
      /Unknown service action/,
    );
  });
});

describe('factory.env', () => {
  it('is created once with generated secrets, owner-only', () => {
    const home = join(tmp('factory-home-'), 'nested');
    const first = ensureEnvFile(home);
    expect(first.created).toBe(true);
    const env = readEnvFile(first.file);
    expect(Buffer.from(env.FACTORY_SECRET_KEY!, 'base64')).toHaveLength(32);
    expect(env.FACTORY_ADMIN_TOKEN!.length).toBeGreaterThan(20);
    expect(statSync(first.file).mode & 0o777).toBe(0o600);
    expect(ensureEnvFile(home).created).toBe(false);
    expect(readEnvFile(first.file)).toEqual(env);
  });

  it('updates and removes keys, keeping comments and quoting values', () => {
    const file = join(tmp('factory-env-'), 'factory.env');
    writeFileSync(file, '# keep me\nA=1\nB=2\n');
    writeEnvValues(file, { A: '3', B: null, C: 'has space #' });
    expect(readFileSync(file, 'utf8')).toBe('# keep me\nA=3\nC="has space #"\n');
    expect(readEnvFile(file)).toEqual({ A: '3', C: 'has space #' });
  });

  it('takes FACTORY_* from the environment but never an ambient DATABASE_URL or cwd .env', () => {
    const home = tmp('factory-home-');
    writeEnvValues(join(home, 'factory.env'), { FACTORY_ADMIN_TOKEN: 'file', LOG_LEVEL: 'warn' });
    const extra = join(home, 'extra.env');
    writeFileSync(extra, 'FACTORY_PG_PORT=7444\n');
    const s = loadSettings(home, {
      envFile: extra,
      env: { DATABASE_URL: 'postgres://their/app', FACTORY_ADMIN_TOKEN: 'process', PATH: '/bin' },
    });
    expect(s).toEqual({ FACTORY_ADMIN_TOKEN: 'process', LOG_LEVEL: 'warn', FACTORY_PG_PORT: '7444' });
    expect(databaseUrlFrom(s)).toBeNull();
    expect(databaseUrlFrom({ ...s, DATABASE_URL: 'from-file' })).toBe('from-file');
    expect(databaseUrlFrom({ DATABASE_URL: 'from-file', FACTORY_DATABASE_URL: 'factory' })).toBe('factory');
    expect(databaseUrlFrom({ FACTORY_DATABASE_URL: 'factory' }, 'flag')).toBe('flag');
  });

  it('resolves the home folder from the flag, FACTORY_HOME or ~/.factory', () => {
    expect(resolveHome('/x/y', {})).toBe('/x/y');
    expect(resolveHome(undefined, { FACTORY_HOME: '/srv/f' })).toBe('/srv/f');
    expect(resolveHome(undefined, {})).toMatch(/\.factory$/);
  });
});

describe('factory init', () => {
  it('writes a project file the orchestrator accepts', () => {
    const text = projectYaml({
      owner: 'acme',
      repo: 'Web.App',
      label: 'ai',
      branch: 'trunk',
      test: 'npm test',
    });
    const config = parseFactoryConfig(text);
    expect(config).toMatchObject({
      project: { slug: 'web-app', name: 'Web.App', default_branch: 'trunk' },
      bindings: { github: { owner: 'acme', repo: 'Web.App' } },
      triggers: { label: 'ai' },
      checks: { test: 'npm test' },
    });
    expect(slugify('---')).toBe('project');
  });

  it('with --yes uses the gh login token and defaults', async () => {
    const home = tmp('factory-init-');
    const r = await runInit({
      home,
      yes: true,
      repo: 'acme/shop',
      out: quiet,
      exec: async (_bin, args) => (args[1] === 'token' ? 'gho_fromgh\n' : 'octocat\n'),
    });
    expect(r.projectFile).toBe(join(home, 'factory.yaml'));
    expect(parseFactoryConfig(readFileSync(r.projectFile!, 'utf8')).triggers.label).toBe('factory');
    expect(readEnvFile(r.envFile)).toMatchObject({ FACTORY_GITHUB_TOKEN: 'gho_fromgh' });
  });

  it('asks for the database, port, Jev key and project interactively', async () => {
    const home = tmp('factory-init-');
    const answers: Record<string, string> = {
      Database: 'built-in',
      'Console port': '7400',
      'Jev API key': 'jev_k',
      'GitHub repository': 'acme/api',
      'Use your GitHub CLI login': 'n',
      'GitHub token': 'ghp_pasted',
      'Trigger label': '',
      'Default branch': 'develop',
      'Test command': 'pnpm test',
    };
    const asked: string[] = [];
    const ask: Ask = async (q, fallback) => {
      const key = Object.keys(answers).find((k) => q.includes(k));
      asked.push(key ?? q);
      return (key && answers[key]) || fallback || '';
    };
    const r = await runInit({ home, ask, out: quiet, exec: async () => 'gho_x' });
    expect(asked).toEqual(Object.keys(answers));
    expect(readEnvFile(r.envFile)).toMatchObject({
      FACTORY_BIND: '127.0.0.1:7400',
      JEV_API_KEY: 'jev_k',
      FACTORY_GITHUB_TOKEN: 'ghp_pasted',
    });
    const config = parseFactoryConfig(readFileSync(r.projectFile!, 'utf8'));
    expect(config).toMatchObject({
      project: { slug: 'api', default_branch: 'develop' },
      triggers: { label: 'factory' },
      checks: { test: 'pnpm test' },
    });
  });

  it('refuses a repository that is not owner/repo', async () => {
    await expect(
      runInit({ home: tmp('factory-init-'), yes: true, repo: 'shop', out: quiet }),
    ).rejects.toThrow(/owner\/repo/);
  });
});

describe('factory logs', () => {
  const line = (level: number, msg: string) =>
    `${JSON.stringify({ level, time: '2026-10-26T01:00:00.000Z', service: 'orchestrator', msg })}\n`;

  it('formats JSON lines readably, filters by level and passes other text through', () => {
    const fmt = logFormatter({ level: 'warn' });
    expect(fmt(line(30, 'quiet'))).toBeNull();
    expect(fmt(line(50, 'boom'))).toMatch(/ERROR.*boom/);
    expect(fmt('plain text')).toBe('plain text');
    expect(logFormatter({ json: true })(line(30, 'raw').trim())).toBe(line(30, 'raw').trim());
  });

  it('prints the last lines, then follows new ones', async () => {
    const file = join(tmp('factory-logs-'), 'factory.log');
    writeFileSync(file, line(30, 'one') + line(30, 'two') + line(30, 'three'));
    const seen: string[] = [];
    const ac = new AbortController();
    const done = runLogs({
      file,
      lines: 2,
      follow: true,
      json: true,
      write: (s) => seen.push(s),
      signal: ac.signal,
    });
    await new Promise((r) => setTimeout(r, 100));
    appendFileSync(file, line(30, 'four'));
    await new Promise((r) => setTimeout(r, 700));
    ac.abort();
    await done;
    expect(seen.map((s) => JSON.parse(s).msg)).toEqual(['two', 'three', 'four']);
  });

  it('says so when there is no log file yet', async () => {
    await expect(runLogs({ file: join(tmp('factory-logs-'), 'none.log') })).rejects.toThrow(/No log file/);
  });
});

describe('assets and platforms', () => {
  it('finds the seed config, migrations and console in the repository', () => {
    const a = findAssets(join(import.meta.dirname, '../src'));
    expect(a.packaged).toBe(false);
    expect(a.configDir).toMatch(/\/config$/);
    expect(a.migrationsDir).toMatch(/packages\/db\/drizzle$/);
    expect(a.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('maps the platform to the embedded Postgres package', () => {
    expect(platformPackage('linux', 'x64')).toBe('@embedded-postgres/linux-x64');
    expect(platformPackage('win32', 'x64')).toBe('@embedded-postgres/windows-x64');
    expect(platformPackage('darwin', 'arm64')).toBe('@embedded-postgres/darwin-arm64');
  });
});
