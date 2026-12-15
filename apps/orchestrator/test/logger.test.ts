import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Exec, runDoctor } from '../src/doctor';
import { LogBuffer, createLogger, levelValue } from '../src/logger';

describe('LogBuffer', () => {
  it('keeps the newest records up to its capacity, numbered in order', () => {
    const buf = new LogBuffer(3);
    for (let i = 1; i <= 5; i++) buf.write(JSON.stringify({ level: 30, msg: `m${i}`, time: 't' }));
    expect(buf.list().map((r) => [r.seq, r.msg])).toEqual([
      [3, 'm3'],
      [4, 'm4'],
      [5, 'm5'],
    ]);
  });

  it('filters by level, text and seq, and limits from the end', () => {
    const buf = new LogBuffer();
    buf.write(JSON.stringify({ level: 20, msg: 'debug line' }));
    buf.write(JSON.stringify({ level: 40, msg: 'slow outbox', op: 'comment.upsert' }));
    buf.write(JSON.stringify({ level: 50, msg: 'job failed', job: 'harness' }));
    buf.write('not json');
    expect(buf.list({ minLevel: levelValue('warn') }).map((r) => r.levelName)).toEqual(['warn', 'error']);
    expect(buf.list({ q: 'COMMENT.UPSERT' }).map((r) => r.msg)).toEqual(['slow outbox']);
    expect(buf.list({ after: 2 }).map((r) => r.msg)).toEqual(['job failed', 'not json']);
    expect(buf.list({ limit: 1 }).map((r) => r.msg)).toEqual(['not json']);
  });

  it('tells subscribers about new records until they unsubscribe', () => {
    const buf = new LogBuffer();
    const seen: string[] = [];
    const off = buf.subscribe((r) => seen.push(r.msg));
    buf.write(JSON.stringify({ level: 30, msg: 'one' }));
    off();
    buf.write(JSON.stringify({ level: 30, msg: 'two' }));
    expect(seen).toEqual(['one']);
  });
});

describe('createLogger', () => {
  it('writes JSON lines to the log file and the buffer at the logger level, with tokens redacted', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'factory-log-')), 'logs', 'factory.log');
    const buffer = new LogBuffer();
    const logger = createLogger('info', { stdout: false, file, buffer });
    logger.debug('hidden');
    logger.child({ work_item: 'w1' }).info({ token: 'ghp_secret' }, 'bound');
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ msg: 'bound', work_item: 'w1', token: '***' });
    expect(buffer.list()).toHaveLength(1);
    expect(buffer.list()[0]).toMatchObject({ levelName: 'info', msg: 'bound', service: 'orchestrator' });
  });
});

describe('runDoctor', () => {
  const fake =
    (installed: Record<string, string>): Exec =>
    async (bin) =>
      installed[bin] ?? null;

  it('passes with git, gh and claude; codex and docker are optional', async () => {
    const checks = await runDoctor({
      nodeVersion: '22.4.0',
      exec: fake({
        git: 'git version 2.43.0',
        gh: 'gh version 2.60.1 (2024)',
        claude: '2.1.310 (Claude Code)',
      }),
    });
    const by = Object.fromEntries(checks.map((c) => [c.id, c]));
    expect(by.node!.status).toBe('ok');
    expect(by.git!.detail).toBe('git 2.43.0');
    expect(by.claude!.detail).toContain('2.1.310');
    expect(by.codex!.status).toBe('warn');
    expect(by.docker!.status).toBe('warn');
    expect(checks.some((c) => c.status === 'fail')).toBe(false);
  });

  it('fails without git, an agent CLI, gh for GitHub, or Node 22, and names a fix', async () => {
    const checks = await runDoctor({ nodeVersion: '20.11.0', exec: fake({}), github: true });
    const failed = checks.filter((c) => c.status === 'fail').map((c) => c.id);
    expect(failed).toEqual(['node', 'git', 'gh', 'claude', 'codex']);
    expect(checks.every((c) => c.status === 'ok' || c.fix)).toBe(true);
  });

  it('warns when gh is installed but neither signed in nor given a project token (0127)', async () => {
    const exec: Exec = async (bin, args) =>
      bin === 'gh'
        ? args[0] === 'auth'
          ? null
          : 'gh version 2.60.1 (2024)'
        : bin === 'git'
          ? 'git 2.43.0'
          : null;
    const none = (await runDoctor({ exec })).find((c) => c.id === 'gh')!;
    expect(none).toMatchObject({
      status: 'warn',
      detail: 'gh 2.60.1, but not signed in, and no project has a GitHub token',
    });
    expect(none.fix).toContain('gh auth login');
    const token = (await runDoctor({ exec, github: true })).find((c) => c.id === 'gh')!;
    expect(token).toMatchObject({ status: 'ok', fix: null });
    expect(token.detail).toContain('use their own token');
    const signedIn: Exec = async (bin, args) => (bin === 'gh' && args[0] === 'auth' ? '' : exec(bin, args));
    expect((await runDoctor({ exec: signedIn })).find((c) => c.id === 'gh')).toMatchObject({
      status: 'ok',
      detail: 'gh 2.60.1, signed in',
    });
  });

  it('refuses the embedded Postgres as root and reports an unreachable database', async () => {
    const root = await runDoctor({ exec: fake({}), embeddedPostgres: true, isRoot: true });
    expect(root.find((c) => c.id === 'postgres')).toMatchObject({ status: 'fail' });
    const down = await runDoctor({
      exec: fake({}),
      databaseUrl: 'postgres://u:pw@127.0.0.1:1/none',
    });
    const pg = down.find((c) => c.id === 'postgres')!;
    expect(pg.status).toBe('fail');
    expect(pg.detail).toContain('postgres://u:***@127.0.0.1:1/none');
  });
});

describe('logAgentEvents (docs/decisions/0032)', () => {
  it('logs every agent event at info, unthrottled, and still passes each one on', async () => {
    const { logAgentEvents } = await import('../src/context');
    const buf = new LogBuffer();
    const log = createLogger('info', { buffer: buf, stdout: false });
    const passed: string[] = [];
    const publish = logAgentEvents(log, 'run-1', (e) => passed.push(e.kind));
    const ts = new Date().toISOString();
    for (const kind of ['message', 'tool', 'tool', 'tool', 'usage', 'result'] as const)
      publish({ ts, kind, text: kind === 'tool' ? `Bash: echo ${'x'.repeat(2000)}` : kind });
    await new Promise((r) => setTimeout(r, 20));
    const records = buf.list() as Array<{
      msg: string;
      run?: string;
      agent?: string;
      text?: string;
      level: number;
    }>;
    expect(records.map((r) => r.msg)).toEqual([
      'agent message',
      'agent tool',
      'agent tool',
      'agent tool',
      'agent usage',
      'agent result',
    ]);
    expect(records.every((r) => r.run === 'run-1' && r.level === 30)).toBe(true);
    expect(records[1]!.text!.length).toBe(1000);
    expect(passed).toHaveLength(6);
  });
});

describe('fault tolerance (docs/decisions/0034)', () => {
  it('keeps passing agent events on after the sink throws once', async () => {
    const { logAgentEvents } = await import('../src/context');
    const buf = new LogBuffer();
    const log = createLogger('info', { buffer: buf, stdout: false });
    const passed: string[] = [];
    const publish = logAgentEvents(log, 'run-2', (e) => {
      if (e.text === 'boom') throw new Error('database down');
      passed.push(e.text);
    });
    const ts = new Date().toISOString();
    for (const text of ['one', 'boom', 'two'])
      expect(() => publish({ ts, kind: 'message', text })).not.toThrow();
    await new Promise((r) => setTimeout(r, 20));
    expect(passed).toEqual(['one', 'two']);
    expect(buf.list().map((r) => r.msg)).toContain('agent event not recorded');
  });

  it('logs a stray rejection or exception instead of ending the process', async () => {
    const { guardProcess } = await import('../src/logger');
    const buf = new LogBuffer();
    guardProcess(createLogger('info', { buffer: buf, stdout: false }));
    process.emit('unhandledRejection', new Error('lost write'), Promise.resolve());
    process.emit('uncaughtException', new Error('bad handler'));
    await new Promise((r) => setTimeout(r, 20));
    expect(buf.list().map((r) => r.msg)).toEqual([
      'unhandled rejection; the factory keeps running',
      'uncaught exception; the factory keeps running',
    ]);
  });
});
