export type Provider = 'github' | 'linear';

export type CheckResult = {
  check: string;
  ok: boolean;
  detail: string;
  fix: string | null;
  warning?: boolean;
};
export type LabelSpec = { name: string; color: string; description: string };

/** GitHub: issue number as text. Linear: issue id. */
export type ExternalRef = string;

export type NormalizedComment = {
  id: string;
  issue: ExternalRef;
  author: string;
  authorIsBot: boolean;
  body: string;
  createdAt: string;
};

export type NormalizedIssue = {
  provider: Provider;
  externalId: ExternalRef;
  externalKey: string; // 'GH #142', 'STO-91'
  title: string;
  body: string;
  author: string;
  authorIsBot: boolean;
  labels: string[];
  assignees: string[];
  state: 'open' | 'closed';
  url: string;
  updatedAt: string;
  comments: NormalizedComment[];
};

/** A reference to another factory entity whose external id is only known once its own op was sent. */
export type LinkRef = {
  $link: { entityType: string; entityId: string };
  field?: 'external_id' | 'external_number' | 'url';
};
export type Ref = ExternalRef | LinkRef;

/** Section 7.4. `existing` is filled by the outbox worker from tracker_links before apply(). */
export type OutboxOp =
  | { op: 'comment.upsert'; issue: Ref; body: string; existing?: string }
  | { op: 'issue.labels.set'; issue: Ref; labels: string[] }
  | { op: 'issue.status.set'; issue: Ref; status: string }
  | { op: 'issue.create'; title: string; body: string; labels: string[]; parent?: Ref; existing?: string }
  | { op: 'issue.close'; issue: Ref; reason: 'completed' | 'not_planned' }
  | { op: 'issue.reopen'; issue: Ref }
  | { op: 'subissue.link'; parent: Ref; child: Ref }
  | { op: 'relation.blocks'; blocker: Ref; blocked: Ref }
  | {
      op: 'milestone.upsert';
      title: string;
      description: string;
      dueOn: string | null;
      issues: Ref[];
      existing?: string;
    }
  | { op: 'cycle.assign'; issue: Ref; dueOn: string }
  | {
      op: 'pr.upsert';
      head: string;
      base: string;
      title: string;
      body: string;
      draft: boolean;
      issue: Ref;
      /** Linear only: the code host's PR URL, attached to the issue as a link. */
      url?: string;
      existing?: string;
    }
  /** Squash-merge the work item's PR (docs/decisions/0024); GitHub refuses it when its own rules say no. */
  | { op: 'pr.merge'; pr: Ref; title: string };

export type OpName = OutboxOp['op'];
export type ResolvedOp = OutboxOp;
export type ApplyResult = { externalId?: string; number?: string; url?: string };

export interface TrackerClient {
  readonly provider: Provider;
  verify(): Promise<CheckResult[]>;
  ensureLabels(labels: LabelSpec[]): Promise<void>;
  getIssue(ref: ExternalRef): Promise<NormalizedIssue>;
  listIssuesUpdatedSince(cursor: string): Promise<{ issues: NormalizedIssue[]; cursor: string }>;
  listCommentsSince(ref: ExternalRef, cursor: string): Promise<NormalizedComment[]>;
  apply(op: OutboxOp): Promise<ApplyResult>;
  actorCanCommand(login: string): Promise<boolean>;
  verifyWebhook(headers: Headers, rawBody: Buffer): { ok: boolean; deliveryId: string; eventType: string };
  /**
   * Docs/decisions/0075: the issues (any state, any label) updated at or after `since`, by ref, in one call. A poll
   * then re-reads only those of its tracked issues; without it, it re-reads every one.
   */
  changedSince?(since: string): Promise<Set<ExternalRef>>;
  /** Docs/decisions/0050: what happened to a pull request the factory opened. Trackers without PRs leave it out. */
  getPullRequest?(number: string): Promise<PullRequestState>;
}

export type PullRequestState = {
  state: 'open' | 'merged' | 'closed';
  mergedBy: string | null;
  /** Docs/decisions/0060: the head commit, and what GitHub says about it. Absent when the tracker cannot tell. */
  headSha?: string | null;
  /** The CI rollup on the head commit: failing names each failed check, with its link when there is one. */
  checks?: {
    state: 'passing' | 'failing' | 'pending' | 'none';
    failing: Array<{ name: string; url: string | null }>;
  };
  /** `behind`: mergeable, but the default branch moved on (a repository that requires up-to-date branches waits). */
  mergeable?: 'mergeable' | 'conflicting' | 'behind' | 'unknown';
  /** Submitted reviews, oldest first (docs/decisions/0051 reads the ones that request changes). */
  reviews: Array<{
    id: string;
    author: string;
    state: string;
    body: string;
    submittedAt: string;
    /** Line comments of the review (docs/decisions/0051). */
    comments?: Array<{ path: string; line: number | null; body: string }>;
  }>;
};

/** Thrown by clients for retryable errors; carries Retry-After when the provider sent one. */
export class TrackerHttpError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
  }
}
