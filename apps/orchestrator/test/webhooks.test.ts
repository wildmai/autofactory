import { eq, inboundEvents } from '@factory/db';
import { FakeTracker, hmacHex } from '@factory/trackers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestApp, createTestApp, skeleton } from '../src/testing';

let app: TestApp;
beforeAll(async () => {
  app = await createTestApp({ ...skeleton, tracker: new FakeTracker('linear', 'factory-bot', 'whsec') });
  await app.start('api');
  const project = (
    await app.request('POST', '/api/projects', {
      config: {
        project: { slug: 'lin', name: 'Lin' },
        bindings: { linear: { team_key: 'STO' }, repo_url: '/tmp/x' },
      },
    })
  ).json as { id: string };
  const b = await app.request('POST', `/api/projects/${project.id}/bindings/linear`, { token: 'lin_api_x' });
  expect(b.status).toBe(202);
  expect(b.json).toMatchObject({ provider: 'linear', externalRef: { teamKey: 'STO' } });
});
afterAll(async () => {
  await app.stop();
});

const post = (body: object, sig?: string, delivery = 'd-1') => {
  const raw = Buffer.from(JSON.stringify(body));
  return app.server!.inject({
    method: 'POST',
    url: '/webhooks/linear',
    headers: {
      'content-type': 'application/json',
      'linear-signature': sig ?? hmacHex('whsec', raw),
      'linear-delivery': delivery,
      'linear-event': 'Issue',
    },
    payload: raw,
  });
};

describe('POST /webhooks/linear', () => {
  it('stores a signed, fresh event once, keyed by delivery id', async () => {
    const body = { type: 'Issue', action: 'create', webhookTimestamp: Date.now(), data: { id: 'i1' } };
    const first = await post(body);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ ok: true, duplicate: false });
    expect((await post(body)).json()).toEqual({ ok: true, duplicate: true });
    const [row] = await app.ctx.db.select().from(inboundEvents).where(eq(inboundEvents.deliveryId, 'd-1'));
    expect(row!.payload).toMatchObject({ source: 'linear-webhook', body: { data: { id: 'i1' } } });
  });

  it('rejects a bad signature and a payload older than 60 s', async () => {
    const fresh = { type: 'Issue', action: 'update', webhookTimestamp: Date.now(), data: { id: 'i1' } };
    expect((await post(fresh, 'bad', 'd-2')).statusCode).toBe(401);
    const stale = { ...fresh, webhookTimestamp: Date.now() - 120_000 };
    expect((await post(stale, undefined, 'd-3')).statusCode).toBe(401);
  });
});

describe('fromLinearWebhook', () => {
  it('finds the issue for issue and comment events', async () => {
    const { fromLinearWebhook } = await import('../src/jobs/intake');
    expect(fromLinearWebhook({ type: 'Issue', data: { id: 'i1' } })).toEqual({
      issueId: 'i1',
      commentId: null,
    });
    expect(fromLinearWebhook({ type: 'Comment', data: { id: 'c1', issueId: 'i1' } })).toEqual({
      issueId: 'i1',
      commentId: 'c1',
    });
    expect(fromLinearWebhook({ type: 'Project', data: { id: 'p' } })).toBeNull();
  });
});
