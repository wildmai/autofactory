// Docs/decisions/0036: a finished item never makes a new issue a duplicate, and a person can overrule a rejection.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { choice } from '@factory/fake-jev';
import { waitFor } from '@factory/orchestrator/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { useScenario, workItemState } from './helpers';
import { type Stack, featurePlan, startStack, turns } from './pdca';

const scratch = mkdtempSync(join(tmpdir(), 'e2e-rejected-'));
let stack: Stack | null = null;
afterEach(async () => {
  await stack?.stop();
  stack = null;
});

const KINDS = ['feature', 'bug', 'refactor', 'docs', 'ops', 'idea', 'question', 'out_of_scope'];
const triage = (kind: string, duplicateOf: string | null) => ({
  when: { prompt_includes: 'Mode: triage' },
  report: {
    kind: { value: kind, level: 'high' },
    readiness: { value: 4, level: 'high' },
    size: { value: 'S', level: 'medium' },
    high_risk: { value: false, level: 'high' },
    areas: [],
    duplicate_of: duplicateOf,
    rationale: kind === 'out_of_scope' ? 'Not something this repository does.' : 'Clear enough to build.',
  },
});
const left = (s: Stack, key: string, from: string[]) =>
  waitFor(
    async () => {
      const state = await workItemState(s.app, s.projectId, key);
      return state !== null && !from.includes(state);
    },
    { what: `${key} leaves ${from.join('/')}` },
  );

describe('rejections (0036)', () => {
  it('ignores a duplicate of finished work, and plans a rejected item on /factory replan', async () => {
    stack = await startStack(
      scratch,
      [
        {
          checkpoint: 'intake.triage',
          answers: { kind: choice(KINDS, 'feature', 0.65), high_risk: { noul: 0.05 } },
        },
      ],
      { turns: [triage('out_of_scope', null), turns.plan(featurePlan(), 4)] },
    );
    const s = stack;

    // GH #a is rejected: finished, like an issue a person closed to start over.
    const a = await s.openIssue('Rewrite the site');
    await s.reach(a.externalKey, 'rejected');

    // GH #b names it as a duplicate; it is not open work, so b is planned, not rejected.
    useScenario(scratch, { turns: [triage('feature', `#${a.externalId}`), turns.plan(featurePlan(), 4)] });
    const b = await s.openIssue('Rewrite the site again');
    await left(s, b.externalKey, ['received', 'triaging']);
    expect(await workItemState(s.app, s.projectId, b.externalKey)).not.toBe('rejected');

    // A person overrules a's rejection, written with a colon as on GH #118; the poll reads it.
    s.app.tracker.comment(a.externalId, '/factory replan: build it anyway', 'alice');
    await s.reconcile();
    await waitFor(
      async () =>
        s.app.tracker
          .commentsOn(a.externalId)
          .some((c) => c.body.includes('ran `/factory replan build it anyway` for @alice')),
      { what: 'replan acknowledged' },
    );
    await left(s, a.externalKey, ['rejected']);
    const d = await s.detail(a.externalKey);
    expect(d.item.kind).toBe('feature');
  });
});
