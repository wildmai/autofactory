import { events, eq, newId, outbox } from '@factory/db';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { reviveOutbox } from '../src/outbox';
import { type TestApp, createTestApp, skeleton } from '../src/testing';

let app: TestApp;
let projectId: string;
beforeAll(async () => {
  app = await createTestApp(skeleton);
  await app.start('api');
  projectId = (
    (
      await app.request('POST', '/api/projects', {
        config: { project: { slug: 'attention', name: 'Attention' } },
      })
    ).json as { id: string }
  ).id;
});
afterAll(async () => {
  await app.stop();
});

async function write(status: typeof outbox.$inferSelect.status = 'dead') {
  const id = newId();
  await app.ctx.db.insert(outbox).values({
    id,
    projectId,
    provider: 'github',
    op: 'milestone.upsert',
    payload: { op: { op: 'milestone.upsert', title: 'Milestone' } },
    idempotencyKey: `attention:${id}`,
    status,
    attempts: 8,
    lastError: 'HTTP 422',
  });
  return id;
}

it('skips a dead write, clears attention and excludes it from automatic revival', async () => {
  const id = await write();
  expect((await app.request('GET', '/api/attention')).json).toContainEqual(
    expect.objectContaining({ outboxId: id }),
  );
  expect(await app.request('POST', `/api/outbox/${id}/skip`)).toMatchObject({
    status: 200,
    json: { skipped: true },
  });
  expect((await app.ctx.db.select().from(outbox).where(eq(outbox.id, id)))[0]?.status).toBe('skipped');
  expect((await app.request('GET', '/api/attention')).json).not.toContainEqual(
    expect.objectContaining({ outboxId: id }),
  );
  expect(await reviveOutbox(app.ctx.db, { projectId })).toBe(0);
  expect((await app.request('POST', `/api/outbox/${id}/retry`)).status).toBe(409);
  expect((await app.ctx.db.select().from(events)).filter((e) => e.type === 'outbox.skipped')).toHaveLength(1);
});

it('deletes a dead write and retains its decision in the event ledger', async () => {
  const id = await write();
  expect(await app.request('DELETE', `/api/outbox/${id}`)).toMatchObject({
    status: 200,
    json: { deleted: true },
  });
  expect(await app.ctx.db.select().from(outbox).where(eq(outbox.id, id))).toEqual([]);
  expect((await app.request('GET', '/api/attention')).json).not.toContainEqual(
    expect.objectContaining({ outboxId: id }),
  );
  expect((await app.request('DELETE', `/api/outbox/${id}`)).status).toBe(404);
  expect((await app.ctx.db.select().from(events)).filter((e) => e.type === 'outbox.deleted')).toHaveLength(1);
});

it.each(['pending', 'failed', 'sent', 'skipped'] as const)(
  'protects %s writes from dismissal',
  async (status) => {
    const id = await write(status);
    expect((await app.request('POST', `/api/outbox/${id}/skip`)).status).toBe(409);
    expect((await app.request('DELETE', `/api/outbox/${id}`)).status).toBe(409);
    expect((await app.ctx.db.select().from(outbox).where(eq(outbox.id, id)))[0]?.status).toBe(status);
  },
);

it('serializes concurrent skip and delete decisions for the same write', async () => {
  const id = await write();
  const results = await Promise.all([
    app.request('POST', `/api/outbox/${id}/skip`),
    app.request('DELETE', `/api/outbox/${id}`),
  ]);
  expect(results.filter((result) => result.status === 200)).toHaveLength(1);
  expect([404, 409]).toContain(results.find((result) => result.status !== 200)?.status);
});
