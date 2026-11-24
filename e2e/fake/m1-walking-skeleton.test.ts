// M1 acceptance (section 17), fake mode: a labelled issue yields a PR and two comments (picked up, done),
// and restarting the orchestrator mid-run resumes and finishes.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestApp, createTestApp, skeleton, waitFor } from '@factory/orchestrator/testing';
import { FakeTracker } from '@factory/trackers';
import { afterEach, describe, expect, it } from 'vitest';
import {
  greetFiles,
  remoteBranches,
  remoteFile,
  report,
  sampleRepo,
  setupProject,
  useScenario,
  workItemState,
} from './helpers';

const scratch = mkdtempSync(join(tmpdir(), 'e2e-'));
// M1 predates tracker sync (M3): no plan or phase comments, sub-issues or milestones.
const M1_SYNC = {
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

describe('M1 walking skeleton', () => {
  it('holds invalid work after the same-session report repair instead of rerunning the task', async () => {
    useScenario(scratch, { turns: [{ files: greetFiles, report: { status: 'done' }, times: 2 }] });
    app = await createTestApp(skeleton);
    await app.start('all');
    const { projectId, bindingId } = await setupProject(app, sampleRepo(), M1_SYNC);
    const issue = app.tracker.openIssue({ title: 'Add greet', labels: ['factory'], author: 'alice' });
    await app.request('POST', `/api/bindings/${bindingId}/reconcile`);

    await waitFor(async () => (await workItemState(app!, projectId, issue.externalKey)) === 'escalated', {
      what: 'escalation after report repair',
    });

    const items = (await app.request('GET', `/api/projects/${projectId}/work-items`)).json as {
      id: string;
    }[];
    const detail = (await app.request('GET', `/api/work-items/${items[0]!.id}`)).json as {
      runs: Array<{ status: string; output: unknown; argv: string[] }>;
      decisions: Array<{ action: string; ruleId: string }>;
    };
    expect(detail.runs).toHaveLength(1);
    expect(detail.runs[0]).toMatchObject({ status: 'invalid_output', output: { status: 'done' } });
    expect(detail.runs[0]!.argv.filter((arg) => arg === '&&')).toHaveLength(1);
    expect(detail.decisions).toMatchObject([{ action: 'escalate', ruleId: 'R3' }]);
  });

  it('turns a labelled issue into a pushed integration branch, a PR and two comments', async () => {
    useScenario(scratch, {
      turns: [{ events: [{ type: 'text', text: 'Adding greet()' }], files: greetFiles, report: report() }],
    });
    const remote = sampleRepo();
    app = await createTestApp(skeleton);
    await app.start('all');
    const { projectId, bindingId } = await setupProject(app, remote, M1_SYNC);

    const issue = app.tracker.openIssue({
      title: 'Add a greet function',
      body: 'greet(name) returns "Hello, <name>!"',
      labels: ['factory'],
      author: 'alice',
    });
    app.tracker.openIssue({ title: 'Not for the factory', labels: [], author: 'alice' });
    await app.request('POST', `/api/bindings/${bindingId}/reconcile`);

    await waitFor(
      async () => (await workItemState(app!, projectId, issue.externalKey)) === 'awaiting_approval',
      { what: 'awaiting_approval', timeoutMs: 90_000 },
    );
    await waitFor(
      async () => app!.tracker.prs.size === 1 && app!.tracker.commentsOn(issue.externalId).length === 2,
      { what: 'PR and comments' },
    );

    const pr = [...app.tracker.prs.values()][0]!;
    expect(pr).toMatchObject({ head: 'factory/gh-1', base: 'main', draft: false });
    expect(pr.body).toContain('Closes #1');
    expect(remoteBranches(remote)).toContain('refs/heads/factory/gh-1');
    expect(remoteBranches(remote)).not.toContain('factory/tasks/');
    expect(remoteFile(remote, 'factory/gh-1', 'src/greet.js')).toContain('Hello');

    const comments = app.tracker.commentsOn(issue.externalId).map((c) => c.body);
    expect(comments[0]).toContain('picked up GH #1');
    expect(comments[1]).toContain('ready for review');
    expect(comments[1]).toContain(pr.url);
    expect(app.tracker.issues.get(issue.externalId)!.labels).toContain('factory:kind/feature');

    // Only the labelled issue became a work item.
    const items = (await app.request('GET', `/api/projects/${projectId}/work-items`)).json as unknown[];
    expect(items).toHaveLength(1);

    const detail = (await app.request('GET', `/api/work-items/${(items[0] as { id: string }).id}`)).json as {
      tasks: Array<{ state: string; key: string }>;
      runs: Array<{
        status: string;
        roleVersion: number;
        harnessVersion: string;
        usage: { cost_usd: number };
      }>;
      checks: Array<{ name: string; ok: boolean }>;
      decisions: Array<{ action: string; ruleId: string }>;
    };
    expect(detail.tasks).toMatchObject([{ key: 'impl', state: 'accepted' }]);
    expect(detail.runs[0]).toMatchObject({ status: 'succeeded', roleVersion: 1, harnessVersion: '2.1.326' });
    expect(detail.checks.map((c) => [c.name, c.ok])).toEqual([
      ['forbidden_paths', true],
      ['test', true],
      ['task_todos', true],
    ]);
    expect(detail.decisions).toMatchObject([{ action: 'accept', ruleId: 'R5' }]);
  });

  it('recovers when the orchestrator restarts mid-run', async () => {
    useScenario(scratch, {
      turns: [
        { sleep_ms: 60_000, report: report() },
        { files: greetFiles, report: report() },
      ],
    });
    const remote = sampleRepo();
    const tracker = new FakeTracker();
    const home = mkdtempSync(join(tmpdir(), 'factory-home-'));
    app = await createTestApp({ ...skeleton, tracker, home });
    await app.start('all');
    const { projectId, bindingId } = await setupProject(app, remote, M1_SYNC);
    const issue = tracker.openIssue({ title: 'Add a greet function', labels: ['factory'], author: 'alice' });
    await app.request('POST', `/api/bindings/${bindingId}/reconcile`);
    await waitFor(
      async () => {
        const id = (
          (await app!.request('GET', `/api/projects/${projectId}/work-items`)).json as Array<{ id: string }>
        )[0]?.id;
        if (!id) return false;
        const d = (await app!.request('GET', `/api/work-items/${id}`)).json as {
          runs: Array<{ status: string }>;
        };
        return d.runs.some((r) => r.status === 'running');
      },
      { what: 'a running run' },
    );

    await app.stop();
    app = await createTestApp({ ...skeleton, tracker, home, reset: false });
    await app.start('all');

    await waitFor(
      async () => (await workItemState(app!, projectId, issue.externalKey)) === 'awaiting_approval',
      { what: 'finish after restart', timeoutMs: 90_000 },
    );
    const id = (
      (await app.request('GET', `/api/projects/${projectId}/work-items`)).json as Array<{ id: string }>
    )[0]!.id;
    const d = (await app.request('GET', `/api/work-items/${id}`)).json as {
      runs: Array<{ status: string; error: string | null }>;
      decisions: Array<{ ruleId: string; action: string }>;
    };
    // A graceful stop aborts its own runs (cancelled); a crash leaves them running and recover() marks them
    // failed with orchestrator_restart (apps/orchestrator/test/recover.test.ts). Either way R2 retries.
    expect(d.runs.map((r) => r.status).sort()).toEqual(['cancelled', 'succeeded']);
    expect(d.decisions.map((x) => `${x.ruleId}:${x.action}`)).toEqual(['R2:retry', 'R5:accept']);
  });
});
