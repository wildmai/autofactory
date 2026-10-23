import { describe, expect, it } from 'vitest';
import {
  FakeTracker,
  type GhExec,
  GithubClient,
  evaluateTrigger,
  factoryLabels,
  hmacHex,
  marker,
  mergeLabels,
  parseMarker,
  renderPhaseComment,
  renderPickedUp,
  renderPlanComment,
  verifyGithubSignature,
  verifyLinearSignature,
} from '../src/index';

const policy = {
  label: 'factory',
  allow_bot_assignment: true,
  require_write_access: true,
  ignore_bots: true,
};

describe('trigger policy', () => {
  const t = new FakeTracker();
  const issue = (over: Partial<Parameters<FakeTracker['openIssue']>[0]> = {}) =>
    t.openIssue({ title: 'x', labels: ['factory'], ...over });

  it('accepts a labelled issue from a writer', () => {
    expect(evaluateTrigger(issue(), policy, { botLogin: 'bot', authorHasWriteAccess: true })).toEqual({
      accepted: true,
    });
  });
  it('accepts an issue assigned to the bot without the label', () => {
    expect(
      evaluateTrigger(issue({ labels: [], assignees: ['bot'] }), policy, {
        botLogin: 'bot',
        authorHasWriteAccess: true,
      }).accepted,
    ).toBe(true);
  });
  it('rejects unlabelled, bot-authored and no-write-access issues', () => {
    expect(
      evaluateTrigger(issue({ labels: [] }), policy, { botLogin: 'bot', authorHasWriteAccess: true }),
    ).toMatchObject({ accepted: false, reason: expect.stringContaining('label') });
    expect(
      evaluateTrigger(issue({ author: 'dependabot[bot]' }), policy, {
        botLogin: 'bot',
        authorHasWriteAccess: true,
      }),
    ).toMatchObject({ accepted: false, reason: expect.stringContaining('bot') });
    expect(evaluateTrigger(issue(), policy, { botLogin: 'bot', authorHasWriteAccess: false })).toMatchObject({
      accepted: false,
      reason: expect.stringContaining('write access'),
    });
  });
});

describe('labels and renderers', () => {
  it('keeps human labels when setting factory labels', () => {
    expect(
      mergeLabels(['bug', 'factory:kind/feature', 'factory'], ['factory:kind/bug', 'factory:blocked']),
    ).toEqual(['bug', 'factory', 'factory:kind/bug', 'factory:blocked']);
  });
  it('defines the label set used by verification', () => {
    const names = factoryLabels().map((l) => l.name);
    expect(names).toContain('factory:role/backend');
    expect(names).toContain('factory:cycle/3');
  });
  it('round-trips hidden markers', () => {
    const body = renderPhaseComment({
      taskKey: 'be',
      taskTitle: 'API',
      cycle: 2,
      maxCycles: 3,
      phase: 'check',
      lines: ['- build ok'],
    });
    expect(body.split('\n')[0]).toBe('<!-- factory:v1 kind=phase task=be cycle=2 phase=check -->');
    expect(parseMarker(body)).toEqual({ kind: 'phase', attrs: { task: 'be', cycle: '2', phase: 'check' } });
    expect(parseMarker('no marker')).toBeNull();
    expect(marker('x', { a: 'two words' })).toBe('<!-- factory:v1 kind=x a=two_words -->');
  });
  it('edits the picked-up comment in place with the triage result', () => {
    const before = renderPickedUp({ externalKey: 'GH #7' });
    const after = renderPickedUp({
      externalKey: 'GH #7',
      triage: {
        kind: 'bug',
        readiness: 4,
        size: 'S',
        highRisk: false,
        route: 'auto',
        reason: 'A crash\nwith steps.',
      },
    });
    expect(after.split('\n')[0]).toBe(before.split('\n')[0]);
    expect(after).toContain(
      '**Triage:** bug · readiness 4/5 · size S · no risk flags (routed automatically)',
    );
    expect(after).toContain('> A crash with steps.');
  });
  it('renders the plan checklist with dependencies', () => {
    const md = renderPlanComment({
      version: 1,
      summary: 'Add export',
      dueOn: '2026-10-27',
      risks: [],
      tasks: [
        {
          key: 'api',
          title: 'Contract',
          role: 'architect',
          harness: 'claude_code',
          ref: '#12',
          done: true,
          dependsOn: [],
        },
        {
          key: 'be',
          title: 'Server',
          role: 'backend',
          harness: 'claude_code',
          ref: null,
          done: false,
          dependsOn: ['api'],
        },
      ],
    });
    expect(md).toContain('- [x] **api** Contract — architect on claude_code (#12)');
    expect(md).toContain('- [ ] **be** Server — backend on claude_code · after api');
    expect(md).toContain('Due 2026-10-27.');
  });
});

describe('webhook signatures', () => {
  const body = Buffer.from('{"action":"opened"}');
  it('verifies GitHub X-Hub-Signature-256', () => {
    const headers = new Headers({
      'x-hub-signature-256': `sha256=${hmacHex('s3cret', body)}`,
      'x-github-delivery': 'd1',
      'x-github-event': 'issues',
    });
    expect(verifyGithubSignature('s3cret', headers, body)).toEqual({
      ok: true,
      deliveryId: 'd1',
      eventType: 'issues',
    });
    expect(verifyGithubSignature('other', headers, body).ok).toBe(false);
  });
  it('rejects Linear payloads older than 60 s', () => {
    const now = Date.now();
    const fresh = Buffer.from(JSON.stringify({ type: 'Issue', action: 'create', webhookTimestamp: now }));
    const stale = Buffer.from(
      JSON.stringify({ type: 'Issue', action: 'create', webhookTimestamp: now - 61_000 }),
    );
    const h = (b: Buffer) => new Headers({ 'linear-signature': hmacHex('k', b), 'linear-delivery': 'x' });
    expect(verifyLinearSignature('k', h(fresh), fresh, now)).toMatchObject({
      ok: true,
      eventType: 'Issue.create',
    });
    expect(verifyLinearSignature('k', h(stale), stale, now).ok).toBe(false);
  });
});

describe('GithubClient with a scripted gh', () => {
  function scripted(responses: Record<string, string>): { gh: GhExec; calls: string[][] } {
    const calls: string[][] = [];
    const gh: GhExec = async (args) => {
      calls.push(args);
      const key = Object.keys(responses).find((k) => args.join(' ').includes(k));
      if (key === undefined) throw new Error(`unexpected gh ${args.join(' ')}`);
      return responses[key]!;
    };
    return { gh, calls };
  }

  it('normalizes issues and filters by cursor', async () => {
    const issue = {
      number: 142,
      title: 'Export CSV',
      body: 'b',
      author: { login: 'ava', is_bot: false },
      labels: [{ name: 'factory' }],
      assignees: [],
      state: 'OPEN',
      url: 'u',
      updatedAt: '2026-10-23T10:00:00Z',
    };
    const { gh } = scripted({ '--label factory': JSON.stringify([issue]), '--assignee @me': '[]' });
    const c = new GithubClient({ ref: { owner: 'o', repo: 'r' }, gh });
    const r = await c.listIssuesUpdatedSince('');
    expect(r.issues[0]).toMatchObject({
      externalId: '142',
      externalKey: 'GH #142',
      author: 'ava',
      labels: ['factory'],
      state: 'open',
    });
    expect(r.cursor).toBe('2026-10-23T10:00:00Z');
    expect((await c.listIssuesUpdatedSince(r.cursor)).issues).toEqual([]);
  });

  it('checks command permission through the collaborators API', async () => {
    const { gh } = scripted({
      'collaborators/ava/permission': 'write\n',
      'collaborators/bob/permission': 'read\n',
    });
    const c = new GithubClient({ ref: { owner: 'o', repo: 'r' }, gh });
    expect(await c.actorCanCommand('ava')).toBe(true);
    expect(await c.actorCanCommand('bob')).toBe(false);
  });

  it('edits the linked comment instead of creating a second one', async () => {
    const { gh, calls } = scripted({ 'issues/comments/77': '{}' });
    const c = new GithubClient({ ref: { owner: 'o', repo: 'r' }, gh });
    expect(await c.apply({ op: 'comment.upsert', issue: '5', body: 'hi', existing: '77' })).toEqual({
      externalId: '77',
    });
    expect(calls[0]).toContain('PATCH');
  });

  it('creates a draft PR and parses its number', async () => {
    const { gh, calls } = scripted({ 'pr create': 'https://github.com/o/r/pull/9\n' });
    const c = new GithubClient({ ref: { owner: 'o', repo: 'r' }, gh });
    const r = await c.apply({
      op: 'pr.upsert',
      head: 'factory/gh-5',
      base: 'main',
      title: 't',
      body: 'b',
      draft: true,
      issue: '5',
    });
    expect(r).toEqual({ externalId: '9', number: '9', url: 'https://github.com/o/r/pull/9' });
    expect(calls[0]).toContain('--draft');
  });

  it('reports a failed token check with its fix and stops', async () => {
    const gh: GhExec = async (args) => {
      if (args[0] === '--version') return 'gh version 2.103.0 (2026-10-21)';
      throw new Error('HTTP 401: Bad credentials');
    };
    const res = await new GithubClient({ ref: { owner: 'o', repo: 'r' }, gh }).verify();
    expect(res).toHaveLength(2);
    expect(res[1]).toMatchObject({ check: 'Token valid', ok: false, fix: 'Paste a new token' });
  });
});

describe('FakeTracker', () => {
  it('records ops, edits comments in place and links sub-issues', async () => {
    const t = new FakeTracker();
    const parent = t.openIssue({ title: 'p', labels: ['factory'] });
    const c = await t.apply({ op: 'comment.upsert', issue: parent.externalId, body: 'one' });
    await t.apply({ op: 'comment.upsert', issue: parent.externalId, body: 'two', existing: c.externalId });
    expect(t.commentsOn(parent.externalId).map((x) => x.body)).toEqual(['two']);
    const child = await t.apply({
      op: 'issue.create',
      title: 'c',
      body: '',
      labels: ['factory:task'],
      parent: parent.externalId,
    });
    expect(t.issues.get(parent.externalId)!.subIssues).toEqual([child.externalId]);
    expect(t.ops.map((o) => o.op)).toEqual(['comment.upsert', 'comment.upsert', 'issue.create']);
  });
});
