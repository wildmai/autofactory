// Decision 0010: the CLIs run with the operator's own Claude and Codex configuration and login.
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeBin } from '@factory/fake-harness';
import { parse as parseToml } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import {
  CodexAdapter,
  type RunPaths,
  type RunRequest,
  claudeSettingsFiles,
  claudeSettingsRules,
  cleanupRunSecrets,
  codexEnvKeys,
  materializeClaude,
  materializeCodex,
  namedEnv,
  passthroughEnv,
  runPaths,
  writeBackLogins,
} from '../src/index';
import { request, role, tmp } from './helpers';

const noSecrets = async () => '';
const container = { image: 'factory-runner:local', network: 'bridge' };

function codexHome(): string {
  const home = tmp('codex-home-');
  writeFileSync(
    join(home, 'config.toml'),
    'model = "o4-mini"\nmodel_provider = "gateway"\n[model_providers.gateway]\nname = "G"\nbase_url = "https://llm.internal/v1"\nenv_key = "GATEWAY_KEY"\n',
  );
  writeFileSync(join(home, 'auth.json'), '{"tokens":{"refresh_token":"r1"}}');
  return home;
}

function claudeDir(): { dir: string; json: string } {
  const dir = tmp('claude-dir-');
  writeFileSync(join(dir, 'settings.json'), '{"env":{"ANTHROPIC_BASE_URL":"https://gw"},"model":"opus"}');
  writeFileSync(join(dir, '.credentials.json'), '{"claudeAiOauth":{"refreshToken":"r1"}}');
  const json = join(tmp(), '.claude.json');
  writeFileSync(json, '{"hasCompletedOnboarding":true}');
  return { dir, json };
}

describe('passthroughEnv', () => {
  it('passes model-provider settings and proxies, never factory or tracker secrets', () => {
    const env = passthroughEnv(
      {
        PATH: '/bin',
        HOME: '/home/u',
        ANTHROPIC_BASE_URL: 'https://gw',
        CLAUDE_CODE_USE_BEDROCK: '1',
        OPENAI_BASE_URL: 'https://o',
        HTTPS_PROXY: 'http://proxy:3128',
        GATEWAY_KEY: 'k',
        CODEX_HOME: '/home/u/.codex',
        FACTORY_ADMIN_TOKEN: 'x',
        FACTORY_SECRET_KEY: 'x',
        JEV_API_KEY: 'x',
        DATABASE_URL: 'x',
        GITHUB_TOKEN: 'x',
        GH_TOKEN: 'x',
        LINEAR_API_KEY: 'x',
      },
      ['GATEWAY_KEY'],
    );
    expect(Object.keys(env).sort()).toEqual(
      [
        'ANTHROPIC_BASE_URL',
        'CLAUDE_CODE_USE_BEDROCK',
        'GATEWAY_KEY',
        // 0081: no GitHub login (0035 passed GH_TOKEN); gh reads go through the factory's broker.
        'HOME',
        'HTTPS_PROXY',
        'OPENAI_BASE_URL',
        'PATH',
      ].sort(),
    );
  });

  it('adds the names a project lists, never factory secrets, matching case on Windows only (0035)', () => {
    const source = {
      SENTRY_TOKEN: 'g',
      // Docs/decisions/0086: gh reads GITHUB_TOKEN as a login, so it is dropped like GH_TOKEN.
      GITHUB_TOKEN: 'x',
      npm_token: 'n',
      FACTORY_GITHUB_TOKEN: 'f',
      JEV_API_KEY: 'j',
      DATABASE_URL: 'd',
    };
    const names = [
      'SENTRY_TOKEN',
      'GITHUB_TOKEN',
      'NPM_TOKEN',
      'FACTORY_GITHUB_TOKEN',
      'JEV_API_KEY',
      'DATABASE_URL',
      'MISSING',
    ];
    expect(namedEnv(names, source, 'linux')).toEqual({ SENTRY_TOKEN: 'g' });
    expect(namedEnv(names, source, 'win32')).toEqual({ SENTRY_TOKEN: 'g', npm_token: 'n' });
    expect(namedEnv(['factory_github_token'], source, 'win32')).toEqual({});
  });

  it('reads provider key names from a Codex config', () => {
    expect(codexEnvKeys({ model_providers: { a: { env_key: 'A_KEY' }, b: { name: 'no key' } } })).toEqual([
      'A_KEY',
    ]);
    expect(codexEnvKeys({})).toEqual([]);
  });
});

describe('Codex with the operator config', () => {
  it('merges ~/.codex/config.toml, links the login and shares sessions across runs', async () => {
    const operator = { codexHome: codexHome() };
    const factoryHome = tmp();
    const run = async (runId: string): Promise<RunPaths> => {
      const paths = runPaths(factoryHome, runId);
      await materializeCodex(request('/w', { runId, role: role({ harness: 'codex' }) }), paths, noSecrets, {
        operator,
      });
      return paths;
    };
    const a = await run('r1');
    const config = parseToml(readFileSync(join(a.codexHome, 'config.toml'), 'utf8'));
    expect(config).toMatchObject({
      model: 'o4-mini',
      model_provider: 'gateway',
      approval_policy: 'never',
      sandbox_workspace_write: { network_access: false },
    });
    expect(readlinkSync(join(a.codexHome, 'auth.json'))).toBe(join(operator.codexHome, 'auth.json'));

    // A session written by one run is there for the next run's `codex exec resume`.
    mkdirSync(join(a.codexHome, 'sessions', '2026', '10', '23'), { recursive: true });
    writeFileSync(join(a.codexHome, 'sessions', '2026', '10', '23', 'rollout-th1.jsonl'), '{}');
    const b = await run('r2');
    expect(existsSync(join(b.codexHome, 'sessions', '2026', '10', '23', 'rollout-th1.jsonl'))).toBe(true);

    cleanupRunSecrets(a);
    expect(existsSync(join(a.codexHome, 'auth.json'))).toBe(false);
    expect(existsSync(join(operator.codexHome, 'auth.json'))).toBe(true);
  });

  it('passes the env_key the operator config names to codex', () => {
    class Probe extends CodexAdapter {
      env(req: RunRequest, paths: RunPaths) {
        return this.childEnv(req, paths);
      }
    }
    process.env.GATEWAY_KEY = 'gk';
    try {
      const a = new Probe({
        bin: fakeBin('codex'),
        factoryHome: tmp(),
        operator: { codexHome: codexHome() },
      });
      const paths = runPaths(tmp(), 'r1');
      const env = a.env(request('/w'), paths);
      expect(env).toMatchObject({ GATEWAY_KEY: 'gk', CODEX_HOME: paths.codexHome });
    } finally {
      Reflect.deleteProperty(process.env, 'GATEWAY_KEY');
    }
  });
});

describe('container runs get portable copies of the operator config', () => {
  it('copies Claude settings, state and login, and writes a refreshed login back', async () => {
    const { dir, json } = claudeDir();
    const paths = runPaths(tmp(), 'r1');
    await materializeClaude(request(tmp(), { container }), paths, noSecrets, 'prompt', {
      claudeDir: dir,
      claudeJson: json,
    });
    const copy = (f: string) => readFileSync(join(paths.claudeConfigDir, f), 'utf8');
    expect(JSON.parse(copy('settings.json'))).toMatchObject({ model: 'opus' });
    expect(JSON.parse(copy('.claude.json'))).toEqual({ hasCompletedOnboarding: true });
    const credentials = lstatSync(join(paths.claudeConfigDir, '.credentials.json'));
    expect(credentials.isFile()).toBe(true);
    if (process.platform !== 'win32') expect(credentials.mode & 0o777).toBe(0o600);

    // The CLI refreshed its token inside the container: the operator's file gets the new one.
    writeFileSync(
      join(paths.claudeConfigDir, '.credentials.json'),
      '{"claudeAiOauth":{"refreshToken":"r2"}}',
    );
    writeBackLogins(paths, { claudeDir: dir, codexHome: tmp() });
    expect(readFileSync(join(dir, '.credentials.json'), 'utf8')).toContain('r2');
    cleanupRunSecrets(paths);
    expect(existsSync(paths.claudeConfigDir)).toBe(false);
  });

  it('keeps a newer login on the host instead of overwriting it', async () => {
    const operator = { codexHome: codexHome() };
    const paths = runPaths(tmp(), 'r1');
    await materializeCodex(
      request(tmp(), { container, role: role({ harness: 'codex' }) }),
      paths,
      noSecrets,
      {
        operator,
      },
    );
    expect(lstatSync(join(paths.codexHome, 'auth.json')).isSymbolicLink()).toBe(false);
    writeFileSync(join(paths.codexHome, 'auth.json'), '{"tokens":{"refresh_token":"from-run"}}');
    writeFileSync(join(operator.codexHome, 'auth.json'), '{"tokens":{"refresh_token":"host-relogin"}}');
    writeBackLogins(paths, { ...operator, claudeDir: tmp() });
    expect(readFileSync(join(operator.codexHome, 'auth.json'), 'utf8')).toContain('host-relogin');
  });

  it('runs locally without copies: the CLI reads the operator config itself', async () => {
    const { dir, json } = claudeDir();
    const paths = runPaths(tmp(), 'r1');
    await materializeClaude(request(tmp()), paths, noSecrets, 'prompt', { claudeDir: dir, claudeJson: json });
    expect(existsSync(paths.claudeConfigDir)).toBe(false);
  });
});

describe('passthroughEnv on Windows (docs/decisions/0032)', () => {
  const windows = {
    Path: 'C:\\Windows\\system32;C:\\Users\\me\\.local\\bin',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    SystemRoot: 'C:\\Windows',
    USERPROFILE: 'C:\\Users\\me',
    APPDATA: 'C:\\Users\\me\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
    TEMP: 'C:\\Users\\me\\AppData\\Local\\Temp',
    ComSpec: 'C:\\Windows\\system32\\cmd.exe',
    Anthropic_Base_Url: 'https://gateway.example',
    FACTORY_SECRET_KEY: 'never',
    JEV_API_KEY: 'never',
    Codex_Home: 'never',
  };

  it('passes the Windows basics and PATH whatever its case, but still no factory secrets', () => {
    const env = passthroughEnv(windows, [], 'win32');
    expect(Object.keys(env).sort()).toEqual(
      [
        'APPDATA',
        'Anthropic_Base_Url',
        'ComSpec',
        'LOCALAPPDATA',
        'PATHEXT',
        'Path',
        'SystemRoot',
        'TEMP',
        'USERPROFILE',
      ].sort(),
    );
  });

  it('keeps names case-sensitive elsewhere', () => {
    expect(passthroughEnv({ Path: '/bin', PATH: '/usr/bin' }, [], 'linux')).toEqual({ PATH: '/usr/bin' });
  });
});

describe('Claude Code settings outside the factory (decision 0038)', () => {
  it('names the operator, managed and repository settings files', () => {
    expect(claudeSettingsFiles('/w/repo', 'linux', { CLAUDE_CONFIG_DIR: '/c' })).toEqual([
      join('/c', 'settings.json'),
      '/etc/claude-code/managed-settings.json',
      join('/w/repo', '.claude', 'settings.json'),
      join('/w/repo', '.claude', 'settings.local.json'),
    ]);
    const win = claudeSettingsFiles(null, 'win32', { CLAUDE_CONFIG_DIR: '/c', ProgramData: 'D:/PD' });
    expect(win).toContain(join('D:/PD', 'ClaudeCode', 'managed-settings.json'));
    expect(win).toHaveLength(3);
  });

  it('reads their deny and ask rules and skips files it cannot read', () => {
    const dir = tmp('claude-settings-');
    writeFileSync(
      join(dir, 'a.json'),
      JSON.stringify({ permissions: { allow: ['Read'], deny: ['Glob', 7], ask: ['WebFetch'] } }),
    );
    writeFileSync(join(dir, 'b.json'), '{ not json');
    expect(claudeSettingsRules([join(dir, 'a.json'), join(dir, 'b.json'), join(dir, 'none.json')])).toEqual([
      { file: join(dir, 'a.json'), kind: 'deny', rule: 'Glob' },
      { file: join(dir, 'a.json'), kind: 'ask', rule: 'WebFetch' },
    ]);
  });
});
