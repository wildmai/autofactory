import { isBotLogin, pollingDetail } from './intake';
import { mergeLabels } from './labels';
import type {
  ApplyResult,
  CheckResult,
  ExternalRef,
  LabelSpec,
  NormalizedComment,
  NormalizedIssue,
  OutboxOp,
  Provider,
  PullRequestState,
  TrackerClient,
} from './types';
import { verifyGithubSignature, verifyLinearSignature } from './webhook';

type FakeIssue = NormalizedIssue & { subIssues: string[]; milestone: string | null; isPr: false };
export type FakePr = {
  number: string;
  head: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
  url: string;
  merged?: boolean;
  /** Tests: who merged it, when a person did (docs/decisions/0050). */
  mergedBy?: string;
  closed?: boolean;
  reviews?: PullRequestState['reviews'];
  /** Tests: what GitHub says about the head commit (docs/decisions/0060). */
  headSha?: string;
  checks?: PullRequestState['checks'];
  mergeable?: PullRequestState['mergeable'];
};

/**
 * In-memory tracker for tests and `pnpm e2e:fake` (section 18). Behaves like a GitHub repository:
 * numbered issues and PRs, comments, labels, sub-issues and milestones. Every apply() is recorded.
 */
export class FakeTracker implements TrackerClient {
  readonly ops: OutboxOp[] = [];
  readonly issues = new Map<string, FakeIssue>();
  readonly comments = new Map<string, NormalizedComment & { editedAt?: string }>();
  readonly prs = new Map<string, FakePr>();
  readonly milestones = new Map<string, { title: string; dueOn: string | null; issues: string[] }>();
  readonly labels = new Map<string, LabelSpec>();
  readonly writers = new Set<string>();
  /** Set to make apply() throw for the next n calls (outbox retry tests). */
  failNext = 0;
  /** What those failures throw; default a plain error (an outage, to the outbox: docs/decisions/0059). */
  failError: Error | null = null;
  private seq = 0;
  private clock = Date.parse('2026-10-23T00:00:00Z');

  constructor(
    readonly provider: Provider = 'github',
    readonly botLogin = 'factory-bot',
    private readonly webhookSecret: string | null = null,
  ) {}

  private nextNumber(): string {
    this.seq += 1;
    return String(this.seq);
  }

  private tick(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  key(n: string): string {
    return this.provider === 'github' ? `GH #${n}` : `FAKE-${n}`;
  }

  /** A person opens an issue. */
  openIssue(p: {
    title: string;
    body?: string;
    author?: string;
    labels?: string[];
    assignees?: string[];
  }): NormalizedIssue {
    const n = this.nextNumber();
    const author = p.author ?? 'alice';
    const issue: FakeIssue = {
      provider: this.provider,
      externalId: n,
      externalKey: this.key(n),
      title: p.title,
      body: p.body ?? '',
      author,
      authorIsBot: isBotLogin(author),
      labels: p.labels ?? [],
      assignees: p.assignees ?? [],
      state: 'open',
      url: `https://fake.tracker/issues/${n}`,
      updatedAt: this.tick(),
      comments: [],
      subIssues: [],
      milestone: null,
      isPr: false,
    };
    this.issues.set(n, issue);
    return this.snapshot(issue);
  }

  /** A person comments. */
  comment(issue: string, body: string, author = 'alice'): NormalizedComment {
    const c: NormalizedComment = {
      id: `c${this.nextNumber()}`,
      issue,
      author,
      authorIsBot: isBotLogin(author) || author === this.botLogin,
      body,
      createdAt: this.tick(),
    };
    this.comments.set(c.id, c);
    const i = this.mustIssue(issue);
    i.updatedAt = c.createdAt;
    return c;
  }

  close(issue: string): void {
    const i = this.mustIssue(issue);
    i.state = 'closed';
    i.updatedAt = this.tick();
  }

  setLabels(issue: string, labels: string[]): void {
    const i = this.mustIssue(issue);
    i.labels = labels;
    i.updatedAt = this.tick();
  }

  commentsOn(issue: string): NormalizedComment[] {
    return [...this.comments.values()].filter((c) => c.issue === issue);
  }

  private mustIssue(n: string): FakeIssue {
    const i = this.issues.get(n);
    if (!i) throw new Error(`fake tracker: no issue ${n}`);
    return i;
  }

  private snapshot(i: FakeIssue): NormalizedIssue {
    const { subIssues: _s, milestone: _m, isPr: _p, ...rest } = i;
    return { ...rest, labels: [...i.labels], comments: this.commentsOn(i.externalId) };
  }

  async verify(): Promise<CheckResult[]> {
    return [
      { check: 'Token valid', ok: true, detail: `signed in as ${this.botLogin}`, fix: null },
      { check: 'Push access', ok: true, detail: 'WRITE', fix: null },
      { check: 'Labels', ok: true, detail: `${this.labels.size} labels present`, fix: null },
      {
        check: 'Webhook',
        ok: true,
        warning: true,
        detail: pollingDetail(),
        fix: 'Expose FACTORY_PUBLIC_URL, or rely on polling',
      },
    ];
  }

  async ensureLabels(labels: LabelSpec[]): Promise<void> {
    for (const l of labels) this.labels.set(l.name, l);
  }

  async getIssue(ref: ExternalRef): Promise<NormalizedIssue> {
    return this.snapshot(this.mustIssue(ref));
  }

  async listIssuesUpdatedSince(cursor: string): Promise<{ issues: NormalizedIssue[]; cursor: string }> {
    const issues = [...this.issues.values()]
      .filter((i) => i.state === 'open' && (!cursor || i.updatedAt > cursor))
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
      .map((i) => this.snapshot(i));
    return { issues, cursor: issues.at(-1)?.updatedAt ?? cursor };
  }

  async listCommentsSince(ref: ExternalRef, cursor: string): Promise<NormalizedComment[]> {
    return this.commentsOn(ref).filter((c) => !cursor || c.createdAt > cursor);
  }

  async getPullRequest(number: string): Promise<PullRequestState> {
    const pr = this.prs.get(number);
    if (!pr) throw new Error(`no PR ${number}`);
    return {
      state: pr.merged ? 'merged' : pr.closed ? 'closed' : 'open',
      mergedBy: pr.merged ? (pr.mergedBy ?? this.botLogin) : null,
      reviews: pr.reviews ?? [],
      headSha: pr.headSha ?? null,
      checks: pr.checks ?? { state: 'none', failing: [] },
      mergeable: pr.mergeable ?? 'mergeable',
    };
  }

  async actorCanCommand(login: string): Promise<boolean> {
    return this.writers.has(login);
  }

  verifyWebhook(headers: Headers, rawBody: Buffer) {
    if (!this.webhookSecret) return { ok: false, deliveryId: '', eventType: '' };
    return this.provider === 'github'
      ? verifyGithubSignature(this.webhookSecret, headers, rawBody)
      : verifyLinearSignature(this.webhookSecret, headers, rawBody);
  }

  async apply(op: OutboxOp): Promise<ApplyResult> {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw this.failError ?? new Error('fake tracker: scripted failure');
    }
    this.ops.push(structuredClone(op));
    const s = (v: unknown) => String(v);
    switch (op.op) {
      case 'comment.upsert': {
        if (op.existing) {
          const c = this.comments.get(op.existing);
          if (!c) throw new Error(`no comment ${op.existing}`);
          c.body = op.body;
          c.editedAt = this.tick();
          return { externalId: op.existing };
        }
        const c = this.comment(s(op.issue), op.body, this.botLogin);
        return { externalId: c.id };
      }
      case 'issue.labels.set': {
        const i = this.mustIssue(s(op.issue));
        i.labels = mergeLabels(i.labels, op.labels);
        return {};
      }
      case 'issue.status.set':
        return {};
      case 'issue.create': {
        if (op.existing) return { externalId: op.existing, number: op.existing };
        const created = this.openIssue({
          title: op.title,
          body: op.body,
          labels: op.labels,
          author: this.botLogin,
        });
        if (op.parent) this.mustIssue(s(op.parent)).subIssues.push(created.externalId);
        // GitHub refers to issues by number, Linear by identifier (FAKE-12).
        const number = this.provider === 'github' ? created.externalId : created.externalKey;
        return { externalId: created.externalId, number, url: created.url };
      }
      case 'subissue.link':
        this.mustIssue(s(op.parent)).subIssues.push(s(op.child));
        return {};
      case 'issue.close':
        this.close(s(op.issue));
        return {};
      case 'issue.reopen':
        this.mustIssue(s(op.issue)).state = 'open';
        return {};
      case 'milestone.upsert': {
        const id = op.existing ?? `m${this.nextNumber()}`;
        this.milestones.set(id, { title: op.title, dueOn: op.dueOn, issues: op.issues.map(s) });
        for (const i of op.issues) this.mustIssue(s(i)).milestone = id;
        return { externalId: id };
      }
      case 'pr.upsert': {
        const number = op.existing ?? this.nextNumber();
        const url = `https://fake.tracker/pull/${number}`;
        this.prs.set(number, {
          number,
          head: op.head,
          base: op.base,
          title: op.title,
          body: op.body,
          draft: op.draft,
          url,
        });
        return { externalId: number, number, url };
      }
      case 'pr.merge': {
        const pr = this.prs.get(s(op.pr));
        if (!pr) throw new Error(`no PR ${s(op.pr)}`);
        if (pr.draft) throw new Error(`PR ${pr.number} is a draft`);
        pr.merged = true;
        return {};
      }
      case 'relation.blocks':
      case 'cycle.assign':
        return {};
    }
  }
}
