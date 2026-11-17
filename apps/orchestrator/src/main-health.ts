// Docs/decisions/0051: the default branch is watched, not reported. When its head changes, the factory runs the
// project's required check commands there; if one fails, it opens a bug issue for itself (the scheduled-issue path of
// section 15, playbook `bug`), so a red default branch becomes work without a person noticing it first.
import { join } from 'node:path';
import { type CheckOutcome, commandChecks, runCommandCheck } from '@factory/checks';
import { events, and, appendEvent, desc, eq, like, workItems } from '@factory/db';
import { type WorkState, isOpenWorkState } from '@factory/engine';
import type { Provider } from '@factory/trackers';
import { type AppContext, type ProjectRow, configOf, issueProvider } from './context';
import { mayPropose } from './noise';
import { enqueueOutbox } from './outbox';
import { projectPath } from './project-dir';
import { SCHEDULED_LABEL, scheduledMarker } from './schedules';

/** The schedule id in the issue's marker: identifies the factory's own default-branch issues. */
export const MAIN_HEALTH_SCHEDULE = 'factory:main-health';
const TAIL_CHARS = 3000;

export type MainHealthResult =
  | 'off'
  | 'unchanged'
  | 'no_checks'
  | 'healthy'
  | 'opened'
  | 'open_already'
  /** Docs/decisions/0084: the last three such issues were not wanted. */
  | 'quiet';

export async function mainHealth(ctx: AppContext, project: ProjectRow): Promise<MainHealthResult> {
  const config = configOf(project);
  if (!config.policies.watch_default_branch) return 'off';
  const branch = config.project.default_branch;
  const ws = await ctx.workspace(project);
  await ws.ensureRepo();
  const sha = await ws.head(`origin/${branch}`);
  const [last] = await ctx.db
    .select()
    .from(events)
    .where(and(eq(events.projectId, project.id), eq(events.type, 'main_health.checked')))
    .orderBy(desc(events.id))
    .limit(1);
  if ((last?.data as { sha?: string } | undefined)?.sha === sha) return 'unchanged';

  const checks = commandChecks(config.checks).filter((c) => c.required);
  if (!checks.length) {
    await appendEvent(ctx.db, {
      projectId: project.id,
      type: 'main_health.checked',
      data: { sha, failed: [] },
    });
    return 'no_checks';
  }
  const dir = await ws.probeWorktree('main-health', sha);
  const results: CheckOutcome[] = [];
  try {
    for (const c of checks)
      results.push(
        await runCommandCheck(c, {
          cwd: dir,
          logDir: projectPath(ctx, project, 'runs', 'main-health', sha.slice(0, 12)),
        }),
      );
  } finally {
    await ws.removeWorktree(dir).catch(() => {});
  }
  const failed = results.filter((r) => !r.ok);
  await appendEvent(ctx.db, {
    projectId: project.id,
    type: 'main_health.checked',
    data: { sha, failed: failed.map((f) => f.name) },
  });
  if (!failed.length) return 'healthy';

  // One open item at a time: while the factory works on a red branch, newer red heads are the same problem.
  const mine = await ctx.db
    .select({ state: workItems.state })
    .from(workItems)
    .where(
      and(eq(workItems.projectId, project.id), like(workItems.body, `%schedule=${MAIN_HEALTH_SCHEDULE}%`)),
    );
  const open = mine.filter((w) => isOpenWorkState(w.state as WorkState));
  if (open.length) return 'open_already';
  if (!(await mayPropose(ctx.db, project.id, 'main_health'))) return 'quiet';

  const provider: Provider = issueProvider(config) ?? 'github';
  await enqueueOutbox(ctx.db, {
    projectId: project.id,
    provider,
    op: {
      op: 'issue.create',
      title: `${branch} fails ${failed.map((f) => f.name).join(', ')}`,
      body: mainHealthBody(branch, sha, failed, config.checks),
      labels: [config.triggers.label, SCHEDULED_LABEL],
    },
    idempotencyKey: `main-health:${project.id}:${sha}`,
  });
  ctx.logger.info({ project: project.slug, sha, failed: failed.map((f) => f.name) }, 'default branch is red');
  return 'opened';
}

export function mainHealthBody(
  branch: string,
  sha: string,
  failed: CheckOutcome[],
  checks: Parameters<typeof commandChecks>[0],
): string {
  const commands = new Map(commandChecks(checks).map((c) => [c.name, c.command]));
  return [
    scheduledMarker(MAIN_HEALTH_SCHEDULE, 'bug'),
    `The factory ran the project's required checks on \`${branch}\` at ${sha.slice(0, 12)} and ${failed.length === 1 ? 'one fails' : `${failed.length} fail`}.`,
    'Fix the code (or the test, if the test is wrong) so they pass again; do not skip or delete a failing test.',
    '',
    ...failed.flatMap((f) => [
      `### ${f.name}: \`${commands.get(f.name) ?? f.name}\``,
      f.summary,
      '',
      '```',
      String(f.detail?.tail ?? '').slice(-TAIL_CHARS),
      '```',
      '',
    ]),
  ].join('\n');
}
