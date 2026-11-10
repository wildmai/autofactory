// M1 walking-skeleton strategies: deterministic stand-ins for Jev and the supervisor, used until a Jev
// model and supervisor runs are configured, and in tests that do not exercise judgments.
import type { WorkReport } from '@factory/contracts';
import { type Db, and, desc, eq, runs } from '@factory/db';
import type { TaskRow } from '@factory/engine';
import type { Judgments, PlanOutcome, Supervisor, TriageResult } from '../context';
import { configOf } from '../context';

const KIND_LABELS: Record<string, TriageResult['kind']> = {
  bug: 'bug',
  docs: 'docs',
  documentation: 'docs',
  refactor: 'refactor',
  question: 'question',
};

function fromReport(report: unknown, task: Pick<TaskRow, 'acceptance'>) {
  const r = report as WorkReport | null;
  const criteria = task.acceptance as Array<{ id: string }>;
  return criteria.map((c) => {
    const claim = r?.acceptance?.find((a) => a.id === c.id);
    return { id: c.id, p: claim?.met ? 0.95 : 0.05, judgmentId: null };
  });
}

function triageFromLabels(labels: string[]): TriageResult {
  const kind = labels.map((l) => KIND_LABELS[l]).find(Boolean) ?? 'feature';
  return {
    route: 'auto',
    kind,
    readiness: 5,
    size: null,
    highRisk: false,
    areas: ['backend'],
    duplicateOf: null,
    duplicateAboveAuto: false,
    reason: 'fixed triage (no Jev configured)',
    judgmentId: null,
  };
}

/** Acceptance is read from the report's own claims; nothing is stored in judgments (no model was asked). */
export const createSkeletonJudgments = (db: Db): Judgments => ({
  async triage(_project, item) {
    return triageFromLabels(item.labels);
  },
  async acceptance({ report, task }) {
    return fromReport(report, task);
  },
  async acceptanceFor(_project, _item, task, cycle) {
    const [run] = await db
      .select()
      .from(runs)
      .where(and(eq(runs.taskId, task.id), eq(runs.cycle, cycle)))
      .orderBy(desc(runs.createdAt))
      .limit(1);
    return fromReport(run?.output ?? null, task);
  },
  async failureClass({ checks }) {
    return { probs: { implementation_bug: checks.some((c) => !c.ok) ? 0.9 : 0.85 }, judgmentId: null };
  },
});

export const skeletonSupervisor: Supervisor = {
  followsPlaybooks: false,
  async plan(project, item): Promise<PlanOutcome> {
    const config = configOf(project);
    return {
      ok: true,
      runId: null,
      plan: {
        summary: `Implement ${item.externalKey}: ${item.title}`,
        assumptions: ['Single-task walking-skeleton plan (no supervisor configured).'],
        risks: [],
        needs_human_approval: false,
        no_change: null,
        investigate: null,
        tasks: [
          {
            key: 'impl',
            title: item.title,
            role: 'backend',
            harness: null,
            goal: `Implement what issue ${item.externalKey} asks for, with tests.`,
            depends_on: [],
            allowed_paths: config.policies.allowed_paths_default,
            acceptance: [
              {
                id: 'AC1',
                text: 'The change the issue describes is implemented and covered by tests.',
                verify: 'test',
              },
            ],
            estimate_minutes: 60,
          },
        ],
      },
    };
  },
  async decide() {
    return {
      decision: {
        action: 'escalate',
        reason: 'No supervisor configured to decide.',
        rework_instructions: null,
        question_for_human: null,
        investigate: null,
      },
      runId: null,
    };
  },
  async triage(_project, item) {
    return triageFromLabels(item.labels);
  },
};
