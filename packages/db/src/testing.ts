import { sql } from 'drizzle-orm';
import { type Database, createDb } from './client';
import { migrateUp } from './migrate';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://factory:factory@127.0.0.1:5432/factory_test';

/** Drops everything in the test database and migrates it from scratch. */
export async function resetTestDb(): Promise<Database> {
  return resetDb(TEST_DATABASE_URL);
}

/** Drops everything in the database at `url` and migrates it from scratch (tests and the benchmark). */
export async function resetDb(url: string): Promise<Database> {
  const database = createDb(url, { max: 4 });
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

/** Creates the database `url` names when it does not exist yet, through the server's `postgres` database. */
export async function ensureDatabase(url: string): Promise<void> {
  const target = new URL(url);
  const name = decodeURIComponent(target.pathname.replace(/^\//, ''));
  if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error(`refusing to create database "${name}"`);
  const admin = new URL(url);
  admin.pathname = '/postgres';
  const database = createDb(admin.toString(), { max: 1 });
  try {
    const found = await database.db.execute(sql`select 1 from pg_database where datname = ${name}`);
    if (!found.rows.length) await database.db.execute(sql.raw(`create database "${name}"`));
  } finally {
    await database.close();
  }
}
