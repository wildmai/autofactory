// Docs/decisions/0033: which factory works an issue when several watch one repository. Each factory's database is
// its run history; an issue belongs to the factory with the earliest claim comment on it.
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { appendEvent } from '@factory/db';
import {
  CachedTracker,
  type Claim,
  type ExternalRef,
  type FactoryInstance,
  GithubClient,
  LinearClient,
  type TrackerClient,
  claimsOf,
  isFactoryComment,
  renderClaim,
  renderYield,
} from '@factory/trackers';
import type { AppContext } from './context';

const INSTANCE_SECRET = 'factory-instance';
const instances = new WeakMap<AppContext, Promise<FactoryInstance>>();

/** This factory's identity, made once per database and kept in it, so it moves with the run history. */
export function factoryInstance(ctx: AppContext): Promise<FactoryInstance> {
  let p = instances.get(ctx);
  if (!p) {
    p = (async () => {
      const stored = await ctx.secrets.get(INSTANCE_SECRET);
      if (stored) return JSON.parse(stored) as FactoryInstance;
      const made: FactoryInstance = { id: randomBytes(6).toString('hex'), name: hostname() };
      await ctx.secrets.put(INSTANCE_SECRET, JSON.stringify(made));
      return made;
    })();
    p.catch(() => instances.delete(ctx));
    instances.set(ctx, p);
  }
  return p;
}

export async function botLoginOf(client: TrackerClient): Promise<string | null> {
  // Docs/decisions/0075: the cache wraps the provider's client.
  const tracker = client instanceof CachedTracker ? client.inner : client;
  return tracker instanceof GithubClient || tracker instanceof LinearClient
    ? await tracker.botLogin().catch(() => null)
    : ((tracker as { botLogin?: string }).botLogin ?? null);
}

export type Ownership =
  | { owner: 'self'; claim: Claim }
  | { owner: 'other'; claim: Claim | null; reason: string };

/**
 * Claims the issue for this factory unless another one holds it, posting `body` (the picked-up comment, or the
 * claim comment by default). Only claims by the factory's own login or by someone with write access count, so an
 * outsider cannot lock an issue. `strangers` is true for an issue this factory never worked: factory comments
 * without any claim there mean a factory older than claims has it. Posting is inline because the answer is needed
 * now: two factories that claim at once both read the claims back and agree on the earliest; the later one turns
 * its comment into a note that it left the issue.
 */
export async function claimIssue(
  ctx: AppContext,
  tracker: TrackerClient,
  issue: { externalId: ExternalRef; externalKey: string },
  opts: { strangers: boolean; body?: (me: FactoryInstance) => string },
): Promise<Ownership> {
  const me = await factoryInstance(ctx);
  const bot = await botLoginOf(tracker);
  const trusted = new Map<string, boolean>();
  const isTrusted = async (author: string): Promise<boolean> => {
    if (!trusted.has(author)) trusted.set(author, author === bot || (await tracker.actorCanCommand(author)));
    return trusted.get(author)!;
  };
  const read = async (): Promise<{ claims: Claim[]; factoryComments: boolean }> => {
    const comments = await tracker.listCommentsSince(issue.externalId, '');
    const claims: Claim[] = [];
    for (const c of claimsOf(comments)) if (await isTrusted(c.author)) claims.push(c);
    let factoryComments = false;
    for (const c of comments)
      if (isFactoryComment(c.body) && (await isTrusted(c.author))) {
        factoryComments = true;
        break;
      }
    return { claims, factoryComments };
  };
  const verdict = (claims: Claim[]): Ownership | null => {
    const first = claims[0];
    if (!first) return null;
    return first.instance === me.id
      ? { owner: 'self', claim: first }
      : { owner: 'other', claim: first, reason: `claimed by factory ${first.name} (${first.instance})` };
  };
  const before = await read();
  const known = verdict(before.claims);
  if (known) return known;
  if (opts.strangers && before.factoryComments)
    return { owner: 'other', claim: null, reason: 'another factory works it (factory comments, no claim)' };
  const posted = await tracker.apply({
    op: 'comment.upsert',
    issue: issue.externalId,
    body: (opts.body ?? renderClaim)(me),
  });
  const after = verdict((await read()).claims);
  if (!after) throw new Error(`the claim on ${issue.externalKey} was posted but cannot be read back`);
  if (after.owner === 'other' && posted.externalId)
    await tracker.apply({
      op: 'comment.upsert',
      issue: issue.externalId,
      existing: posted.externalId,
      body: renderYield({ externalKey: issue.externalKey, name: me.name, owner: after.claim!.name }),
    });
  return after;
}

/** Records the verdict on a work item, so the claim is read once per item (reconcile skips claimed items). */
export async function recordClaim(
  ctx: AppContext,
  item: { id: string; projectId: string; externalKey: string },
  o: Ownership,
): Promise<void> {
  await appendEvent(ctx.db, {
    projectId: item.projectId,
    workItemId: item.id,
    type: o.owner === 'self' ? 'work_item.claimed' : 'work_item.yielded',
    data: { key: item.externalKey, instance: o.claim?.instance ?? null, comment: o.claim?.commentId ?? null },
  });
}
