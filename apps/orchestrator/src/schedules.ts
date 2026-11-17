// Section 15: project schedules (a tracked issue and a normal work item run) and internal issues (7.4).
import {
  type Db,
  type TxContext,
  and,
  appendEvent,
  eq,
  lte,
  newId,
  schedules,
  stableUuid,
  withTx,
} from '@factory/db';
import type { FactoryConfig } from '@factory/registry';
import { type Provider, marker, parseMarker } from '@factory/trackers';
import { CronExpressionParser } from 'cron-parser';
import { type AppContext, issueProvider, loadProject } from './context';
import { enqueueOutbox } from './outbox';

export const SCHEDULED_LABEL = 'factory:scheduled';

export const MAINTENANCE_JOBS = [
  'harness-health',
  'cleanup',
  'calibration',
  'retro',
  'main-health',
  'preferences',
] as const;
export type MaintenanceJob = (typeof MAINTENANCE_JOBS)[number];
/** Section 15 internal jobs as built-in per-project schedules; their playbook column is `internal:<job>`. */
export const BUILTIN_SCHEDULES: ReadonlyArray<{ name: string; cron: string; job: MaintenanceJob }> = [
  { name: 'factory:harness-health', cron: '0 * * * *', job: 'harness-health' },
  { name: 'factory:cleanup', cron: '0 3 * * *', job: 'cleanup' },
  { name: 'factory:calibration', cron: '0 4 * * *', job: 'calibration' },
  { name: 'factory:retro', cron: '0 9 * * 1', job: 'retro' },
  // Docs/decisions/0082: the weekly review of what the factory remembers.
  { name: 'factory:preferences', cron: '30 9 * * 1', job: 'preferences' },
  // Docs/decisions/0051: runs only with policies.watch_default_branch, and checks only a new head.
  { name: 'factory:main-health', cron: '*/15 * * * *', job: 'main-health' },
];
const INTERNAL_PLAYBOOK = 'internal:';
export const INTERNAL_LABEL = 'factory:internal';

export function nextRun(cron: string, timezone: string, after: Date): Date {
  return CronExpressionParser.parse(cron, { currentDate: after, tz: timezone }).next().toDate();
}

/** Throws with a readable message when a schedule in the config cannot run. */
export function validateSchedules(config: FactoryConfig, playbooks: Map<string, unknown>): void {
  for (const s of config.schedules) {
    if (s.name.startsWith('factory:'))
      throw new Error(`schedule "${s.name}": names starting with factory: are reserved`);
    try {
      nextRun(s.cron, s.timezone ?? config.project.timezone, new Date());
    } catch (err) {
      throw new Error(`schedule "${s.name}": invalid cron "${s.cron}" (${(err as Error).message})`);
    }
    if (!playbooks.has(s.playbook)) throw new Error(`schedule "${s.name}": unknown playbook ${s.playbook}`);
  }
}

/** Mirrors `config.schedules` into the schedules table: upsert by name, disable the ones removed. */
export async function syncSchedules(
  db: Db,
  projectId: string,
  config: FactoryConfig,
  now = new Date(),
): Promise<void> {
  const existing = await db.select().from(schedules).where(eq(schedules.projectId, projectId));
  const seen = new Set<string>();
  const all = [
    ...config.schedules,
    ...BUILTIN_SCHEDULES.map((b) => ({
      name: b.name,
      cron: b.cron,
      playbook: `${INTERNAL_PLAYBOOK}${b.job}`,
      timezone: undefined,
    })),
  ];
  for (const s of all) {
    seen.add(s.name);
    const timezone = s.timezone ?? config.project.timezone;
    const row = existing.find((e) => e.name === s.name);
    const values = {
      cron: s.cron,
      timezone,
      playbook: s.playbook,
      issueTemplate: { title: s.name, body: `Scheduled run of **${s.name}** (playbook \`${s.playbook}\`).` },
      enabled: true,
    };
    const changed = !row || !row.enabled || row.cron !== s.cron || row.timezone !== timezone;
    const nextRunAt = changed ? nextRun(s.cron, timezone, now) : row.nextRunAt;
    if (row)
      await db
        .update(schedules)
        .set({ ...values, nextRunAt })
        .where(eq(schedules.id, row.id));
    else await db.insert(schedules).values({ id: newId(), projectId, name: s.name, ...values, nextRunAt });
  }
  for (const e of existing)
    if (!seen.has(e.name) && e.enabled)
      await db.update(schedules).set({ enabled: false }).where(eq(schedules.id, e.id));
}

/** Marker on the first line of a scheduled job's issue; intake trusts it only on issues the bot opened. */
export function scheduledMarker(scheduleId: string, playbook: string): string {
  return marker('scheduled', { schedule: scheduleId, playbook });
}

export function readScheduledMarker(body: string): { scheduleId: string; playbook: string } | null {
  const m = parseMarker(body);
  if (m?.kind !== 'scheduled' || !m.attrs.schedule || !m.attrs.playbook) return null;
  return { scheduleId: m.attrs.schedule, playbook: m.attrs.playbook };
}

/**
 * Every 30 s: each due schedule advances to its next run and opens its issue (labelled `factory` and
 * `factory:scheduled`) through the outbox. The work item is created when that issue is ingested.
 */
export async function schedulesJob(ctx: AppContext, now = new Date()): Promise<number> {
  const due = await ctx.db
    .select()
    .from(schedules)
    .where(and(eq(schedules.enabled, true), lte(schedules.nextRunAt, now)));
  let opened = 0;
  for (const s of due) {
    const { project, config } = await loadProject(ctx.db, s.projectId);
    const provider: Provider = issueProvider(config) ?? 'github';
    const runAt = s.nextRunAt!;
    await withTx(ctx.database.pool, async (tx) => {
      const claimed = await tx.db
        .update(schedules)
        .set({ lastRunAt: now, nextRunAt: nextRun(s.cron, s.timezone, now) })
        .where(and(eq(schedules.id, s.id), eq(schedules.nextRunAt, runAt)))
        .returning({ id: schedules.id });
      if (!claimed.length) return;
      if (s.playbook.startsWith(INTERNAL_PLAYBOOK)) {
        await ctx.queue.send(
          'maintenance',
          {
            job: s.playbook.slice(INTERNAL_PLAYBOOK.length),
            projectId: project.id,
            runAt: runAt.toISOString(),
          },
          { singletonKey: `maintenance:${s.id}:${runAt.toISOString()}`, tx: { exec: tx.exec } },
        );
        return;
      }
      const template = s.issueTemplate as { title: string; body: string };
      const date = runAt.toISOString().slice(0, 10);
      await enqueueOutbox(tx.db, {
        projectId: project.id,
        provider,
        op: {
          op: 'issue.create',
          title: `${template.title} · ${date}`,
          body: `${scheduledMarker(s.id, s.playbook)}\n${template.body}`,
          labels: [config.triggers.label, SCHEDULED_LABEL],
        },
        idempotencyKey: `schedule:${s.id}:${runAt.toISOString()}`,
        link: { entityType: 'schedule_run', entityId: stableUuid(`schedule:${s.id}:${runAt.toISOString()}`) },
      });
      await appendEvent(tx.db, {
        projectId: project.id,
        type: 'schedule.fired',
        data: { schedule: s.id, name: s.name, run_at: runAt.toISOString() },
      });
      opened++;
    });
  }
  return opened;
}

/** Opens a `factory:internal` issue in the internal binding (7.4), once per key. */
export async function openInternalIssue(
  ctx: AppContext,
  tx: Pick<TxContext, 'db'>,
  a: { projectId: string; config: FactoryConfig; key: string; title: string; body: string },
): Promise<void> {
  if (!a.config.sync.internal_work_as_issues) return;
  const provider = a.config.bindings.internal ?? (a.config.bindings.github ? 'github' : 'linear');
  await enqueueOutbox(tx.db, {
    projectId: a.projectId,
    provider,
    op: {
      op: 'issue.create',
      title: a.title,
      body: `${marker('internal', { key: a.key })}\n${a.body}`,
      labels: [INTERNAL_LABEL],
    },
    idempotencyKey: `internal:${a.projectId}:${a.key}`,
    link: { entityType: 'internal', entityId: stableUuid(`internal:${a.projectId}:${a.key}`) },
  });
  ctx.logger.info({ project: a.projectId, key: a.key }, 'internal issue queued');
}
