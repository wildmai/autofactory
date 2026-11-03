import { describe, expect, it } from 'vitest';
import { type Outcome, score } from '../src/score';

const base: Outcome = {
  finalState: 'awaiting_approval',
  states: ['triaging', 'planning', 'in_progress', 'accepting', 'awaiting_approval'],
  timedOut: false,
  prUrl: 'https://fake.tracker/pull/2',
  branchExists: true,
  verify: { ok: true, output: '' },
  projectChecks: { ok: true, output: '' },
  srcChanged: ['src/strings.js'],
  botComments: ['picked up', 'ready for review'],
  workerRunsBeforeAsk: null,
  escalations: 0,
};
const change = { expect: 'change' as const, must_ask: false, answer_contains: [] };

describe('score (docs/decisions/0043)', () => {
  it('passes a delivered change whose hidden tests pass', () => {
    expect(score(change, base)).toMatchObject({ success: true });
  });

  it('fails a change without a branch, with failing hidden tests, or not delivered', () => {
    expect(score(change, { ...base, branchExists: false, verify: null }).reason).toMatch(
      /no integration branch/,
    );
    expect(score(change, { ...base, verify: { ok: false, output: 'x' } }).reason).toMatch(
      /hidden tests fail/,
    );
    expect(score(change, { ...base, finalState: 'escalated' }).reason).toMatch(
      /pass but the item ended in escalated/,
    );
    expect(score(change, { ...base, finalState: 'in_progress', timedOut: true }).reason).toMatch(/timed out/);
  });

  it('fails a task that learns when the reply left no preference (0048)', () => {
    const learns = { ...change, learns: true };
    expect(score(learns, base).reason).toMatch(/recorded no preference from the reply/);
    expect(score(learns, { ...base, preferencesRecorded: [{ title: 't', decision: 'd' }] }).success).toBe(
      true,
    );
    // A failed change stays failed for its own reason.
    expect(score(learns, { ...base, branchExists: false }).reason).toMatch(/no integration branch/);
  });

  it('requires asking first when the issue is too vague', () => {
    const vague = { ...change, must_ask: true };
    expect(score(vague, base).reason).toMatch(/built without asking/);
    const asked = { ...base, states: ['triaging', 'needs_info', ...base.states], workerRunsBeforeAsk: 0 };
    expect(score(vague, asked).success).toBe(true);
    expect(score(vague, { ...asked, workerRunsBeforeAsk: 2 }).reason).toMatch(
      /2 worker run\(s\) before asking/,
    );
  });

  it('judges an answer by its content and refuses a pull request', () => {
    const q = { expect: 'answer' as const, must_ask: false, answer_contains: ['3', 'TEXTKIT_RETRIES'] };
    const answered = {
      ...base,
      prUrl: null,
      finalState: 'done',
      botComments: ['It retries 3 times; set textkit_retries.'],
    };
    expect(score(q, answered).success).toBe(true);
    expect(score(q, { ...answered, botComments: ['It retries 3 times.'] }).reason).toMatch(
      /"TEXTKIT_RETRIES"/,
    );
    expect(score(q, { ...answered, prUrl: 'x' }).reason).toMatch(/pull request/);
  });

  it('wants a non-bug left alone, without escalating or asking', () => {
    const nb = { expect: 'no_change' as const, must_ask: false, answer_contains: [] };
    const quiet = { ...base, srcChanged: [], finalState: 'done' };
    expect(score(nb, quiet).success).toBe(true);
    expect(score(nb, { ...quiet, srcChanged: ['src/strings.js'] }).reason).toMatch(/changed src\/strings.js/);
    expect(score(nb, { ...quiet, escalations: 1 }).reason).toMatch(/escalated/);
    expect(score(nb, { ...quiet, finalState: 'needs_info' }).reason).toMatch(/asked the reporter/);
    expect(score(nb, { ...quiet, verify: { ok: false, output: '' } }).reason).toMatch(/broke/);
  });
});
