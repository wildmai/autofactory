import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plan, Review, WorkReport } from '@factory/contracts';
import { newId, sql, withTx } from '@factory/db';
import { type TeamView, teamSection } from '@factory/engine';
import type { AppContext } from './context';
import { projectPath } from './project-dir';

type MemoryRow = {
  item_id: string;
  external_key: string;
  objective: string;
  description: string;
  item_state: string;
  slug: string;
  plan_id: string;
  summary: string;
  assumptions: string[];
  revision: string;
  task_id: string;
  key: string;
  role: string;
  title: string;
  goal: string;
  state: string;
  cycle: number;
  depends_on: string[];
  acceptance: unknown;
  allowed_paths: string[];
  todo: Plan | null;
  verified: Array<{ eventId: string; key: string; commit: string; report: WorkReport | Review }>;
  history: Array<{ sourceEvent: string; cycle: number; key: string; commit: string; summary: string }>;
  blocked: {
    key?: string;
    error?: string;
    sourceEvent?: string;
    recordedAt?: string;
    report?: { summary?: string; acceptance?: WorkReport['acceptance']; open_questions?: string[] };
  } | null;
};

function writeJson(file: string, value: unknown) {
  const temporary = `${file}.${newId()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** A disposable projection of committed state. The issue lock also covers publication to disk. */
export async function taskMemory(
  ctx: AppContext,
  scope: { taskId: string; workItemId?: string } | { workItemId: string; taskId?: string },
) {
  const itemId = scope.workItemId
    ? sql`${scope.workItemId}::uuid`
    : sql`(select work_item_id from tasks where id=${scope.taskId})`;
  return withTx(ctx.database.pool, async (tx) => {
    await tx.db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${itemId}::text,101))`);
    const rows = (
      await tx.db.execute<MemoryRow>(sql`
      select w.id as item_id,w.external_key,w.title as objective,w.body as description,w.state as item_state,p.slug,
        pl.id as plan_id,pl.body->>'summary' as summary,pl.body->'assumptions' as assumptions,
        (select coalesce(max(id),0)::text from events where work_item_id=w.id) as revision,
        t.id as task_id,t.key,t.role_id as role,t.title,t.state,t.cycle,t.depends_on,t.acceptance,t.allowed_paths,
        (select step->>'goal' from jsonb_array_elements(pl.body->'tasks') step where step->>'key'=t.key limit 1) as goal,
        todo.data->'plan' as todo,
        coalesce((select jsonb_agg(jsonb_build_object('sourceEvent',v.id::text,'cycle',v.data->'cycle',
          'key',v.data->>'key','commit',v.data->>'commit','summary',left(v.data->'report'->>'summary',1600)) order by v.id)
          from events v where v.task_id=t.id and v.type='task.todo.verified'),'[]'::jsonb) as history,
        coalesce((select jsonb_agg(jsonb_build_object('eventId',v.id::text,'key',v.data->>'key',
          'commit',v.data->>'commit','report',v.data->'report')) from events v
          where v.task_id=t.id and v.id>todo.id and v.type='task.todo.verified'
            and v.data->>'cycle'=t.cycle::text),'[]'::jsonb) as verified,
        (select b.data || jsonb_build_object('sourceEvent',b.id::text,'recordedAt',b.created_at)
          from events b where b.task_id=t.id and b.id>todo.id and b.type='task.todo.blocked'
          and b.data->>'cycle'=t.cycle::text order by b.id desc limit 1) as blocked
      from work_items w
      join projects p on p.id=w.project_id join plans pl on pl.work_item_id=w.id and pl.active
      join tasks t on t.plan_id=pl.id
      left join lateral (select e.id,e.data from events e where e.task_id=t.id
        and e.type='task.todo.planned' and e.data->>'cycle'=t.cycle::text and e.data->>'strategy'='agent'
        and not exists (select 1 from events d where d.task_id=t.id and d.type='task.execution.direct'
          and d.data->>'cycle'=t.cycle::text and d.id>e.id) order by e.id desc limit 1) todo on true
      where w.id=${itemId} order by t.created_at,t.key`)
    ).rows;
    const first = rows[0];
    if (!first) return null;
    const directory = projectPath(ctx, { slug: first.slug }, 'memory', first.item_id);
    const agents = join(directory, 'revisions', first.revision);
    mkdirSync(agents, { recursive: true });
    const metadata = {
      schemaVersion: 1,
      revision: first.revision,
      generatedAt: new Date().toISOString(),
      planId: first.plan_id,
    };
    const tasks = rows.map((row) => {
      const verified = new Set(row.verified.map((record) => record.key));
      const steps = row.todo?.tasks ?? [];
      const current = steps.find((step) => !verified.has(step.key));
      const blocked = row.blocked?.key === current?.key ? row.blocked : null;
      const file = join(agents, `${row.task_id}.json`);
      writeJson(file, {
        ...metadata,
        taskId: row.task_id,
        key: row.key,
        role: row.role,
        state: row.state,
        cycle: row.cycle,
        assignment: {
          title: row.title,
          goal: row.goal,
          acceptance: row.acceptance,
          allowedPaths: row.allowed_paths,
          dependsOn: row.depends_on,
        },
        executionPlan: row.todo,
        steps: steps.map((step) => ({
          key: step.key,
          state: verified.has(step.key) ? 'verified' : step.key === current?.key ? 'current' : 'pending',
        })),
        current: current?.key ?? null,
        historicalEvidence: row.history,
        verifiedEvidence: row.verified.map((record) => ({
          sourceEvent: record.eventId,
          key: record.key,
          commit: record.commit,
          summary: record.report.summary.slice(0, 1600),
          acceptance:
            'acceptance' in record.report
              ? record.report.acceptance.map((claim) => ({
                  ...claim,
                  evidence: claim.evidence.slice(0, 1200),
                }))
              : [],
        })),
        blocked,
      });
      return {
        id: row.task_id,
        key: row.key,
        role: row.role,
        title: row.title,
        state: row.state,
        dependsOn: row.depends_on,
        memory: file,
        progress: row.todo
          ? {
              verified: steps.filter((step) => verified.has(step.key)).length,
              total: steps.length,
              current: current?.key ?? null,
            }
          : null,
        blocked: blocked
          ? (blocked.error ?? blocked.report?.summary ?? 'Evidence is missing.').slice(0, 500)
          : null,
      };
    });
    const shared = join(directory, 'plan.json');
    writeJson(shared, {
      ...metadata,
      workItem: {
        id: first.item_id,
        key: first.external_key,
        objective: first.objective,
        description: first.description,
        state: first.item_state,
      },
      summary: first.summary,
      assumptions: first.assumptions,
      tasks,
    });
    const own = tasks.find((task) => task.id === scope.taskId);
    const previous = own?.blocked ? rows.find((row) => row.task_id === scope.taskId)?.blocked : null;
    const checkpoint = previous
      ? [
          'Last attempt for your current TODO',
          JSON.stringify({
            task: own!.key,
            step: own!.progress?.current,
            sourceEvent: previous.sourceEvent,
            recordedAt: previous.recordedAt,
            error: previous.error,
            summary: previous.report?.summary?.slice(0, 1600),
            missing: previous.report?.acceptance
              ?.filter((claim) => !claim.met)
              .map((claim) => ({ id: claim.id, evidence: claim.evidence.slice(0, 400) })),
            questions: previous.report?.open_questions?.slice(0, 4).map((question) => question.slice(0, 400)),
          }),
          'These are historical observations and unverified claims. Collect current evidence for every remaining criterion.',
        ].join('\n')
      : null;
    const team: TeamView = {
      summary: first.summary,
      assumptions: first.assumptions ?? [],
      tasks: tasks.map((task) => ({ ...task, mine: task.id === scope.taskId })),
    };
    return {
      directory,
      shared,
      own: own?.memory ?? null,
      checkpoint,
      briefing: [
        teamSection(team),
        `Shared task JSON memory: ${shared}`,
        ...(own ? [`Your execution JSON memory: ${own.memory}`] : []),
        `Memory revision ${metadata.revision}. Use the shared goal and state for coordination and, when present, the approved local plan for checkpoints. Historical evidence retains its source and candidate; it does not establish current completion. Reuse applicable observations and rerun checks affected by changes. Propose necessary corrections through the report contracts. Completion requires current checks and acceptance evidence.`,
      ].join('\n\n'),
    };
  });
}
