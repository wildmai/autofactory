import { type Database, appendEvent, newId, outbox, projects, trackerLinks, workItems } from '@factory/db';
import { resetTestDb, truncateAll } from '@factory/db/testing';
import { parseFactoryConfig } from '@factory/registry';
import { FakeTracker } from '@factory/trackers';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/commands', () => ({
  FACTORY: 'factory',
  applyCommand: vi.fn(async () => ({ id: 'c', accepted: true, reason: null, duplicate: false })),
}));
import {
  approvalRecord,
  earnedAutonomy,
  itemForPr,
  pollPullRequests,
  prNumberOf,
  replanOnChangeRequests,
  reviewNote,
} from '../src/autonomy';
import { applyCommand } from '../src/commands';
import type { AppContext } from '../src/context';
import { fromGithubWebhook } from '../src/jobs/intake';

let database: Database;
let projectId: string;

const config = (autonomy: Record<string, unknown>, policies: Record<string, unknown> = {}) =>
  parseFactoryConfig({
    project: { slug: 'site', name: 'Site', timezone: 'UTC', default_branch: 'main' },
    bindings: { github: { owner: 'acme', repo: 'site' } },
    policies: { checker: true, autonomy, ...policies },
  });

async function item(over: Partial<typeof workItems.$inferInsert> = {}) {
  const id = newId();
  await database.db.insert(workItems).values({
    id,
    projectId,
    provider: 'github',
    externalId: id.slice(-6),
    externalKey: `GH #${id.slice(-6)}`,
    url: 'https://github.test/acme/site/issues/1',
    title: 't',
    body: 'b',
    author: 'alice',
    kind: 'docs',
    size: 'XS',
    state: 'awaiting_approval',
    budgetUsd: '15',
    ...over,
  });
  return id;
}

/** One item of `kind` that left awaiting approval by `event` to `to`. */
async function left(event: string, to: string, data: Record<string, unknown> = {}, kind = 'docs') {
  const id = await item({ kind: kind as 'docs', state: to as 'done' });
  await appendEvent(database.db, {
    projectId,
    workItemId: id,
    type: 'work_item.state',
    data: { from: 'awaiting_approval', to, event, ...data },
  });
}

beforeAll(async () => {
  database = await resetTestDb();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await truncateAll(database);
  projectId = newId();
  await database.db
    .insert(projects)
    .values({ id: projectId, slug: 'site', name: 'Site', config: config({}) });
});

describe('earned autonomy (docs/decisions/0050)', () => {
  it('reads how recent items of a kind left awaiting approval, leaving out the factory’s own merges', async () => {
    await left('command.approve', 'done');
    await left('pr.merged', 'done', { by: 'person' });
    await left('pr.merged', 'done', { by: 'factory' });
    await left('command.replan', 'replanning');
    await left('pr.closed', 'rejected');
    await left('command.approve', 'done', {}, 'feature');
    const me = await item();
    expect(await approvalRecord(database.db, projectId, 'docs', me, 10)).toEqual([
      'closed',
      'changed',
      'approved',
      'approved',
    ]);
  });

  it('merges a small, listed kind once the last N were approved unchanged', async () => {
    const c = config({ kinds: ['docs'], max_size: 'S', earn_after: 2 });
    const me = await item();
    const row = async () => (await database.db.select().from(workItems)).find((w) => w.id === me)!;
    expect((await earnedAutonomy(database.db, await row(), c)).reason).toMatch(/0 of the last 2/);
    await left('command.approve', 'done');
    expect((await earnedAutonomy(database.db, await row(), c)).merge).toBe(false);
    await left('pr.merged', 'done', { by: 'person' });
    const v = await earnedAutonomy(database.db, await row(), c);
    expect(v).toMatchObject({ merge: true });
    expect(v.reason).toMatch(/last 2 docs pull requests were approved unchanged/);
    // A replan after review spends the record again.
    await left('command.replan', 'replanning');
    expect((await earnedAutonomy(database.db, await row(), c)).merge).toBe(false);
  });

  it('never merges an unlisted kind, a larger or risky item, or without the checker', async () => {
    await left('command.approve', 'done');
    const ok = config({ kinds: ['docs'], max_size: 'S', earn_after: 1 });
    const get = async (over: Partial<typeof workItems.$inferInsert>) => {
      const id = await item(over);
      return (await database.db.select().from(workItems)).find((w) => w.id === id)!;
    };
    expect((await earnedAutonomy(database.db, await get({}), ok)).merge).toBe(true);
    expect((await earnedAutonomy(database.db, await get({ kind: 'feature' }), ok)).reason).toMatch(
      /not in policies.autonomy.kinds/,
    );
    expect((await earnedAutonomy(database.db, await get({ size: 'M' }), ok)).reason).toMatch(/above S/);
    expect((await earnedAutonomy(database.db, await get({ riskFlags: ['auth'] }), ok)).reason).toMatch(
      /risk/,
    );
    const off = config({ kinds: ['docs'], max_size: 'S', earn_after: 1 }, { checker: false });
    expect((await earnedAutonomy(database.db, await get({}), off)).reason).toMatch(/checker is off/);
  });
});

describe('the factory sees what happens to its pull request (docs/decisions/0050)', () => {
  it('moves an item awaiting approval on when a person merges or closes its PR', async () => {
    const tracker = new FakeTracker();
    const merged = await item();
    const closed = await item();
    const open = await item();
    const pr = (n: string, over: Record<string, unknown>) =>
      tracker.prs.set(n, {
        number: n,
        head: 'h',
        base: 'main',
        title: 't',
        body: '',
        draft: false,
        url: '',
        ...over,
      });
    pr('11', { merged: true, mergedBy: 'alice' });
    pr('12', { closed: true });
    pr('13', {});
    for (const [id, n] of [
      [merged, '11'],
      [closed, '12'],
      [open, '13'],
    ] as const)
      await database.db.insert(trackerLinks).values({
        id: newId(),
        projectId,
        provider: 'github',
        entityType: 'pr',
        entityId: id,
        externalId: n,
        externalNumber: n,
      });
    const calls: Array<[string, string, unknown]> = [];
    const ctx = {
      db: database.db,
      notify() {},
      engine: {
        workItem: async (id: string, event: { type: string }, opts: { data?: unknown }) => {
          calls.push([id, event.type, opts.data]);
          return {};
        },
      },
    } as unknown as AppContext;
    // The factory's own merge of a fourth item is left to the outbox.
    const own = await item();
    pr('14', { merged: true });
    await database.db.insert(trackerLinks).values({
      id: newId(),
      projectId,
      provider: 'github',
      entityType: 'pr',
      entityId: own,
      externalId: '14',
      externalNumber: '14',
    });
    await database.db.insert(outbox).values({
      id: newId(),
      projectId,
      provider: 'github',
      op: 'pr.merge',
      payload: { op: { op: 'pr.merge' } },
      idempotencyKey: `${own}:pr:merge:abc`,
    });
    const items = await database.db.select().from(workItems);
    expect(await pollPullRequests(ctx, tracker, items)).toBe(2);
    expect(calls).toEqual([
      [merged, 'pr.merged', { by: 'person', actor: 'alice' }],
      [closed, 'pr.closed', { by: 'person' }],
    ]);
  });
});

describe('a review that requests changes replans (docs/decisions/0051)', () => {
  const review = {
    id: 'PRR_1',
    author: 'alice',
    state: 'CHANGES_REQUESTED',
    body: 'Use the Chinese label.',
    submittedAt: '',
    comments: [{ path: 'site/index.html', line: 131, body: 'Say  "邮箱"\nhere' }],
  };

  it('writes the review and its line comments into the replan note', () => {
    expect(reviewNote(review)).toBe(
      'Review by @alice requested changes on the pull request.\nUse the Chinese label.\n- site/index.html:131: Say "邮箱" here',
    );
  });

  it('replans once per review, as the reviewer, with their write access', async () => {
    const tracker = new FakeTracker();
    tracker.writers.add('alice');
    const item = { id: 'w1' } as Parameters<typeof replanOnChangeRequests>[2];
    const ctx = {} as AppContext;
    const pr = {
      state: 'open' as const,
      mergedBy: null,
      reviews: [{ ...review, state: 'COMMENTED', id: 'PRR_0' }, review],
    };
    expect(await replanOnChangeRequests(ctx, tracker, item, pr)).toBe(true);
    expect(vi.mocked(applyCommand)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(applyCommand).mock.calls[0]![1]).toMatchObject({
      item,
      actor: 'alice',
      sourceId: 'review:PRR_1',
      parsed: { ok: true, command: 'replan', args: [reviewNote(review)] },
      hasWriteAccess: true,
      reply: true,
    });
  });
});

describe('pull request events reach the work item (docs/decisions/0052)', () => {
  const repo = { full_name: 'acme/site' };
  const comment = {
    id: 7,
    body: '/factory replan use 邮箱',
    user: { login: 'alice' },
    created_at: '2026-11-04T00:00:00Z',
  };

  it('reads merges, closes and reviews as their pull request', () => {
    expect(
      fromGithubWebhook('pull_request', { repository: repo, action: 'closed', pull_request: { number: 12 } }),
    ).toEqual({ repo: 'acme/site', pr: '12' });
    expect(
      fromGithubWebhook('pull_request_review', { repository: repo, pull_request: { number: 12 } }),
    ).toEqual({
      repo: 'acme/site',
      pr: '12',
    });
  });

  it('reads a comment in a PR conversation as a comment on that PR, and an issue comment as before', () => {
    const onPr = fromGithubWebhook('issue_comment', {
      repository: repo,
      issue: {
        number: 12,
        pull_request: {},
        title: 't',
        body: '',
        labels: [],
        state: 'open',
        user: { login: 'a' },
      },
      comment,
    });
    expect(onPr).toMatchObject({
      repo: 'acme/site',
      pr: '12',
      comment: { id: '7', issue: '12', author: 'alice' },
    });
    expect(onPr.issue).toBeUndefined();
    const onIssue = fromGithubWebhook('issue_comment', {
      repository: repo,
      issue: { number: 3, title: 't', body: '', labels: [], state: 'open', user: { login: 'a' } },
      comment,
    });
    expect(onIssue.pr).toBeUndefined();
    expect(onIssue.issue?.externalId).toBe('3');
  });

  it('finds the work item of a PR number and the PR of a work item', async () => {
    const id = await item();
    await database.db.insert(trackerLinks).values({
      id: newId(),
      projectId,
      provider: 'github',
      entityType: 'pr',
      entityId: id,
      externalId: '12',
      externalNumber: '12',
    });
    expect(await itemForPr(database.db, projectId, '12')).toBe(id);
    expect(await itemForPr(database.db, projectId, '13')).toBeNull();
    expect(await prNumberOf(database.db, id)).toBe('12');
  });
});
