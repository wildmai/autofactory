import { describe, expect, it } from 'vitest';
import {
  FakeTracker,
  type GhExec,
  GithubClient,
  claimsOf,
  evaluateTrigger,
  factoryLabels,
  hmacHex,
  marker,
  mergeLabels,
  parseMarker,
  pollingDetail,
  renderClaim,
  renderDone,
  renderEscalation,
  renderPhaseComment,
  renderPickedUp,
  renderPlanComment,
  renderPrBody,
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

describe('polling detail', () => {
  it('names the reconcile interval in minutes or seconds', () => {
    expect(pollingDetail()).toBe('no FACTORY_PUBLIC_URL; polling every 5 min');
    expect(pollingDetail(60)).toBe('no FACTORY_PUBLIC_URL; polling every 1 min');
    expect(pollingDetail(45)).toBe('no FACTORY_PUBLIC_URL; polling every 45 s');
  });
});

describe('labels and renderers', () => {
  it('lists known minor findings in the PR body only when there are some (0028)', () => {
    const base = { issueRef: '#7', summary: 'Adds greet()', tasks: [{ title: 'be: greet', ref: '#8' }] };
    expect(renderPrBody(base)).not.toContain('Known minor findings');
    expect(
      renderPrBody({
        ...base,
        minorFindings: [{ title: 'Name the constant', file: 'src/greet.js', line: 3 }],
      }),
    ).toContain('**Known minor findings**\n- Name the constant (`src/greet.js:3`)');
  });
  it('lists criteria judged uncertain in the PR body (0029)', () => {
    const base = { issueRef: '#7', summary: 'Adds greet()', tasks: [] };
    expect(renderPrBody(base)).not.toContain('Judged uncertain');
    expect(
      renderPrBody({ ...base, uncertain: [{ id: 'ISSUE', text: 'Does what the issue asks' }] }),
    ).toContain(
      '**Judged uncertain** (the checker reported these met, but the independent judgment was not sure: a person should check them before merging)\n- ISSUE: Does what the issue asks',
    );
  });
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
  it('names the failed checks in a task escalation', () => {
    const body = renderEscalation({
      externalKey: 'GH #7',
      reason: 'Failure class is unclear (top wrong_plan at 0.36).',
      questions: [],
      stepId: 'T1-1',
      failedChecks: [
        { name: 'test', summary: 'node --test tests/ failed (exit 1)', tail: "Could not find 'tests/'" },
      ],
    });
    expect(body).toContain('**Failed checks**');
    expect(body).toContain(
      "- `test`: node --test tests/ failed (exit 1)\n  ```\n  Could not find 'tests/'\n  ```",
    );
    const long = renderEscalation({
      externalKey: 'GH #7',
      reason: 'r',
      questions: [],
      stepId: 's',
      failedChecks: [
        { name: 'test', summary: 's', tail: Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n') },
      ],
    });
    expect(long).toContain('line 39');
    expect(long).not.toContain('line 27');
    expect(renderEscalation({ externalKey: 'GH #7', reason: 'r', questions: [], stepId: 's' })).not.toContain(
      'Failed checks',
    );
  });
  it('round-trips hidden markers', () => {
    const body = renderPhaseComment({
      taskKey: 'be',
      taskTitle: 'API',
      cycle: 2,
      phase: 'check',
      lines: ['- build ok'],
    });
    expect(body.split('\n')[0]).toBe('<!-- factory:v1 kind=phase task=be cycle=2 phase=check -->');
    expect(parseMarker(body)).toEqual({ kind: 'phase', attrs: { task: 'be', cycle: '2', phase: 'check' } });
    expect(parseMarker('no marker')).toBeNull();
    expect(marker('x', { a: 'two words' })).toBe('<!-- factory:v1 kind=x a=two_words -->');
  });
  it('orders claims earliest first, by comment id within one second (0033)', () => {
    const at = '2026-10-28T10:00:00Z';
    const c = (id: string, createdAt: string, body: string) => ({ id, author: 'bot', body, createdAt });
    const claims = claimsOf([
      c('200', at, 'hello'),
      c('110', at, renderClaim({ id: 'b2', name: 'win-box' })),
      c('99', at, renderClaim({ id: 'a1', name: 'linux-box' })),
      c(
        '5',
        '2026-10-28T10:00:01Z',
        renderPickedUp({ externalKey: 'GH #1', claim: { id: 'c3', name: 'late' } }),
      ),
      c('6', '2026-10-28T10:00:02Z', renderPickedUp({ externalKey: 'GH #1' })),
    ]);
    expect(claims.map((x) => [x.instance, x.name, x.commentId])).toEqual([
      ['a1', 'linux-box', '99'],
      ['b2', 'win-box', '110'],
      ['c3', 'late', '5'],
    ]);
    expect(parseMarker(renderClaim({ id: 'a1', name: 'linux-box' }))).toEqual({
      kind: 'claim',
      attrs: { instance: 'a1', name: 'linux-box' },
    });
  });
  it('marks the ready-for-review comment apart from the final done comment', () => {
    const body = renderDone({ externalKey: 'GH #18', prUrl: 'https://x/pull/22', summary: 'All passed.' });
    expect(parseMarker(body)?.attrs.step).toBe('ready_for_review');
  });
  it('says what follows when triage does not lead to a plan', () => {
    const triage = {
      kind: 'feature',
      readiness: 2,
      size: 'S',
      highRisk: false,
      route: 'auto',
      reason: 'Vague.',
    } as const;
    expect(renderPickedUp({ externalKey: 'GH #37', triage, state: 'needs_info' })).toContain(
      'picked up GH #37. Questions follow here; a plan comes once they are answered.',
    );
    expect(renderPickedUp({ externalKey: 'GH #37', triage, state: 'planning' })).toContain(
      'A plan follows here.',
    );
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

  it('tells its own comments from human ones when the token is a person', async () => {
    const owner = { login: 'ava', type: 'User' };
    const comments = [
      { id: 1, body: `${marker('status', { step: 'picked_up' })}\n**Factory:** picked up`, user: owner },
      { id: 2, body: '/factory pause', user: owner },
      { id: 3, body: 'lgtm', user: { login: 'ci[bot]', type: 'Bot' } },
    ].map((c) => ({ ...c, created_at: '2026-10-23T10:00:00Z' }));
    const { gh } = scripted({ 'issues/7/comments': JSON.stringify(comments) });
    const c = new GithubClient({ ref: { owner: 'o', repo: 'r' }, gh });
    expect((await c.listCommentsSince('7', '')).map((x) => [x.id, x.authorIsBot])).toEqual([
      ['1', true],
      ['2', false],
      ['3', true],
    ]);
  });

  it('reads the head commit, its CI and whether the pull request can merge (0060)', async () => {
    const view = (over: Record<string, unknown>) =>
      JSON.stringify({ state: 'OPEN', mergedBy: null, reviews: [], headRefOid: 'abc', ...over });
    const read = async (over: Record<string, unknown>) => {
      const { gh } = scripted({ 'pr view 5': view(over) });
      return new GithubClient({ ref: { owner: 'o', repo: 'r' }, gh }).getPullRequest('5');
    };
    const run = (name: string, status: string, conclusion: string) => ({
      __typename: 'CheckRun',
      name,
      status,
      conclusion,
      detailsUrl: `https://ci/${name}`,
    });
    const failing = await read({
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'BLOCKED',
      statusCheckRollup: [
        run('lint', 'COMPLETED', 'SUCCESS'),
        run('test', 'COMPLETED', 'FAILURE'),
        { __typename: 'StatusContext', context: 'deploy', state: 'ERROR', targetUrl: null },
      ],
    });
    expect(failing).toMatchObject({
      headSha: 'abc',
      mergeable: 'mergeable',
      checks: {
        state: 'failing',
        failing: [
          { name: 'test', url: 'https://ci/test' },
          { name: 'deploy', url: null },
        ],
      },
    });
    const pending = await read({
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'BEHIND',
      statusCheckRollup: [run('lint', 'COMPLETED', 'SUCCESS'), run('test', 'IN_PROGRESS', '')],
    });
    expect(pending).toMatchObject({ mergeable: 'behind', checks: { state: 'pending', failing: [] } });
    expect(
      await read({ mergeable: 'CONFLICTING', statusCheckRollup: [run('t', 'COMPLETED', 'SUCCESS')] }),
    ).toMatchObject({
      mergeable: 'conflicting',
      checks: { state: 'passing' },
    });
    expect(await read({ mergeable: 'UNKNOWN' })).toMatchObject({
      mergeable: 'unknown',
      checks: { state: 'none' },
    });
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

  it('squash-merges a PR through the REST API (0024)', async () => {
    const { gh, calls } = scripted({ 'pulls/9/merge': '{"merged":true}' });
    const c = new GithubClient({ ref: { owner: 'o', repo: 'r' }, gh });
    expect(await c.apply({ op: 'pr.merge', pr: '9', title: 'GH #5: Greet' })).toEqual({});
    expect(calls[0]).toEqual([
      'api',
      '-X',
      'PUT',
      'repos/o/r/pulls/9/merge',
      '-f',
      'merge_method=squash',
      '-f',
      'commit_title=GH #5: Greet',
    ]);
  });

  it('updates an existing PR and marks it ready without gh pr edit (no read:org needed)', async () => {
    const { gh, calls } = scripted({
      graphql: '{}',
      '-X PATCH repos/o/r/pulls/9': '{}',
      'api repos/o/r/pulls/9': JSON.stringify({ node_id: 'PR_9', draft: true }),
    });
    const c = new GithubClient({ ref: { owner: 'o', repo: 'r' }, gh });
    const op = {
      op: 'pr.upsert' as const,
      head: 'factory/gh-5',
      base: 'main',
      title: 't',
      body: 'b',
      issue: '5',
    };
    expect(await c.apply({ ...op, draft: false, existing: '9' })).toEqual({ externalId: '9' });
    expect(calls.map((a) => a.slice(0, 2).join(' '))).toEqual([
      'api -X',
      'api repos/o/r/pulls/9',
      'api graphql',
    ]);
    expect(calls[2]).toContain('id=PR_9');
    expect(calls.flat()).not.toContain('edit');

    calls.length = 0;
    await c.apply({ ...op, draft: true, existing: '9' });
    expect(calls).toHaveLength(1);
  });

  describe('the sub-issues check (docs/decisions/0126)', () => {
    const verifyWith = async (issues: unknown[]) => {
      const calls: string[][] = [];
      const gh: GhExec = async (args) => {
        calls.push(args);
        const line = args.join(' ');
        if (line === '--version') return 'gh version 2.103.0 (2026-10-21)';
        if (line === 'api user --jq .login') return 'factory-bot';
        if (line.startsWith('repo view')) return 'WRITE';
        if (line === 'api repos/o/r/issues?state=all&per_page=20') return JSON.stringify(issues);
        if (line === 'api repos/o/r/issues/12/sub_issues') return '[]';
        if (line.startsWith('api repos/o/r/issues -f title=factory: sub-issue check (child)'))
          return JSON.stringify({ number: 2, id: 202 });
        if (line.startsWith('api repos/o/r/issues -f title=factory: sub-issue check'))
          return JSON.stringify({ number: 1, id: 101 });
        if (line.includes('sub_issue') || line.startsWith('issue close')) return '';
        throw new Error(`unexpected gh ${line}`);
      };
      const res = await new GithubClient({ ref: { owner: 'o', repo: 'r' }, gh }).verify();
      return { sub: res.find((r) => r.check === 'Sub-issues API')!, calls: calls.map((c) => c.join(' ')) };
    };

    it('lists an existing issue’s sub-issues and creates nothing', async () => {
      const { sub, calls } = await verifyWith([{ number: 15, pull_request: {} }, { number: 12 }]);
      expect(sub).toMatchObject({ ok: true, detail: 'listing works (#12)' });
      expect(calls.filter((c) => c.includes('title=') || c.startsWith('issue close'))).toEqual([]);
    });

    it('creates, links and closes scratch issues only in a repository with no issue', async () => {
      const { sub, calls } = await verifyWith([{ number: 15, pull_request: {} }]);
      expect(sub).toMatchObject({ ok: true, detail: 'create, link and unlink work' });
      expect(calls.filter((c) => c.startsWith('issue close'))).toHaveLength(2);
    });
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
