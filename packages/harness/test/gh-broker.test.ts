// Docs/decisions/0081: an agent run holds no GitHub login; a local run's gh goes through the factory's broker.
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter, type GhBrokerLink, namedEnv, withoutGhLogin } from '../src/index';
import { gitRepo, request, tmp, validReport } from './helpers';

describe('the agent environment', () => {
  it('drops every GitHub login, points gh at an empty config, and puts the shim first on PATH', () => {
    const run = tmp();
    const env = withoutGhLogin(
      {
        PATH: '/usr/bin',
        GH_TOKEN: 't',
        gh_enterprise_token: 'e',
        GH_CONFIG_DIR: '/home/u/.config/gh',
        HOME: '/h',
      },
      run,
      '/run/gh-bin',
    );
    expect(env).toEqual({
      PATH: `/run/gh-bin${delimiter}/usr/bin`,
      HOME: '/h',
      GH_CONFIG_DIR: join(run, 'gh-config'),
    });
    // Windows spells it Path.
    expect(withoutGhLogin({ Path: 'C:\\bin' }, run, 'C:\\run\\gh-bin').Path).toBe(
      `C:\\run\\gh-bin${delimiter}C:\\bin`,
    );
    expect(withoutGhLogin({ PATH: '/usr/bin' }, run, null).PATH).toBe('/usr/bin');
  });

  it('ignores a GitHub login a project names for its agents', () => {
    expect(namedEnv(['GH_TOKEN', 'NPM_TOKEN'], { GH_TOKEN: 'g', NPM_TOKEN: 'n' }, 'linux')).toEqual({
      NPM_TOKEN: 'n',
    });
  });
});

/** A stand-in for claude: writes its environment to ENV_DUMP and returns a valid report. */
function envDumpingClaude(): string {
  const bin = join(tmp(), 'claude.mjs');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import * as fs from 'node:fs';
if (process.argv.includes('--version')) { console.log('2.1.326 (Claude Code)'); process.exit(0); }
fs.readFileSync(0, 'utf8');
fs.writeFileSync(process.env.ENV_DUMP, JSON.stringify(process.env));
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'system', subtype: 'init', session_id: 's1' });
out({ type: 'result', subtype: 'success', is_error: false, session_id: 's1', total_cost_usd: 0.01, usage: {}, structured_output: ${JSON.stringify(validReport)} });
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

describe('a run with the broker', () => {
  it('opens a capability for the run, gives the agent the shim and no login, and closes it after', async () => {
    const calls: string[] = [];
    const broker: GhBrokerLink = {
      open: (runId, cwd) => {
        calls.push(`open ${runId} ${cwd}`);
        return { url: 'http://127.0.0.1:9/internal/gh', token: 'cap' };
      },
      close: (runId) => calls.push(`close ${runId}`),
    };
    const dump = join(tmp(), 'env.json');
    const adapter = new ClaudeCodeAdapter({
      bin: envDumpingClaude(),
      factoryHome: tmp(),
      ghBroker: broker,
      baseEnv: { PATH: process.env.PATH ?? '', GH_TOKEN: 'operator', GH_CONFIG_DIR: '/home/u/.config/gh' },
    });
    const cwd = gitRepo();
    const r = await adapter.run(
      request(cwd, { runId: 'run-7', env: { ENV_DUMP: dump } }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status, r.error ?? '').toBe('succeeded');
    expect(calls).toEqual([`open run-7 ${cwd}`, 'close run-7']);
    const env = JSON.parse(readFileSync(dump, 'utf8')) as Record<string, string>;
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.GH_CONFIG_DIR).toMatch(/gh-config$/);
    const shim = env.PATH!.split(delimiter)[0]!;
    expect(existsSync(join(shim, 'gh'))).toBe(true);
    expect(JSON.parse(readFileSync(join(shim, 'gh-broker.json'), 'utf8'))).toEqual({
      url: 'http://127.0.0.1:9/internal/gh',
      token: 'cap',
    });
  });
});
