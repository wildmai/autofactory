// Docs/decisions/0060: backups of the factory's database. `factory backup` writes one now, `factory start` with the
// embedded database writes one every night at 03:30 local time, and `factory restore <file>` puts one back with the
// factory stopped. The newest seven stay in <home>/backups.
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { backupDatabase, createDb, migrateUp, readBackup, restoreDatabase } from '@factory/db';
import type pg from 'pg';
import { DEFAULT_PG_PORT, DEFAULT_PORT, databaseUrlFrom } from './home';
import type { Ask } from './init';
import { type EmbeddedPostgres, startEmbeddedPostgres } from './postgres';
import type { Printer } from './print';
import { splitBind } from './start';
import { factoryAnswers } from './uninstall';

export const BACKUPS_KEPT = 7;
const NAME = /^factory-\d{8}-\d{6}\.ndjson\.gz$/;

export const backupsDir = (home: string) => join(home, 'backups');

const stamp = (d: Date) => {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

/** Writes a backup into <home>/backups and keeps the newest `keep`. */
export async function backupNow(
  pool: pg.Pool,
  home: string,
  now = new Date(),
  keep = BACKUPS_KEPT,
): Promise<{ file: string; rows: number; removed: string[] }> {
  const dir = backupsDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const r = await backupDatabase(pool, join(dir, `factory-${stamp(now)}.ndjson.gz`));
  return { file: r.file, rows: r.rows, removed: prune(dir, keep) };
}

/** Removes all but the newest `keep` backups (by name, which sorts by time); returns what it removed. */
export function prune(dir: string, keep = BACKUPS_KEPT): string[] {
  const files = readdirSync(dir)
    .filter((f) => NAME.test(f))
    .sort();
  const old = files.slice(0, Math.max(0, files.length - keep));
  for (const f of old) rmSync(join(dir, f), { force: true });
  return old;
}

/** Milliseconds from `now` to the next `hour`:`minute` local time. */
export function untilNext(now: Date, hour = 3, minute = 30): number {
  const next = new Date(now);
  next.setHours(hour, minute, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

/** The nightly backup while `factory start` runs; returns a function that stops it. */
export function scheduleBackups(
  pool: pg.Pool,
  home: string,
  log: { info(o: object, m: string): void; error(o: object, m: string): void },
): () => void {
  let timer: NodeJS.Timeout | null = null;
  const plan = () => {
    timer = setTimeout(async () => {
      try {
        const r = await backupNow(pool, home);
        log.info({ file: r.file, rows: r.rows, removed: r.removed.length }, 'backup written');
      } catch (err) {
        log.error({ err }, 'backup failed');
      }
      plan();
    }, untilNext(new Date()));
    timer.unref();
  };
  plan();
  return () => {
    if (timer) clearTimeout(timer);
  };
}

type DbOptions = { home: string; settings: Record<string, string>; databaseUrl?: string; pgPort?: number };

/** The factory's database, starting the embedded one when it is not running (and stopping it again after). */
async function openDatabase(o: DbOptions): Promise<{ url: string; pg: EmbeddedPostgres | null }> {
  const external = databaseUrlFrom(o.settings, o.databaseUrl);
  if (external) return { url: external, pg: null };
  if (!o.settings.FACTORY_PG_PASSWORD)
    throw new Error(`No factory database in ${o.home}: run \`factory\` first.`);
  const pg = await startEmbeddedPostgres({
    dataDir: join(o.home, 'postgres'),
    port: o.pgPort ?? (Number(o.settings.FACTORY_PG_PORT) || DEFAULT_PG_PORT),
    password: o.settings.FACTORY_PG_PASSWORD,
    logFile: join(o.home, 'logs', 'postgres.log'),
  });
  return { url: pg.url, pg };
}

export async function runBackup(o: DbOptions & { out: Printer }): Promise<number> {
  const { url, pg } = await openDatabase(o);
  const db = createDb(url, { max: 2 });
  try {
    o.out.step('Writing a backup of the factory database…');
    const r = await backupNow(db.pool, o.home);
    process.stdout.write(`${r.file}\n`);
    o.out.note(`${r.rows} rows. Restore with: factory restore ${r.file}`);
    return 0;
  } finally {
    await db.close();
    if (pg && !pg.reused) await pg.stop();
  }
}

export async function runRestore(
  o: DbOptions & {
    file: string;
    yes?: boolean;
    ask?: Ask;
    port?: number;
    migrationsDir: string;
    out: Printer;
  },
): Promise<number> {
  const file = resolve(o.file);
  const header = await readBackup(file);
  const bind = splitBind(o.settings.FACTORY_BIND);
  const host = bind?.host ?? '127.0.0.1';
  const base = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${o.port ?? bind?.port ?? DEFAULT_PORT}`;
  if (await factoryAnswers(base))
    throw new Error(`A factory is running at ${base}. Stop it (Ctrl+C), then run this again.`);
  o.out.warn(
    `This replaces everything in the factory's database with the backup from ${header.createdAt} (${header.rows} rows).`,
  );
  if (!o.yes) {
    if (!o.ask) throw new Error('Restoring needs confirmation: pass --yes.');
    if (!/^y(es)?$/i.test(await o.ask('Restore it? [y/N]'))) {
      o.out.note('Nothing changed.');
      return 0;
    }
  }
  const { url, pg } = await openDatabase(o);
  const db = createDb(url, { max: 2 });
  try {
    await migrateUp(db.db, o.migrationsDir);
    const r = await restoreDatabase(db.pool, file);
    o.out.note(`Restored ${r.rows} rows in ${r.tables} tables. Start the factory again with \`factory\`.`);
    return 0;
  } finally {
    await db.close();
    if (pg && !pg.reused) await pg.stop();
  }
}
