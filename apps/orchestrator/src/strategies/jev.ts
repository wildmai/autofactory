// Judgments through Jev (section 10): intake.triage, check.acceptance and act.failure_class.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Review, WorkReport } from '@factory/contracts';
import { and, asc, desc, eq, gte, judgments, runs, sql, workItems } from '@factory/db';
import { type TaskRow, type WorkItemRow, isRetiredCriterion } from '@factory/engine';
import {
  type Answers,
  type AskInput,
  type ChoiceAnswer,
  JevClient,
  JudgmentService,
  acceptanceState,
  choiceOf,
  consistencyState,
  duplicateQuestion,
  failureClassState,
  intakeState,
  loadCatalog,
  noulOf,
  readinessLevel,
} from '@factory/jev';
import { thresholdsFor } from '@factory/registry';
import type { AcceptanceInput, AppContext, Judgments, ProjectRow, TriageResult } from '../context';
import { configOf } from '../context';
import { peopleComments } from '../conversation';
import { RUN_PROFILES, runRole } from './role-run';

const AREAS = ['frontend', 'backend', 'data', 'infra'] as const;

/** README head and top-level modules from the project's clone, for the intake state. */
async function repoFacts(
  ctx: AppContext,
  project: ProjectRow,
): Promise<{ readme: string; modules: string[] }> {
  try {
    const ws = await ctx.workspace(project);
    await ws.ensureRepo();
    const readmePath = ['README.md', 'readme.md', 'README'].map((f) => join(ws.repoDir, f)).find(existsSync);
    const files = execFileSync('git', ['ls-files'], { cwd: ws.repoDir, maxBuffer: 50_000_000 })
      .toString()
      .split('\n');
    const modules = [...new Set(files.filter(Boolean).map((f) => f.split('/').slice(0, 2).join('/')))].slice(
      0,
      200,
    );
    return { readme: readmePath ? readFileSync(readmePath, 'utf8').slice(0, 2000) : '', modules };
  } catch {
    return { readme: '', modules: [] };
  }
}

/**
 * Docs/decisions/0039: a review has no claim per criterion, only a verdict, findings and a summary that holds the
 * evidence. Without this every criterion of a review read "no claim" and was judged not met.
 */
export function reviewClaim(
  review: Review | null,
  criterionId: string,
): { met: boolean; evidence: string } | null {
  if (!review || typeof review.verdict !== 'string' || typeof review.summary !== 'string') return null;
  const mine = (review.findings ?? []).filter((f) => f.criterion_id === criterionId);
  const severe = mine.some((f) => f.severity === 'blocker' || f.severity === 'major');
  const findings = mine.map((f) => `${f.severity}: ${f.title} (${f.file}${f.line ? `:${f.line}` : ''})`);
  return {
    met: review.verdict === 'approve' && !severe,
    evidence: [
      `Review verdict: ${review.verdict}.`,
      findings.length
        ? `Findings on ${criterionId}: ${findings.join('; ')}.`
        : `No findings on ${criterionId}.`,
      `Review summary:\n${review.summary}`,
    ].join('\n'),
  };
}

export function createJevJudgments(
  ctx: AppContext,
  opts: { client: (project: ProjectRow) => Promise<JevClient | null> },
): Judgments {
  const catalog = loadCatalog(ctx.registry.configDir);
  const services = new Map<string, JudgmentService>();
  const serviceFor = async (project: ProjectRow): Promise<JudgmentService> => {
    // Keyed by the Jev settings too, so a Settings change or a failed model check (10.1) takes effect.
    const config = configOf(project);
    const client = await opts.client(project);
    const key = `${project.id}|${client ? 'jev' : 'none'}|${JSON.stringify([config.jev, config.pricing.jev])}`;
    const cached = services.get(key);
    if (cached) return cached;
    const s = new JudgmentService({
      db: ctx.db,
      catalog,
      client,
      model: config.jev.model,
      pricePerMillion: async () => config.pricing.jev.input,
      onError: (err, checkpoint) =>
        ctx.logger.warn({ err: (err as Error).message, checkpoint }, 'Jev failed; using fallback'),
      fallback: config.jev.fallback_to_supervisor
        ? async (f) => {
            const [item] = f.workItemId
              ? await ctx.db.select().from(workItems).where(eq(workItems.id, f.workItemId))
              : [];
            const r = await runRole(ctx, {
              project,
              item: item ?? null,
              roleId: 'supervisor',
              kind: 'jev_fallback',
              schema: f.schema,
              prompt: f.prompt,
              label: `fallback ${f.checkpoint}`,
              // Docs/decisions/0131: the fallback judges only from the state in its prompt, so it gets no tools; their
              // definitions were most of its input, and a fallback costs as much as the work it judged.
              scope: 'briefing',
              profile: RUN_PROFILES.jev_fallback,
            });
            if (!r.ok || !r.output) throw new Error(`supervisor fallback failed: ${r.error}`);
            return {
              output: r.output as Record<string, { value: unknown; level: 'high' | 'medium' | 'low' }>,
              costUsd: r.costUsd,
              runId: r.runId,
            };
          }
        : null,
    });
    services.set(key, s);
    return s;
  };

  async function triage(project: ProjectRow, item: WorkItemRow): Promise<TriageResult> {
    const config = configOf(project);
    const tracker = await ctx.trackers.forProject(project.id, item.provider as 'github' | 'linear');
    const issue = tracker ? await tracker.getIssue(item.externalId).catch(() => null) : null;
    const facts = await repoFacts(ctx, project);
    const dupRows = await ctx.db.execute<{ external_key: string; title: string }>(sql`
      select external_key, title from work_items
      where project_id = ${project.id} and id <> ${item.id} and state not in ('done', 'rejected', 'cancelled', 'failed')
        and similarity(title, ${item.title}) > 0.3
      order by similarity(title, ${item.title}) desc limit 5`);
    const duplicates = dupRows.rows.map((r) => ({ key: r.external_key, title: r.title }));
    const state = intakeState({
      issue: {
        key: item.externalKey,
        title: item.title,
        body: item.body,
        labels: item.labels,
        comments: await peopleComments(ctx.db, item.id, issue?.comments ?? []),
      },
      readme: facts.readme,
      modules: facts.modules,
      duplicates,
    });
    const thresholds = thresholdsFor(config, 'intake.triage');
    const svc = await serviceFor(project);
    const r = await svc.ask({
      checkpoint: 'intake.triage',
      projectId: project.id,
      workItemId: item.id,
      state,
      thresholds,
      extra: duplicateQuestion(duplicates),
    });
    const a = r.answers;
    const dup = choiceOf(a.duplicate);
    const dupP = a.duplicate ? Math.max(...Object.values((a.duplicate as ChoiceAnswer).probabilities)) : 0;
    const kind = (choiceOf(a.kind) ?? 'feature') as TriageResult['kind'];
    return {
      route: r.route,
      kind,
      readiness: readinessLevel(a.readiness),
      size: choiceOf(a.size),
      highRisk: noulOf(a.high_risk) >= 0.5,
      areas: AREAS.filter((x) => noulOf(a[`area_${x}`]) >= 0.5),
      duplicateOf: dup && dup !== 'none' ? dup : null,
      duplicateAboveAuto: dup !== null && dup !== 'none' && dupP >= thresholds.auto,
      reason: `${kind} at ${r.p.toFixed(2)} (${r.source})`,
      judgmentId: r.judgmentId,
    };
  }

  async function acceptance(i: AcceptanceInput) {
    const config = configOf(i.project);
    const svc = await serviceFor(i.project);
    const thresholds = thresholdsFor(config, 'check.acceptance');
    const report = i.report as WorkReport | null;
    const answerOnly = i.item.kind === 'question';
    const testTail = i.checks.find((c) => c.name === 'test')?.tail ?? '';
    // Docs/decisions/0068: a criterion about the retired change-size limit is not judged.
    const judged = (i.task.acceptance as Array<{ id: string; text: string }>).filter(
      (x) => !isRetiredCriterion(x),
    );
    // Docs/decisions/0125: asked together, so the fallback answers a task's criteria in one call, not one each.
    const asks: AskInput[] = judged.map((c) => {
      const claim =
        report?.acceptance?.find((x) => x.id === c.id) ?? reviewClaim(i.report as Review | null, c.id);
      return {
        checkpoint: 'check.acceptance',
        projectId: i.project.id,
        workItemId: i.item.id,
        taskId: i.task.id,
        state: acceptanceState({
          task: { key: i.task.key, title: i.task.title },
          criterion: c,
          claim,
          checks: i.checks,
          answerOnly,
          ...(answerOnly && report?.summary ? { answer: report.summary } : {}),
          diffStat: i.diffStat,
          testTail: testTail ?? '',
          ...(i.patch ? { patch: i.patch } : {}),
          ...(i.observed !== undefined ? { observed: i.observed } : {}),
        }),
        thresholds,
        only: ['met'],
      };
    });
    asks.push({
      checkpoint: 'check.acceptance',
      projectId: i.project.id,
      workItemId: i.item.id,
      taskId: i.task.id,
      state: consistencyState({
        task: { key: i.task.key, title: i.task.title },
        report: i.report,
        checks: i.checks,
        answerOnly,
        diffStat: i.diffStat,
        changedFiles: i.changedFiles ?? report?.files_changed ?? [],
        ...(i.patch ? { patch: i.patch } : {}),
        ...(i.observed !== undefined ? { observed: i.observed } : {}),
      }),
      thresholds,
      only: ['report_consistent'],
      routeOn: 'report_consistent',
    });
    const answered = await svc.askAll(asks);
    return [
      ...judged.map((c, n) => ({
        id: c.id,
        p: noulOf(answered[n]!.answers.met),
        judgmentId: answered[n]!.judgmentId,
      })),
      {
        id: 'report_consistent',
        p: noulOf(answered.at(-1)!.answers.report_consistent),
        judgmentId: answered.at(-1)!.judgmentId,
      },
    ];
  }

  /** Reads back the stored check.acceptance answers for the latest run of a cycle. */
  async function acceptanceFor(_project: ProjectRow, _item: WorkItemRow, task: TaskRow, cycle: number) {
    const [run] = await ctx.db
      .select()
      .from(runs)
      .where(and(eq(runs.taskId, task.id), eq(runs.cycle, cycle)))
      .orderBy(desc(runs.createdAt))
      .limit(1);
    if (!run) return [];
    const rows = await ctx.db
      .select()
      .from(judgments)
      .where(
        and(
          eq(judgments.taskId, task.id),
          eq(judgments.checkpoint, 'check.acceptance'),
          gte(judgments.createdAt, run.startedAt ?? run.createdAt),
        ),
      )
      .orderBy(asc(judgments.createdAt));
    const byId = new Map<string, { id: string; p: number; judgmentId: string | null }>();
    for (const j of rows) {
      const answers = j.answers as Answers;
      const state = (j.request as { state?: { criterion?: { id: string } } }).state;
      if ('report_consistent' in answers)
        byId.set('report_consistent', {
          id: 'report_consistent',
          p: noulOf(answers.report_consistent),
          judgmentId: j.id,
        });
      else if (state?.criterion)
        byId.set(state.criterion.id, { id: state.criterion.id, p: noulOf(answers.met), judgmentId: j.id });
    }
    // Docs/decisions/0068: answers stored for a criterion about the retired limit no longer count.
    const retired = new Set(
      (task.acceptance as Array<{ id: string; text: string }>).filter(isRetiredCriterion).map((c) => c.id),
    );
    return [...byId.values()].filter((a) => !retired.has(a.id));
  }

  async function failureClass(i: AcceptanceInput & { task: TaskRow; lastDecision: string | null }) {
    const config = configOf(i.project);
    const svc = await serviceFor(i.project);
    const accepted = await acceptanceFor(i.project, i.item, i.task, i.cycle);
    const criteria = i.task.acceptance as Array<{ id: string; text: string }>;
    const { auto } = thresholdsFor(config, 'act.failure_class');
    const [run] = await ctx.db
      .select()
      .from(runs)
      .where(eq(runs.taskId, i.task.id))
      .orderBy(desc(runs.createdAt))
      .limit(1);
    const r = await svc.ask({
      checkpoint: 'act.failure_class',
      projectId: i.project.id,
      workItemId: i.item.id,
      taskId: i.task.id,
      state: failureClassState({
        task: { key: i.task.key, title: i.task.title, cycle: i.cycle },
        failedChecks: i.checks.filter((c) => !c.ok),
        unmetCriteria: accepted
          .filter((a) => a.p < auto)
          .map((a) => ({ id: a.id, text: criteria.find((c) => c.id === a.id)?.text ?? a.id, p: a.p })),
        report: i.report,
        runError: run?.error ?? null,
        lastDecision: i.lastDecision,
      }),
      thresholds: thresholdsFor(config, 'act.failure_class'),
    });
    const cls = r.answers.class as ChoiceAnswer | undefined;
    return { probs: cls?.probabilities ?? {}, judgmentId: r.judgmentId };
  }

  return { triage, acceptance, acceptanceFor, failureClass };
}

/** The Jev client for a project: the key stored at first boot, the project's base URL (or the fake). */
export async function jevClientFor(ctx: AppContext, project: ProjectRow): Promise<JevClient | null> {
  const key = (await ctx.secrets.get('jev-api-key')) ?? (ctx.env.FACTORY_FAKE_JEV_URL ? 'fake' : null);
  if (!key) return null;
  const config = configOf(project);
  const baseUrl = ctx.env.FACTORY_FAKE_JEV_URL ?? config.jev.base_url;
  if (ctx.jevModels.get(`${baseUrl}|${config.jev.model}`) === false) return null;
  return new JevClient({ baseUrl, apiKey: key });
}
