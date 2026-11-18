// Docs/decisions/0060: watchers. People who do not answer get reminded, then a needs_info item goes ahead; follow-ups
// workers report become one proposed issue per item.
import {
  events,
  type Database,
  appendEvent,
  eq,
  findings,
  newId,
  outbox,
  plans,
  projects,
  runs,
  tasks,
  workItems,
} from '@factory/db';
import { resetTestDb, truncateAll } from '@factory/db/testing';
import { Engine } from '@factory/engine';
import { parseFactoryConfig } from '@factory/registry';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../src/context';
import { messageOf } from '../src/conversation';
import { resumeProactive } from '../src/noise';
import { proposeFollowUps, remindWaiting } from '../src/watchers';

let database: Database;
let projectId: string;
let ctx: AppContext;
const HOUR = 3_600_000;

const config = (policies: Record<string, unknown> = {}) =>
  parseFactoryConfig({
    project: { slug: 'site', name: 'Site', timezone: 'UTC', default_branch: 'main' },
    bindings: { github: { owner: 'acme', repo: 'site' } },
    policies,
  });

async function item(state: string, enteredHoursAgo: number) {
  const id = newId();
  await database.db.insert(workItems).values({
    id,
    projectId,
    provider: 'github',
    externalId: id.slice(-4),
    externalKey: `GH #${id.slice(-4)}`,
    url: 'https://github.test/acme/site/issues/1',
    title: 'Add a contact link',
    body: 'b',
    author: 'alice',
    kind: 'feature',
    state: state as 'needs_info',
    budgetUsd: '15',
  });
  await appendEvent(database.db, {
    projectId,
    workItemId: id,
    type: 'work_item.state',
    data: { from: 'triaging', to: state, event: 'triage.routed' },
  });
  await database.db
    .update(events)
    .set({ createdAt: new Date(Date.now() - enteredHoursAgo * HOUR) })
    .where(eq(events.workItemId, id));
  return id;
}

const comments = async (id: string) =>
  (await database.db.select().from(outbox))
    .filter((o) => o.idempotencyKey.startsWith(`${id}:`))
    .map((o) => ({ key: o.idempotencyKey, body: (o.payload as { op: { body?: string } }).op.body ?? '' }));
const later = (h: number) => new Date(Date.now() + h * HOUR);

beforeAll(async () => {
  database = await resetTestDb();
  ctx = {
    db: database.db,
    database,
    logger: pino({ level: 'silent' }),
    engine: new Engine(database.pool, { workItem: async () => {}, task: async () => {} }),
    notify: () => {},
  } as unknown as AppContext;
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await truncateAll(database);
  projectId = newId();
  await database.db.insert(projects).values({ id: projectId, slug: 'site', name: 'Site', config: config() });
});

describe('reminders (0060)', () => {
  it('reminds twice, then a needs_info item goes ahead without an answer', async () => {
    const id = await item('needs_info', 25);
    expect(await remindWaiting(ctx)).toEqual({ reminded: 1, proceeded: 0 });
    // Nothing more until another day passes.
    expect(await remindWaiting(ctx)).toEqual({ reminded: 0, proceeded: 0 });
    expect(await remindWaiting(ctx, later(25))).toEqual({ reminded: 1, proceeded: 0 });
    let said = await comments(id);
    expect(said).toHaveLength(2);
    expect(said[0]!.body).toContain('still waiting for answers');
    expect(said[0]!.body).not.toContain('goes ahead');
    expect(said[1]!.body).toContain('Without an answer in 24 hours, it goes ahead');
    expect(said.every((c) => messageOf(c.key)?.kind === 'attention')).toBe(true);

    expect(await remindWaiting(ctx, later(50))).toEqual({ reminded: 0, proceeded: 1 });
    const [w] = await database.db.select().from(workItems).where(eq(workItems.id, id));
    expect(w!.state).toBe('triaging');
    said = await comments(id);
    expect(said.at(-1)!.body).toContain('so it goes ahead');
    const moved = (await database.db.select().from(events).where(eq(events.workItemId, id))).filter(
      (e) => e.type === 'work_item.state',
    );
    expect(moved.at(-1)!.data).toMatchObject({ from: 'needs_info', to: 'triaging', event: 'wait.expired' });
  });

  it('starts the clock again when someone writes, and leaves approval to people', async () => {
    const asked = await item('needs_info', 30);
    await appendEvent(database.db, {
      projectId,
      workItemId: asked,
      type: 'message.received',
      data: { channel: 'feishu', author: 'Alice' },
    });
    const review = await item('awaiting_approval', 30);
    expect(await remindWaiting(ctx)).toEqual({ reminded: 1, proceeded: 0 });
    expect(await comments(asked)).toEqual([]);
    expect((await comments(review))[0]!.body).toContain('ready for review for 30 hours');
    await remindWaiting(ctx, later(25));
    await remindWaiting(ctx, later(50));
    await remindWaiting(ctx, later(75));
    expect(await comments(review)).toHaveLength(2);
    const [w] = await database.db.select().from(workItems).where(eq(workItems.id, review));
    expect(w!.state).toBe('awaiting_approval');
  });

  it('is off with after_hours 0, and keeps waiting without proceed_without_answer', async () => {
    await database.db
      .update(projects)
      .set({ config: config({ reminders: { after_hours: 0 } }) })
      .where(eq(projects.id, projectId));
    await item('needs_info', 100);
    expect(await remindWaiting(ctx)).toEqual({ reminded: 0, proceeded: 0 });
    await database.db
      .update(projects)
      .set({ config: config({ reminders: { max: 1, proceed_without_answer: false } }) })
      .where(eq(projects.id, projectId));
    expect(await remindWaiting(ctx)).toEqual({ reminded: 1, proceeded: 0 });
    expect(await remindWaiting(ctx, later(100))).toEqual({ reminded: 0, proceeded: 0 });
  });
});

describe('follow-up proposals (0060)', () => {
  async function finished() {
    const id = await item('awaiting_approval', 1);
    const planId = newId();
    await database.db
      .insert(plans)
      .values({ id: planId, workItemId: id, version: 1, active: true, body: {} });
    for (const [key, state, follow] of [
      ['be', 'accepted', ['Add rate limiting to the contact form', 'Translate the link text']],
      ['fe', 'accepted', ['add rate limiting to the contact form']],
      ['qa', 'failed', ['Never proposed: the task was not accepted']],
    ] as const) {
      const taskId = newId();
      await database.db.insert(tasks).values({
        id: taskId,
        workItemId: id,
        planId,
        key,
        title: key,
        roleId: 'backend',
        roleVersion: 1,
        harness: 'claude_code',
        acceptance: [],
        state,
      } as typeof tasks.$inferInsert);
      await database.db.insert(runs).values({
        id: newId(),
        workItemId: id,
        taskId,
        kind: 'worker',
        roleId: 'backend',
        roleVersion: 1,
        harness: 'claude_code',
        harnessVersion: '1',
        argv: [],
        status: 'succeeded',
        output: { follow_ups: follow },
        outputValid: true,
      } as typeof runs.$inferInsert);
    }
    await database.db.insert(findings).values({
      id: newId(),
      workItemId: id,
      cycle: 1,
      severity: 'minor',
      file: 'src/contact.ts',
      line: 4,
      title: 'Magic number for the timeout',
      detail: 'd',
      status: 'open',
    });
    return id;
  }

  it('proposes nothing unless the project asks for it', async () => {
    await finished();
    expect(await proposeFollowUps(ctx)).toBe(0);
    expect(await database.db.select().from(outbox)).toEqual([]);
  });

  it('opens one issue per item with the reported follow-ups and open minor findings, without the trigger label', async () => {
    await database.db
      .update(projects)
      .set({ config: config({ propose_follow_ups: true }) })
      .where(eq(projects.id, projectId));
    const id = await finished();
    expect(await proposeFollowUps(ctx)).toBe(1);
    expect(await proposeFollowUps(ctx)).toBe(0);
    const [row] = await database.db.select().from(outbox);
    expect(row!.idempotencyKey).toBe(`${id}:proposal`);
    const op = (row!.payload as { op: { title: string; body: string; labels: string[] } }).op;
    expect(op.labels).toEqual(['factory:proposed']);
    expect(op.title).toMatch(/^Follow-ups from GH #/);
    expect(op.body.match(/- \[ \] /g)).toHaveLength(3);
    expect(op.body).toContain('- [ ] Add rate limiting to the contact form');
    expect(op.body).toContain('- [ ] Magic number for the timeout (src/contact.ts:4)');
    expect(op.body).not.toContain('Never proposed');
    expect(op.body).toContain('adds the `factory` label');
    // Docs/decisions/0084: the proposal says which item it came from, so a work item made from it is found.
    expect(op.body.startsWith(`<!-- factory:v1 kind=proposal from=${id} -->`)).toBe(true);
  });

  it('opens nothing while the last three proposals went unwanted (0084)', async () => {
    await database.db
      .update(projects)
      .set({ config: config({ propose_follow_ups: true }) })
      .where(eq(projects.id, projectId));
    for (const days of [30, 25, 20])
      await database.db.insert(outbox).values({
        id: newId(),
        projectId,
        provider: 'github',
        op: 'issue.create',
        payload: { op: { op: 'issue.create', title: `Follow-ups ${days}`, body: 'b' } },
        idempotencyKey: `${newId()}:proposal`,
        status: 'sent',
        createdAt: new Date(Date.now() - days * 24 * HOUR),
      });
    const id = await finished();
    expect(await proposeFollowUps(ctx)).toBe(0);
    expect((await database.db.select().from(outbox)).filter((o) => o.status === 'pending')).toEqual([]);
    const types = (await database.db.select().from(events)).map((e) => [e.type, e.data]);
    expect(types.filter(([t]) => t === 'proactive.quieted')).toHaveLength(1);
    // Docs/decisions/0086: while quiet the item stays unchecked, so a Resume while it waits proposes its follow-ups.
    expect(types.filter(([t]) => t === 'follow_ups.checked')).toEqual([]);
    expect(await proposeFollowUps(ctx)).toBe(0);
    await resumeProactive(database.db, projectId, 'follow_ups', 'alice');
    expect(await proposeFollowUps(ctx)).toBe(1);
    const checked = await database.db.select().from(events).where(eq(events.type, 'follow_ups.checked'));
    expect(checked.map((e) => e.workItemId)).toEqual([id]);
  });
});
