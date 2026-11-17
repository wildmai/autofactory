// Docs/decisions/0082, fake mode: the weekly `preferences` maintenance job runs a supervisor review through the
// harness, merges two preferences that say the same thing, opens one internal issue, and the console restores one.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newId, preferences } from '@factory/db';
import { maintenanceJob } from '@factory/orchestrator/maintenance';
import { waitFor } from '@factory/orchestrator/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { type Stack, startStack } from './pdca';

const scratch = mkdtempSync(join(tmpdir(), 'e2e-preferences-'));
let stack: Stack | null = null;
afterEach(async () => {
  await stack?.stop();
  stack = null;
});

type Pref = { number: number; active: boolean; author: string; retiredReason: string | null };

describe('the weekly preferences review (fake mode)', () => {
  it('merges through a supervisor run, tells the project, and Restore undoes it', async () => {
    stack = await startStack(
      scratch,
      [],
      {
        turns: [
          {
            when: { prompt_includes: 'Mode: preferences' },
            report: {
              changes: [
                {
                  action: 'merge',
                  numbers: [1, 2],
                  title: 'Chinese text',
                  decision: 'All site copy and interface text is Chinese.',
                  reason: 'both say the text is Chinese',
                },
              ],
            },
          },
        ],
      },
      { policies: { learn_preferences: true } },
    );
    const s = stack;
    const db = s.app.ctx.db;
    for (const [i, p] of [
      { title: 'Copy language', decision: 'Write all site copy in Chinese.' },
      { title: 'UI text', decision: 'Keep the interface text in Chinese.' },
      { title: 'Tests', decision: 'Add new public repos to the allowlist test.' },
    ].entries())
      await db
        .insert(preferences)
        .values({ id: newId(), projectId: s.projectId, number: i + 1, ...p, author: 'alice' });

    const now = new Date('2026-11-16T09:30:00Z');
    await maintenanceJob(
      s.app.ctx,
      { job: 'preferences', projectId: s.projectId, runAt: now.toISOString() },
      now,
    );

    const list = async () =>
      (await s.app.request('GET', `/api/projects/${s.projectId}/preferences`)).json as Pref[];
    expect((await list()).map((p) => [p.number, p.active, p.retiredReason])).toEqual([
      [4, true, null],
      [3, true, null],
      [2, false, 'merged into P-4'],
      [1, false, 'merged into P-4'],
    ]);
    const issue = await waitFor(
      async () => [...s.app.tracker.issues.values()].find((i) => i.title.startsWith('Preferences tidied')),
      { what: 'the review issue' },
    );
    expect(issue.labels).toContain('factory:internal');
    expect(issue.body).toContain('P-1, P-2 merged into **P-4** Chinese text');

    // The console's Restore makes a merged one active again, once.
    expect(
      (await s.app.request('POST', `/api/projects/${s.projectId}/preferences/1/restore`, {})).status,
    ).toBe(200);
    expect((await list()).find((p) => p.number === 1)).toMatchObject({ active: true, retiredReason: null });
    expect(
      (await s.app.request('POST', `/api/projects/${s.projectId}/preferences/1/restore`, {})).status,
    ).toBe(404);
  });
});
