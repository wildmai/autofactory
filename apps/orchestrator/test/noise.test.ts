// Docs/decisions/0084: how loud the factory is, read from what it records, and proactive features that go quiet when
// people do not want what they open.
import { events, type Database, channelMessages, eq, newId, outbox, projects, workItems } from '@factory/db';
import { resetTestDb, truncateAll } from '@factory/db/testing';
import { parseFactoryConfig } from '@factory/registry';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mayPropose, noiseReport, proactiveRecord, proposalMarkerOf, resumeProactive } from '../src/noise';

let database: Database;
let projectId: string;
const config = parseFactoryConfig({
  project: { slug: 'site', name: 'Site', timezone: 'UTC', default_branch: 'main' },
  bindings: { github: { owner: 'acme', repo: 'site' } },
  policies: { propose_follow_ups: true, watch_default_branch: true },
});
const now = new Date('2026-11-17T12:00:00Z');
const ago = (h: number) => new Date(now.getTime() - h * 3_600_000);
let n = 0;

async function item(o: { state?: string; body?: string; title?: string; createdAt?: Date } = {}) {
  const id = newId();
  n++;
  await database.db.insert(workItems).values({
    id,
    projectId,
    provider: 'github',
    externalId: String(n),
    externalKey: `GH #${n}`,
    url: `https://github.test/acme/site/issues/${n}`,
    title: o.title ?? `Item ${n}`,
    body: o.body ?? 'b',
    author: 'alice',
    state: (o.state ?? 'in_progress') as 'in_progress',
    ...(o.createdAt ? { createdAt: o.createdAt } : {}),
  });
  return id;
}

const sent = (key: string, op: 'comment.upsert' | 'issue.create', at: Date, title = 't') =>
  database.db.insert(outbox).values({
    id: newId(),
    projectId,
    provider: 'github',
    op,
    payload: { op: { op, title, body: 'b' } },
    idempotencyKey: key,
    status: 'sent',
    createdAt: at,
  });

const event = (type: string, workItemId: string | null, at: Date, data: Record<string, unknown> = {}) =>
  database.db.insert(events).values({ projectId, workItemId, type, data, createdAt: at });

beforeAll(async () => {
  database = await resetTestDb();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await truncateAll(database);
  projectId = newId();
  await database.db.insert(projects).values({ id: projectId, slug: 'site', name: 'Site', config });
});

describe('the noise report', () => {
  it('counts what the factory said, per item, and how often people answered what it asked', async () => {
    const a = await item();
    const b = await item();
    await sent(`${a}:comment:phase:do`, 'comment.upsert', ago(30));
    await sent(`${a}:comment:reply:m1`, 'comment.upsert', ago(20));
    // A person's chat message mirrored to the issue is theirs.
    await sent(`${a}:relay:m2`, 'comment.upsert', ago(20));
    await sent(`internal:${projectId}:retro`, 'issue.create', ago(10));
    // Older than the window.
    await sent(`${b}:comment:phase:do`, 'comment.upsert', ago(24 * 9));
    await database.db.insert(channelMessages).values({
      id: newId(),
      projectId,
      workItemId: b,
      channel: 'feishu',
      direction: 'out',
      chatId: 'c',
      text: 'hi',
      status: 'sent',
      createdAt: ago(5),
    });

    // a: asked, answered an hour later. b: asked and reminded; the command came 30 hours after the reminder.
    await event('attention.changed', a, ago(50), { open: true });
    await event('message.received', a, ago(49));
    await event('attention.changed', b, ago(60), { open: true });
    await event('reminder.sent', b, ago(40));
    await event('command.received', b, ago(10), { actor: 'alice' });

    const r = await noiseReport(database.db, { id: projectId, config }, 7, now);
    expect(r.messages).toEqual({ total: 4, perItem: 2, comments: 2, issues: 1, chat: 1 });
    expect(r.items).toBe(2);
    expect(r.asks).toEqual({ total: 2, answered: 1, pct: 50 });
    expect(r.reminders).toEqual({ sent: 1, answered: 0 });
  });
});

describe('proactive features keep their place only while wanted', () => {
  async function proposal(from: string, days: number, title: string) {
    await sent(`${from}:proposal`, 'issue.create', ago(days * 24), title);
  }

  it('a proposal is wanted once worked on, unwanted after two weeks without, open before', async () => {
    const [a, b, c] = [await item(), await item(), await item()];
    await proposal(a, 20, 'Follow-ups from GH #1: one');
    await proposal(b, 18, 'Follow-ups from GH #2: two');
    await proposal(c, 3, 'Follow-ups from GH #3: three');
    // b's proposal became a work item: found by its marker even with a new title.
    await item({ body: `<!-- factory:v1 ${proposalMarkerOf(b)} -->\n- [ ] x`, title: 'Renamed' });
    const r = await proactiveRecord(database.db, projectId, 'follow_ups', now);
    expect(r.outcomes.map((o) => o.outcome)).toEqual(['open', 'wanted', 'unwanted']);
    expect(r.quiet).toBe(false);
  });

  it('goes quiet after three unwanted in a row, says so once, and Resume starts over', async () => {
    for (const d of [30, 25, 20]) await proposal(await item(), d, `Follow-ups ${d}`);
    // An open one does not count either way.
    await proposal(await item(), 2, 'Follow-ups new');
    expect((await proactiveRecord(database.db, projectId, 'follow_ups', now)).quiet).toBe(true);
    expect(await mayPropose(database.db, projectId, 'follow_ups')).toBe(false);
    expect(await mayPropose(database.db, projectId, 'follow_ups')).toBe(false);
    const quieted = await database.db.select().from(events).where(eq(events.type, 'proactive.quieted'));
    expect(quieted).toHaveLength(1);
    expect(quieted[0]!.data).toMatchObject({ feature: 'follow_ups' });

    await resumeProactive(database.db, projectId, 'follow_ups', 'alice');
    expect(await mayPropose(database.db, projectId, 'follow_ups')).toBe(true);
    const report = await noiseReport(database.db, { id: projectId, config }, 7, now);
    expect(report.proactive.find((p) => p.feature === 'follow_ups')).toMatchObject({
      on: true,
      quiet: false,
    });
  });

  it('a wanted one among the newest three keeps a feature going', async () => {
    const froms = [await item(), await item(), await item()];
    for (const [i, d] of [30, 25, 20].entries()) await proposal(froms[i]!, d, `Follow-ups ${d}`);
    await item({ title: 'Follow-ups 25' });
    expect(await mayPropose(database.db, projectId, 'follow_ups')).toBe(true);
  });

  it('default-branch bugs: rejected or cancelled is unwanted, fixed is wanted, failed says nothing', async () => {
    const body =
      '<!-- factory:v1 kind=scheduled schedule=factory:main-health playbook=bug -->\nmain fails test';
    for (const [state, h] of [
      ['rejected', 90],
      ['failed', 80],
      ['cancelled', 70],
      ['rejected', 60],
    ] as const)
      await item({ state, body, createdAt: ago(h) });
    const r = await proactiveRecord(database.db, projectId, 'main_health', now);
    expect(r.outcomes.map((o) => o.outcome)).toEqual(['unwanted', 'unwanted', 'open', 'unwanted']);
    expect(r.quiet).toBe(true);
    await item({ state: 'done', body, createdAt: ago(1) });
    expect((await proactiveRecord(database.db, projectId, 'main_health', now)).quiet).toBe(false);
  });
});
