// Docs/decisions/0060: `factory backup`, `factory restore` and the nightly backup's schedule and retention.
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Database, eq, newId, projects } from '@factory/db';
import { TEST_DATABASE_URL, resetTestDb, truncateAll } from '@factory/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { backupsDir, prune, runBackup, runRestore, untilNext } from '../src/backup';
import { parseCli } from '../src/main';
import { findAssets } from '../src/paths';
import { printer } from '../src/print';

const quiet = printer(() => {});
let database: Database;
beforeAll(async () => {
  database = await resetTestDb();
});
afterAll(async () => {
  await database.close();
});

describe('factory backup and restore (0060)', () => {
  it('takes the backup file as the one argument of restore', () => {
    expect(parseCli(['backup']).command).toBe('backup');
    expect(parseCli(['restore', 'f.gz', '--yes'])).toMatchObject({ command: 'restore', action: 'f.gz' });
    expect(() => parseCli(['restore'])).toThrow('needs the backup file');
  });

  it('backs the database up into the home, and restores it with the factory stopped', async () => {
    await truncateAll(database);
    const id = newId();
    await database.db.insert(projects).values({ id, slug: 'site', name: 'Before', config: {} });
    const home = mkdtempSync(join(tmpdir(), 'fh-'));
    // Nothing listens on port 1: no factory is running.
    const settings = { FACTORY_BIND: '127.0.0.1:1' };
    const o = { home, settings, databaseUrl: TEST_DATABASE_URL, out: quiet };
    expect(await runBackup(o)).toBe(0);
    const [file] = readdirSync(backupsDir(home));
    expect(file).toMatch(/^factory-\d{8}-\d{6}\.ndjson\.gz$/);

    await database.db.update(projects).set({ name: 'After' });
    const restore = { ...o, file: join(backupsDir(home), file!), migrationsDir: findAssets().migrationsDir };
    await expect(runRestore(restore)).rejects.toThrow('needs confirmation');
    expect(await runRestore({ ...restore, ask: async () => 'n' })).toBe(0);
    expect((await database.db.select().from(projects))[0]!.name).toBe('After');
    expect(await runRestore({ ...restore, yes: true })).toBe(0);
    const [p] = await database.db.select().from(projects).where(eq(projects.id, id));
    expect(p!.name).toBe('Before');
  });

  it('keeps the newest seven backups and plans the next one for 03:30 local time', () => {
    const dir = mkdtempSync(join(tmpdir(), 'backups-'));
    for (let d = 1; d <= 9; d++)
      writeFileSync(join(dir, `factory-202611${String(d).padStart(2, '0')}-033000.ndjson.gz`), '');
    writeFileSync(join(dir, 'notes.txt'), '');
    expect(prune(dir)).toEqual(['factory-20261101-033000.ndjson.gz', 'factory-20261102-033000.ndjson.gz']);
    expect(readdirSync(dir)).toHaveLength(8);
    const at = (h: number, m: number) => new Date(2026, 10, 5, h, m, 0, 0);
    expect(untilNext(at(1, 30))).toBe(2 * 3_600_000);
    expect(untilNext(at(3, 30))).toBe(24 * 3_600_000);
    expect(untilNext(at(23, 30))).toBe(4 * 3_600_000);
  });
});
