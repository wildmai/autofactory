import { events, type Database, eq, newId, outbox, projects, schedules } from '@factory/db';
import { resetTestDb, truncateAll } from '@factory/db/testing';
import { parseFactoryConfig } from '@factory/registry';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../src/context';
import {
  nextRun,
  readScheduledMarker,
  scheduledMarker,
  schedulesJob,
  syncSchedules,
  validateSchedules,
} from '../src/schedules';

let database: Database;
let projectId: string;
const config = (schedulesList: unknown[]) =>
  parseFactoryConfig({
    project: { slug: 's', name: 'S', timezone: 'Europe/Berlin', default_branch: 'main' },
    bindings: { github: { owner: 'acme', repo: 'sandbox' } },
    schedules: schedulesList,
  });
const ctx = () => ({ db: database.db, database, logger: pino({ level: 'silent' }) }) as unknown as AppContext;

beforeAll(async () => {
  database = await resetTestDb();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await truncateAll(database);
  projectId = newId();
});

describe('schedules', () => {
  it('computes the next run in the schedule timezone', () => {
    // 02:00 in Berlin (CEST, UTC+2) on the next day.
    expect(nextRun('0 2 * * *', 'Europe/Berlin', new Date('2026-10-23T12:00:00Z')).toISOString()).toBe(
      '2026-10-24T00:00:00.000Z',
    );
  });

  it('rejects an invalid cron or an unknown playbook', () => {
    const playbooks = new Map([['deps-update', {}]]);
    expect(() =>
      validateSchedules(config([{ name: 'x', cron: 'nope', playbook: 'deps-update' }]), playbooks),
    ).toThrow(/invalid cron/);
    expect(() =>
      validateSchedules(config([{ name: 'x', cron: '0 2 * * *', playbook: 'nope' }]), playbooks),
    ).toThrow(/unknown playbook/);
  });

  it('round-trips the scheduled marker', () => {
    expect(readScheduledMarker(`${scheduledMarker('abc', 'deps-update')}\nbody`)).toEqual({
      scheduleId: 'abc',
      playbook: 'deps-update',
    });
    expect(readScheduledMarker('<!-- factory:v1 kind=status -->')).toBeNull();
  });

  it('mirrors config into rows and disables removed schedules', async () => {
    const c = config([
      { name: 'Nightly deps', cron: '0 2 * * *', playbook: 'deps-update' },
      { name: 'Weekly docs', cron: '0 9 * * 1', playbook: 'docs' },
    ]);
    await database.db.insert(projects).values({ id: projectId, slug: 's', name: 'S', config: c });
    await syncSchedules(database.db, projectId, c, new Date('2026-10-23T12:00:00Z'));
    let rows = await database.db.select().from(schedules).where(eq(schedules.projectId, projectId));
    expect(rows.map((r) => [r.name, r.enabled, r.timezone]).sort()).toEqual([
      ['Nightly deps', true, 'Europe/Berlin'],
      ['Weekly docs', true, 'Europe/Berlin'],
    ]);
    await syncSchedules(
      database.db,
      projectId,
      config([{ name: 'Nightly deps', cron: '0 2 * * *', playbook: 'deps-update' }]),
    );
    rows = await database.db.select().from(schedules).where(eq(schedules.projectId, projectId));
    expect(rows.find((r) => r.name === 'Weekly docs')!.enabled).toBe(false);
  });

  it('fires a due schedule once: advances next_run_at and queues its issue', async () => {
    const c = config([{ name: 'Nightly deps', cron: '0 2 * * *', playbook: 'deps-update' }]);
    await database.db.insert(projects).values({ id: projectId, slug: 's', name: 'S', config: c });
    await syncSchedules(database.db, projectId, c);
    const now = new Date('2026-10-24T00:00:05Z');
    await database.db.update(schedules).set({ nextRunAt: new Date('2026-10-24T00:00:00Z') });

    expect(await schedulesJob(ctx(), now)).toBe(1);
    expect(await schedulesJob(ctx(), now)).toBe(0);
    const [row] = await database.db.select().from(schedules);
    expect(row!.nextRunAt!.toISOString()).toBe('2026-10-25T00:00:00.000Z');
    const [o] = await database.db.select().from(outbox);
    const op = (o!.payload as { op: { op: string; title: string; labels: string[]; body: string } }).op;
    expect(op).toMatchObject({
      op: 'issue.create',
      title: 'Nightly deps · 2026-10-24',
      labels: ['factory', 'factory:scheduled'],
    });
    expect(readScheduledMarker(op.body)).toEqual({ scheduleId: row!.id, playbook: 'deps-update' });
    expect((await database.db.select().from(events)).map((e) => e.type)).toContain('schedule.fired');
  });
});
