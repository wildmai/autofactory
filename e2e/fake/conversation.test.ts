// Docs/decisions/0058, fake mode: a person opens an issue from the console without visiting the tracker, answers the
// factory's clarifying questions on the run page, and the tracker keeps the whole conversation.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestApp, waitFor } from '@factory/orchestrator/testing';
import { FakeTracker, parseMarker } from '@factory/trackers';
import { afterEach, describe, expect, it } from 'vitest';
import { greetFiles, report } from './helpers';
import { type Stack, featurePlan, startStack, turns } from './pdca';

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
    open_questions: ['What should greet() return for an empty name?'],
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
      expect(asked.find((e) => e.from === 'factory')).toMatchObject({
        deliveries: [{ channel: provider, status: 'sent' }],
      });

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
});
