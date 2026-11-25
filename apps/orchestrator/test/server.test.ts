import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/env';
import { buildServer } from '../src/http/server';
import { parseMode } from '../src/main';
import { ADMIN_TOKEN, type TestApp, createTestApp, skeleton } from '../src/testing';

let app: TestApp;
beforeAll(async () => {
  app = await createTestApp(skeleton);
  await app.start('api');
});
afterAll(async () => {
  await app.stop();
});

describe('http server', () => {
  it('GET /health reports ok with a reachable database', async () => {
    const res = await app.server!.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, db: 'ok' });
  });

  it('requires a session or bearer token for /api', async () => {
    expect((await app.server!.inject({ method: 'GET', url: '/api/projects' })).statusCode).toBe(401);
    expect(
      (await app.server!.inject({ method: 'POST', url: '/api/session', payload: { token: 'nope' } }))
        .statusCode,
    ).toBe(401);
    const login = await app.server!.inject({
      method: 'POST',
      url: '/api/session',
      payload: { token: ADMIN_TOKEN },
    });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    expect(String(login.headers['set-cookie'])).toContain('HttpOnly');
    expect(
      (await app.server!.inject({ method: 'GET', url: '/api/projects', headers: { cookie } })).statusCode,
    ).toBe(200);
  });

  it('creates a project from a config document and rejects an invalid one', async () => {
    const ok = await app.request('POST', '/api/projects', {
      config: { project: { slug: 'demo', name: 'Demo' } },
    });
    expect(ok.status).toBe(201);
    expect(
      await app.request('POST', '/api/projects', { config: { project: { slug: 'demo', name: 'Demo' } } }),
    ).toMatchObject({ status: 409 });
    expect(
      (await app.request('POST', '/api/projects', { config: { project: { slug: 'Bad Slug' } } })).status,
    ).toBe(400);
  });

  it('allows API reads and writes without a session when login is disabled', async () => {
    const server = await buildServer({
      ctx: { ...app.ctx, env: { ...app.ctx.env, FACTORY_ADMIN_TOKEN: '' } },
      version: 'test',
      listeners: new Set(),
    });
    try {
      expect((await server.inject({ method: 'GET', url: '/api/projects' })).statusCode).toBe(200);
      const created = await server.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { config: { project: { slug: 'no-login', name: 'No login' } } },
      });
      expect(created.statusCode).toBe(201);
      const session = await server.inject({ method: 'POST', url: '/api/session' });
      expect(session.json()).toEqual({ ok: true });
      expect(session.headers['set-cookie']).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it('rejects webhooks with a bad signature', async () => {
    const res = await app.server!.inject({
      method: 'POST',
      url: '/webhooks/github',
      payload: { repository: { full_name: 'o/r' } },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('env and flags', () => {
  const base = { DATABASE_URL: 'postgres://x', FACTORY_SECRET_KEY: 'k', FACTORY_ADMIN_TOKEN: 't' };
  it('defaults to 127.0.0.1:7300 and ~/.factory', () => {
    const env = loadEnv({ ...base, HOME: '/home/u' });
    expect(env.host).toBe('127.0.0.1');
    expect(env.port).toBe(7300);
    expect(env.FACTORY_HOME.endsWith('.factory')).toBe(true);
  });
  it('polls every 300 s by default; FACTORY_POLL_SECONDS sets it, down to 30', () => {
    expect(loadEnv(base).FACTORY_POLL_SECONDS).toBe(300);
    expect(loadEnv({ ...base, FACTORY_POLL_SECONDS: '60' }).FACTORY_POLL_SECONDS).toBe(60);
    expect(() => loadEnv({ ...base, FACTORY_POLL_SECONDS: '10' })).toThrow(/FACTORY_POLL_SECONDS/);
    expect(() => loadEnv({ ...base, FACTORY_POLL_SECONDS: 'soon' })).toThrow(/FACTORY_POLL_SECONDS/);
  });
  it('names missing variables', () => {
    expect(() => loadEnv({})).toThrow(/DATABASE_URL/);
  });
  it('disables login for an unset or empty admin token and preserves configured tokens', () => {
    expect(loadEnv({ ...base, FACTORY_ADMIN_TOKEN: undefined }).FACTORY_ADMIN_TOKEN).toBe('');
    expect(loadEnv({ ...base, FACTORY_ADMIN_TOKEN: '' }).FACTORY_ADMIN_TOKEN).toBe('');
    expect(loadEnv(base).FACTORY_ADMIN_TOKEN).toBe('t');
  });
  it('parses --mode', () => {
    expect(parseMode([])).toBe('all');
    expect(parseMode(['--mode=worker'])).toBe('worker');
    expect(() => parseMode(['--mode=x'])).toThrow();
  });
});
