// Section 10.4 fallback: the supervisor answers the same questions as typed JSON with a level per answer.
import type { Answer, Answers } from './answers';
import type { Question } from './catalog';

export const LEVEL_P = { high: 0.85, medium: 0.65, low: 0.4 } as const;
export type Level = keyof typeof LEVEL_P;

/** A strict-mode JSON schema (section 12 rules) for the given questions. */
export function fallbackSchema(questions: Record<string, Question>): Record<string, unknown> {
  const level = { type: 'string', enum: ['high', 'medium', 'low'] };
  const properties: Record<string, unknown> = {};
  for (const [name, q] of Object.entries(questions)) {
    const value =
      q.type === 'noul'
        ? { type: 'boolean' }
        : q.type === 'choice'
          ? { type: 'string', enum: Object.keys(q.criteria) }
          : { type: 'integer', enum: q.criteria.map((_, i) => i) };
    properties[name] = {
      type: 'object',
      additionalProperties: false,
      required: ['value', 'level'],
      properties: { value, level },
    };
  }
  return {
    title: 'Judgment',
    type: 'object',
    additionalProperties: false,
    required: Object.keys(questions),
    properties,
  };
}

export function fallbackPrompt(
  checkpoint: string,
  state: unknown,
  questions: Record<string, Question>,
): string {
  const lines = [
    `Answer the judgment questions for checkpoint ${checkpoint}. Judge only from the state below.`,
    'For each question give a value and how sure you are: high, medium or low.',
    '',
    '## State',
    '```json',
    JSON.stringify(state),
    '```',
    '',
    '## Questions',
  ];
  for (const [name, q] of Object.entries(questions)) {
    lines.push(`### ${name} (${q.type})`, q.instructions);
    if (q.type === 'choice') for (const [k, v] of Object.entries(q.criteria)) lines.push(`- ${k}: ${v}`);
    if (q.type === 'score') q.criteria.forEach((c, i) => lines.push(`- ${i}: ${c}`));
    if (q.type === 'noul') lines.push('Answer true if the statement holds, false otherwise.');
    lines.push('');
  }
  return lines.join('\n');
}

/** Maps level answers to Jev-shaped answers: high 0.85, medium 0.65, low 0.40. */
export function fallbackAnswers(
  questions: Record<string, Question>,
  output: Record<string, { value: unknown; level: Level }>,
): Answers {
  const out: Answers = {};
  for (const [name, q] of Object.entries(questions)) {
    const o = output[name];
    if (!o) continue;
    const p = LEVEL_P[o.level] ?? LEVEL_P.low;
    let a: Answer;
    if (q.type === 'noul') a = { noul: o.value === true ? p : 1 - p };
    else if (q.type === 'choice') {
      const opts = Object.keys(q.criteria);
      const rest = opts.length > 1 ? (1 - p) / (opts.length - 1) : 0;
      a = {
        choice: String(o.value),
        probabilities: Object.fromEntries(opts.map((k) => [k, k === o.value ? p : rest])),
      };
    } else {
      const n = q.criteria.length;
      const v = Number(o.value);
      const rest = n > 1 ? (1 - p) / (n - 1) : 0;
      a = { score: v, probabilities: q.criteria.map((_, i) => (i === v ? p : rest)) };
    }
    out[name] = a;
  }
  return out;
}

/** One judgment of a batched fallback call (docs/decisions/0125). */
export type BatchItem = { checkpoint: string; state: unknown; questions: Record<string, Question> };

const batchKey = (k: number) => `judgment_${k + 1}`;

/** A strict-mode schema with one object per judgment, each holding that judgment's questions. */
export function fallbackBatchSchema(batch: BatchItem[]): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const [k, b] of batch.entries()) {
    const one = fallbackSchema(b.questions);
    properties[batchKey(k)] = {
      type: 'object',
      additionalProperties: false,
      required: one.required,
      properties: one.properties,
    };
  }
  return {
    title: 'Judgments',
    type: 'object',
    additionalProperties: false,
    required: batch.map((_, k) => batchKey(k)),
    properties,
  };
}

/** Several judgments in one prompt: each judged only from its own state, answered under its own key. */
export function fallbackBatchPrompt(batch: BatchItem[]): string {
  const lines = [
    `Answer ${batch.length} independent judgments. Judge each one only from its own state; do not let one judgment's`,
    'state decide another. For each question give a value and how sure you are: high, medium or low.',
    `Put each judgment's answers under its key (${batchKey(0)}, ${batchKey(1)}, ...).`,
  ];
  // Docs/decisions/0131: the criteria of one task share their evidence (the checks, the patch, what was observed).
  // A field that is the same in several states is written once and referred to, not repeated in every judgment.
  const { shared, states } = shareFields(batch.map((b) => b.state));
  if (Object.keys(shared).length)
    lines.push(
      '',
      '# Shared state',
      '',
      'Fields that several judgments below have in common. Where a state says {"shared": "<field>"}, read that field here as part of its own state.',
      '```json',
      JSON.stringify(shared),
      '```',
    );
  for (const [k, b] of batch.entries()) {
    lines.push('', `# ${batchKey(k)} (checkpoint ${b.checkpoint})`, '');
    // The single prompt's text, minus its first two lines, which the header above replaces.
    lines.push(...fallbackPrompt(b.checkpoint, states[k], b.questions).split('\n').slice(2));
  }
  return lines.join('\n');
}

/** Top-level fields at least this long that two or more states hold identically are shared. */
const SHARED_MIN_CHARS = 400;

/** Splits identical long top-level fields out of the states, replacing each by a reference. */
export function shareFields(states: unknown[]): { shared: Record<string, unknown>; states: unknown[] } {
  const shared: Record<string, unknown> = {};
  if (states.length < 2) return { shared, states };
  // Copies: the callers keep the states they hashed and stored.
  const objects = states.map((s) =>
    s && typeof s === 'object' && !Array.isArray(s) ? (structuredClone(s) as Record<string, unknown>) : null,
  );
  const keys = new Set(objects.flatMap((o) => (o ? Object.keys(o) : [])));
  for (const key of keys) {
    const counts = new Map<string, number>();
    for (const o of objects) {
      if (!o || !(key in o)) continue;
      const v = JSON.stringify(o[key]);
      if (v.length >= SHARED_MIN_CHARS) counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    let n = 0;
    for (const [v, count] of counts) {
      if (count < 2) continue;
      const name = n++ ? `${key}_${n}` : key;
      shared[name] = JSON.parse(v);
      for (const o of objects) if (o && key in o && JSON.stringify(o[key]) === v) o[key] = { shared: name };
    }
  }
  return { shared, states: objects.map((o, i) => o ?? states[i]) };
}

/** The answers of the k-th judgment of a batched call; a missing part answers nothing (each judgment then routes low). */
export function batchPart(
  output: Record<string, unknown>,
  k: number,
): Record<string, { value: unknown; level: Level }> {
  const part = output[batchKey(k)];
  return part && typeof part === 'object' ? (part as Record<string, { value: unknown; level: Level }>) : {};
}
