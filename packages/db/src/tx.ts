import { createHash } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import type { Db } from './client';
import * as schema from './schema';

/** Raw SQL on the transaction's connection (pg-boss `db` executor shape). */
export type SqlExecutor = { executeSql(text: string, values?: unknown[]): Promise<{ rows: unknown[] }> };
export type TxContext = { db: Db; exec: SqlExecutor };

/**
 * Runs `fn` in one transaction on one pooled connection. Both the Drizzle handle and the raw executor
 * use that connection, so state changes, events, outbox rows and pg-boss jobs commit together.
 */
export async function withTx<T>(pool: pg.Pool, fn: (tx: TxContext) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const db = drizzle(client, { schema }) as unknown as Db;
    const exec: SqlExecutor = {
      executeSql: async (text, values) => ({ rows: (await client.query(text, values)).rows }),
    };
    const out = await fn({ db, exec });
    await client.query('commit');
    return out;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Deterministic UUID (v5-shaped, SHA-1) for entities that have a name but no row, e.g. phase comments. */
export function stableUuid(name: string): string {
  const h = createHash('sha1').update(`factory:${name}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((Number.parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}
