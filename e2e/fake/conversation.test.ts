// Docs/decisions/0058, fake mode: a person opens an issue from the console without visiting the tracker, answers the
// factory's clarifying questions on the run page, and the tracker keeps the whole conversation.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { events, commands, eq, like } from '@factory/db';
import { type TestApp, waitFor } from '@factory/orchestrator/testing';
import { FakeTracker, parseMarker } from '@factory/trackers';
import { afterEach, describe, expect, it } from 'vitest';
import { greetFiles, report } from './helpers';
import { type Stack, edgeTest, featurePlan, startStack, turns } from './pdca';

const scratch = mkdtempSync(join(tmpdir(), 'e2e-conversation-'));
let stack: Stack | null = null;
afterEach(async () => {
  await stack?.stop();
  stack = null;
});

type Entry =
  | { from: 'factory'; text: string; deliveries: Array<{ channel: string; status: string }> }
  | { from: 'person'; channel: string; author: string; text: string; note: string | null };

const vagueTriage = {
  checkpoint: 'intake.triage',
  times: 1,
  answers: {
    readiness: { score: 1, probabilities: [0.1, 0.8, 0.05, 0.03, 0.02] },
    high_risk: { noul: 0.05 },
  },
};
const clarify = {
  when: { prompt_includes: 'Mode: clarify' },
  report: report({
    summary: 'The expected output format is not stated.',
    files_changed: [],
    acceptance: [],
    open_questions: [
      'What should greet() return for an empty name?',
      'Should greet() trim whitespace from names?',
    ],
  }),
};

async function itemFor(app: TestApp, projectId: string, title: string) {
  return waitFor(
    async () =>
      (
        (await app.request('GET', `/api/projects/${projectId}/work-items`)).json as Array<{
          id: string;
          title: string;
          externalKey: string;
          provider: string;
        }>
      ).find((i) => i.title === title),
    { what: `work item "${title}"` },
  );
}

describe('the console as a channel (0058)', () => {
  for (const provider of ['github', 'linear'] as const)
    it(`opens an issue on ${provider} and answers the clarifying questions from the console`, async () => {
      stack = await startStack(
        scratch,
        [vagueTriage],
        { turns: [clarify, turns.plan(featurePlan()), turns.task('be', greetFiles, {}, { sleep_ms: 1500 })] },
        {},
        provider === 'linear' ? { tracker: new FakeTracker('linear') } : {},
        provider,
      );
      const { app, projectId } = stack;
      const requestId = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
      const form = { title: 'Add a greet function', body: 'greet(name) says hello.', requestId };
      const opened = await app.request('POST', `/api/projects/${projectId}/issues`, form);
      expect(opened.status).toBe(202);
      expect(opened.json).toMatchObject({ provider, duplicate: false });
      // A double submit opens one issue.
      expect((await app.request('POST', `/api/projects/${projectId}/issues`, form)).json).toMatchObject({
        duplicate: true,
      });

      // Picked up as soon as the tracker has it: no webhook, no reconcile.
      const item = await itemFor(app, projectId, 'Add a greet function');
      expect(item.provider).toBe(provider);
      const issues = [...app.tracker.issues.values()].filter((i) => i.title === 'Add a greet function');
      expect(issues).toHaveLength(1);
      expect(issues[0]!.author).toBe(app.tracker.botLogin);
      expect(issues[0]!.labels).toContain('factory');
      expect(parseMarker(issues[0]!.body)).toEqual({
        kind: 'channel',
        attrs: { channel: 'console', message: requestId },
      });
      expect(issues[0]!.body).toContain('Requested on the factory console by Operator');

      await stack.reach(item.externalKey, 'needs_info');
      const conversation = () =>
        app.request('GET', `/api/work-items/${item.id}/conversation`).then((r) => r.json as Entry[]);
      const asked = await waitFor(
        async () => {
          const c = await conversation();
          return c.some((e) => e.from === 'factory' && e.text.includes('empty name?')) && c;
        },
        { what: 'the questions in the conversation' },
      );
      expect(asked[0]).toMatchObject({ from: 'person', channel: 'console', note: 'opened an issue' });
      const clarifications = asked.filter(
        (e) => e.from === 'factory' && e.text.includes('needs more detail'),
      );
      expect(clarifications).toMatchObject([
        {
          text: expect.stringContaining(
            '1. What should greet() return for an empty name?\n2. Should greet() trim whitespace from names?',
          ),
          deliveries: [{ channel: provider, status: 'sent' }],
        },
      ]);
      const comments = app.tracker
        .commentsOn(issues[0]!.externalId)
        .filter((c) => c.body.includes('needs more detail'));
      expect(comments).toHaveLength(1);
      expect(comments[0]!.body).toContain(clarifications[0]!.text);

      const reply = await app.request('POST', `/api/work-items/${item.id}/messages`, {
        text: 'An empty name gives "Hello, stranger!".',
      });
      expect(reply.json).toEqual({ result: 'comment' });
      await stack.reach(item.externalKey, 'in_progress');

      // The issue keeps the whole conversation, and the next triage read the reply.
      await waitFor(
        async () =>
          app.tracker
            .commentsOn(issues[0]!.externalId)
            .some(
              (c) => c.body.includes('**Operator** on the factory console:') && c.body.includes('stranger'),
            ),
        { what: 'the reply mirrored onto the issue' },
      );
      const triages = stack.jev.requests.filter((r) => r.checkpoint === 'intake.triage');
      expect(triages).toHaveLength(2);
      expect(JSON.stringify(triages[1]!.state)).toContain('Hello, stranger!');
      const after = await conversation();
      expect(after.at(-1)).toMatchObject({ from: 'person', channel: 'console', author: 'Operator' });

      // Commands from the run page work too, as the operator.
      expect(
        (await app.request('POST', `/api/work-items/${item.id}/messages`, { text: '/factory stop' })).json,
      ).toEqual({ result: 'commands' });
      await stack.reach(item.externalKey, 'cancelled');
    });

  it('refuses an issue without a title, or for a project with no tracker binding', async () => {
    stack = await startStack(scratch, [], { turns: [] });
    const { app, projectId } = stack;
    const empty = await app.request('POST', `/api/projects/${projectId}/issues`, { title: '  ' });
    expect(empty).toEqual({ status: 400, json: { error: 'a title is required' } });
    const bare = (
      await app.request('POST', '/api/projects', { config: { project: { slug: 'bare', name: 'Bare' } } })
    ).json as { id: string };
    const unbound = await app.request('POST', `/api/projects/${bare.id}/issues`, { title: 'x' });
    expect(unbound.status).toBe(409);
    expect(
      (
        await app.request('POST', '/api/work-items/0190a1b2-c3d4-7e5f-8a9b-000000000000/messages', {
          text: 'x',
        })
      ).status,
    ).toBe(404);
  });

  it('follows Plan A from one channel, then Plan B from a GitHub comment, answering each where it was written (0059)', async () => {
    const liaison = "factory's voice";
    stack = await startStack(scratch, [], {
      turns: [
        {
          when: { prompt_includes: 'Switch to Plan B', role_includes: liaison },
          report: {
            reply: 'Switching to Plan B: replanning now; the running work stops.',
            action: 'replan',
            note: 'Use Plan B: a plain greet() function, no class.',
          },
        },
        {
          when: { prompt_includes: '@bob', role_includes: liaison },
          report: { reply: null, action: 'none', note: null },
        },
        {
          when: { role_includes: liaison },
          times: 5,
          report: { reply: 'Noted: Plan A, a Greeter class.', action: 'none', note: null },
        },
        turns.plan(featurePlan()),
        turns.replan(featurePlan()),
        turns.task('be', greetFiles, {}, { sleep_ms: 8000 }),
        turns.task('qa', edgeTest),
        turns.review('rv'),
      ],
    });
    const { app } = stack;
    const issue = await stack.openIssue();
    await stack.reach(issue.externalKey, 'in_progress');
    const { item } = await stack.detail(issue.externalKey);
    const said = (text: string) =>
      waitFor(async () => app.tracker.commentsOn(issue.externalId).some((c) => c.body.includes(text)), {
        what: `a comment with "${text}"`,
      });

    // Plan A, from the console: another channel, the same conversation (0058).
    const a = await app.request('POST', `/api/work-items/${item.id}/messages`, {
      text: 'Go with Plan A: a Greeter class.',
    });
    expect(a.json).toEqual({ result: 'comment' });
    await said('Noted: Plan A, a Greeter class.');
    expect((await stack.detail(issue.externalKey)).item.state).toBe('in_progress');

    // Plan B, as a plain comment on GitHub while the task runs: no command, and the factory changes course.
    app.tracker.comment(issue.externalId, 'Switch to Plan B: a plain function is enough.', 'alice');
    await stack.reconcile();
    await said('Switching to Plan B');
    await waitFor(async () => (await stack!.detail(issue.externalKey)).plan?.version === 2, {
      what: 'plan v2',
    });
    const [replan] = await app.ctx.db
      .select()
      .from(commands)
      .where(like(commands.sourceCommentId, 'interact:%'));
    expect(replan).toMatchObject({ command: 'replan', actor: 'alice', accepted: true });
    expect(JSON.stringify(replan!.args)).toContain('Plan B');

    // A message between people is read and left alone.
    app.tracker.comment(issue.externalId, '@bob can you look at the styling later?', 'alice');
    await stack.reconcile();
    await waitFor(
      async () =>
        (await app.ctx.db.select().from(events).where(eq(events.type, 'message.answered'))).some(
          (e) => (e.data as { replied: boolean }).replied === false,
        ),
      { what: 'the quiet answer' },
    );
    const factory = app.tracker.commentsOn(issue.externalId).filter((c) => c.body.includes('step=reply'));
    expect(factory).toHaveLength(2);
    await app.request('POST', `/api/work-items/${item.id}/commands`, { command: 'stop' });
  });

  it('answers a question about the project and opens an issue for new work, from Ask the factory (0060)', async () => {
    const liaison = "factory's voice";
    stack = await startStack(scratch, [], {
      turns: [
        {
          when: { prompt_includes: 'what is waiting on me', role_includes: liaison },
          report: { reply: 'Nothing waits on you; nothing is open.', action: 'none', note: null },
        },
        {
          when: { prompt_includes: 'Mode: project', role_includes: liaison },
          report: {
            reply: 'Opening an issue for it.',
            action: 'request',
            note: 'Add a greet function\ngreet(name) returns "Hello, <name>!".',
          },
        },
        turns.plan(featurePlan()),
        turns.task('be', greetFiles, {}, { sleep_ms: 1500 }),
      ],
    });
    const { app, projectId } = stack;
    const exchange = () =>
      app.request('GET', `/api/projects/${projectId}/conversation`).then((r) => r.json as Entry[]);
    const asked = await app.request('POST', `/api/projects/${projectId}/messages`, {
      text: 'what is waiting on me?',
    });
    expect(asked.status).toBe(202);
    expect(asked.json).toEqual({ result: 'asked' });
    const answered = await waitFor(async () => (await exchange()).length === 2 && exchange(), {
      what: 'the answer',
    });
    expect(answered).toMatchObject([
      { from: 'person', channel: 'console', author: 'Operator', text: 'what is waiting on me?' },
      { from: 'factory', text: 'Nothing waits on you; nothing is open.' },
    ]);
    expect([...app.tracker.issues.values()]).toEqual([]);
    // The run is counted in the day's spend, with no work item.
    const runs = await app.ctx.db.select().from(events).where(eq(events.type, 'conversation.run'));
    expect(runs[0]!.data).toMatchObject({ role: 'liaison', status: 'succeeded' });

    await app.request('POST', `/api/projects/${projectId}/messages`, {
      text: 'Please add a greet function that says hello.',
    });
    const item = await itemFor(app, projectId, 'Add a greet function');
    const issue = [...app.tracker.issues.values()].find((i) => i.title === 'Add a greet function')!;
    expect(issue.labels).toContain('factory');
    expect(issue.body).toContain('Requested on the factory console by Operator');
    // The request moved to the item's conversation; the answer stays in Ask the factory.
    await waitFor(async () => (await exchange()).length === 3, { what: 'the second answer' });
    expect((await exchange()).at(-1)).toMatchObject({ from: 'factory', text: 'Opening an issue for it.' });
    const itemConversation = (await app.request('GET', `/api/work-items/${item.id}/conversation`))
      .json as Entry[];
    expect(itemConversation[0]).toMatchObject({ from: 'person', note: 'opened an issue' });
    await stack.reach(item.externalKey, 'in_progress');
  });
});
