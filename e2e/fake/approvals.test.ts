// Docs/decisions/0080, fake mode: a role's ask rule holds a call for a person. The run ends deferred, the task is held
// and the issue says how to decide; `/factory allow` (or Decline in the console) makes the task ready, and its next
// run resumes the same session with the decision, which the run's approval hook hands the held call.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runs, toolApprovals } from '@factory/db';
import { waitFor } from '@factory/orchestrator/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { greetFiles } from './helpers';
import { type Stack, edgeTest, featurePlan, startStack, turns } from './pdca';

const scratch = mkdtempSync(join(tmpdir(), 'e2e-approvals-'));
let stack: Stack | null = null;
afterEach(async () => {
  await stack?.stop();
  stack = null;
});

const publish = { type: 'tool' as const, name: 'Bash', input: { command: 'npm publish --tag next' } };
const scenario = () => ({
  turns: [
    turns.plan(featurePlan()),
    turns.task(
      'be',
      greetFiles,
      {},
      {
        events: [{ type: 'text', text: 'Implemented; publishing' }, publish],
        deny_report: {
          status: 'done',
          summary: 'greet() is in; a person declined the publish, so it is left for the release',
          files_changed: Object.keys(greetFiles),
          commands_run: [{ cmd: 'npm test', exit_code: 0 }],
          acceptance: [{ id: 'AC1', met: true, evidence: 'tests pass' }],
          open_questions: [],
          risks: [],
          follow_ups: ['Publish the package with the next release'],
          wait: null,
          findings: [],
        },
      },
    ),
    turns.task('qa', edgeTest),
    turns.review('rv'),
  ],
});

/** The backend role asks a person before `npm publish`. */
async function askBeforePublish(s: Stack) {
  type Role = { id: string; current: { spec: { tools: Record<string, string[]> }; prompt: string } };
  const be = ((await s.app.request('GET', '/api/roles')).json as Role[]).find((r) => r.id === 'backend')!;
  const draft = await s.app.request('POST', '/api/roles/backend/versions', {
    spec: { ...be.current.spec, tools: { ...be.current.spec.tools, ask: ['Bash(npm publish:*)'] } },
    prompt: be.current.prompt,
    note: 'publishing needs a person',
  });
  const v = (draft.json as { version: number }).version;
  expect((await s.app.request('POST', `/api/roles/backend/versions/${v}/publish`)).status).toBe(200);
}

const taskState = async (s: Stack, issue: string, key: string) =>
  (await s.detail(issue)).tasks.find((t) => t.key === key)?.state;

async function held(s: Stack, issue: { externalKey: string; externalId: string }) {
  await waitFor(async () => (await taskState(s, issue.externalKey, 'be')) === 'held', {
    what: 'be held',
    timeoutMs: 60_000,
  });
  const pending = (await s.app.request('GET', `/api/tool-approvals?project=${s.projectId}`)).json as Array<{
    taskKey: string;
    call: string;
    ref: string;
    rule: string;
  }>;
  expect(pending).toEqual([
    expect.objectContaining({ taskKey: 'be', call: 'npm publish --tag next', rule: 'Bash(npm publish:*)' }),
  ]);
  // Docs/decisions/0086: the comment names the call, so a late decision never lands on a newer one.
  await waitFor(
    async () =>
      s.app.tracker
        .commentsOn(issue.externalId)
        .some((c) => c.body.includes(`/factory allow be ${pending[0]!.ref}`)),
    { what: 'the approval comment' },
  );
  return pending[0]!.ref;
}

async function beRuns(s: Stack) {
  const all = await s.app.ctx.db.select().from(runs);
  const plan = (await s.app.ctx.db.select().from(toolApprovals))[0]!;
  return {
    approval: plan,
    be: all.filter((r) => r.taskId === plan.taskId).sort((a, b) => +a.startedAt! - +b.startedAt!),
  };
}

describe('approval rules (0080)', () => {
  it.each([false, true])(
    'resumes the authorized publish in the same session (direct execution %s)',
    async (direct) => {
      const script = scenario();
      if (direct)
        script.turns[1] = { ...script.turns[1]!, when: { prompt_includes: 'Mode: task execution be\n' } };
      stack = await startStack(scratch, [], script);
      await askBeforePublish(stack);
      const issue = await stack.openIssue();
      await held(stack, issue);
      // A held task waits on a person: nothing else of the item moves past it.
      expect(await taskState(stack, issue.externalKey, 'qa')).toBe('pending');

      stack.app.tracker.comment(issue.externalId, '/factory allow be', 'alice');
      await stack.reconcile();
      await stack.reach(issue.externalKey, 'awaiting_approval');

      const { approval, be } = await beRuns(stack);
      expect(approval).toMatchObject({ status: 'allowed', decidedBy: 'alice', tool: 'Bash' });
      expect(be.map((r) => r.status)).toEqual(['deferred', 'succeeded']);
      // The second run resumed the first run's session.
      expect(be[1]!.argv[be[1]!.argv.indexOf('--resume') + 1]).toBe(be[0]!.sessionId);
      expect(readFileSync(be[1]!.transcriptPath!, 'utf8')).toContain('"tool_result"');
      expect((await stack.app.request('GET', `/api/tool-approvals?project=${stack.projectId}`)).json).toEqual(
        [],
      );
    },
  );

  it('a decline from the console reaches the agent, which carries on without the call', async () => {
    stack = await startStack(scratch, [], scenario());
    await askBeforePublish(stack);
    const issue = await stack.openIssue();
    const ref = await held(stack, issue);
    const item = (await stack.detail(issue.externalKey)).item;
    const r = await stack.app.request('POST', `/api/work-items/${item.id}/commands`, {
      command: 'deny',
      args: ['be', ref, 'not', 'before', 'the', 'release'],
    });
    expect(r.json).toMatchObject({ accepted: true });
    await stack.reach(issue.externalKey, 'awaiting_approval');

    const { approval, be } = await beRuns(stack);
    expect(approval).toMatchObject({
      status: 'denied',
      decidedBy: 'console',
      reason: 'not before the release',
    });
    expect(be.map((r) => r.status)).toEqual(['deferred', 'succeeded']);
    expect(readFileSync(be[1]!.transcriptPath!, 'utf8')).toContain(
      'A person declined this call: not before the release',
    );
    expect(be[1]!.output).toMatchObject({ follow_ups: ['Publish the package with the next release'] });
  });

  it('a decision names the call it is for: one for another call, or a second one, is refused (0086)', async () => {
    stack = await startStack(scratch, [], scenario());
    await askBeforePublish(stack);
    const issue = await stack.openIssue();
    const ref = await held(stack, issue);
    const item = (await stack.detail(issue.externalKey)).item;
    const decide = (command: string, args: string[]) =>
      stack!.app.request('POST', `/api/work-items/${item.id}/commands`, { command, args });
    const stale = await decide('allow', ['be', '#00000000']);
    expect(stale.status).toBe(409);
    expect(stale.json).toMatchObject({
      error: expect.stringMatching(/no longer waits.*read it before deciding/),
    });
    expect((await decide('allow', ['be', ref])).json).toMatchObject({ accepted: true });
    expect((await decide('deny', ['be', ref, 'too', 'late'])).status).toBe(409);
    await stack.reach(issue.externalKey, 'awaiting_approval');
    const { approval } = await beRuns(stack);
    expect(approval).toMatchObject({ status: 'allowed', decidedBy: 'console' });
  });

  it('stopping the item cancels the held call', async () => {
    stack = await startStack(scratch, [], scenario());
    await askBeforePublish(stack);
    const issue = await stack.openIssue();
    await held(stack, issue);
    stack.app.tracker.comment(issue.externalId, '/factory stop', 'alice');
    await stack.reconcile();
    await stack.reach(issue.externalKey, 'cancelled');
    const [approval] = await stack.app.ctx.db.select().from(toolApprovals);
    expect(approval!.status).toBe('cancelled');
    expect(await taskState(stack, issue.externalKey, 'be')).toBe('cancelled');
  });
});
