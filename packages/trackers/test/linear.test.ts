import { describe, expect, it } from 'vitest';
import { LinearClient } from '../src/linear/client';
import { hmacHex } from '../src/webhook';

type Call = { query: string; variables: Record<string, unknown> | undefined };

/** Answers GraphQL by the first operation name found in the query; records every call. */
function fakeLinear(over: Record<string, (v: Record<string, unknown>) => unknown> = {}) {
  const calls: Call[] = [];
  const issue = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    identifier: 'STO-7',
    title: 'Add greet',
    description: 'body',
    url: 'https://linear.app/x/issue/STO-7',
    updatedAt: '2026-10-23T10:00:00.000Z',
    state: { name: 'Todo', type: 'unstarted' },
    creator: { id: 'u-alice', displayName: 'alice' },
    assignee: null,
    labels: {
      nodes: [
        { id: 'l-factory', name: 'factory' },
        { id: 'l-ux', name: 'ux' },
        { id: 'l-old', name: 'factory:kind/bug' },
      ],
    },
    comments: {
      nodes: [
        {
          id: 'c2',
          body: 'second',
          createdAt: '2026-10-23T10:02:00.000Z',
          user: { id: 'u-bot', displayName: 'factory' },
          botActor: null,
        },
        {
          id: 'c1',
          body: 'first',
          createdAt: '2026-10-23T10:01:00.000Z',
          user: { id: 'u-alice', displayName: 'alice' },
          botActor: null,
        },
      ],
    },
    ...extra,
  });
  const handlers: Record<string, (v: Record<string, unknown>) => unknown> = {
    viewer: () => ({ viewer: { id: 'u-bot', displayName: 'factory' } }),
    teams: () => ({ teams: { nodes: [{ id: 't1', key: 'STO' }] } }),
    states: () => ({
      team: {
        states: {
          nodes: [
            { id: 's-todo', name: 'Todo', type: 'unstarted' },
            { id: 's-prog', name: 'In Progress', type: 'started' },
            { id: 's-done', name: 'Done', type: 'completed' },
            { id: 's-cancel', name: 'Canceled', type: 'canceled' },
          ],
        },
      },
    }),
    labels: () => ({
      team: {
        labels: {
          nodes: [
            { id: 'l-factory', name: 'factory' },
            { id: 'l-ux', name: 'ux' },
          ],
        },
      },
    }),
    issueLabelCreate: (v) => ({
      issueLabelCreate: { issueLabel: { id: `l-${(v.input as { name: string }).name}` } },
    }),
    issue: (v) => ({ issue: issue(String(v.id)) }),
    issueCreate: () => ({
      issueCreate: { issue: { id: 'i-new', identifier: 'STO-8', url: 'https://linear.app/x/issue/STO-8' } },
    }),
    issueUpdate: () => ({ issueUpdate: { success: true } }),
    issueRelationCreate: () => ({ issueRelationCreate: { success: true } }),
    commentCreate: () => ({ commentCreate: { comment: { id: 'c-new' } } }),
    cycles: () => ({
      cycles: {
        nodes: [
          { id: 'cy2', startsAt: '2026-11-02T00:00:00.000Z', endsAt: '2026-11-16T00:00:00.000Z' },
          { id: 'cy1', startsAt: '2026-10-19T00:00:00.000Z', endsAt: '2026-11-02T00:00:00.000Z' },
        ],
      },
    }),
    members: (v) => ({
      team: {
        members: {
          nodes:
            v.login === 'guest'
              ? [{ guest: true, active: true }]
              : v.login === 'alice'
                ? [{ guest: false, active: true }]
                : [],
        },
      },
    }),
    ...over,
  };
  // Most specific first: the issue query also mentions labels.
  const match: Array<[string, string]> = [
    ['viewer', 'viewer'],
    ['teams(', 'teams'],
    ['states', 'states'],
    ['issueLabelCreate', 'issueLabelCreate'],
    ['issueCreate', 'issueCreate'],
    ['issueUpdate', 'issueUpdate'],
    ['issueRelationCreate', 'issueRelationCreate'],
    ['commentCreate', 'commentCreate'],
    ['cycles(', 'cycles'],
    ['members(', 'members'],
    ['issue(id', 'issue'],
    ['labels(first', 'labels'],
  ];
  const gql = async (query: string, variables?: Record<string, unknown>) => {
    calls.push({ query, variables });
    const name = match.find(([m]) => query.includes(m))?.[1];
    if (!name) throw new Error(`unscripted query: ${query}`);
    return handlers[name]!(variables ?? {}) as Record<string, unknown>;
  };
  const client = new LinearClient({
    ref: { teamKey: 'STO' },
    gql,
    webhookSecret: 'whsec',
    publicUrl: null,
    statusMapping: { in_progress: 'In Progress', awaiting_approval: 'In Review' },
  });
  return {
    client,
    calls,
    input: (name: string) => calls.filter((c) => c.query.includes(name)).map((c) => c.variables),
  };
}

describe('LinearClient', () => {
  it('normalizes an issue: identifier as key, bot comments marked, comments in order', async () => {
    const { client } = fakeLinear();
    const i = await client.getIssue('i1');
    expect(i).toMatchObject({
      provider: 'linear',
      externalId: 'i1',
      externalKey: 'STO-7',
      author: 'alice',
      state: 'open',
    });
    expect(i.comments.map((c) => [c.id, c.authorIsBot])).toEqual([
      ['c1', false],
      ['c2', true],
    ]);
  });

  it('creates a child issue with labels, creating missing labels first', async () => {
    const { client, input } = fakeLinear();
    const r = await client.apply({
      op: 'issue.create',
      title: 'be: x',
      body: 'b',
      labels: ['factory:task'],
      parent: 'i1',
    });
    expect(r).toEqual({ externalId: 'i-new', number: 'STO-8', url: 'https://linear.app/x/issue/STO-8' });
    expect(input('issueLabelCreate')[0]).toMatchObject({ input: { name: 'factory:task', teamId: 't1' } });
    expect(input('issueCreate')[0]).toMatchObject({
      input: { teamId: 't1', parentId: 'i1', labelIds: ['l-factory:task'] },
    });
  });

  it('replaces only factory labels', async () => {
    const { client, input } = fakeLinear();
    await client.apply({ op: 'issue.labels.set', issue: 'i1', labels: ['factory:kind/feature'] });
    expect(input('issueUpdate')[0]).toEqual({
      id: 'i1',
      input: { labelIds: ['l-factory', 'l-ux', 'l-factory:kind/feature'] },
    });
  });

  it('closes into the completed or canceled state and sets mapped statuses', async () => {
    const { client, input } = fakeLinear();
    await client.apply({ op: 'issue.close', issue: 'i1', reason: 'completed' });
    await client.apply({ op: 'issue.close', issue: 'i2', reason: 'not_planned' });
    await client.apply({ op: 'issue.status.set', issue: 'i3', status: 'In Progress' });
    expect(input('issueUpdate').map((v) => (v!.input as { stateId: string }).stateId)).toEqual([
      's-done',
      's-cancel',
      's-prog',
    ]);
  });

  it('expresses blocking as a relation and assigns the cycle holding the due date', async () => {
    const { client, input } = fakeLinear();
    await client.apply({ op: 'relation.blocks', blocker: 'a', blocked: 'b' });
    expect(input('issueRelationCreate')[0]).toEqual({
      input: { issueId: 'a', relatedIssueId: 'b', type: 'blocks' },
    });
    await client.apply({ op: 'cycle.assign', issue: 'i1', dueOn: '2026-10-28' });
    expect(input('issueUpdate')[0]).toEqual({ id: 'i1', input: { cycleId: 'cy1' } });
  });

  it('lets only active non-guest team members run commands', async () => {
    const { client } = fakeLinear();
    expect(await client.actorCanCommand('alice')).toBe(true);
    expect(await client.actorCanCommand('guest')).toBe(false);
    expect(await client.actorCanCommand('stranger')).toBe(false);
  });

  it('reports unmapped workflow states in verification', async () => {
    const { client } = fakeLinear({
      members: () => ({ team: { key: 'STO', members: { nodes: [{ id: 'u-bot' }] } } }),
    });
    const checks = await client.verify();
    expect(checks.find((c) => c.check === 'Team')!.ok).toBe(true);
    const states = checks.find((c) => c.check === 'States mapped')!;
    expect(states.ok).toBe(false);
    expect(states.detail).toContain('"In Review" (for awaiting_approval)');
    expect(checks.find((c) => c.check === 'Webhook')).toMatchObject({ ok: true, warning: true });
  });

  it('checks the webhook signature and the 60 s timestamp window', () => {
    const { client } = fakeLinear();
    const body = (ts: number) =>
      Buffer.from(JSON.stringify({ type: 'Issue', action: 'create', webhookTimestamp: ts, data: {} }));
    const headers = (raw: Buffer, sig?: string) =>
      new Headers({
        'linear-signature': sig ?? hmacHex('whsec', raw),
        'linear-delivery': 'd1',
        'linear-event': 'Issue',
      });
    const fresh = body(Date.now());
    expect(client.verifyWebhook(headers(fresh), fresh)).toEqual({
      ok: true,
      deliveryId: 'd1',
      eventType: 'Issue',
    });
    expect(client.verifyWebhook(headers(fresh, 'bad'), fresh).ok).toBe(false);
    const stale = body(Date.now() - 120_000);
    expect(client.verifyWebhook(headers(stale), stale).ok).toBe(false);
  });
});
