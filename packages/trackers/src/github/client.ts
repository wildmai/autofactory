import { execa } from 'execa';
import { isBotLogin, pollingDetail } from '../intake';
import { factoryLabels, isFactoryLabel, mergeLabels } from '../labels';
import { isFactoryComment } from '../render/markdown';
import {
  type ApplyResult,
  type CheckResult,
  type ExternalRef,
  type LabelSpec,
  type NormalizedComment,
  type NormalizedIssue,
  type OutboxOp,
  type PullRequestState,
  type TrackerClient,
  TrackerHttpError,
} from '../types';
import { verifyGithubSignature } from '../webhook';

/** Runs `gh` with the binding's token; returns stdout. Injectable so tests can script responses. */
export type GhExec = (args: string[], opts?: { input?: string }) => Promise<string>;

export function ghExec(token: string, bin = 'gh'): GhExec {
  return async (args, opts) => {
    const r = await execa(bin, args, {
      env: { GH_TOKEN: token, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
      input: opts?.input,
      reject: false,
      timeout: 60_000,
    });
    if (r.exitCode !== 0) {
      const stderr = String(r.stderr);
      const status = stderr.match(/HTTP (\d{3})/)?.[1];
      const retry = stderr.match(/retry-after:\s*(\d+)/i)?.[1];
      const processFailure = r.timedOut
        ? 'timed out after 60 seconds'
        : r.signal
          ? `signal ${r.signal}`
          : typeof r.exitCode === 'number'
            ? `exit ${r.exitCode}`
            : 'could not start';
      throw new TrackerHttpError(
        `gh ${args.slice(0, 2).join(' ')} (${processFailure}): ${stderr.trim().slice(0, 500) || 'no stderr'}`,
        status ? Number(status) : null,
        retry ? Number(retry) : null,
      );
    }
    return String(r.stdout);
  };
}

export type GithubRef = { owner: string; repo: string; projectNumber?: number | null };

export type GithubClientOptions = {
  ref: GithubRef;
  gh: GhExec;
  webhookSecret?: string | null;
  publicUrl?: string | null;
  triggerLabel?: string;
  /** FACTORY_POLL_SECONDS, named in the Webhook check when polling is the only pickup path. */
  pollSeconds?: number;
  pinnedGhVersion?: string | null;
  /** Bound by the Webhook check to wait for the ping delivery. */
  waitForPing?: (hookId: string, timeoutMs: number) => Promise<boolean>;
};

type GhIssue = {
  number: number;
  title: string;
  body: string | null;
  author?: { login: string; is_bot?: boolean } | null;
  user?: { login: string; type?: string } | null;
  labels: Array<{ name: string }>;
  assignees?: Array<{ login: string }>;
  state: string;
  url?: string;
  html_url?: string;
  updatedAt?: string;
  updated_at?: string;
};

type GhComment = { id: number; body: string; user: { login: string; type?: string }; created_at: string };

const ISSUE_FIELDS = 'number,title,body,author,labels,assignees,state,url,updatedAt';
const WRITE_PERMISSIONS = new Set(['admin', 'maintain', 'write']);

/** The repository events the factory's webhook subscribes to (docs/decisions/0052 adds reviews). */
export const HOOK_EVENTS = ['issues', 'issue_comment', 'pull_request', 'pull_request_review'];

export class GithubClient implements TrackerClient {
  readonly provider = 'github' as const;
  private readonly repo: string;

  constructor(private readonly opts: GithubClientOptions) {
    this.repo = `${opts.ref.owner}/${opts.ref.repo}`;
  }

  private gh(args: string[], input?: string): Promise<string> {
    return this.opts.gh(args, input === undefined ? undefined : { input });
  }

  private async ghJson<T>(args: string[], input?: string): Promise<T> {
    const out = await this.gh(args, input);
    return (out.trim() ? JSON.parse(out) : null) as T;
  }

  /** The sub-issue probe for a repository without issues: create, link, unlink and close two scratch issues. */
  private async probeSubIssuesByWriting(): Promise<string> {
    const parent = await this.ghJson<{ number: number }>([
      'api',
      `repos/${this.repo}/issues`,
      '-f',
      'title=factory: sub-issue check',
      '-f',
      'body=Created by binding verification; closed automatically.',
    ]);
    const child = await this.ghJson<{ number: number; id: number }>([
      'api',
      `repos/${this.repo}/issues`,
      '-f',
      'title=factory: sub-issue check (child)',
      '-f',
      'body=Created by binding verification.',
    ]);
    try {
      await this.gh([
        'api',
        '-X',
        'POST',
        `repos/${this.repo}/issues/${parent.number}/sub_issues`,
        '-F',
        `sub_issue_id=${child.id}`,
      ]);
      await this.gh([
        'api',
        '-X',
        'DELETE',
        `repos/${this.repo}/issues/${parent.number}/sub_issue`,
        '-F',
        `sub_issue_id=${child.id}`,
      ]);
    } finally {
      for (const n of [child.number, parent.number])
        await this.gh(['issue', 'close', String(n), '-R', this.repo, '--reason', 'not planned']);
    }
    return 'create, link and unlink work';
  }

  static normalize(i: GhIssue, repoUrl: string): NormalizedIssue {
    const author = i.author?.login ?? i.user?.login ?? 'unknown';
    const isBot = i.author?.is_bot === true || i.user?.type === 'Bot' || isBotLogin(author);
    return {
      provider: 'github',
      externalId: String(i.number),
      externalKey: `GH #${i.number}`,
      title: i.title,
      body: i.body ?? '',
      author,
      authorIsBot: isBot,
      labels: i.labels.map((l) => l.name),
      assignees: (i.assignees ?? []).map((a) => a.login),
      state: i.state.toLowerCase() === 'open' ? 'open' : 'closed',
      url: i.url ?? i.html_url ?? `${repoUrl}/issues/${i.number}`,
      updatedAt: i.updatedAt ?? i.updated_at ?? new Date(0).toISOString(),
      comments: [],
    };
  }

  private get repoUrl(): string {
    return `https://github.com/${this.repo}`;
  }

  async botLogin(): Promise<string> {
    return (await this.gh(['api', 'user', '--jq', '.login'])).trim();
  }

  async verify(): Promise<CheckResult[]> {
    const results: CheckResult[] = [];
    const check = async (name: string, fix: string, fn: () => Promise<string>, warnOnly = false) => {
      try {
        results.push({ check: name, ok: true, detail: await fn(), fix: null });
        return true;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        results.push({ check: name, ok: warnOnly, warning: warnOnly || undefined, detail, fix });
        return false;
      }
    };

    await check('CLI present and pinned', 'Install gh at the pinned version', async () => {
      const v = (await this.gh(['--version'])).match(/\d+\.\d+\.\d+/)?.[0] ?? 'unknown';
      if (this.opts.pinnedGhVersion && v !== this.opts.pinnedGhVersion)
        throw new Error(`gh ${v}, pinned ${this.opts.pinnedGhVersion}`);
      return `gh ${v}`;
    });
    const tokenOk = await check(
      'Token valid',
      'Paste a new token',
      async () => `signed in as ${await this.botLogin()}`,
    );
    if (!tokenOk) return results;
    await check('Push access', 'Grant the bot write access', async () => {
      const perm = (
        await this.gh(['repo', 'view', this.repo, '--json', 'viewerPermission', '--jq', '.viewerPermission'])
      ).trim();
      if (!['ADMIN', 'MAINTAIN', 'WRITE'].includes(perm)) throw new Error(`viewer permission is ${perm}`);
      return perm;
    });
    await check('Labels', 'Grant Issues: write', async () => {
      const labels = factoryLabels(this.opts.triggerLabel);
      await this.ensureLabels(labels);
      return `${labels.length} labels present`;
    });
    await check(
      'Webhook',
      'Expose FACTORY_PUBLIC_URL, or rely on polling',
      async () => {
        if (!this.opts.publicUrl || !this.opts.webhookSecret)
          throw new Error(pollingDetail(this.opts.pollSeconds));
        const url = `${this.opts.publicUrl.replace(/\/$/, '')}/webhooks/github`;
        const hooks = await this.ghJson<Array<{ id: number; events?: string[]; config: { url?: string } }>>([
          'api',
          `repos/${this.repo}/hooks`,
        ]);
        let hook = hooks.find((h) => h.config.url === url);
        // Docs/decisions/0052: a hook made before reviews were read gets the missing events.
        const missing = hook ? HOOK_EVENTS.filter((e) => !(hook!.events ?? []).includes(e)) : [];
        if (hook && missing.length)
          await this.gh(
            ['api', '-X', 'PATCH', `repos/${this.repo}/hooks/${hook.id}`, '--input', '-'],
            JSON.stringify({ events: HOOK_EVENTS }),
          );
        if (!hook) {
          const payload = JSON.stringify({
            name: 'web',
            active: true,
            events: HOOK_EVENTS,
            config: { url, content_type: 'json', secret: this.opts.webhookSecret, insecure_ssl: '0' },
          });
          hook = await this.ghJson(
            ['api', '-X', 'POST', `repos/${this.repo}/hooks`, '--input', '-'],
            payload,
          );
        }
        await this.gh(['api', '-X', 'POST', `repos/${this.repo}/hooks/${hook!.id}/pings`]);
        if (this.opts.waitForPing && !(await this.opts.waitForPing(String(hook!.id), 10_000))) {
          throw new Error('ping not received within 10 s');
        }
        return `hook ${hook!.id} → ${url}`;
      },
      true,
    );
    await check('Sub-issues API', 'Repository or plan lacks sub-issues', async () => {
      // Docs/decisions/0126: read an existing issue's sub-issues (404 when the API is missing) instead of creating
      // two scratch issues on every verification. Only a repository with no issue yet gets the write probe.
      const recent = await this.ghJson<Array<{ number: number; pull_request?: unknown }>>([
        'api',
        `repos/${this.repo}/issues?state=all&per_page=20`,
      ]);
      const issue = (recent ?? []).find((i) => !i.pull_request);
      if (issue) {
        await this.gh(['api', `repos/${this.repo}/issues/${issue.number}/sub_issues`]);
        return `listing works (#${issue.number})`;
      }
      return this.probeSubIssuesByWriting();
    });
    if (this.opts.ref.projectNumber) {
      await check('Project board', 'Add a Status field or unlink the board', async () => {
        const fields = await this.ghJson<{ fields: Array<{ name: string; type: string }> }>([
          'project',
          'field-list',
          String(this.opts.ref.projectNumber),
          '--owner',
          this.opts.ref.owner,
          '--format',
          'json',
        ]);
        const status = fields.fields.find((f) => f.name === 'Status');
        if (!status || status.type !== 'ProjectV2SingleSelectField')
          throw new Error('no Status single-select field');
        return 'Status field found';
      });
    }
    return results;
  }

  async ensureLabels(labels: LabelSpec[]): Promise<void> {
    for (const l of labels) {
      await this.gh([
        'label',
        'create',
        l.name,
        '--color',
        l.color,
        '--description',
        l.description,
        '--force',
        '-R',
        this.repo,
      ]);
    }
  }

  async getIssue(ref: ExternalRef): Promise<NormalizedIssue> {
    const raw = await this.ghJson<
      GhIssue & {
        comments: Array<{ id: string; author: { login: string }; body: string; createdAt: string }>;
      }
    >(['issue', 'view', ref, '-R', this.repo, '--json', `${ISSUE_FIELDS},comments`]);
    const issue = GithubClient.normalize(raw, this.repoUrl);
    issue.comments = raw.comments.map((c) => ({
      id: c.id,
      issue: ref,
      author: c.author.login,
      authorIsBot: isBotLogin(c.author.login) || isFactoryComment(c.body),
      body: c.body,
      createdAt: c.createdAt,
    }));
    return issue;
  }

  async listIssuesUpdatedSince(cursor: string): Promise<{ issues: NormalizedIssue[]; cursor: string }> {
    const base = [
      'issue',
      'list',
      '-R',
      this.repo,
      '--state',
      'open',
      '--json',
      ISSUE_FIELDS,
      '--limit',
      '100',
    ];
    const labelled = await this.ghJson<GhIssue[]>([...base, '--label', this.opts.triggerLabel ?? 'factory']);
    const assigned = await this.ghJson<GhIssue[]>([...base, '--assignee', '@me']);
    const byNumber = new Map<number, GhIssue>();
    for (const i of [...labelled, ...assigned]) byNumber.set(i.number, i);
    const issues = [...byNumber.values()]
      .map((i) => GithubClient.normalize(i, this.repoUrl))
      .filter((i) => !cursor || i.updatedAt > cursor)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    return { issues, cursor: issues.at(-1)?.updatedAt ?? cursor };
  }

  async changedSince(since: string): Promise<Set<ExternalRef>> {
    // The issues endpoint lists pull requests too; their numbers are refs as well (comments on the factory's PRs).
    const out = new Set<ExternalRef>();
    for (let page = 1; page <= 10; page++) {
      const rows = await this.ghJson<Array<{ number: number }>>([
        'api',
        `repos/${this.repo}/issues?state=all&sort=updated&direction=desc&per_page=100&page=${page}&since=${encodeURIComponent(since)}`,
      ]);
      for (const r of rows) out.add(String(r.number));
      if (rows.length < 100) break;
    }
    return out;
  }

  async listCommentsSince(ref: ExternalRef, cursor: string): Promise<NormalizedComment[]> {
    const q = cursor ? `?since=${encodeURIComponent(cursor)}&per_page=100` : '?per_page=100';
    const comments = await this.ghJson<GhComment[]>(['api', `repos/${this.repo}/issues/${ref}/comments${q}`]);
    return comments
      .filter((c) => !cursor || c.created_at > cursor)
      .map((c) => ({
        id: String(c.id),
        issue: ref,
        author: c.user.login,
        authorIsBot: c.user.type === 'Bot' || isBotLogin(c.user.login) || isFactoryComment(c.body),
        body: c.body,
        createdAt: c.created_at,
      }));
  }

  async getPullRequest(number: string): Promise<PullRequestState> {
    const pr = await this.ghJson<{
      state: string;
      mergedBy: { login: string } | null;
      headRefOid?: string;
      mergeable?: string;
      mergeStateStatus?: string;
      statusCheckRollup?: RollupEntry[];
      reviews: Array<{
        id: string;
        author: { login: string } | null;
        state: string;
        body: string;
        submittedAt: string;
      }>;
    }>([
      'pr',
      'view',
      number,
      '-R',
      this.repo,
      '--json',
      'state,mergedBy,reviews,headRefOid,mergeable,mergeStateStatus,statusCheckRollup',
    ]);
    const state = pr.state.toLowerCase();
    const reviews = pr.reviews ?? [];
    // Line comments only matter on a review that requests changes (docs/decisions/0051): fetched only then.
    const lineComments = reviews.some((r) => r.state === 'CHANGES_REQUESTED')
      ? await this.ghJson<
          Array<{
            pull_request_review_id: number;
            node_id?: string;
            path: string;
            line: number | null;
            body: string;
          }>
        >(['api', `repos/${this.repo}/pulls/${number}/comments?per_page=100`])
      : [];
    const reviewIds = await (lineComments.length
      ? this.ghJson<Array<{ id: number; node_id: string }>>([
          'api',
          `repos/${this.repo}/pulls/${number}/reviews?per_page=100`,
        ])
      : Promise.resolve([]));
    const nodeOf = new Map(reviewIds.map((r) => [r.id, r.node_id]));
    return {
      state: state === 'merged' ? 'merged' : state === 'closed' ? 'closed' : 'open',
      mergedBy: pr.mergedBy?.login ?? null,
      headSha: pr.headRefOid ?? null,
      checks: rollup(pr.statusCheckRollup ?? []),
      mergeable:
        pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY'
          ? 'conflicting'
          : pr.mergeStateStatus === 'BEHIND'
            ? 'behind'
            : pr.mergeable === 'MERGEABLE'
              ? 'mergeable'
              : 'unknown',
      reviews: reviews.map((r) => ({
        id: r.id,
        author: r.author?.login ?? 'unknown',
        state: r.state,
        body: r.body ?? '',
        submittedAt: r.submittedAt,
        comments: lineComments
          .filter((c) => nodeOf.get(c.pull_request_review_id) === r.id)
          .map((c) => ({ path: c.path, line: c.line, body: c.body })),
      })),
    };
  }

  async actorCanCommand(login: string): Promise<boolean> {
    try {
      const perm = (
        await this.gh(['api', `repos/${this.repo}/collaborators/${login}/permission`, '--jq', '.permission'])
      ).trim();
      return WRITE_PERMISSIONS.has(perm);
    } catch {
      return false;
    }
  }

  verifyWebhook(headers: Headers, rawBody: Buffer) {
    if (!this.opts.webhookSecret) return { ok: false, deliveryId: '', eventType: '' };
    return verifyGithubSignature(this.opts.webhookSecret, headers, rawBody);
  }

  private async issueId(num: string): Promise<number> {
    return Number((await this.gh(['api', `repos/${this.repo}/issues/${num}`, '--jq', '.id'])).trim());
  }

  async apply(op: OutboxOp): Promise<ApplyResult> {
    const r = (v: unknown) => String(v);
    switch (op.op) {
      case 'comment.upsert': {
        if (op.existing) {
          await this.gh([
            'api',
            '-X',
            'PATCH',
            `repos/${this.repo}/issues/comments/${op.existing}`,
            '-f',
            `body=${op.body}`,
          ]);
          return { externalId: op.existing };
        }
        const c = await this.ghJson<{ id: number; html_url: string }>([
          'api',
          `repos/${this.repo}/issues/${r(op.issue)}/comments`,
          '-f',
          `body=${op.body}`,
        ]);
        return { externalId: String(c.id), url: c.html_url };
      }
      case 'issue.labels.set': {
        const current = await this.ghJson<Array<{ name: string }>>([
          'api',
          `repos/${this.repo}/issues/${r(op.issue)}/labels`,
        ]);
        const next = mergeLabels(
          current.map((l) => l.name),
          op.labels,
        );
        const payload = JSON.stringify({ labels: next });
        await this.gh(
          ['api', '-X', 'PUT', `repos/${this.repo}/issues/${r(op.issue)}/labels`, '--input', '-'],
          payload,
        );
        return {};
      }
      case 'issue.status.set':
        // Board status needs the project item id; done by ProjectBoard in M3. Without a board, labels carry status.
        return {};
      case 'issue.create': {
        if (op.existing) return { externalId: op.existing, number: op.existing };
        const payload = JSON.stringify({ title: op.title, body: op.body, labels: op.labels });
        const issue = await this.ghJson<{ number: number; html_url: string }>(
          ['api', '-X', 'POST', `repos/${this.repo}/issues`, '--input', '-'],
          payload,
        );
        if (op.parent) {
          const id = await this.issueId(String(issue.number));
          await this.gh([
            'api',
            '-X',
            'POST',
            `repos/${this.repo}/issues/${r(op.parent)}/sub_issues`,
            '-F',
            `sub_issue_id=${id}`,
          ]);
        }
        return { externalId: String(issue.number), number: String(issue.number), url: issue.html_url };
      }
      case 'subissue.link': {
        const id = await this.issueId(r(op.child));
        await this.gh([
          'api',
          '-X',
          'POST',
          `repos/${this.repo}/issues/${r(op.parent)}/sub_issues`,
          '-F',
          `sub_issue_id=${id}`,
        ]);
        return {};
      }
      case 'issue.close':
        await this.gh([
          'issue',
          'close',
          r(op.issue),
          '-R',
          this.repo,
          '--reason',
          op.reason === 'completed' ? 'completed' : 'not planned',
        ]);
        return {};
      case 'issue.reopen':
        await this.gh(['issue', 'reopen', r(op.issue), '-R', this.repo]);
        return {};
      case 'milestone.upsert': {
        const payload: Record<string, unknown> = { title: op.title, description: op.description };
        if (op.dueOn) payload.due_on = `${op.dueOn}T23:59:59Z`;
        const m = op.existing
          ? await this.ghJson<{ number: number; html_url: string }>(
              ['api', '-X', 'PATCH', `repos/${this.repo}/milestones/${op.existing}`, '--input', '-'],
              JSON.stringify(payload),
            )
          : await this.ghJson<{ number: number; html_url: string }>(
              ['api', '-X', 'POST', `repos/${this.repo}/milestones`, '--input', '-'],
              JSON.stringify(payload),
            );
        for (const issue of op.issues) {
          await this.gh([
            'api',
            '-X',
            'PATCH',
            `repos/${this.repo}/issues/${r(issue)}`,
            '-F',
            `milestone=${m.number}`,
          ]);
        }
        return { externalId: String(m.number), url: m.html_url };
      }
      case 'pr.upsert': {
        if (op.existing) {
          // REST plus one mutation, not `gh pr edit`/`gh pr ready`: those query fields that need the read:org scope,
          // which a repo-scoped token lacks.
          const path = `repos/${this.repo}/pulls/${op.existing}`;
          await this.gh(['api', '-X', 'PATCH', path, '-f', `title=${op.title}`, '-f', `body=${op.body}`]);
          if (!op.draft) {
            const pr = await this.ghJson<{ node_id: string; draft: boolean }>(['api', path]);
            if (pr.draft)
              await this.gh([
                'api',
                'graphql',
                '-f',
                'query=mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }',
                '-f',
                `id=${pr.node_id}`,
              ]);
          }
          return { externalId: op.existing };
        }
        const args = [
          'pr',
          'create',
          '-R',
          this.repo,
          '--head',
          op.head,
          '--base',
          op.base,
          '--title',
          op.title,
          '--body',
          op.body,
        ];
        if (op.draft) args.push('--draft');
        const url = (await this.gh(args)).trim().split('\n').at(-1)!;
        const number = url.match(/\/pull\/(\d+)/)?.[1] ?? url;
        return { externalId: number, number, url };
      }
      case 'pr.merge':
        // REST like pr.upsert (a repo-scoped token is enough); squash keeps one commit per issue on the base branch.
        await this.gh([
          'api',
          '-X',
          'PUT',
          `repos/${this.repo}/pulls/${r(op.pr)}/merge`,
          '-f',
          'merge_method=squash',
          '-f',
          `commit_title=${op.title}`,
        ]);
        return {};
      case 'relation.blocks':
      case 'cycle.assign':
        // Linear only; GitHub expresses blocking as "Blocked by #n" text in the sub-issue body.
        return {};
    }
  }
}

export { isFactoryLabel };

/** One entry of `gh pr view --json statusCheckRollup`: a check run (Actions) or a commit status. */
type RollupEntry = {
  __typename?: string;
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string | null;
  state?: string;
  detailsUrl?: string;
  targetUrl?: string;
};

const FAILED = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR']);

/** Docs/decisions/0060: the CI on the head commit, as one state and the checks that failed. */
export function rollup(entries: RollupEntry[]): NonNullable<PullRequestState['checks']> {
  if (!entries.length) return { state: 'none', failing: [] };
  const failing = entries
    .filter((e) => FAILED.has(String(e.conclusion ?? e.state ?? '').toUpperCase()))
    .map((e) => ({ name: e.name ?? e.context ?? 'check', url: e.detailsUrl ?? e.targetUrl ?? null }));
  if (failing.length) return { state: 'failing', failing };
  const pending = entries.some((e) =>
    e.__typename === 'StatusContext' || e.state !== undefined
      ? ['PENDING', 'EXPECTED'].includes(String(e.state).toUpperCase())
      : String(e.status ?? '').toUpperCase() !== 'COMPLETED',
  );
  return { state: pending ? 'pending' : 'passing', failing: [] };
}
