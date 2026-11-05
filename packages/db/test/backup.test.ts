// Docs/decisions/0060: a backup is one consistent snapshot of every table; a restore puts every row back, sequences too.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../src/client';
import {
  events,
  appendEvent,
  backupDatabase,
  eq,
  newId,
  projects,
  readBackup,
  restoreDatabase,
  sql,
  workItems,
} from '../src/index';
import { resetTestDb, truncateAll } from '../src/testing';

let database: Database;
beforeAll(async () => {
  database = await resetTestDb();
});
afterAll(async () => {
  await database.close();
});

describe('backups (0060)', () => {
  it('writes every table and restores every row, foreign keys, types and sequences included', async () => {
    await truncateAll(database);
    const projectId = newId();
    await database.db
      .insert(projects)
      .values({ id: projectId, slug: 'site', name: 'Site "quoted"\nname', config: { a: [1, 2] } });
    const itemId = newId();
    await database.db.insert(workItems).values({
      id: itemId,
      projectId,
      provider: 'github',
      externalId: '7',
      externalKey: 'GH #7',
      url: 'u',
      title: 'Ünïcode ✓ and {"table": "not a marker"}',
      body: 'b',
      author: 'alice',
      state: 'in_progress',
      budgetUsd: '15.5000',
      riskFlags: ['auth', 'payments'],
    });
    for (let i = 0; i < 2500; i++)
      await appendEvent(database.db, { projectId, workItemId: itemId, type: 'run.log', data: { i } });

    const file = join(mkdtempSync(join(tmpdir(), 'backup-')), 'factory.ndjson.gz');
    const r = await backupDatabase(database.pool, file);
    expect(r.rows).toBe(2502);
    const header = await readBackup(file);
    expect(header).toMatchObject({ format: 'factory-backup', rows: 2502 });
    expect(header.tables).toContain('work_items');
    expect(header.migrations).toBeGreaterThan(0);

    const before = await database.db.select().from(workItems);
    const lastEvent = (await database.db.execute<{ m: string }>(sql`select max(id) as m from events`))
      .rows[0]!.m;
    await database.db.delete(events);
    await database.db.update(workItems).set({ title: 'changed' });

    expect(await restoreDatabase(database.pool, file)).toEqual({ tables: header.tables.length, rows: 2502 });
    expect(await database.db.select().from(workItems)).toEqual(before);
    const [p] = await database.db.select().from(projects).where(eq(projects.id, projectId));
    expect(p).toMatchObject({ name: 'Site "quoted"\nname', config: { a: [1, 2] } });
    expect(await database.db.$count(events)).toBe(2500);
    // New events continue after the restored ids.
    await appendEvent(database.db, { projectId, type: 'after', data: {} });
    const [after] = await database.db.select().from(events).where(eq(events.type, 'after'));
    expect(after!.id).toBe(Number(lastEvent) + 1);
  });

  it('refuses a file that is cut short, and leaves the database alone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'backup-'));
    const file = join(dir, 'cut.ndjson.gz');
    writeFileSync(
      file,
      gzipSync(
        `${JSON.stringify({ format: 'factory-backup', version: 1, createdAt: '', migrations: 1, tables: ['projects'] })}\n{"@table":"projects"}\n`,
      ),
    );
    const count = await database.db.$count(projects);
    await expect(restoreDatabase(database.pool, file)).rejects.toThrow('is incomplete');
    expect(await database.db.$count(projects)).toBe(count);
    const other = join(dir, 'other.gz');
    writeFileSync(other, gzipSync('{"hello":1}\n'));
    await expect(readBackup(other)).rejects.toThrow('is not a factory backup');
  });
});
