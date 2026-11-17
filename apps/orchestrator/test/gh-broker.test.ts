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
    ['-R', 'acme/site', 'issue', 'list', '--state', 'open'],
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
    [['secret', 'list'], /not one of the read commands/],
    [['api', '-X', 'POST', 'repos/acme/site/issues'], /changes GitHub/],
    [['api', '-XDELETE', 'repos/acme/site'], /changes GitHub/],
    [['api', '--method=PATCH', 'repos/acme/site'], /changes GitHub/],
    [['api', 'repos/acme/site/issues', '-f', 'title=x'], /fields make/],
    [['api', 'repos/acme/site/issues', '-ftitle=x'], /fields make/],
    [['api', 'repos/acme/site/issues', '--input', 'body.json'], /fields make/],
    [['api', '-H', 'X-HTTP-Method-Override: DELETE', 'repos/acme/site'], /headers/],
    [['api', 'graphql', '-f', 'query=mutation { deleteRepository }'], /mutations/],
    [['api', 'graphql', '--input', 'q.json'], /not files/],
    [['pr', 'view', '12', '--web'], /browser/],
  ];
  it.each(writes)('refuses gh %j', (argv, why) => expect(ghRefusal(argv)).toMatch(why));
});

/** A stand-in for gh: prints its arguments, folder and whether it holds a login, and exits with GH_STUB_EXIT. */
function stubGh(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gh-stub-'));
  const bin = join(dir, 'gh');
  writeFileSync(
    bin,
    `#!/bin/sh\necho "args=$*"\necho "cwd=$(pwd)"\necho "token=\${GH_TOKEN:+set}"\necho "factory=\${FACTORY_ADMIN_TOKEN:+set}"\nexit \${GH_STUB_EXIT:-0}\n`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

describe('the broker', () => {
  const logger = pino({ level: 'silent' });
  const env = { PATH: process.env.PATH ?? '', GH_TOKEN: 'operator-login', FACTORY_ADMIN_TOKEN: 'secret' };

  it("runs a read in the run's folder with the operator's login, never the factory's secrets", async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'wt-'));
    const broker = new GhBroker({
      url: () => 'http://127.0.0.1:1/internal/gh',
      ghBin: stubGh(),
      logger,
      env,
    });
    const grant = broker.open('run-1', cwd)!;
    expect(grant.url).toBe('http://127.0.0.1:1/internal/gh');
    const r = (await broker.call(grant.token, ['pr', 'view', '12']))!;
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('args=pr view 12');
    expect(r.stdout).toContain(`cwd=${cwd}`);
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
    const { token } = broker.open('run-1', tmpdir())!;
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
    const { execFile } = await import('node:child_process');
    const app = await createTestApp({ ghBin: stubGh() });
    try {
      await app.start('api');
      const cwd = mkdtempSync(join(tmpdir(), 'wt-'));
      const grant = app.ctx.ghBroker!.open('run-http', cwd)!;
      expect(grant.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/internal\/gh$/);
      const bin = writeGhShim(mkdtempSync(join(tmpdir(), 'run-')), grant);
      const gh = (...args: string[]) =>
        new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
          execFile(join(bin, 'gh'), args, (err, stdout, stderr) =>
            resolve({ code: err ? Number(err.code ?? 1) : 0, stdout, stderr }),
          ),
        );
      const read = await gh('pr', 'view', '7', '--json', 'title');
      expect(read.code).toBe(0);
      expect(read.stdout).toContain('args=pr view 7 --json title');
      expect(read.stdout).toContain(`cwd=${cwd}`);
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
