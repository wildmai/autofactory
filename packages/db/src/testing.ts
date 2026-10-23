import { sql } from 'drizzle-orm';
import { type Database, createDb } from './client';
import { migrateUp } from './migrate';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://factory:factory@127.0.0.1:5432/factory_test';

/** Drops everything in the test database and migrates it from scratch. */
export async function resetTestDb(): Promise<Database> {
  const database = createDb(TEST_DATABASE_URL, { max: 4 });
  await database.db.execute(
    sql.raw('drop schema if exists public cascade; drop schema if exists drizzle cascade;'),
  );
  await database.db.execute(sql.raw('drop schema if exists pgboss cascade; create schema public;'));
  await migrateUp(database.db);
  return database;
}

/** Empties every application table, keeping the schema. */
export async function truncateAll(database: Database): Promise<void> {
  const rows = await database.db.execute<{ tablename: string }>(
    sql.raw(`select tablename from pg_tables where schemaname = 'public'`),
  );
  const names = rows.rows.map((r) => `"${r.tablename}"`).join(', ');
  if (names) await database.db.execute(sql.raw(`truncate ${names} restart identity cascade`));
}
