// Docs/decisions/0060: backups. The embedded Postgres ships no pg_dump, so the factory writes its own logical backup:
// one consistent snapshot (a repeatable-read transaction) of every table in the public schema, as gzipped JSON lines.
// A restore needs a database at the same migration, so it goes back with the same factory version. The job queue
// (pg-boss) is not kept: boot recovery queues what open work needs again (section 6.4).
import { once } from 'node:events';
import { createReadStream, createWriteStream, renameSync, rmSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createGunzip, createGzip } from 'node:zlib';
import type pg from 'pg';

export const BACKUP_FORMAT = 'factory-backup';

type Header = { format: string; version: 1; createdAt: string; migrations: number; tables: string[] };

const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;

async function publicTables(c: pg.PoolClient): Promise<string[]> {
  const r = await c.query<{ name: string }>(
    `select tablename as name from pg_tables where schemaname = 'public' order by tablename`,
  );
  return r.rows.map((x) => x.name);
}

async function migrationCount(c: pg.PoolClient): Promise<number> {
  const r = await c.query<{ n: number }>(
    `select case when to_regclass('drizzle.__drizzle_migrations') is null then 0
       else (select count(*)::int from drizzle.__drizzle_migrations) end as n`,
  );
  return r.rows[0]?.n ?? 0;
}

/** Writes the backup to `file` (atomically: a partial file never has the final name). */
export async function backupDatabase(
  pool: pg.Pool,
  file: string,
): Promise<{ file: string; tables: number; rows: number }> {
  const partial = `${file}.partial`;
  const gzip = createGzip();
  const out = createWriteStream(partial, { mode: 0o600 });
  gzip.pipe(out);
  const write = async (line: string) => {
    if (!gzip.write(`${line}\n`)) await once(gzip, 'drain');
  };
  const c = await pool.connect();
  let rows = 0;
  let tables: string[] = [];
  try {
    await c.query('begin isolation level repeatable read read only');
    tables = await publicTables(c);
    const header: Header = {
      format: BACKUP_FORMAT,
      version: 1,
      createdAt: new Date().toISOString(),
      migrations: await migrationCount(c),
      tables,
    };
    await write(JSON.stringify(header));
    for (const t of tables) {
      await write(JSON.stringify({ '@table': t }));
      await c.query(
        `declare rows_out no scroll cursor for select row_to_json(t)::text as r from ${ident(t)} t`,
      );
      for (;;) {
        const batch = await c.query<{ r: string }>('fetch 2000 from rows_out');
        for (const row of batch.rows) await write(row.r);
        rows += batch.rows.length;
        if (batch.rows.length < 2000) break;
      }
      await c.query('close rows_out');
    }
    await write(JSON.stringify({ '@end': true, rows }));
    await c.query('commit');
  } catch (err) {
    await c.query('rollback').catch(() => {});
    gzip.destroy();
    out.destroy();
    rmSync(partial, { force: true });
    throw err;
  } finally {
    c.release();
  }
  gzip.end();
  await once(out, 'close');
  renameSync(partial, file);
  return { file, tables: tables.length, rows };
}

async function* lines(file: string): AsyncGenerator<string> {
  const rl = createInterface({
    input: createReadStream(file).pipe(createGunzip()),
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  for await (const line of rl) if (line) yield line;
}

/** Reads the header and checks the file is whole (its end line is there). */
export async function readBackup(file: string): Promise<Header & { rows: number }> {
  let header: Header | null = null;
  let end: { rows: number } | null = null;
  for await (const line of lines(file)) {
    if (!header) {
      header = JSON.parse(line) as Header;
      if (header.format !== BACKUP_FORMAT) throw new Error(`${file} is not a factory backup`);
      continue;
    }
    if (line.startsWith('{"@end":')) end = JSON.parse(line) as { rows: number };
  }
  if (!header) throw new Error(`${file} is empty`);
  if (!end) throw new Error(`${file} is incomplete: it has no end line`);
  return { ...header, rows: end.rows };
}

/**
 * Replaces every row of the public schema with the backup's, in one transaction. The database must be at the
 * backup's migration (run the migrations first). Foreign keys are checked as usual unless the role may skip them.
 */
export async function restoreDatabase(
  pool: pg.Pool,
  file: string,
): Promise<{ tables: number; rows: number }> {
  const header = await readBackup(file);
  const c = await pool.connect();
  try {
    const have = await migrationCount(c);
    if (have !== header.migrations)
      throw new Error(
        `the backup was taken at migration ${header.migrations} and this database is at ${have}: restore it with the factory version that wrote it`,
      );
    const tables = await publicTables(c);
    const missing = header.tables.filter((t) => !tables.includes(t));
    if (missing.length) throw new Error(`the database has no table ${missing.join(', ')}`);
    await c.query('begin');
    // Rows go in table by table; skipping foreign key triggers needs a superuser (the embedded database's role is).
    const replica = await c
      .query('savepoint r; set local session_replication_role = replica')
      .then(() => true)
      .catch(async () => {
        await c.query('rollback to savepoint r');
        return false;
      });
    await c.query(`truncate ${tables.map(ident).join(', ')} cascade`);
    const order = replica ? header.tables : await insertOrder(c, header.tables);
    let rows = 0;
    // Without the replica role, tables go in foreign-key order: buffer the file's sections by table.
    const sections = new Map<string, string[][]>();
    let current: string | null = null;
    let batch: string[] = [];
    const flush = async () => {
      if (!current || !batch.length) return;
      if (replica) await insert(c, current, batch);
      else sections.set(current, [...(sections.get(current) ?? []), batch]);
      rows += batch.length;
      batch = [];
    };
    let first = true;
    for await (const line of lines(file)) {
      if (first) {
        first = false;
        continue;
      }
      if (line.startsWith('{"@table":')) {
        await flush();
        current = (JSON.parse(line) as { '@table': string })['@table'];
        continue;
      }
      if (line.startsWith('{"@end":')) break;
      batch.push(line);
      if (batch.length >= 500) await flush();
    }
    await flush();
    if (!replica) for (const t of order) for (const b of sections.get(t) ?? []) await insert(c, t, b);
    await resetSequences(c);
    await c.query('commit');
    return { tables: header.tables.length, rows };
  } catch (err) {
    await c.query('rollback').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

async function insert(c: pg.PoolClient, table: string, rows: string[]): Promise<void> {
  await c.query(
    `insert into ${ident(table)} select * from json_populate_recordset(null::${ident(table)}, $1::json)`,
    [`[${rows.join(',')}]`],
  );
}

/** Parents before children, by the foreign keys between the tables. */
async function insertOrder(c: pg.PoolClient, tables: string[]): Promise<string[]> {
  const r = await c.query<{ child: string; parent: string }>(
    `select cl.relname as child, pr.relname as parent from pg_constraint k
       join pg_class cl on cl.oid = k.conrelid join pg_class pr on pr.oid = k.confrelid
     where k.contype = 'f' and k.connamespace = 'public'::regnamespace and k.conrelid <> k.confrelid`,
  );
  const done: string[] = [];
  const left = new Set(tables);
  while (left.size) {
    const ready = [...left].filter((t) => !r.rows.some((e) => e.child === t && left.has(e.parent)));
    // A cycle (none today) goes in as it is, and its foreign keys decide.
    for (const t of ready.length ? ready : [...left]) {
      done.push(t);
      left.delete(t);
    }
  }
  return done;
}

async function resetSequences(c: pg.PoolClient): Promise<void> {
  const r = await c.query<{ table: string; column: string }>(
    `select table_name as "table", column_name as "column" from information_schema.columns
     where table_schema = 'public' and column_default like 'nextval(%'`,
  );
  for (const { table, column } of r.rows)
    await c.query(
      `select setval(pg_get_serial_sequence($1, $2), coalesce((select max(${ident(column)}) from ${ident(table)}), 0) + 1, false)`,
      [ident(table), column],
    );
}
