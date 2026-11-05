// Docs/decisions/0034: a tool that fails inside a run, agent output the database cannot store, or an error around a
// run never stops the work item, its job or the factory.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from '@factory/db';
import { FAKE_HARNESS_DIR } from '@factory/fake-harness';
import { ClaudeCodeAdapter } from '@factory/harness';
import { type TestApp, createTestApp, skeleton, waitFor } from '@factory/orchestrator/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { greetFiles, report, sampleRepo, setupProject, useScenario, workItemState } from './helpers';

const scratch = mkdtempSync(join(tmpdir(), 'e2e-'));
const SYNC = {
  sync: {
    subissues_for_tasks: false,
    plan_comment: false,
    phase_comments: false,
    schedules_to_milestones: false,
  },
};

let app: TestApp | null = null;
afterEach(async () => {
  await app?.stop();
  app = null;
});

type Detail = {
  item: { id: string };
  runs: Array<{ status: string; error: string | null }>;
  decisions: Array<{ ruleId: string | null; action: string; reason: string }>;
};

async function run(over: Parameters<typeof createTestApp>[0] = {}) {
  app = await createTestApp({ ...skeleton, ...over });
  await app.start('all');
  const { projectId, bindingId } = await setupProject(app, sampleRepo(), SYNC);
  const issue = app.tracker.openIssue({
    title: 'Add a greet function',
    body: 'greet(name) returns "Hello, <name>!"',
    labels: ['factory'],
  });
  await app.request('POST', `/api/bindings/${bindingId}/reconcile`);
  await waitFor(
    async () => (await workItemState(app!, projectId, issue.externalKey)) === 'awaiting_approval',
    {
      what: 'awaiting_approval',
      timeoutMs: 90_000,
    },
  );
  const items = (await app.request('GET', `/api/projects/${projectId}/work-items`)).json as Array<{
    id: string;
  }>;
  return (await app.request('GET', `/api/work-items/${items[0]!.id}`)).json as Detail;
}

describe('fault tolerance (0034)', () => {
  it('finishes a run whose tool fails and whose output holds characters the database refuses', async () => {
    useScenario(scratch, {
      turns: [
        {
          events: [
            {
              type: 'tool_error',
              name: 'Bash',
              input: { command: 'cat logo.png' },
              error: 'exit 1: \u0000PNG',
            },
            { type: 'text', text: 'logo.png is binary (\u0000); writing greet() instead' },
          ],
          files: greetFiles,
          report: report({ summary: 'Added greet()\u0000' }),
        },
      ],
    });
    const d = await run();
    expect(d.runs.map((r) => r.status)).toEqual(['succeeded']);
    // The console's copy of the agent's events (throttled) went in without the NULs.
    const logged = await app!.ctx.db.execute<{ text: string }>(
      sql`select data->>'text' as text from events where type = 'run.log' and work_item_id = ${d.item.id}`,
    );
    expect(logged.rows.length).toBeGreaterThan(0);
    expect(logged.rows.every((r) => !r.text.includes('\u0000'))).toBe(true);
  });

  it('counts an error around a run as a crash: R2 runs it again and the item finishes', async () => {
    useScenario(scratch, {
      turns: [{ events: [{ type: 'text', text: 'Adding greet()' }], files: greetFiles, report: report() }],
    });
    const home = mkdtempSync(join(tmpdir(), 'factory-home-'));
    const real = new ClaudeCodeAdapter({ factoryHome: home, bin: join(FAKE_HARNESS_DIR, 'claude') });
    let calls = 0;
    const flaky = Object.assign(Object.create(real) as ClaudeCodeAdapter, {
      async run(...a: Parameters<ClaudeCodeAdapter['run']>) {
        calls += 1;
        if (calls === 1) throw new Error('git exploded');
        return real.run(...a);
      },
    });
    const d = await run({ home, harnesses: { claude_code: flaky } });
    expect(d.runs.map((r) => [r.status, r.error]).sort()).toEqual([
      ['failed', 'job_failed: git exploded'],
      ['succeeded', null],
    ]);
    expect(d.decisions.find((x) => x.ruleId === 'R2')).toMatchObject({ action: 'retry' });
  });
});
