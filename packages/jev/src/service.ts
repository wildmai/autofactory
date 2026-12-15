// Section 10.4: cache, call, fallback and routing for one checkpoint. Code routes; Jev only answers.
import { type Db, and, appendEvent, eq, judgments, newId } from '@factory/db';
import { type Answers, type Route, type Thresholds, route as routeOf, topProbability } from './answers';
import type { Catalog, Question } from './catalog';
import type { JevClient } from './client';
import {
  type Level,
  batchPart,
  fallbackAnswers,
  fallbackBatchPrompt,
  fallbackBatchSchema,
  fallbackPrompt,
  fallbackSchema,
} from './fallback';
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
    return (await this.askAll([i]))[0]!;
  }

  /**
   * Several judgments at once. Each is answered from the cache or by Jev on its own, as `ask` does; the ones left
   * for the fallback share one supervisor call (docs/decisions/0125), since every fallback call pays the CLI's
   * whole context again. One left over is asked exactly as `ask` asks it.
   */
  async askAll(inputs: AskInput[]): Promise<AskResult[]> {
    const prepared = inputs.map((i) => this.prepare(i));
    const results: Array<AskResult | undefined> = [];
    const left: number[] = [];
    for (const [n, p] of prepared.entries()) {
      const r = await this.cachedOrJev(p);
      if (r) results[n] = r;
      else left.push(n);
    }
    if (!left.length) return results as AskResult[];
    if (!this.o.fallback) {
      const cps = [...new Set(left.map((n) => prepared[n]!.input.checkpoint))].join(', ');
      throw new Error(`Jev failed for ${cps} and no fallback is configured`);
    }
    const started = Date.now();
    if (left.length === 1) {
      const p = prepared[left[0]!]!;
      const out = await this.o.fallback({
        projectId: p.input.projectId,
        workItemId: p.input.workItemId ?? null,
        checkpoint: p.input.checkpoint,
        schema: fallbackSchema(p.questions),
        prompt: fallbackPrompt(p.input.checkpoint, p.input.state, p.questions),
      });
      results[left[0]!] = await p.finish(fallbackAnswers(p.questions, out.output), 'llm_fallback', {
        modelResolved: 'supervisor',
        latencyMs: Date.now() - started,
        costUsd: '0',
      });
      return results as AskResult[];
    }
    const batch = left.map((n) => ({
      checkpoint: prepared[n]!.input.checkpoint,
      state: prepared[n]!.input.state,
      questions: prepared[n]!.questions,
    }));
    const first = prepared[left[0]!]!.input;
    const out = await this.o.fallback({
      projectId: first.projectId,
      workItemId: first.workItemId ?? null,
      checkpoint: [...new Set(batch.map((b) => b.checkpoint))].join('+'),
      schema: fallbackBatchSchema(batch),
      prompt: fallbackBatchPrompt(batch),
    });
    // The call's latency is shared; its cost is on its jev_fallback run row, as for one judgment.
    const latencyMs = Date.now() - started;
    for (const [k, n] of left.entries()) {
      const p = prepared[n]!;
      results[n] = await p.finish(fallbackAnswers(p.questions, batchPart(out.output, k)), 'llm_fallback', {
        modelResolved: 'supervisor',
        latencyMs,
        costUsd: '0',
      });
    }
    return results as AskResult[];
  }

  private prepare(i: AskInput) {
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
    return { input: i, cp, questions, model, stateHash, request, finish };
  }

  /** The cached Jev answer for this exact state, or Jev's answer now; undefined when Jev is off or failed. */
  private async cachedOrJev(p: ReturnType<JudgmentService['prepare']>): Promise<AskResult | undefined> {
    const { input: i, cp, model, stateHash, request, finish } = p;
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
    if (!this.o.client) return undefined;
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
      return undefined;
    }
  }
}
