import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { type Server, createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { parseFactoryConfig } from '@factory/registry';
import { describe, expect, it } from 'vitest';
import {
  agentFilesOn,
  databaseUrlFrom,
  ensureEnvFile,
  hasGithubToken,
  loadSettings,
  projectFolder,
  projectFolders,
  projectTokens,
  readEnvFile,
  resolveHome,
  withFolderSlug,
  writeEnvValues,
} from '../src/home';
import { type Ask, projectYaml, runInit, slugify } from '../src/init';
import { logFormatter, runLogs } from '../src/logs';
import { parseCli } from '../src/main';
import { findAssets } from '../src/paths';
import { platformPackage } from '../src/postgres';
import { printer } from '../src/print';
import { SERVICE_NAME, runService, serviceUnit, unitHome } from '../src/service';
import { assertRemovableHome, runUninstall } from '../src/uninstall';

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

describe('factory uninstall (0041)', () => {
  // A port nothing answers on, so these never see a factory running on this machine.
  const port = 1;
  const setup = (unitHomeDir?: string) => {
    const home = tmp('factory-home-');
    writeFileSync(join(home, 'factory.env'), 'FACTORY_ADMIN_TOKEN=x\n');
    mkdirSync(join(home, 'workspaces'));
    const unitFile = join(tmp('svc-'), 'user', SERVICE_NAME);
    if (unitHomeDir !== undefined) {
      mkdirSync(dirname(unitFile), { recursive: true });
      writeFileSync(unitFile, serviceUnit({ command: ['/n'], home: unitHomeDir || home, path: '' }));
    }
    const calls: string[] = [];
    const run = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args].join(' '));
      return '';
    };
    return { home, unitFile, calls, run, settings: {}, port, out: quiet };
  };
  const removal = [`systemctl --user disable --now ${SERVICE_NAME}`, 'systemctl --user daemon-reload'];

  it('accepts the flags and no extra argument', () => {
    expect(parseCli(['uninstall', '--yes', '--keep-data']).values).toMatchObject({
      yes: true,
      'keep-data': true,
    });
    expect(() => parseCli(['uninstall', 'now'])).toThrow(/Unexpected argument/);
  });

  it('reads the home back from the unit, however it was quoted', () => {
    const of = (home: string) => unitHome(serviceUnit({ command: ['/n'], home, path: '' }));
    expect(of('/h/.factory')).toBe('/h/.factory');
    expect(of('/h/my factory')).toBe('/h/my factory');
    expect(of('/h/100%')).toBe('/h/100%');
    expect(unitHome('[Service]\nType=simple\n')).toBeNull();
  });

  it('removes the service and the home folder with --yes', async () => {
    const s = setup('');
    expect(await runUninstall({ ...s, yes: true })).toBe(0);
    expect(s.calls).toEqual(removal);
    expect(existsSync(s.unitFile)).toBe(false);
    expect(existsSync(s.home)).toBe(false);
  });

  it('asks first, and changes nothing unless told yes', async () => {
    const s = setup('');
    expect(await runUninstall({ ...s, ask: async () => '' })).toBe(0);
    expect(await runUninstall({ ...s, ask: async () => 'no' })).toBe(0);
    expect(s.calls).toEqual([]);
    expect(existsSync(s.unitFile)).toBe(true);
    expect(existsSync(s.home)).toBe(true);
    await runUninstall({ ...s, ask: async () => 'y' });
    expect(existsSync(s.home)).toBe(false);
  });

  it('refuses to delete without a terminal or --yes', async () => {
    const s = setup('');
    await expect(runUninstall(s)).rejects.toThrow(/--yes/);
    expect(s.calls).toEqual([]);
    expect(existsSync(s.home)).toBe(true);
  });

  it('with --keep-data removes the service, keeps the folder and does not ask', async () => {
    const s = setup('');
    expect(await runUninstall({ ...s, keepData: true })).toBe(0);
    expect(s.calls).toEqual(removal);
    expect(existsSync(join(s.home, 'factory.env'))).toBe(true);
  });

  it('leaves a service that runs another home alone', async () => {
    const s = setup('/somewhere/else');
    const lines: string[] = [];
    await runUninstall({ ...s, yes: true, out: printer((l) => lines.push(l)) });
    expect(s.calls).toEqual([]);
    expect(existsSync(s.unitFile)).toBe(true);
    expect(lines.join('\n')).toContain('/somewhere/else');
    expect(existsSync(s.home)).toBe(false);
  });

  it('keeps everything while a factory answers on its port', async () => {
    const s = setup();
    const server: Server = createServer((_req, res) => res.end('{"ok":true}'));
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port: running } = server.address() as { port: number };
    try {
      await expect(runUninstall({ ...s, yes: true, port: running })).rejects.toThrow(/is running at/);
      expect(existsSync(s.home)).toBe(true);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it('warns that stored tokens need the key when the database is external, and leaves it alone', async () => {
    const s = setup();
    const lines: string[] = [];
    await runUninstall({
      ...s,
      yes: true,
      settings: { FACTORY_DATABASE_URL: 'postgres://u:secret@db:5432/f' },
      out: printer((l) => lines.push(l)),
    });
    const text = lines.join('\n');
    expect(text).toContain('FACTORY_SECRET_KEY');
    expect(text).not.toContain('secret@');
  });

  it('refuses a folder that holds the home folder or is not a factory home', async () => {
    expect(() => assertRemovableHome(parse(homedir()).root)).toThrow(/holds your home folder/);
    expect(() => assertRemovableHome(homedir())).toThrow(/holds your home folder/);
    const other = tmp('not-factory-');
    writeFileSync(join(other, 'precious.txt'), 'x');
    expect(() => assertRemovableHome(other)).toThrow(/not a factory home/);
    const s = setup();
    await expect(runUninstall({ ...s, home: other, yes: true })).rejects.toThrow(/not a factory home/);
    expect(existsSync(join(other, 'precious.txt'))).toBe(true);
  });

  it('has nothing to do on a machine without a home or service, and names the npm package', async () => {
    const s = setup();
    const lines: string[] = [];
    const home = join(s.home, 'missing');
    await runUninstall({ ...s, home, packaged: true, out: printer((l) => lines.push(l)) });
    expect(lines.join('\n')).toContain('Nothing to remove');
    expect(lines.join('\n')).toContain('npm uninstall -g autofactory');
  });
});

describe('factory.env', () => {
  it('is created once with generated secrets, owner-only', () => {
    const home = join(tmp('factory-home-'), 'nested');
    const first = ensureEnvFile(home);
    expect(first.created).toBe(true);
    const env = readEnvFile(first.file);
    expect(Buffer.from(env.FACTORY_SECRET_KEY!, 'base64')).toHaveLength(32);
    expect(env.FACTORY_ADMIN_TOKEN).toBeUndefined();
    expect(statSync(first.file).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600);
    expect(ensureEnvFile(home).created).toBe(false);
    expect(readEnvFile(first.file)).toEqual(env);
  });

  it.each(['', 'configured-token'])('preserves an explicit admin token setting (%j)', (token) => {
    const home = tmp('factory-home-');
    writeEnvValues(join(home, 'factory.env'), { FACTORY_ADMIN_TOKEN: token });
    ensureEnvFile(home);
    expect(readEnvFile(join(home, 'factory.env')).FACTORY_ADMIN_TOKEN).toBe(token);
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
    expect(resolveHome('/x/y', {})).toBe(resolve('/x/y'));
    expect(resolveHome(undefined, { FACTORY_HOME: '/srv/f' })).toBe(resolve('/srv/f'));
    expect(resolveHome(undefined, {})).toMatch(/\.factory$/);
  });

  it('writes agent files only from the default home unless told to (0128)', () => {
    const def = resolveHome(undefined, {});
    expect(agentFilesOn(undefined, def, {})).toBe(true);
    expect(agentFilesOn(undefined, def, { FACTORY_HOME: '/srv/f' })).toBe(true);
    expect(agentFilesOn(undefined, '/srv/f', { FACTORY_HOME: '/srv/f' })).toBe(false);
    expect(agentFilesOn('1', '/srv/f', {})).toBe(true);
    expect(agentFilesOn('0', def, {})).toBe(false);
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
    // Docs/decisions/0057: the project gets its own folder, and its token stays in that folder.
    expect(r.projectFile).toBe(join(home, 'projects', 'shop', 'factory.yaml'));
    expect(parseFactoryConfig(readFileSync(r.projectFile!, 'utf8')).triggers.label).toBe('factory');
    expect(readEnvFile(join(home, 'projects', 'shop', 'project.env'))).toEqual({
      FACTORY_GITHUB_TOKEN: 'gho_fromgh',
    });
    expect(readEnvFile(r.envFile).FACTORY_GITHUB_TOKEN).toBeUndefined();

    // Run again with another repository: a second project, the first one and the instance secrets kept.
    const secret = readEnvFile(r.envFile).FACTORY_SECRET_KEY;
    await runInit({
      home,
      yes: true,
      repo: 'acme/blog',
      token: 'ghp_blog',
      out: quiet,
      exec: async () => null,
    });
    expect(projectFolders(home).map((f) => f.slug)).toEqual(['blog', 'shop']);
    expect(projectTokens(projectFolder(home, 'blog'), {}).github).toBe('ghp_blog');
    expect(projectTokens(projectFolder(home, 'shop'), {}).github).toBe('gho_fromgh');
    expect(readEnvFile(r.envFile).FACTORY_SECRET_KEY).toBe(secret);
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
    expect(readEnvFile(r.envFile)).toMatchObject({ FACTORY_BIND: '127.0.0.1:7400', JEV_API_KEY: 'jev_k' });
    expect(readEnvFile(join(home, 'projects', 'api', 'project.env'))).toEqual({
      FACTORY_GITHUB_TOKEN: 'ghp_pasted',
    });
    const config = parseFactoryConfig(readFileSync(r.projectFile!, 'utf8'));
    expect(config).toMatchObject({
      project: { slug: 'api', default_branch: 'develop' },
      triggers: { label: 'factory' },
      checks: { test: 'pnpm test' },
    });
  });

  it('names a project folder by its slug, and takes tokens from it before factory.env (0057)', () => {
    expect(withFolderSlug('project: { name: Shop }\n', 'shop')).toContain('slug: shop');
    const same = 'project: { slug: shop, name: Shop }\n';
    expect(withFolderSlug(same, 'shop')).toBe(same);
    expect(() => withFolderSlug('project: { slug: other }\n', 'shop')).toThrow(
      /"other", but the folder is "shop"/,
    );

    const home = tmp('factory-home-');
    const shop = projectFolder(home, 'shop');
    mkdirSync(shop.dir, { recursive: true });
    mkdirSync(join(home, 'projects', 'empty'));
    writeFileSync(shop.configFile, same);
    expect(projectFolders(home)).toEqual([shop]);
    const instance = { FACTORY_GITHUB_TOKEN: 'ghp_instance', FACTORY_LINEAR_TOKEN: 'lin_instance' };
    expect(projectTokens(shop, instance)).toEqual({ github: 'ghp_instance', linear: 'lin_instance' });
    expect(hasGithubToken(home, {})).toBe(false);
    writeFileSync(shop.envFile, 'FACTORY_GITHUB_TOKEN=ghp_shop\n');
    expect(projectTokens(shop, instance)).toEqual({ github: 'ghp_shop', linear: 'lin_instance' });
    expect(hasGithubToken(home, {})).toBe(true);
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
    expect(a.configDir).toBe(join(import.meta.dirname, '../../../config'));
    expect(a.migrationsDir).toBe(join(import.meta.dirname, '../../../packages/db/drizzle'));
    expect(a.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('maps the platform to the embedded Postgres package', () => {
    expect(platformPackage('linux', 'x64')).toBe('@embedded-postgres/linux-x64');
    expect(platformPackage('win32', 'x64')).toBe('@embedded-postgres/windows-x64');
    expect(platformPackage('darwin', 'arm64')).toBe('@embedded-postgres/darwin-arm64');
  });
});
