import type { Database } from '@factory/db';
import { resetTestDb } from '@factory/db/testing';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/env';
import { buildServer } from '../src/http/server';
import { parseMode } from '../src/main';

let database: Database;
beforeAll(async () => {
  database = await resetTestDb();
});
afterAll(async () => {
  await database.close();
});

describe('http server', () => {
  it('GET /health reports ok with a reachable database', async () => {
    const app = await buildServer({ db: database.db, logger: pino({ level: 'silent' }), version: 'test' });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, version: 'test', db: 'ok' });
    await app.close();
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

  it('names missing variables', () => {
    expect(() => loadEnv({})).toThrow(/DATABASE_URL/);
  });

  it('parses --mode', () => {
    expect(parseMode([])).toBe('all');
    expect(parseMode(['--mode=worker'])).toBe('worker');
    expect(() => parseMode(['--mode=x'])).toThrow();
  });
});
