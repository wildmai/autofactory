// Benchmark summary, baseline comparison and the Markdown report (docs/decisions/0043).

/** The fields of a task result the report reads; a full TaskResult has them. */
export type ResultLike = {
  id: string;
  success: boolean;
  reason: string;
  model: string | null;
  outcome: {
    finalState: string | null;
    escalations: number;
    preferencesRecorded?: Array<{ title: string; decision: string }>;
  };
  metrics: {
    costUsd: number;
    minutes: number;
    runs: number;
    failedRuns: number;
    humanTouches: number;
    commentsPosted: number;
    decisions: string[];
    triageKind: string | null;
  };
};

export type Summary = {
  model: string | null;
  runs: number;
  passed: number;
  successRate: number;
  costUsd: number;
  minutes: number;
  humanTouches: number;
  escalations: number;
  commentsPosted: number;
  failedAgentRuns: number;
};

export type Baseline = {
  model: string | null;
  createdAt: string;
  tasks: Record<string, { attempts: number; passed: number; meanCostUsd: number; meanMinutes: number }>;
};

export type Regression = { id: string; kind: 'success' | 'cost'; detail: string };

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

export function summarize(results: ResultLike[]): Summary {
  const passed = results.filter((r) => r.success).length;
  const sum = (f: (r: ResultLike) => number) =>
    round(
      results.reduce((a, r) => a + f(r), 0),
      4,
    );
  return {
    model: results[0]?.model ?? null,
    runs: results.length,
    passed,
    successRate: results.length ? round(passed / results.length, 3) : 0,
    costUsd: sum((r) => r.metrics.costUsd),
    minutes: sum((r) => r.metrics.minutes),
    humanTouches: sum((r) => r.metrics.humanTouches),
    escalations: sum((r) => r.outcome.escalations),
    commentsPosted: sum((r) => r.metrics.commentsPosted),
    failedAgentRuns: sum((r) => r.metrics.failedRuns),
  };
}

/** Per-task pass counts and means, the shape stored as a baseline. */
export function toBaseline(results: ResultLike[], createdAt = new Date().toISOString()): Baseline {
  const tasks: Baseline['tasks'] = {};
  for (const r of results) {
    const t = tasks[r.id] ?? { attempts: 0, passed: 0, meanCostUsd: 0, meanMinutes: 0 };
    tasks[r.id] = t;
    t.meanCostUsd = (t.meanCostUsd * t.attempts + r.metrics.costUsd) / (t.attempts + 1);
    t.meanMinutes = (t.meanMinutes * t.attempts + r.metrics.minutes) / (t.attempts + 1);
    t.attempts += 1;
    if (r.success) t.passed += 1;
  }
  for (const t of Object.values(tasks)) {
    t.meanCostUsd = round(t.meanCostUsd, 4);
    t.meanMinutes = round(t.meanMinutes, 1);
  }
  return { model: results[0]?.model ?? null, createdAt, tasks };
}

/**
 * What got worse than the baseline: a task whose pass rate fell, or whose mean cost rose by more than half and
 * by more than 25 cents. Tasks missing from either side are not compared.
 */
export function compare(results: ResultLike[], baseline: Baseline): Regression[] {
  const now = toBaseline(results);
  const out: Regression[] = [];
  for (const [id, cur] of Object.entries(now.tasks)) {
    const was = baseline.tasks[id];
    if (!was) continue;
    const rateNow = cur.passed / cur.attempts;
    const rateWas = was.passed / was.attempts;
    if (rateNow < rateWas)
      out.push({
        id,
        kind: 'success',
        detail: `passed ${cur.passed}/${cur.attempts}, baseline ${was.passed}/${was.attempts}`,
      });
    if (cur.meanCostUsd > was.meanCostUsd * 1.5 && cur.meanCostUsd - was.meanCostUsd > 0.25)
      out.push({
        id,
        kind: 'cost',
        detail: `$${cur.meanCostUsd.toFixed(2)} per run, baseline $${was.meanCostUsd.toFixed(2)}`,
      });
  }
  return out;
}

export function renderMarkdown(results: ResultLike[], regressions: Regression[] | null): string {
  const s = summarize(results);
  const lines = [
    '# Factory benchmark',
    '',
    `Model: ${s.model ?? 'CLI default'} · ${s.passed}/${s.runs} passed (${Math.round(s.successRate * 100)}%) · ` +
      `$${s.costUsd.toFixed(2)} · ${s.minutes.toFixed(1)} min · ${s.humanTouches} human replies · ` +
      `${s.escalations} escalations · ${s.commentsPosted} factory comments · ${s.failedAgentRuns} failed agent runs`,
    '',
    '| Task | Result | Why | Triage | Cost | Min | Runs | Replies | Decisions |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of results) {
    const decisions =
      r.metrics.decisions.length > 6
        ? `${r.metrics.decisions.length} decisions`
        : r.metrics.decisions.join(', ');
    lines.push(
      `| ${esc(r.id)} | ${r.success ? 'pass' : '**fail**'} | ${esc(r.reason)} | ${r.metrics.triageKind ?? '-'} | ` +
        `$${r.metrics.costUsd.toFixed(2)} | ${r.metrics.minutes.toFixed(1)} | ${r.metrics.runs} | ` +
        `${r.metrics.humanTouches} | ${esc(decisions) || '-'} |`,
    );
  }
  const learned = results.filter((r) => r.outcome.preferencesRecorded?.length);
  if (learned.length) {
    lines.push('', '## Preferences recorded (docs/decisions/0048)', '');
    for (const r of learned)
      for (const p of r.outcome.preferencesRecorded ?? [])
        lines.push(`- ${r.id}: **${p.title}**: ${p.decision}`);
  }
  if (regressions) {
    lines.push('', '## Against the baseline', '');
    if (!regressions.length) lines.push('No regressions.');
    for (const g of regressions) lines.push(`- **${g.id}** (${g.kind}): ${g.detail}`);
  }
  return `${lines.join('\n')}\n`;
}

const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
