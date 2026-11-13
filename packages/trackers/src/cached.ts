// Docs/decisions/0075: the tracker's issue reads, kept until the issue changes.
import type { ExternalRef, NormalizedIssue, OutboxOp, TrackerClient } from './types';

/** A cached read is used for at most this long, even if no change was seen (a missed webhook and a quiet poll). */
export const ISSUE_CACHE_MAX_AGE_MS = 15 * 60_000;

type Entry = { issue: NormalizedIssue; at: number };

/** The issue an outbox write changes, when it names one. */
function opIssue(op: OutboxOp): string | null {
  const o = op as { issue?: unknown; parent?: unknown };
  return typeof o.issue === 'string' ? o.issue : typeof o.parent === 'string' ? o.parent : null;
}

/**
 * Wraps a tracker so `getIssue` (the issue with its comments, read by every briefing) is read once and kept until
 * the issue changes: a webhook or poll event for it (`forget`), a newer `updatedAt` in a listing, or a write of the
 * factory's own that touches it. Everything else passes through.
 */
export class CachedTracker implements TrackerClient {
  private readonly issues = new Map<string, Entry>();
  private readonly pending = new Map<string, Promise<NormalizedIssue>>();
  readonly provider: TrackerClient['provider'];

  constructor(
    readonly inner: TrackerClient,
    private readonly now: () => number = Date.now,
    private readonly maxAgeMs = ISSUE_CACHE_MAX_AGE_MS,
  ) {
    this.provider = inner.provider;
    if (inner.getPullRequest) this.getPullRequest = (n) => inner.getPullRequest!(n);
    if (inner.changedSince) this.changedSince = (since) => inner.changedSince!(since);
  }

  getPullRequest?: TrackerClient['getPullRequest'];
  changedSince?: TrackerClient['changedSince'];

  /** Drops the cached read of an issue; the next getIssue reads it again. */
  forget(ref: ExternalRef): void {
    this.issues.delete(ref);
  }

  /** How many issues are cached, for tests and the log. */
  get size(): number {
    return this.issues.size;
  }

  async getIssue(ref: ExternalRef): Promise<NormalizedIssue> {
    const hit = this.issues.get(ref);
    if (hit && this.now() - hit.at < this.maxAgeMs) return structuredClone(hit.issue);
    // Concurrent readers of the same issue share one call.
    const running = this.pending.get(ref);
    if (running) return structuredClone(await running);
    const read = this.inner.getIssue(ref).then(
      (issue) => {
        this.issues.set(ref, { issue, at: this.now() });
        return issue;
      },
      (err) => {
        this.issues.delete(ref);
        throw err;
      },
    );
    this.pending.set(ref, read);
    try {
      return structuredClone(await read);
    } finally {
      this.pending.delete(ref);
    }
  }

  async listIssuesUpdatedSince(cursor: string) {
    const r = await this.inner.listIssuesUpdatedSince(cursor);
    for (const i of r.issues) {
      const hit = this.issues.get(i.externalId);
      if (hit && hit.issue.updatedAt !== i.updatedAt) this.forget(i.externalId);
    }
    return r;
  }

  async apply(op: OutboxOp) {
    try {
      return await this.inner.apply(op);
    } finally {
      const ref = opIssue(op);
      if (ref) this.forget(ref);
    }
  }

  verify() {
    return this.inner.verify();
  }
  ensureLabels(labels: Parameters<TrackerClient['ensureLabels']>[0]) {
    return this.inner.ensureLabels(labels);
  }
  listCommentsSince(ref: ExternalRef, cursor: string) {
    return this.inner.listCommentsSince(ref, cursor);
  }
  actorCanCommand(login: string) {
    return this.inner.actorCanCommand(login);
  }
  verifyWebhook(headers: Headers, rawBody: Buffer) {
    return this.inner.verifyWebhook(headers, rawBody);
  }
}

/** Forgets a cached issue when the tracker is a CachedTracker; a no-op otherwise. */
export function forgetIssue(tracker: TrackerClient, ref: ExternalRef): void {
  if (tracker instanceof CachedTracker) tracker.forget(ref);
}
