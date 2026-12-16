// Docs/decisions/0131 (MISSION.md, "How we know it works"): what each stage of a work item cost and what it changed,
// from the ledger. A stage that costs time and money without changing a decision, finding a problem or producing new
// evidence is a defect of the factory; this is how it shows.
import { type Db, sql } from '@factory/db';

export type StageName =
  | 'triage'
  | 'plan'
  | 'work'
  | 'task judgments'
  | 'task decisions'
  | 'investigate'
  | 'prepare'
  | 'check'
  | 'item judgments'
  | 'item decisions'
  | 'other';

export type StageValue = {
  stage: StageName;
  runs: number;
  costUsd: number;
  seconds: number;
  /** What the stage changed or produced, as plain facts. */
  effects: string[];
};

export type ItemValue = {
  stages: StageValue[];
  costUsd: number;
  /** Agent time, summed over runs (runs in parallel count separately). */
  seconds: number;
  /** The work stage's share: what the same work would have cost a single agent doing only it. */
  workShare: { cost: number; seconds: number };
};

type RunRow = {
  id: string;
  kind: string;
  task_id: string | null;
  status: string;
  started_at: Date | null;
  seconds: number | null;
  cost: number | null;
  label: string | null;
  output: { files_changed?: string[]; findings?: unknown[] } | null;
};

/** The stage a run belongs to; a fallback judgment counts as the item's once the checker has started. */
export function stageOf(
  r: { kind: string; task_id: string | null; label: string | null },
  afterChecker: boolean,
): StageName {
  const label = r.label ?? '';
  if (r.kind === 'checker') return 'check';
  if (r.kind === 'jev_fallback')
    return label.includes('intake.triage') ? 'triage' : afterChecker ? 'item judgments' : 'task judgments';
  if (r.kind === 'worker') return r.task_id ? 'work' : label === 'prepare' ? 'prepare' : 'investigate';
  if (r.kind === 'supervisor') {
    if (label === 'triage') return 'triage';
    if (label === 'plan' || label === 'replan' || label.startsWith('plan')) return 'plan';
    if (label === 'decide item') return 'item decisions';
    if (label.startsWith('decide') || label.startsWith('recover')) return 'task decisions';
  }
  return 'other';
}

const ORDER: StageName[] = [
  'triage',
  'plan',
  'work',
  'task judgments',
  'task decisions',
  'investigate',
  'prepare',
  'check',
  'item judgments',
  'item decisions',
  'other',
];

export async function itemValue(db: Db, workItemId: string): Promise<ItemValue> {
  const runs = await db.execute<RunRow>(sql`
    select r.id, r.kind, r.task_id, r.status, r.started_at, r.output,
      extract(epoch from (r.ended_at - r.started_at))::float as seconds,
      (r.usage->>'cost_usd')::float as cost,
      (select e.data->>'label' from events e where e.run_id = r.id and e.type = 'run.started' limit 1) as label
    from runs r where r.work_item_id = ${workItemId} order by r.started_at nulls last, r.created_at`);
  const stages = new Map<StageName, StageValue>();
  const at = (s: StageName) => {
    const v = stages.get(s) ?? { stage: s, runs: 0, costUsd: 0, seconds: 0, effects: [] };
    stages.set(s, v);
    return v;
  };
  let checkerSeen = false;
  let filesChanged = 0;
  for (const r of runs.rows) {
    if (r.kind === 'checker') checkerSeen = true;
    const v = at(stageOf(r, checkerSeen));
    v.runs++;
    v.costUsd += r.cost ?? 0;
    v.seconds += r.seconds ?? 0;
    if (r.kind === 'worker' && r.task_id) filesChanged += r.output?.files_changed?.length ?? 0;
  }
  // Jev's own judgments (not the fallback) cost money too.
  const jev = await db.execute<{ task: boolean; n: number; cost: number; routed: number }>(sql`
    select task_id is not null as task, count(*)::int as n, coalesce(sum(cost_usd), 0)::float as cost,
      count(*) filter (where route <> 'auto')::int as routed
    from judgments where work_item_id = ${workItemId} and checkpoint = 'check.acceptance' group by 1`);
  for (const j of jev.rows) {
    const v = at(j.task ? 'task judgments' : 'item judgments');
    v.costUsd += j.cost;
    v.effects.push(`${j.n} judgment(s), ${j.routed} not confident enough to decide alone`);
  }
  const decisions = await db.execute<{
    task: boolean;
    rule: string | null;
    action: string;
    by: string;
    n: number;
  }>(sql`
    select task_id is not null as task, rule_id as rule, action::text, decided_by::text as by, count(*)::int as n
    from decisions where work_item_id = ${workItemId} group by 1, 2, 3, 4 order by 1, 2`);
  for (const d of decisions.rows) {
    const s: StageName =
      d.by === 'supervisor'
        ? d.task
          ? 'task decisions'
          : 'item decisions'
        : d.task
          ? 'task judgments'
          : 'item judgments';
    if (d.by === 'human') continue;
    at(s).effects.push(`${d.n}× ${d.rule ?? '?'} ${d.action}`);
  }
  const found = await db.execute<{ task: boolean; n: number; major: number }>(sql`
    select task_id is not null as task, count(*)::int as n,
      count(*) filter (where severity in ('blocker', 'major'))::int as major
    from findings where work_item_id = ${workItemId} group by 1`);
  for (const f of found.rows)
    if (!f.task) at('check').effects.push(`${f.n} finding(s), ${f.major} blocker or major`);
  const observed = await db.execute<{ n: number; commands: number; failed: number }>(sql`
    select count(*)::int as n, coalesce(sum((data->>'commands')::int), 0)::int as commands, coalesce(sum((data->>'failed')::int), 0)::int as failed
    from events where work_item_id = ${workItemId} and type = 'checker.observed'`);
  const o = observed.rows[0];
  // Runs from before the observation was recorded have none: say nothing rather than "ran 0".
  if (stages.has('check') && o?.n)
    at('check').effects.push(`ran ${o.commands} command(s) itself, ${o.failed} failed`);
  const prepared = await db.execute<{ ok: boolean }>(sql`
    select (data->>'prepared')::boolean as ok from events
    where work_item_id = ${workItemId} and type = 'workspace.prepared'`);
  for (const p of prepared.rows)
    at('prepare').effects.push(p.ok ? 'prepared the checkout' : 'did not finish');
  if (stages.has('work')) at('work').effects.unshift(`${filesChanged} file change(s) reported`);

  const list = ORDER.filter((s) => stages.has(s)).map((s) => {
    const v = stages.get(s)!;
    return { ...v, costUsd: round(v.costUsd), seconds: Math.round(v.seconds) };
  });
  const costUsd = round(list.reduce((n, s) => n + s.costUsd, 0));
  const seconds = list.reduce((n, s) => n + s.seconds, 0);
  const work = stages.get('work');
  return {
    stages: list,
    costUsd,
    seconds,
    workShare: {
      cost: costUsd > 0 ? round((work?.costUsd ?? 0) / costUsd) : 0,
      seconds: seconds > 0 ? round((work?.seconds ?? 0) / seconds) : 0,
    },
  };
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/** One line per stage, for a log, a comment or a briefing. */
export function valueText(v: ItemValue): string {
  const lines = v.stages.map(
    (s) =>
      `- ${s.stage}: ${s.runs} run(s), $${s.costUsd.toFixed(2)}, ${s.seconds}s${s.effects.length ? ` — ${s.effects.join('; ')}` : ''}`,
  );
  lines.push(
    `Total $${v.costUsd.toFixed(2)}, ${v.seconds}s of agent time; the work itself was ${Math.round(v.workShare.cost * 100)}% of the cost and ${Math.round(v.workShare.seconds * 100)}% of the time.`,
  );
  return lines.join('\n');
}

/**
 * Docs/decisions/0131: what each stage has cost on this project's recent work items, for the planner to weigh how
 * heavy a plan should be (MISSION.md, self-organizing). Null until there are two items to compare.
 */
export async function projectValueSection(db: Db, projectId: string, last = 10): Promise<string | null> {
  const r = await db.execute<{ data: ItemValue }>(sql`
    select data from events where project_id = ${projectId} and type = 'item.value'
    order by id desc limit ${last}`);
  if (r.rows.length < 2) return null;
  const per = new Map<string, { n: number; cost: number; seconds: number }>();
  for (const { data } of r.rows)
    for (const s of data.stages ?? []) {
      const p = per.get(s.stage) ?? { n: 0, cost: 0, seconds: 0 };
      per.set(s.stage, { n: p.n + 1, cost: p.cost + s.costUsd, seconds: p.seconds + s.seconds });
    }
  const n = r.rows.length;
  const work = r.rows.reduce((x, { data }) => x + (data.workShare?.cost ?? 0), 0) / n;
  return [
    `## What each stage cost on this project's last ${n} work items`,
    '',
    ...ORDER.filter((s) => per.has(s)).map((s) => {
      const p = per.get(s)!;
      return `- ${s}: in ${p.n} of ${n}, on average $${(p.cost / p.n).toFixed(2)} and ${Math.round(p.seconds / p.n)}s`;
    }),
    '',
    `The work itself was ${Math.round(work * 100)}% of the cost on average. Each task you add costs its own run, judgments and merge: plan as few as the issue needs.`,
  ].join('\n');
}
