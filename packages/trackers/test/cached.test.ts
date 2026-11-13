import { describe, expect, it } from 'vitest';
import { CachedTracker, forgetIssue } from '../src/cached';
import { FakeTracker } from '../src/fake';

/** Counts the inner tracker's getIssue calls. */
function counted() {
  const fake = new FakeTracker();
  let reads = 0;
  const get = fake.getIssue.bind(fake);
  fake.getIssue = async (ref) => {
    reads += 1;
    return get(ref);
  };
  return { fake, reads: () => reads };
}

describe('CachedTracker (docs/decisions/0075)', () => {
  it('reads an issue once until it changes', async () => {
    const { fake, reads } = counted();
    const t = new CachedTracker(fake);
    const n = fake.openIssue({ title: 'A', labels: ['factory'] }).externalId;
    await t.getIssue(n);
    await Promise.all([t.getIssue(n), t.getIssue(n)]);
    expect(reads()).toBe(1);
    fake.comment(n, 'more detail');
    // A listing that shows a newer updatedAt drops the cached read.
    await t.listIssuesUpdatedSince('');
    expect((await t.getIssue(n)).comments.map((c) => c.body)).toEqual(['more detail']);
    expect(reads()).toBe(2);
  });

  it('forgets on an intake event and on a write of its own', async () => {
    const { fake, reads } = counted();
    const t = new CachedTracker(fake);
    const n = fake.openIssue({ title: 'A' }).externalId;
    await t.getIssue(n);
    forgetIssue(t, n);
    await t.getIssue(n);
    await t.apply({ op: 'comment.upsert', issue: n, body: 'picked up' });
    await t.getIssue(n);
    expect(reads()).toBe(3);
  });

  it('reads again after the maximum age', async () => {
    const { fake, reads } = counted();
    let now = 0;
    const t = new CachedTracker(fake, () => now, 1000);
    const n = fake.openIssue({ title: 'A' }).externalId;
    await t.getIssue(n);
    now = 999;
    await t.getIssue(n);
    now = 1000;
    await t.getIssue(n);
    expect(reads()).toBe(2);
  });

  it('returns copies, so a caller cannot change the cached issue', async () => {
    const { fake } = counted();
    const t = new CachedTracker(fake);
    const n = fake.openIssue({ title: 'A' }).externalId;
    (await t.getIssue(n)).title = 'changed';
    expect((await t.getIssue(n)).title).toBe('A');
  });
});
