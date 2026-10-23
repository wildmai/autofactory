// Section 10.4: cache, call, fallback and routing for one checkpoint. Code routes; Jev only answers.
import { type Db, and, appendEvent, eq, judgments, newId } from '@factory/db';
import { type Answers, type Route, type Thresholds, route as routeOf, topProbability } from './answers';
import type { Catalog, Question } from './catalog';
import type { JevClient } from './client';
import { type Level, fallbackAnswers, fallbackPrompt, fallbackSchema } from './fallback';
import { canonicalJson, sha256 } from './state';

/** Runs the supervisor read-only with a JSON schema; returns its output (section 10.4 fallback). */
export type FallbackRunner = (input: {
  projectId: string;
  workItemId: string | null;
  checkpoint: string;
  schema: Record<string, unknown>;
  prompt: string;
}) => Promise<{
  output: Record<string, { value: unknown; level: Level }>;
  costUsd: number;
  runId: string | null;
}>;

export type AskInput = {
  checkpoint: string;
  projectId: string;
  workItemId?: string | null;
  taskId?: string | null;
  state: unknown;
  thresholds: Thresholds;
  /** Ask only these catalog questions (default: all). */
  only?: string[];
  /** Questions built at request time, e.g. the duplicate choice (section 10.2). */
  extra?: Record<string, Question>;
  /** Overrides route_on for this request. */
  routeOn?: string;
};

export type AskResult = {
  judgmentId: string;
  answers: Answers;
  route: Route;
  p: number;
  source: 'jev' | 'llm_fallback' | 'cache';
  costUsd: number;
};

export type JudgmentServiceOptions = {
  db: Db;
  catalog: Catalog;
  client: JevClient | null;
  /** The model pinned for this deployment; overrides the catalog's model when set. */
  model?: string | null;
  fallback: FallbackRunner | null;
  /** USD per million input tokens (factory.yaml pricing.jev.input). */
  pricePerMillion?: (projectId: string) => Promise<number | null>;
  onError?: (err: unknown, checkpoint: string) => void;
};

export class JudgmentService {
  constructor(private readonly o: JudgmentServiceOptions) {}

  questionsFor(
    checkpoint: string,
    only?: string[],
    extra?: Record<string, Question>,
  ): Record<string, Question> {
    const cp = this.o.catalog.get(checkpoint);
    if (!cp) throw new Error(`unknown checkpoint ${checkpoint}`);
    const base = only
      ? Object.fromEntries(only.map((k) => [k, cp.questions[k]!]).filter(([, q]) => q))
      : cp.questions;
    return { ...base, ...extra };
  }

  async ask(i: AskInput): Promise<AskResult> {
    const cp = this.o.catalog.get(i.checkpoint);
    if (!cp) throw new Error(`unknown checkpoint ${i.checkpoint}`);
    const questions = this.questionsFor(i.checkpoint, i.only, i.extra);
    const model = this.o.model ?? cp.model;
    const routeOn = i.routeOn ?? (questions[cp.route_on] ? cp.route_on : Object.keys(questions)[0]!);
    const stateHash = sha256(canonicalJson({ state: i.state, questions }));
    const request = { model, state: i.state, questions };
    const base = {
      projectId: i.projectId,
      workItemId: i.workItemId ?? null,
      taskId: i.taskId ?? null,
      checkpoint: i.checkpoint,
      catalogVersion: cp.version,
      modelRequested: model,
      stateHash,
      request,
    };
    const finish = async (
      answers: Answers,
      source: AskResult['source'],
      extra: Partial<typeof judgments.$inferInsert>,
    ): Promise<AskResult> => {
      const p = topProbability(questions[routeOn]!, answers[routeOn]);
      const r = routeOf(p, i.thresholds);
      const id = newId();
      const inserted = await this.o.db
        .insert(judgments)
        .values({ id, ...base, answers, route: r, source, ...extra })
        .onConflictDoNothing()
        .returning({ id: judgments.id });
      // A concurrent identical Jev call already stored this state: record ours as a cache hit.
      if (!inserted.length)
        await this.o.db
          .insert(judgments)
          .values({ id, ...base, answers, route: r, source: 'cache', latencyMs: 0, costUsd: '0' });
      // Section 13.2: the console's live stream carries every judgment.
      await appendEvent(this.o.db, {
        projectId: i.projectId,
        workItemId: i.workItemId ?? null,
        taskId: i.taskId ?? null,
        type: 'judgment.created',
        data: {
          judgment_id: id,
          checkpoint: i.checkpoint,
          route: r,
          p,
          source: inserted.length ? source : 'cache',
        },
      });
      return {
        judgmentId: id,
        answers,
        route: r,
        p,
        source: inserted.length ? source : 'cache',
        costUsd: Number(extra.costUsd ?? 0),
      };
    };

    const [hit] = await this.o.db
      .select()
      .from(judgments)
      .where(
        and(
          eq(judgments.checkpoint, i.checkpoint),
          eq(judgments.catalogVersion, cp.version),
          eq(judgments.modelRequested, model),
          eq(judgments.stateHash, stateHash),
          eq(judgments.source, 'jev'),
        ),
      )
      .limit(1);
    if (hit)
      return finish(hit.answers as Answers, 'cache', {
        modelResolved: hit.modelResolved,
        latencyMs: 0,
        costUsd: '0',
      });

    if (this.o.client) {
      try {
        const res = await this.o.client.judge(request);
        const price = (await this.o.pricePerMillion?.(i.projectId)) ?? null;
        const cost = price !== null && res.inputTokens !== null ? (res.inputTokens * price) / 1_000_000 : 0;
        return await finish(res.answers, 'jev', {
          modelResolved: res.model,
          latencyMs: res.latencyMs,
          inputTokens: res.inputTokens,
          costUsd: cost.toFixed(4),
        });
      } catch (err) {
        this.o.onError?.(err, i.checkpoint);
      }
    }
    if (!this.o.fallback) throw new Error(`Jev failed for ${i.checkpoint} and no fallback is configured`);
    const started = Date.now();
    const out = await this.o.fallback({
      projectId: i.projectId,
      workItemId: i.workItemId ?? null,
      checkpoint: i.checkpoint,
      schema: fallbackSchema(questions),
      prompt: fallbackPrompt(i.checkpoint, i.state, questions),
    });
    // The fallback's cost is on its jev_fallback run row; storing it here too would count it twice in spent_usd.
    void out.costUsd;
    return finish(fallbackAnswers(questions, out.output), 'llm_fallback', {
      modelResolved: 'supervisor',
      latencyMs: Date.now() - started,
      costUsd: '0',
    });
  }
}
