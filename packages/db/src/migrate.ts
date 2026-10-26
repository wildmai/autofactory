import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Db } from './client';

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
export const migrationsFolder = join(pkgRoot, 'drizzle');
const downFolder = join(pkgRoot, 'drizzle-down');

export async function migrateUp(db: Db, folder: string = migrationsFolder): Promise<void> {
  await migrate(db, { migrationsFolder: folder });
}

/** Runs every down migration, newest first, and forgets the applied migrations. */
export async function migrateDown(db: Db): Promise<void> {
  const files = readdirSync(downFolder)
    .filter((f) => f.endsWith('.down.sql'))
    .sort()
    .reverse();
  for (const f of files) await db.execute(sql.raw(readFileSync(join(downFolder, f), 'utf8')));
  await db.execute(sql.raw('drop table if exists drizzle.__drizzle_migrations'));
}
