// Docs/decisions/0081: agents' gh reads go through the broker, with the operator's login; writes are refused.
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { GhBroker, ghRefusal } from '../src/gh-broker';

describe('which gh commands only read', () => {
  const reads = [
    ['--version'],
    ['pr', 'view', '12', '--json', 'title,body'],
    ['issue', 'list', '-R', 'acme/site', '--state', 'open'],
    ['issue', 'list', '--repo=acme/site', '-L5'],
    ['run', 'list', '-w', 'ci.yml'],
    ['pr', 'diff', '12'],
    ['pr', 'checks', '12'],
    ['repo', 'view', 'acme/site', '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name'],
    ['search', 'code', 'greet', '--repo', 'acme/site'],
    ['run', 'view', '42', '--log'],
    ['auth', 'status'],
    ['api', 'repos/acme/site/pulls?state=open'],
    ['api', '-X', 'GET', 'repos/acme/site'],
    ['api', '--method=get', 'repos/acme/site', '--paginate', '--jq', '.[].name'],
    ['api', 'graphql', '-f', 'query=query { viewer { login } }'],
  ];
  it.each(reads)('allows gh %s', (...argv) => expect(ghRefusal(argv)).toBeNull());

  const writes: Array<[string[], RegExp]> = [
    [['pr', 'merge', '12'], /could change GitHub/],
    [['pr', 'create', '--fill'], /could change GitHub/],
    [['issue', 'comment', '3', '-b', 'hi'], /could change GitHub/],
    [['repo', 'delete', 'acme/site', '--yes'], /could change GitHub/],
    [['auth', 'token'], /could change GitHub/],
    [['auth', 'status', '--show-token'], /login is not shown/],
    // Docs/decisions/0086: what the first parser let through.
    [['auth', 'status', '--show-token=true'], /login is not shown/],
    [['auth', 'status', '-at'], /separate flags/],
    [['auth', 'status', '-t'], /login is not shown/],
    [['pr', '--body', 'view', 'merge', '123', '--squash'], /first/],
    [['issue', '--title', 'list', 'create', '--body', 'x'], /first/],
    [['workflow', '--ref', 'view', 'run', 'deploy.yml'], /first/],
    [['-R', 'acme/site', 'issue', 'list'], /first/],
    [['api', '-p', 'graphql', 'repos/o/r/issues', '-X', 'POST', '-f', 'title=x'], /not a flag/],
    [['api', '--preview', 'x', 'repos/o/r'], /not a flag/],
    [['api', 'graphql', '-F', 'query=@/abs/m.graphql'], /inline, not from files/],
    [['api', 'graphql', '-f', 'query=  # hi\nmutation { x }'], /mutations/],
    [['api', 'graphql', '-f', 'query=query A { a } mutation B { b }'], /mutations/],
    [['api', 'graphql', '-f', 'query=subscription { x }'], /mutations/],
    [['api', 'graphql', '-f', 'variables=1'], /one `query`/],
    [['api', '--hostname', 'evil.example', 'user'], /not a flag/],
    [['api', 'https://evil.example/user'], /without URLs/],
    [['api', '//evil.example/user'], /by path/],
    [['api', 'user', 'repos/o/r'], /one endpoint/],
    [['api', '--verbose', 'user'], /not a flag/],
    [['issue', 'list', '-R', 'evil.example/acme/site'], /without a host/],
    [['pr', 'view', 'https://evil.example/o/r/pull/1'], /without URLs/],
    [['repo', 'view', 'evil.example/acme/site'], /without a host/],
    [['pr', 'checks', '12', '--watch'], /not a flag/],
    [['alias', 'set', 'x', 'pr merge'], /not one of the read commands/],
    [['secret', 'list'], /not one of the read commands/],
    [['api', '-X', 'POST', 'repos/acme/site/issues'], /changes GitHub/],
    [['api', '-XDELETE', 'repos/acme/site'], /changes GitHub/],
    [['api', '--method=PATCH', 'repos/acme/site'], /changes GitHub/],
    [['api', 'repos/acme/site/issues', '-f', 'title=x'], /fields make/],
    [['api', 'repos/acme/site/issues', '-ftitle=x'], /fields make/],
    [['api', 'repos/acme/site/issues', '--input', 'body.json'], /not files/],
    [['api', '-H', 'X-HTTP-Method-Override: DELETE', 'repos/acme/site'], /headers/],
    [['api', 'graphql', '-f', 'query=mutation { deleteRepository }'], /mutations/],
    [['api', 'graphql', '--input', 'q.json'], /not files/],
    [['run', 'view', '42', '-w'], /browser/],
    [['pr', 'view', '12', '--web'], /browser/],
  ];
  it.each(writes)('refuses gh %j', (argv, why) => expect(ghRefusal(argv)).toMatch(why));
});

/**
 * A stand-in for gh: prints its arguments, folder, repository and whether it holds a login, and exits with
 * GH_STUB_EXIT.
 */
function stubGh(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gh-stub-'));
  const bin = join(dir, 'gh.mjs');
  writeFileSync(
    bin,
    `console.log('args=' + process.argv.slice(2).join(' '));
console.log('cwd=' + process.cwd());
console.log('repo=' + (process.env.GH_REPO ?? ''));
console.log('token=' + (process.env.GH_TOKEN ? 'set' : ''));
console.log('factory=' + (process.env.FACTORY_ADMIN_TOKEN ? 'set' : ''));
process.exit(Number(process.env.GH_STUB_EXIT ?? 0));`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

describe('the broker', () => {
  const logger = pino({ level: 'silent' });
  const env = { PATH: process.env.PATH ?? '', GH_TOKEN: 'operator-login', FACTORY_ADMIN_TOKEN: 'secret' };

  it("runs a read with the operator's login and the run's repository, outside the agent's folder, never with the factory's secrets", async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'wt-'));
    const broker = new GhBroker({
      url: () => 'http://127.0.0.1:1/internal/gh',
      ghBin: stubGh(),
      logger,
      env,
      repoFor: async (runId) => (runId === 'run-1' ? 'acme/site' : null),
    });
    const grant = broker.open('run-1', cwd)!;
    expect(grant.url).toBe('http://127.0.0.1:1/internal/gh');
    const r = (await broker.call(grant.token, ['pr', 'view', '12']))!;
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('args=pr view 12');
    // Docs/decisions/0086: not in the agent's folder, whose git config the agent writes.
    expect(r.stdout).not.toContain(`cwd=${cwd}`);
    expect(r.stdout).toMatch(/cwd=.*factory-gh-/);
    expect(r.stdout).toContain('repo=acme/site');
    expect(r.stdout).toContain('token=set');
    expect(r.stdout).toContain('factory=\n');
  });

  it('refuses a write without running gh, and passes on gh’s own failure', async () => {
    const broker = new GhBroker({
      url: () => 'http://x',
      ghBin: stubGh(),
      logger,
      env: { ...env, GH_STUB_EXIT: '4' },
    });
    const { token } = broker.open('run-1', tmpdir())!;
    expect(await broker.call(token, ['pr', 'merge', '12'])).toMatchObject({ code: 1, stdout: '' });
    expect((await broker.call(token, ['pr', 'merge', '12']))!.stderr).toMatch(/agents only read/);
    expect((await broker.call(token, ['pr', 'view', '12']))!.code).toBe(4);
    expect(await broker.call(token, 'pr view')).toMatchObject({ code: 2 });
  });

  it('honours a capability only while its run lives, and gives none without a server', async () => {
    const broker = new GhBroker({ url: () => 'http://x', ghBin: stubGh(), logger, env });
    const first = broker.open('run-1', tmpdir())!;
    // Opened again for the same run: the first capability ends.
    const { token } = broker.open('run-1', tmpdir())!;
    expect(await broker.call(first.token, ['pr', 'view', '1'])).toBeNull();
    broker.close('run-1');
    expect(await broker.call(token, ['pr', 'view', '1'])).toBeNull();
    expect(await broker.call('made-up', ['pr', 'view', '1'])).toBeNull();
    expect(new GhBroker({ url: () => null, logger }).open('run-2', tmpdir())).toBeNull();
  });
});

describe('the shim, through the HTTP server', () => {
  it("prints what the factory's gh printed, refuses writes, and answers only this computer with a capability", async () => {
    const { createTestApp } = await import('../src/testing');
    const { writeGhShim } = await import('@factory/harness');
    const { execa } = await import('execa');
    const app = await createTestApp({ ghBin: stubGh() });
    try {
      await app.start('api');
      const cwd = mkdtempSync(join(tmpdir(), 'wt-'));
      const grant = app.ctx.ghBroker!.open('run-http', cwd)!;
      expect(grant.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/internal\/gh$/);
      const bin = writeGhShim(mkdtempSync(join(tmpdir(), 'run-')), grant);
      const gh = async (...args: string[]) => {
        const result = await execa(join(bin, process.platform === 'win32' ? 'gh.cmd' : 'gh'), args, {
          reject: false,
        });
        return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr };
      };
      const read = await gh('pr', 'view', '7', '--json', 'title');
      expect(read.code).toBe(0);
      expect(read.stdout).toContain('args=pr view 7 --json title');
      expect(read.stdout).not.toContain(`cwd=${cwd}`);
      const write = await gh('pr', 'merge', '7');
      expect(write.code).toBe(1);
      expect(write.stderr).toMatch(/agents only read/);

      const call = (o: { token?: string; remoteAddress?: string }) =>
        app.server!.inject({
          method: 'POST',
          url: '/internal/gh',
          remoteAddress: o.remoteAddress ?? '127.0.0.1',
          headers: o.token ? { authorization: `Bearer ${o.token}` } : {},
          payload: { argv: ['pr', 'view', '7'] },
        });
      expect((await call({ token: grant.token, remoteAddress: '10.1.2.3' })).statusCode).toBe(403);
      expect((await call({ token: 'made-up' })).statusCode).toBe(403);
      expect((await call({})).statusCode).toBe(403);
      app.ctx.ghBroker!.close('run-http');
      expect((await gh('pr', 'view', '7')).stderr).toMatch(/may not use the factory gh broker/);
    } finally {
      await app.stop();
    }
  });
});
