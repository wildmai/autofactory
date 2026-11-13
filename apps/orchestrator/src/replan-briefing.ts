// Docs/decisions/0073: what a replan briefing says about the plan being replaced, compactly. Pretty-printed JSON of
// the old plan and of every task's report was most of the largest briefings (27K of 37K characters).
import type { Plan, WorkReport } from '@factory/contracts';
import type { BriefingSection } from '@factory/engine';

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

export type OldTask = {
  key: string;
  role: string;
  state: string;
  cycle: number;
  criteria: Array<{ id: string; text: string }>;
};

/** The plan being replaced: its summary, assumptions and each task in one block, no JSON. */
export function oldPlanSection(plan: Partial<Plan> | null, tasks: OldTask[]): BriefingSection {
  const planned = new Map((plan?.tasks ?? []).map((t) => [t.key, t]));
  const blocks = tasks.map((t) => {
    const p = planned.get(t.key);
    const lines = [`### ${t.key} (${t.role}) — ${t.state}, cycle ${t.cycle}`];
    if (p?.goal) lines.push(`Goal: ${clip(p.goal, 600)}`);
    if (p?.allowed_paths?.length) lines.push(`Paths: ${p.allowed_paths.join(', ')}`);
    if (p?.depends_on?.length) lines.push(`After: ${p.depends_on.join(', ')}`);
    if (t.criteria.length)
      lines.push(`Criteria: ${t.criteria.map((c) => `${c.id} ${clip(c.text, 160)}`).join('; ')}`);
    return lines.join('\n');
  });
  const head = [
    '## Current plan (being replaced)',
    plan?.summary ? `Summary: ${clip(plan.summary, 1200)}` : '',
    plan?.assumptions?.length
      ? `Assumptions:\n${plan.assumptions.map((a) => `- ${clip(a, 300)}`).join('\n')}`
      : '',
  ].filter(Boolean);
  return {
    name: 'old-plan',
    full: [...head, ...blocks].join('\n\n'),
    reduced: [...head, tasks.map((t) => `- ${t.key} (${t.role}): ${t.state}`).join('\n')].join('\n\n'),
    dropOrder: 2,
  };
}

/**
 * Each task's last report as the facts a replan needs: status and summary, the criteria the agent says are not met
 * with its evidence, open questions, risks and findings. Accepted tasks get one line: their work stands.
 */
export function taskReportsSection(
  reports: Array<{ key: string; role: string; state: string; output: unknown }>,
): BriefingSection {
  const full = reports.map((r) => {
    const o = (r.output ?? null) as Partial<WorkReport> | null;
    if (!o) return `### ${r.key} (${r.role}, ${r.state})\nNo report.`;
    if (r.state === 'accepted')
      return `### ${r.key} (${r.role}, accepted)\n${clip(o.summary, 400)}${o.files_changed?.length ? `\nFiles: ${o.files_changed.slice(0, 20).join(', ')}` : ''}`;
    const unmet = (o.acceptance ?? []).filter((a) => !a.met);
    const lines = [`### ${r.key} (${r.role}, ${r.state}) — report: ${o.status ?? '?'}`, clip(o.summary, 800)];
    if (o.files_changed?.length) lines.push(`Files: ${o.files_changed.slice(0, 20).join(', ')}`);
    if (unmet.length)
      lines.push(`Not met: ${unmet.map((a) => `${a.id} (${clip(a.evidence, 240)})`).join('; ')}`);
    if (o.open_questions?.length)
      lines.push(`Open questions: ${o.open_questions.map((q) => clip(q, 240)).join(' | ')}`);
    if (o.risks?.length)
      lines.push(
        `Risks: ${o.risks
          .slice(0, 5)
          .map((x) => clip(x, 200))
          .join(' | ')}`,
      );
    const findings =
      (o as { findings?: Array<{ severity: string; file: string; title: string }> }).findings ?? [];
    if (findings.length)
      lines.push(
        `Findings: ${findings
          .slice(0, 8)
          .map((f) => `${f.severity} ${f.file}: ${clip(f.title, 160)}`)
          .join('; ')}`,
      );
    return lines.join('\n');
  });
  return {
    name: 'reports',
    full: `## Task reports\n\n${full.join('\n\n')}`,
    reduced: `## Task reports (states)\n\n${reports.map((r) => `- ${r.key}: ${r.state}`).join('\n')}`,
    dropOrder: 3,
  };
}

/** Decisions so far, newest last; repeats of the same action and reason collapse into one line with a count. */
export function decisionsSection(
  decisions: Array<{ action: string; decidedBy: string; reason: string; taskKey: string | null }>,
): BriefingSection {
  const lines: Array<{ text: string; n: number }> = [];
  for (const d of decisions) {
    const text = `- ${d.taskKey ? `${d.taskKey}: ` : ''}${d.action} (by ${d.decidedBy}) — ${clip(d.reason, 400)}`;
    const last = lines.at(-1);
    if (last?.text === text) last.n += 1;
    else lines.push({ text, n: 1 });
  }
  const render = (xs: typeof lines) => xs.map((l) => (l.n > 1 ? `${l.text} (×${l.n})` : l.text)).join('\n');
  return {
    name: 'decisions',
    full: `## Decisions so far\n\n${render(lines) || '(none)'}`,
    reduced: `## Decisions so far (latest ${Math.min(8, lines.length)} of ${lines.length})\n\n${render(lines.slice(-8)) || '(none)'}`,
    dropOrder: 2,
  };
}

/**
 * Docs/decisions/0073: a replan converges. It keeps what is accepted and changes only what the reports and decisions
 * point to; it does not add tasks that only re-verify or write up work.
 */
export const CONVERGE_RULE =
  'Converge: keep every accepted task with its key and role (it does not run again), and change only what the reports and decisions above show is wrong: a goal, paths, a criterion, a role or a split. Do not add tasks that only re-verify, re-review or write up accepted work, and do not reopen settled decisions. If the same plan would fail the same way again, change the approach, not only the wording.';
