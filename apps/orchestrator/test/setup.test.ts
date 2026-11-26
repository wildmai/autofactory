import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
// docs/decisions/0016: project import from a file, /api/system and the Logs API.
import { events, appendEvent, bindings, eq, newId } from '@factory/db';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/http/server';
import { LogBuffer } from '../src/logger';
import { importProject } from '../src/projects';
import { ADMIN_TOKEN, type TestApp, createTestApp, skeleton } from '../src/testing';

let app: TestApp;
const logs = new LogBuffer();
beforeAll(async () => {
  app = await createTestApp({ ...skeleton, logs, logger: pino({ level: 'info' }, logs) });
  await app.start('api');
});
afterAll(async () => {
  await app.stop();
});

const yaml = (label: string) => `project:
  slug: shop
  name: Shop
bindings:
  github: { owner: acme, repo: shop }
triggers:
  label: ${label}
`;

describe('importProject', () => {
  it('creates the project and binds GitHub when a token is given', async () => {
    const r = await importProject(app.ctx, {
      text: yaml('factory'),
      source: '/tmp/factory.yaml',
      tokens: { github: 'ghp_x', linear: 'lin_x' },
    });
    expect(r.action).toBe('created');
    // The file names no Linear team, so the Linear token is not used.
    expect(r.bound).toEqual(['github']);
    const [b] = await app.ctx.db.select().from(bindings).where(eq(bindings.projectId, r.project.id));
    expect(b).toMatchObject({
      provider: 'github',
      status: 'pending',
      externalRef: { owner: 'acme', repo: 'shop' },
    });
    expect(await app.ctx.secrets.getById(b!.secretId!)).toBe('ghp_x');
  });

  it('leaves an unchanged file and an existing binding alone', async () => {
    const r = await importProject(app.ctx, {
      text: yaml('factory'),
      source: 'f',
      tokens: { github: 'ghp_new' },
    });
    expect(r).toMatchObject({ action: 'unchanged', bound: [] });
    const [b] = await app.ctx.db.select().from(bindings).where(eq(bindings.projectId, r.project.id));
    expect(await app.ctx.secrets.getById(b!.secretId!)).toBe('ghp_x');
  });

  it('updates the settings when the file changed', async () => {
    const r = await importProject(app.ctx, { text: yaml('ai'), source: 'f' });
    expect(r.action).toBe('updated');
    expect(r.project.config).toMatchObject({ triggers: { label: 'ai' } });
    const imported = await app.ctx.db.select().from(events).where(eq(events.type, 'project.imported'));
    expect(imported.map((e) => (e.data as { action: string }).action)).toEqual(['created', 'updated']);
  });

  it('polls GitHub for the configured trigger label, and picks up a changed one', async () => {
    // A stub gh on PATH records its arguments; the real GithubClient is built (no trackerFactory).
    const bin = mkdtempSync(join(tmpdir(), 'factory-gh-'));
    const log = join(bin, 'args.log');
    if (process.platform === 'win32') {
      const script = join(bin, 'gh.cjs');
      writeFileSync(
        script,
        `require('node:fs').appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n'); console.log('[]');`,
      );
      writeFileSync(join(bin, 'gh.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    } else {
      writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho "$*" >> "${log}"\necho '[]'\n`, { mode: 0o755 });
    }
    const path = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${path}`;
    const real = await createTestApp({ ...skeleton, reset: false, trackerFactory: undefined });
    try {
      const [b] = await real.ctx.db.select().from(bindings);
      await (await real.ctx.trackers.forBinding(b!)).listIssuesUpdatedSince('');
      expect(readFileSync(log, 'utf8')).toContain('--label ai');
      await importProject(real.ctx, { text: yaml('ready'), source: 'f' });
      await (await real.ctx.trackers.forBinding(b!)).listIssuesUpdatedSince('');
      expect(readFileSync(log, 'utf8')).toContain('--label ready');
    } finally {
      process.env.PATH = path;
      await real.stop();
    }
  });

  it('rejects an invalid file without writing anything', async () => {
    await expect(
      importProject(app.ctx, { text: 'project: { slug: "Bad Slug" }', source: 'f' }),
    ).rejects.toThrow(/Invalid factory config/);
  });
});

describe('system and logs API', () => {
  it('reports version, paths and environment checks', async () => {
    const res = await app.request('GET', '/api/system');
    expect(res.status).toBe(200);
    const body = res.json as {
      checks: Array<{ id: string }>;
      database: string;
      logs: { format: string };
      channels: { feishu: boolean };
    };
    expect(body.checks.map((c) => c.id)).toEqual(['node', 'git', 'gh', 'claude', 'codex', 'docker']);
    expect(body.database).toContain(':***@');
    expect(body.logs.format).toBe('json');
    expect(body.channels).toEqual({ feishu: false });
  });

  it('serves recent log lines filtered by level and text', async () => {
    app.ctx.logger.info({ job: 'reconcile' }, 'polled 3 issues');
    app.ctx.logger.warn({ op: 'comment.upsert' }, 'outbox retry');
    const all = (await app.request('GET', '/api/logs?limit=50')).json as Array<{ msg: string }>;
    expect(all.map((r) => r.msg)).toEqual(expect.arrayContaining(['polled 3 issues', 'outbox retry']));
    const warn = (await app.request('GET', '/api/logs?level=warn')).json as Array<{ msg: string }>;
    expect(warn.map((r) => r.msg)).toEqual(['outbox retry']);
    const q = (await app.request('GET', '/api/logs?q=reconcile')).json as Array<{ msg: string }>;
    expect(q.map((r) => r.msg)).toEqual(['polled 3 issues']);
    expect((await app.server!.inject({ method: 'GET', url: '/api/logs' })).statusCode).toBe(401);
  });

  it('streams new log lines over SSE', async () => {
    const address = app.server!.addresses()[0]!;
    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${address.port}/api/logs/stream?level=warn`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      signal: ac.signal,
    });
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const reader = res.body!.getReader();
    app.ctx.logger.info('not sent');
    app.ctx.logger.error({ job: 'harness' }, 'run crashed');
    let text = '';
    while (!text.includes('run crashed')) text += new TextDecoder().decode((await reader.read()).value);
    ac.abort();
    expect(text).toContain('event: log');
    expect(text).not.toContain('not sent');
  });

  it('stops the HTTP server while the console keeps its event and log streams open', async () => {
    const listeners = new Set<() => void>();
    const server = await buildServer({ ctx: app.ctx, version: 'test', listeners });
    const origin = await server.listen({ host: '127.0.0.1', port: 0 });
    const streams = new AbortController();
    try {
      await appendEvent(app.ctx.db, { projectId: newId(), type: 'test.event', data: {} });
      for (const path of ['/api/stream?since=-1', '/api/logs/stream']) {
        const res = await fetch(`${origin}${path}`, {
          headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
          signal: streams.signal,
        });
        expect(res.headers.get('content-type')).toBe('text/event-stream');
      }
      expect(await Promise.race([server.close().then(() => true), delay(2000, false, { ref: false })])).toBe(
        true,
      );
      expect(listeners.size).toBe(0);
    } finally {
      streams.abort();
      await server.close();
    }
  });
});
