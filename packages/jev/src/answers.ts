import type { Question } from './catalog';

export type NoulAnswer = { noul: number };
export type ChoiceAnswer = { choice: string; probabilities: Record<string, number>; confidence?: number };
export type ScoreAnswer = { score: number; legend?: string[]; probabilities: number[]; confidence?: number };
export type Answer = NoulAnswer | ChoiceAnswer | ScoreAnswer;
export type Answers = Record<string, Answer>;

export type Route = 'auto' | 'supervisor' | 'human';
export type Thresholds = { auto: number; supervisor: number };

/** The probability used for routing: the top choice/level, or max(p, 1 − p) for a yes/no (section 10.4). */
export function topProbability(q: Question, a: Answer | undefined): number {
  if (!a) return 0;
  if (q.type === 'noul') {
    const p = (a as NoulAnswer).noul;
    return Math.max(p, 1 - p);
  }
  const probs =
    q.type === 'choice'
      ? Object.values((a as ChoiceAnswer).probabilities ?? {})
      : ((a as ScoreAnswer).probabilities ?? []);
  return probs.length ? Math.max(...probs) : 0;
}

export function route(p: number, t: Thresholds): Route {
  if (p >= t.auto) return 'auto';
  if (p >= t.supervisor) return 'supervisor';
  return 'human';
}

export const choiceOf = (a: Answer | undefined): string | null => (a && 'choice' in a ? a.choice : null);
export const noulOf = (a: Answer | undefined): number => (a && 'noul' in a ? a.noul : 0);

/** Section 10.2: readiness maps to a 1–5 level as round(score) + 1. */
export const readinessLevel = (a: Answer | undefined): number =>
  a && 'score' in a ? Math.round(a.score) + 1 : 1;

/** Normalizes the Jev wire format (score probabilities as an array or keyed by level index). */
export function normalizeAnswer(q: Question, raw: Record<string, unknown>): Answer {
  if (q.type === 'noul') return { noul: Number(raw.noul) };
  if (q.type === 'choice') {
    const probabilities = (raw.probabilities ?? {}) as Record<string, number>;
    const choice =
      typeof raw.choice === 'string'
        ? raw.choice
        : (Object.entries(probabilities).sort((x, y) => y[1] - x[1])[0]?.[0] ?? '');
    return { choice, probabilities, confidence: raw.confidence as number | undefined };
  }
  const p = raw.probabilities;
  const probabilities = Array.isArray(p)
    ? (p as number[])
    : q.criteria.map((_, i) => Number((p as Record<string, number> | undefined)?.[String(i)] ?? 0));
  return {
    score: Number(raw.score),
    legend: raw.legend as string[] | undefined,
    probabilities,
    confidence: raw.confidence as number | undefined,
  };
}
