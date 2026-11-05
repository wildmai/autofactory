import { type NodePgDatabase, drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema';

export type Schema = typeof schema;
export type Db = NodePgDatabase<Schema>;
/** A transaction handle; same query surface as Db. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type DbOrTx = Db | Tx;

// numeric -> string (exact money), bigint -> number (event ids fit in 2^53).
pg.types.setTypeParser(20, (v) => Number(v));

export type Database = { db: Db; pool: pg.Pool; close(): Promise<void> };

export function createDb(url: string, opts: { max?: number } = {}): Database {
  const pool = new pg.Pool({ connectionString: url, max: opts.max ?? 5 });
  // An idle connection whose server went away (a restarted database) must not end the process: the next query fails
  // and is retried on a new connection, and the watchdog sees the outage (docs/decisions/0059).
  pool.on('error', () => {});
  const db = drizzle(pool, { schema });
  return { db, pool, close: () => pool.end() };
}
