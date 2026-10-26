// Section 7.1: Linear through thin GraphQL over HTTPS (Linear has no official CLI). Field names follow Linear's
// public schema; the live contract test introspects it (docs/decisions/0007).
import { isBotLogin, pollingDetail } from '../intake';
import { factoryLabels, mergeLabels } from '../labels';
import type {
  ApplyResult,
  CheckResult,
  ExternalRef,
  LabelSpec,
  NormalizedComment,
  NormalizedIssue,
  OutboxOp,
  TrackerClient,
} from '../types';
import { TrackerHttpError } from '../types';
import { verifyLinearSignature } from '../webhook';

export const LINEAR_API = 'https://api.linear.app/graphql';

export type LinearRef = { teamKey: string; teamId?: string | null };
/** Sends one GraphQL request and returns `data`; throws TrackerHttpError on HTTP or GraphQL errors. */
export type GraphqlTransport = (
  query: string,
  variables?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export function linearTransport(apiKey: string, fetchImpl: typeof fetch = fetch): GraphqlTransport {
  return async (query, variables) => {
    const res = await fetchImpl(LINEAR_API, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: apiKey },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(20_000),
    });
    const retryAfter = Number(res.headers.get('retry-after')) || null;
    const body = (await res.json().catch(() => ({}))) as {
      data?: Record<string, unknown>;
      errors?: Array<{ message: string; extensions?: { code?: string } }>;
    };
    if (!res.ok)
      throw new TrackerHttpError(
        `linear: HTTP ${res.status} ${JSON.stringify(body.errors ?? '')}`,
        res.status,
        retryAfter,
      );
    if (body.errors?.length) {
      const ratelimited = body.errors.some((e) => e.extensions?.code === 'RATELIMITED');
      throw new TrackerHttpError(
        `linear: ${body.errors.map((e) => e.message).join('; ')}`,
        ratelimited ? 429 : null,
        retryAfter,
      );
    }
    return body.data ?? {};
  };
}

export type LinearClientOptions = {
  ref: LinearRef;
  gql: GraphqlTransport;
  webhookSecret: string | null;
  publicUrl: string | null;
  triggerLabel?: string;
  /** FACTORY_POLL_SECONDS, named in the Webhook check when polling is the only pickup path. */
  pollSeconds?: number;
  /** Factory state → workflow state name, from status_mapping.linear (the "States mapped" check). */
  statusMapping?: Record<string, string>;
};

type LinearUser = { id: string; displayName: string; name?: string } | null;
type LinearComment = {
  id: string;
  body: string;
  createdAt: string;
  user: LinearUser;
  botActor?: { name: string } | null;
};
type LinearIssue = {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  updatedAt: string;
  state: { name: string; type: string };
  creator: LinearUser;
  assignee: LinearUser;
  labels: { nodes: Array<{ id: string; name: string }> };
  comments?: { nodes: LinearComment[] };
};

const ISSUE_FIELDS = `id identifier title description url updatedAt
  state { name type } creator { id displayName name } assignee { id displayName name }
  labels { nodes { id name } }`;
const COMMENT_FIELDS = 'id body createdAt user { id displayName name } botActor { name }';

const CLOSED_TYPES = new Set(['completed', 'canceled']);

export class LinearClient implements TrackerClient {
  readonly provider = 'linear' as const;
  private teamId: string | null;
  private viewer: { id: string; displayName: string } | null = null;
  private states: Array<{ id: string; name: string; type: string }> | null = null;
  private labelIds = new Map<string, string>();

  constructor(private readonly opts: LinearClientOptions) {
    this.teamId = opts.ref.teamId ?? null;
  }

  private gql<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
    return this.opts.gql(query, variables) as Promise<T>;
  }

  async me(): Promise<{ id: string; displayName: string }> {
    if (!this.viewer) {
      const d = await this.gql<{ viewer: { id: string; displayName: string } }>(
        'query { viewer { id displayName } }',
      );
      this.viewer = d.viewer;
    }
    return this.viewer;
  }

  /** The bot's login, for the trigger policy (issues the bot opened are not taken as human requests). */
  async botLogin(): Promise<string> {
    return (await this.me()).displayName;
  }

  async team(): Promise<string> {
    if (this.teamId) return this.teamId;
    const d = await this.gql<{ teams: { nodes: Array<{ id: string; key: string }> } }>(
      'query($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id key } } }',
      { key: this.opts.ref.teamKey },
    );
    const t = d.teams.nodes[0];
    if (!t) throw new Error(`linear: no team with key ${this.opts.ref.teamKey}`);
    this.teamId = t.id;
    return t.id;
  }

  private async workflowStates() {
    if (!this.states) {
      const d = await this.gql<{
        team: { states: { nodes: Array<{ id: string; name: string; type: string }> } };
      }>('query($id: String!) { team(id: $id) { states { nodes { id name type } } } }', {
        id: await this.team(),
      });
      this.states = d.team.states.nodes;
    }
    return this.states;
  }

  private async userIsBot(u: LinearUser, botActor?: { name: string } | null): Promise<boolean> {
    if (botActor) return true;
    if (!u) return true;
    return u.id === (await this.me()).id || isBotLogin(u.displayName);
  }

  private async normalizeComment(issue: string, c: LinearComment): Promise<NormalizedComment> {
    return {
      id: c.id,
      issue,
      author: c.user?.displayName ?? c.botActor?.name ?? 'unknown',
      authorIsBot: await this.userIsBot(c.user, c.botActor),
      body: c.body,
      createdAt: c.createdAt,
    };
  }

  private async normalize(i: LinearIssue): Promise<NormalizedIssue> {
    const comments = [];
    for (const c of i.comments?.nodes ?? []) comments.push(await this.normalizeComment(i.id, c));
    return {
      provider: 'linear',
      externalId: i.id,
      externalKey: i.identifier,
      title: i.title,
      body: i.description ?? '',
      author: i.creator?.displayName ?? 'unknown',
      authorIsBot: await this.userIsBot(i.creator),
      labels: i.labels.nodes.map((l) => l.name),
      assignees: i.assignee ? [i.assignee.displayName] : [],
      state: CLOSED_TYPES.has(i.state.type) ? 'closed' : 'open',
      url: i.url,
      updatedAt: i.updatedAt,
      comments: comments.sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    };
  }

  async verify(): Promise<CheckResult[]> {
    const out: CheckResult[] = [];
    let me: { id: string; displayName: string };
    try {
      me = await this.me();
      out.push({ check: 'Token valid', ok: true, detail: `signed in as ${me.displayName}`, fix: null });
    } catch (err) {
      return [
        {
          check: 'Token valid',
          ok: false,
          detail: (err as Error).message,
          fix: 'Paste a new key or reconnect OAuth',
        },
      ];
    }
    let teamId: string;
    try {
      teamId = await this.team();
      const d = await this.gql<{ team: { key: string; members: { nodes: Array<{ id: string }> } } }>(
        'query($id: String!, $me: ID) { team(id: $id) { key members(filter: { id: { eq: $me } }) { nodes { id } } } }',
        { id: teamId, me: me.id },
      );
      const member = d.team.members.nodes.length > 0;
      out.push({
        check: 'Team',
        ok: member,
        detail: member ? `team ${d.team.key}` : `${me.displayName} is not a member of ${d.team.key}`,
        fix: member ? null : 'Add the bot to the team',
      });
      if (!member) return out;
    } catch (err) {
      out.push({ check: 'Team', ok: false, detail: (err as Error).message, fix: 'Add the bot to the team' });
      return out;
    }
    const names = new Set((await this.workflowStates()).map((s) => s.name));
    const missing = Object.entries(this.opts.statusMapping ?? {}).filter(([, name]) => !names.has(name));
    out.push({
      check: 'States mapped',
      ok: missing.length === 0,
      detail: missing.length
        ? `no workflow state named ${missing.map(([k, v]) => `"${v}" (for ${k})`).join(', ')}`
        : `${Object.keys(this.opts.statusMapping ?? {}).length} states mapped`,
      fix: missing.length ? 'Edit the mapping in Settings' : null,
    });
    try {
      await this.ensureLabels(factoryLabels(this.opts.triggerLabel ?? 'factory'));
      out.push({ check: 'Labels', ok: true, detail: `${this.labelIds.size} labels present`, fix: null });
    } catch (err) {
      out.push({
        check: 'Labels',
        ok: false,
        detail: (err as Error).message,
        fix: 'Grant label permissions',
      });
    }
    if (!this.opts.publicUrl || !this.opts.webhookSecret) {
      out.push({
        check: 'Webhook',
        ok: true,
        warning: true,
        detail: pollingDetail(this.opts.pollSeconds),
        fix: 'Expose FACTORY_PUBLIC_URL, or rely on polling',
      });
    } else {
      try {
        const d = await this.gql<{ webhookCreate: { success: boolean; webhook: { id: string } } }>(
          'mutation($input: WebhookCreateInput!) { webhookCreate(input: $input) { success webhook { id } } }',
          {
            input: {
              url: `${this.opts.publicUrl.replace(/\/$/, '')}/webhooks/linear`,
              teamId,
              resourceTypes: ['Issue', 'Comment'],
              secret: this.opts.webhookSecret,
              label: 'Software Factory',
            },
          },
        );
        // Linear has no ping; deliveries are verified when the first event arrives.
        out.push({
          check: 'Webhook',
          ok: d.webhookCreate.success,
          warning: true,
          detail: `webhook ${d.webhookCreate.webhook.id}`,
          fix: null,
        });
      } catch (err) {
        out.push({
          check: 'Webhook',
          ok: true,
          warning: true,
          detail: (err as Error).message,
          fix: 'Expose FACTORY_PUBLIC_URL, or rely on polling',
        });
      }
    }
    return out;
  }

  async ensureLabels(labels: LabelSpec[]): Promise<void> {
    const teamId = await this.team();
    const d = await this.gql<{ team: { labels: { nodes: Array<{ id: string; name: string }> } } }>(
      'query($id: String!) { team(id: $id) { labels(first: 250) { nodes { id name } } } }',
      { id: teamId },
    );
    for (const l of d.team.labels.nodes) this.labelIds.set(l.name, l.id);
    for (const l of labels) {
      if (this.labelIds.has(l.name)) continue;
      const r = await this.gql<{ issueLabelCreate: { issueLabel: { id: string } } }>(
        'mutation($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { success issueLabel { id } } }',
        { input: { name: l.name, color: `#${l.color}`, description: l.description, teamId } },
      );
      this.labelIds.set(l.name, r.issueLabelCreate.issueLabel.id);
    }
  }

  private async labelId(name: string): Promise<string> {
    if (!this.labelIds.has(name)) await this.ensureLabels([{ name, color: '6B7280', description: '' }]);
    return this.labelIds.get(name)!;
  }

  async getIssue(ref: ExternalRef): Promise<NormalizedIssue> {
    const d = await this.gql<{ issue: LinearIssue }>(
      `query($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} comments(first: 100) { nodes { ${COMMENT_FIELDS} } } } }`,
      { id: ref },
    );
    return this.normalize(d.issue);
  }

  async listIssuesUpdatedSince(cursor: string): Promise<{ issues: NormalizedIssue[]; cursor: string }> {
    const teamId = await this.team();
    const label = this.opts.triggerLabel ?? 'factory';
    const d = await this.gql<{ issues: { nodes: LinearIssue[] } }>(
      `query($filter: IssueFilter!) { issues(filter: $filter, first: 100, orderBy: updatedAt) { nodes { ${ISSUE_FIELDS} } } }`,
      {
        filter: {
          team: { id: { eq: teamId } },
          state: { type: { nin: ['completed', 'canceled'] } },
          or: [{ labels: { name: { eq: label } } }, { assignee: { isMe: { eq: true } } }],
          ...(cursor ? { updatedAt: { gt: cursor } } : {}),
        },
      },
    );
    const issues = [];
    for (const i of d.issues.nodes) issues.push(await this.normalize(i));
    issues.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    return { issues, cursor: issues.at(-1)?.updatedAt ?? cursor };
  }

  async listCommentsSince(ref: ExternalRef, cursor: string): Promise<NormalizedComment[]> {
    const d = await this.gql<{ comments: { nodes: LinearComment[] } }>(
      `query($filter: CommentFilter!) { comments(filter: $filter, first: 100) { nodes { ${COMMENT_FIELDS} } } }`,
      { filter: { issue: { id: { eq: ref } }, ...(cursor ? { createdAt: { gt: cursor } } : {}) } },
    );
    const out = [];
    for (const c of d.comments.nodes) out.push(await this.normalizeComment(ref, c));
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** Section 7.5: a non-guest, active member of the bound team. */
  async actorCanCommand(login: string): Promise<boolean> {
    const d = await this.gql<{ team: { members: { nodes: Array<{ guest: boolean; active: boolean }> } } }>(
      'query($id: String!, $login: String) { team(id: $id) { members(filter: { displayName: { eq: $login } }) { nodes { guest active } } } }',
      { id: await this.team(), login },
    );
    return d.team.members.nodes.some((m) => !m.guest && m.active);
  }

  verifyWebhook(headers: Headers, rawBody: Buffer) {
    if (!this.opts.webhookSecret) return { ok: false, deliveryId: '', eventType: '' };
    return verifyLinearSignature(this.opts.webhookSecret, headers, rawBody);
  }

  private async update(id: string, input: Record<string, unknown>): Promise<void> {
    await this.gql(
      'mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }',
      {
        id,
        input,
      },
    );
  }

  private async stateOf(pick: (s: { name: string; type: string }) => boolean, what: string): Promise<string> {
    const s = (await this.workflowStates()).find(pick);
    if (!s) throw new Error(`linear: no workflow state for ${what}`);
    return s.id;
  }

  async apply(op: OutboxOp): Promise<ApplyResult> {
    const r = (v: unknown) => String(v);
    switch (op.op) {
      case 'comment.upsert': {
        if (op.existing) {
          await this.gql(
            'mutation($id: String!, $input: CommentUpdateInput!) { commentUpdate(id: $id, input: $input) { success } }',
            {
              id: op.existing,
              input: { body: op.body },
            },
          );
          return { externalId: op.existing };
        }
        const d = await this.gql<{ commentCreate: { comment: { id: string } } }>(
          'mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }',
          { input: { issueId: r(op.issue), body: op.body } },
        );
        return { externalId: d.commentCreate.comment.id };
      }
      case 'issue.labels.set': {
        const current = await this.getIssue(r(op.issue));
        const names = mergeLabels(current.labels, op.labels);
        const ids = [];
        for (const n of names) ids.push(await this.labelId(n));
        await this.update(r(op.issue), { labelIds: ids });
        return {};
      }
      case 'issue.status.set':
        await this.update(r(op.issue), {
          stateId: await this.stateOf((s) => s.name === op.status, op.status),
        });
        return {};
      case 'issue.create': {
        if (op.existing) return { externalId: op.existing };
        const labelIds = [];
        for (const n of op.labels) labelIds.push(await this.labelId(n));
        const d = await this.gql<{ issueCreate: { issue: { id: string; identifier: string; url: string } } }>(
          'mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url } } }',
          {
            input: {
              teamId: await this.team(),
              title: op.title,
              description: op.body,
              labelIds,
              ...(op.parent ? { parentId: r(op.parent) } : {}),
            },
          },
        );
        const i = d.issueCreate.issue;
        return { externalId: i.id, number: i.identifier, url: i.url };
      }
      case 'subissue.link':
        await this.update(r(op.child), { parentId: r(op.parent) });
        return {};
      case 'relation.blocks':
        await this.gql(
          'mutation($input: IssueRelationCreateInput!) { issueRelationCreate(input: $input) { success } }',
          {
            input: { issueId: r(op.blocker), relatedIssueId: r(op.blocked), type: 'blocks' },
          },
        );
        return {};
      case 'issue.close':
        await this.update(r(op.issue), {
          stateId: await this.stateOf(
            (s) => s.type === (op.reason === 'completed' ? 'completed' : 'canceled'),
            op.reason,
          ),
        });
        return {};
      case 'issue.reopen':
        await this.update(r(op.issue), {
          stateId: await this.stateOf((s) => s.type === 'unstarted' || s.type === 'backlog', 'reopen'),
        });
        return {};
      case 'cycle.assign': {
        const d = await this.gql<{
          cycles: { nodes: Array<{ id: string; startsAt: string; endsAt: string }> };
        }>(
          'query($filter: CycleFilter!) { cycles(filter: $filter, first: 50) { nodes { id startsAt endsAt } } }',
          { filter: { team: { id: { eq: await this.team() } }, endsAt: { gte: op.dueOn } } },
        );
        const cycle = d.cycles.nodes
          .filter((c) => c.startsAt.slice(0, 10) <= op.dueOn)
          .sort((a, b) => a.startsAt.localeCompare(b.startsAt))[0];
        if (cycle) await this.update(r(op.issue), { cycleId: cycle.id });
        return cycle ? { externalId: cycle.id } : {};
      }
      case 'milestone.upsert':
        // Linear plans by cycles here (docs/decisions/0006): the due date goes through cycle.assign.
        return {};
      case 'pr.merge':
        throw new Error('pr.merge goes to the code host (GitHub), not to Linear');
      case 'pr.upsert': {
        // The PR lives on the code host; Linear gets it as a link (attachments are unique per issue and URL).
        if (!op.url) return {};
        const d = await this.gql<{ attachmentCreate: { attachment: { id: string } } }>(
          'mutation($input: AttachmentCreateInput!) { attachmentCreate(input: $input) { success attachment { id } } }',
          { input: { issueId: r(op.issue), title: op.title, url: op.url } },
        );
        return { externalId: d.attachmentCreate.attachment.id };
      }
    }
  }
}
