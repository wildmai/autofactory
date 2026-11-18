// Docs/decisions/0058: the conversation about work, kept apart from the channels it travels on. Three events, whatever
// the channel:
//
//   issue.requested    a person asked for work (a Feishu message, the console's form): the factory opens the issue
//   message.received   a person said something about a work item (an issue comment, a Feishu reply, a console reply)
//   message.posted     the factory said something to people about a work item (a person-facing comment on the issue)
//
// Docs/decisions/0060: a message that names no work item ("what are you working on?") is `message.received` with no
// work item. The liaison answers it about the project as a whole, and opens an issue when it asks for work.
//
// Channels (channels/*.ts) are adapters: they turn their own input into these calls and deliver posted messages where
// people are. The tracker is the record: every message from elsewhere is mirrored onto the issue. Every message in or
// out, on every channel, is a `channel_messages` row, so a work item's whole conversation is one query.
import { createHash } from 'node:crypto';
import {
  type Db,
  and,
  appendEvent,
  asc,
  channelMessages,
  desc,
  eq,
  isNull,
  newId,
  notInArray,
  or,
  workItems,
} from '@factory/db';
import { type Provider, marker, parseCommands, parseMarker } from '@factory/trackers';
import {
  CHANNEL_LABEL,
  type ChannelName,
  REQUEST_CHANNELS,
  type RequestChannel,
  type RequestOrigin,
  isTrackerChannel,
} from './channels/channel';
import { applyCommand } from './commands';
import { type AppContext, issueProvider, loadProject } from './context';
import type { InteractData } from './interaction';
import { enqueueOutbox } from './outbox';
import { personFor } from './people';
import { ASKING_STATES, queueLearn } from './preferences';

// Outbound --------------------------------------------------------------------------------------------------------

/** Comment templates that ask or tell a person (`${item}:comment:<template>:…`), and other person-facing kinds. */
const ATTENTION = new Set([
  // Docs/decisions/0060: the watchers' messages.
  'reminder',
  'proceeding',
  'ci',
  'stale',
  'questions',
  'clarify',
  'ask_type',
  'escalation',
  'approval',
  'no_change',
  'rejected',
  'pr_closed',
  'done',
  'cancelled',
  'paused',
  'resumed',
  'answer',
  'reply',
  // Docs/decisions/0080: a call waits for a person's approval.
  'tool_approval',
]);
const KINDS = new Set(['preferences', 'autonomy', 'command']);

/**
 * Whether a comment the factory sent is a message to people, from its outbox idempotency key. Progress noise
 * (picked-up, triage, labels, phase comments) is not; the plan comment is, as `plan`.
 */
export function messageOf(key: string): { workItemId: string; kind: 'attention' | 'plan' } | null {
  const [itemId, kind, template] = key.split(':');
  if (!itemId || !/^[0-9a-f-]{36}$/.test(itemId) || !kind) return null;
  if (KINDS.has(kind)) return { workItemId: itemId, kind: 'attention' };
  if (kind === 'plan-comment') return { workItemId: itemId, kind: 'plan' };
  if (kind !== 'comment' || !template) return null;
  return ATTENTION.has(template) ? { workItemId: itemId, kind: 'attention' } : null;
}

/** The comment body as message text: the factory marker removed. */
export const chatText = (body: string): string => body.replace(/^<!-- factory:v1 [^>]*-->\n?/gm, '').trim();

/**
 * One message's key on every channel that carries it, derived from the outbox key. Feishu keeps one message per
 * idempotency key of at most 50 characters, so the same key is safe to send there.
 */
export const messageKey = (key: string): string =>
  `af-${createHash('sha256').update(key).digest('hex').slice(0, 40)}`;

/**
 * The tracker sent a comment (`text` with links resolved). When it speaks to people, it is a message: recorded on
 * the tracker's channel, delivered to every other channel the project uses, and a `message.posted` event. Returns
 * the channels it went to, or null when it is not a message or was posted before.
 */
export async function postMessage(
  ctx: AppContext,
  sent: { projectId: string; provider: Provider; idempotencyKey: string },
  body: string,
): Promise<string[] | null> {
  const m = messageOf(sent.idempotencyKey);
  if (!m) return null;
  const [item] = await ctx.db.select().from(workItems).where(eq(workItems.id, m.workItemId));
  if (!item) return null;
  const text = chatText(body);
  const recorded = await ctx.db
    .insert(channelMessages)
    .values({
      id: newId(),
      projectId: sent.projectId,
      workItemId: item.id,
      channel: sent.provider,
      direction: 'out',
      chatId: item.externalId,
      text,
      idempotencyKey: messageKey(sent.idempotencyKey),
      status: 'sent',
    })
    .onConflictDoNothing()
    .returning({ id: channelMessages.id });
  if (!recorded.length) return null;
  const { config } = await loadProject(ctx.db, sent.projectId);
  const message = { workItemId: item.id, kind: m.kind, text, key: sent.idempotencyKey };
  const channels: string[] = [sent.provider];
  for (const c of ctx.channels ?? [])
    if (c.deliver && (await c.deliver(ctx, config, sent.projectId, message))) channels.push(c.name);
  await appendEvent(ctx.db, {
    projectId: sent.projectId,
    workItemId: item.id,
    type: 'message.posted',
    data: { kind: m.kind, key: sent.idempotencyKey, channels },
  });
  ctx.notify();
  return channels;
}

// Inbound: messages about a work item -----------------------------------------------------------------------------

export type IncomingMessage = {
  workItemId: string;
  channel: ChannelName;
  /** The channel's id for the message, unique on that channel: a message is handled once however often it arrives. */
  messageId: string;
  /** The chat (Feishu), the issue (trackers) or `console`. */
  chatId: string;
  rootMessageId?: string | null;
  author: { id: string; name: string | null };
  text: string;
  /** Whether the person may command the factory: write access on the tracker, Feishu's allowed list, the console. */
  canCommand: () => Promise<boolean>;
};
export type ReceiveResult = 'duplicate' | 'no_item' | 'comment' | 'commands';

const nameOf = (a: { id: string; name: string | null }) => a.name ?? a.id;

/**
 * A person's message about a work item, from any channel: `/factory` lines run as commands, anything else is
 * `comment.added` (it answers needs_info, and in an asking state may become a preference, 0048). From a channel other
 * than the tracker, it is mirrored onto the issue so the issue keeps the whole conversation.
 */
export async function receiveMessage(ctx: AppContext, msg: IncomingMessage): Promise<ReceiveResult> {
  const [item] = await ctx.db.select().from(workItems).where(eq(workItems.id, msg.workItemId));
  if (!item) return 'no_item';
  const { config } = await loadProject(ctx.db, item.projectId);
  // Docs/decisions/0060: one name for a person on every channel.
  const m = {
    ...msg,
    author: {
      id: msg.author.id,
      name: personFor(config, msg.channel, msg.author.id)?.name ?? msg.author.name,
    },
  };
  const recorded = await ctx.db
    .insert(channelMessages)
    .values({
      id: newId(),
      projectId: item.projectId,
      workItemId: item.id,
      channel: m.channel,
      direction: 'in',
      chatId: m.chatId,
      messageId: m.messageId,
      rootMessageId: m.rootMessageId ?? m.messageId,
      authorId: m.author.id,
      authorName: m.author.name,
      text: m.text,
      status: 'handled',
    })
    .onConflictDoNothing()
    .returning({ id: channelMessages.id });
  if (!recorded.length) return 'duplicate';

  const tracker = isTrackerChannel(m.channel);
  const who = nameOf(m.author);
  // The tracker keeps its own login as the actor; elsewhere the actor says where the person wrote.
  const actor = tracker ? m.author.id : `${who} (${CHANNEL_LABEL[m.channel]})`;
  const sourceId = tracker ? m.messageId : `${m.channel}:${m.messageId}`;
  if (!tracker)
    // Mirrored as the factory's comment, so it is not read back from the issue as a second message.
    await enqueueOutbox(ctx.db, {
      projectId: item.projectId,
      provider: item.provider as Provider,
      op: {
        op: 'comment.upsert',
        issue: item.externalId,
        body: `${marker('relay', { channel: m.channel, message: m.messageId })}\n**${who}** on ${CHANNEL_LABEL[m.channel]}:\n\n${m.text}`,
      },
      idempotencyKey: `${item.id}:relay:${m.messageId}`,
    });
  await appendEvent(ctx.db, {
    projectId: item.projectId,
    workItemId: item.id,
    type: 'message.received',
    data: { channel: m.channel, message: m.messageId, author: who },
  });

  const commands = config.sync.comment_commands ? parseCommands(m.text) : [];
  if (commands.length) {
    const canCommand = await m.canCommand().catch(() => false);
    for (const [i, parsed] of commands.entries()) {
      const [fresh] = await ctx.db.select().from(workItems).where(eq(workItems.id, item.id));
      await applyCommand(ctx, {
        item: fresh ?? item,
        actor,
        sourceId: commands.length > 1 ? `${sourceId}#${i}` : sourceId,
        parsed,
        hasWriteAccess: canCommand,
        reply: true,
      });
    }
    ctx.notify();
    return 'commands';
  }
  // Only people who may command the factory are answered or learned from: a stranger's comment never spends the
  // project's budget or becomes a project preference (0048).
  const trusted = await m.canCommand().catch(() => false);
  // A reply to a question or an escalation may decide something for later work too.
  if (ASKING_STATES.has(item.state) && trusted)
    await queueLearn(ctx, item, { commentId: sourceId, author: who, body: m.text, kind: 'reply' });
  await ctx.engine.workItem(item.id, { type: 'comment.added', authorIsBot: false });
  // Docs/decisions/0059: needs_info takes any reply as the answer (triage runs again); anywhere else the interaction
  // layer reads it, answers, and acts on what it asks.
  if (trusted && item.state !== 'needs_info') {
    // Docs/decisions/0079: waiting for the liaison, which answers it with any other message still waiting on the item.
    await ctx.db
      .update(channelMessages)
      .set({ liaison: 'waiting' })
      .where(eq(channelMessages.id, recorded[0]!.id));
    await ctx.queue.send(
      'interact',
      {
        workItemId: item.id,
        channel: m.channel,
        messageId: m.messageId,
        actor,
        canCommand: true,
      } satisfies InteractData,
      { singletonKey: `interact:${m.channel}:${m.messageId}` },
    );
  }
  ctx.notify();
  return 'comment';
}

/** A message to the factory that names no work item (docs/decisions/0060). */
export type ProjectMessage = {
  projectId: string;
  channel: RequestChannel;
  messageId: string;
  chatId: string;
  /** The thread it is in: the first message of an exchange, or this one. */
  rootMessageId: string | null;
  author: { id: string; name: string | null };
  text: string;
  /** Whether it may become an issue (Feishu: `channels.feishu.intake`). */
  canRequest: boolean;
};

/**
 * Docs/decisions/0060: the conversation without a work item. Only people who may command the factory get here (the
 * channel checked); the liaison answers about the project and opens an issue when the message asks for work.
 */
export async function askFactory(ctx: AppContext, msg: ProjectMessage): Promise<'asked' | 'duplicate'> {
  const { config } = await loadProject(ctx.db, msg.projectId);
  const m = {
    ...msg,
    author: {
      id: msg.author.id,
      name: personFor(config, msg.channel, msg.author.id)?.name ?? msg.author.name,
    },
  };
  const recorded = await ctx.db
    .insert(channelMessages)
    .values({
      id: newId(),
      projectId: m.projectId,
      workItemId: null,
      channel: m.channel,
      direction: 'in',
      chatId: m.chatId,
      messageId: m.messageId,
      rootMessageId: m.rootMessageId ?? m.messageId,
      authorId: m.author.id,
      authorName: m.author.name,
      text: m.text,
      status: 'handled',
      liaison: 'waiting',
    })
    .onConflictDoNothing()
    .returning({ id: channelMessages.id });
  if (!recorded.length) return 'duplicate';
  const who = nameOf(m.author);
  await appendEvent(ctx.db, {
    projectId: m.projectId,
    type: 'message.received',
    data: { channel: m.channel, message: m.messageId, author: who },
  });
  await ctx.queue.send(
    'interact',
    {
      projectId: m.projectId,
      workItemId: null,
      channel: m.channel,
      messageId: m.messageId,
      actor: `${who} (${CHANNEL_LABEL[m.channel]})`,
      canCommand: true,
      canRequest: m.canRequest,
      // The console's chat has no threads: it is one conversation, so its messages take one lane (0079, 0086).
      thread: m.channel === 'console' ? `chat:${m.chatId}` : (m.rootMessageId ?? m.messageId),
    } satisfies InteractData,
    { singletonKey: `interact:${m.channel}:${m.messageId}` },
  );
  ctx.notify();
  return 'asked';
}

/**
 * The project-level exchange a channel message continues: the ledger row of a message to the factory that named no
 * work item, by its id (a Feishu thread's root). Null when the message is not one.
 */
export async function projectExchange(db: Db, projectId: string, channel: string, messageId: string) {
  const [row] = await db
    .select()
    .from(channelMessages)
    .where(
      and(
        eq(channelMessages.projectId, projectId),
        eq(channelMessages.channel, channel),
        eq(channelMessages.messageId, messageId),
        eq(channelMessages.direction, 'in'),
        isNull(channelMessages.workItemId),
      ),
    );
  return row && row.status === 'handled' ? row : null;
}

/**
 * The one work item of the project a message names (`#12`, `GH #12`, `STO-91`), or null when it names none or several.
 * Docs/decisions/0059: a top-level message about existing work is a message to that work, not a new request.
 */
export async function itemNamed(db: Db, projectId: string, text: string) {
  const github = new Set([...text.matchAll(/(?:^|[^\w/])(?:GH\s*)?#(\d+)\b/gi)].map((m) => m[1]!));
  const keys = new Set([...text.matchAll(/\b([A-Z][A-Z0-9]{1,9}-\d+)\b/g)].map((m) => m[1]!.toUpperCase()));
  if (!github.size && !keys.size) return null;
  const items = await db.select().from(workItems).where(eq(workItems.projectId, projectId));
  const named = items.filter((i) =>
    i.provider === 'github' ? github.has(i.externalId) : keys.has(i.externalKey.toUpperCase()),
  );
  return named.length === 1 ? named[0]! : null;
}

// Inbound: requests for work --------------------------------------------------------------------------------------

export type IssueRequest = {
  projectId: string;
  origin: RequestOrigin;
  requester: { id: string; name: string | null };
  /** What the person wrote, as the ledger keeps it. */
  text: string;
  title: string;
  body: string;
  /** The message is in the ledger already (the liaison read it first, docs/decisions/0060). */
  recorded?: boolean;
};

/**
 * A person asked for work on a channel: the factory opens the issue on the project's tracker (an outbox row), with the
 * trigger label and a `kind=channel` marker that intake trusts only when the factory's own login wrote the issue.
 * Returns the request's ledger id, or null when this message was handled before.
 */
export async function requestIssue(
  ctx: AppContext,
  req: IssueRequest,
): Promise<{ requestId: string; provider: Provider } | null> {
  const { config } = await loadProject(ctx.db, req.projectId);
  const provider = issueProvider(config);
  if (!provider) throw new Error('the project has no GitHub or Linear binding');
  const recorded = req.recorded
    ? await ctx.db
        .update(channelMessages)
        .set({ note: 'opened an issue' })
        .where(
          and(
            eq(channelMessages.projectId, req.projectId),
            eq(channelMessages.channel, req.origin.channel),
            eq(channelMessages.messageId, req.origin.message),
            isNull(channelMessages.note),
          ),
        )
        .returning({ id: channelMessages.id })
    : await ctx.db
        .insert(channelMessages)
        .values({
          id: newId(),
          projectId: req.projectId,
          channel: req.origin.channel,
          direction: 'in',
          chatId: req.origin.chat ?? req.origin.channel,
          messageId: req.origin.message,
          rootMessageId: req.origin.message,
          authorId: req.requester.id,
          authorName: req.requester.name,
          text: req.text,
          status: 'handled',
          note: 'opened an issue',
        })
        .onConflictDoNothing()
        .returning({ id: channelMessages.id });
  if (!recorded.length) return null;
  const requestId = recorded[0]!.id;
  const who = nameOf(req.requester);
  const label = CHANNEL_LABEL[req.origin.channel];
  await enqueueOutbox(ctx.db, {
    projectId: req.projectId,
    provider,
    op: {
      op: 'issue.create',
      title: req.title,
      body: [
        marker('channel', {
          channel: req.origin.channel,
          ...(req.origin.chat ? { chat: req.origin.chat } : {}),
          message: req.origin.message,
        }),
        req.body,
        '',
        `_Requested on ${label} by ${who}._`,
      ].join('\n'),
      labels: [config.triggers.label],
    },
    idempotencyKey: `${req.origin.channel}-intake:${req.origin.message}`,
    // Once the issue exists, the sender ingests it right away instead of waiting for a webhook or the poll.
    link: { entityType: 'channel_request', entityId: requestId },
  });
  await appendEvent(ctx.db, {
    projectId: req.projectId,
    type: 'issue.requested',
    data: { channel: req.origin.channel, by: who, title: req.title, request: requestId, provider },
  });
  ctx.notify();
  return { requestId, provider };
}

/** The request an issue was opened for, from its marker; intake trusts it only when the factory wrote the issue. */
export function channelRequest(body: string): RequestOrigin | null {
  const m = parseMarker(body);
  if (m?.kind !== 'channel' || !m.attrs.message) return null;
  const channel = m.attrs.channel as RequestChannel;
  if (!(REQUEST_CHANNELS as readonly string[]).includes(channel)) return null;
  // A chat channel answers in the request's chat, so it needs one.
  if (channel === 'feishu' && !m.attrs.chat) return null;
  return { channel, message: m.attrs.message, ...(m.attrs.chat ? { chat: m.attrs.chat } : {}) };
}

/** A requested issue became a work item: the request joins its conversation, and its channel tells the requester. */
export async function requestPickedUp(
  ctx: AppContext,
  item: { id: string; projectId: string; externalKey: string; url: string },
  origin: RequestOrigin,
): Promise<void> {
  await ctx.db
    .update(channelMessages)
    .set({ workItemId: item.id })
    .where(and(eq(channelMessages.channel, origin.channel), eq(channelMessages.messageId, origin.message)));
  await ctx.channels?.find((c) => c.name === origin.channel)?.pickedUp?.(ctx, item, origin);
}

// Reading the conversation ----------------------------------------------------------------------------------------

/**
 * The item's comments from people, wherever they wrote them: the issue's (not the factory's own, which include the
 * mirrored replies) and every other channel's from the ledger, in time order. Every briefing reads comments through
 * this; the briefing fences them like issue comments.
 */
export async function peopleComments(
  db: Db,
  workItemId: string,
  issueComments: ReadonlyArray<{ author: string; authorIsBot: boolean; body: string; createdAt: string }>,
): Promise<Array<{ author: string; body: string; createdAt: string }>> {
  const [item] = await db
    .select({ projectId: workItems.projectId, provider: workItems.provider })
    .from(workItems)
    .where(eq(workItems.id, workItemId))
    .catch(() => []);
  const config = item
    ? await loadProject(db, item.projectId)
        .then((p) => p.config)
        .catch(() => null)
    : null;
  // Docs/decisions/0060: a login linked to a person shows as `Alice (@alice)`.
  const named = (login: string) => {
    const p = config && item ? personFor(config, item.provider, login) : null;
    return p ? `${p.name} (@${login})` : login;
  };
  const tracker = issueComments
    .filter((c) => !c.authorIsBot)
    .map((c) => ({ author: named(c.author), body: c.body, createdAt: c.createdAt }));
  const elsewhere = await db
    .select()
    .from(channelMessages)
    .where(
      and(
        eq(channelMessages.workItemId, workItemId),
        eq(channelMessages.direction, 'in'),
        eq(channelMessages.status, 'handled'),
        // The issue's own comments come from the tracker above, read fresh.
        notInArray(channelMessages.channel, ['github', 'linear']),
      ),
    )
    .orderBy(asc(channelMessages.createdAt))
    .catch(() => []);
  const chat = elsewhere.map((r) => ({
    author: `${r.authorName ?? r.authorId ?? 'someone'} (${CHANNEL_LABEL[r.channel as ChannelName] ?? r.channel})`,
    body: r.text,
    createdAt: r.createdAt.toISOString(),
  }));
  return [...tracker, ...chat].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export type ConversationEntry =
  | {
      id: string;
      from: 'factory';
      text: string;
      at: string;
      /** Every channel the message went to, and how far it got there. */
      deliveries: Array<{ channel: string; status: string; note: string | null }>;
    }
  | {
      id: string;
      from: 'person';
      channel: string;
      author: string;
      text: string;
      at: string;
      /** Set on the message that asked for the work: `opened an issue`. */
      note: string | null;
    };

/** A work item's conversation for the console: what the factory said (once, with its deliveries) and what people said. */
export async function conversationOf(db: Db, workItemId: string): Promise<ConversationEntry[]> {
  const rows = await db
    .select()
    .from(channelMessages)
    .where(
      and(
        eq(channelMessages.workItemId, workItemId),
        or(eq(channelMessages.direction, 'out'), eq(channelMessages.status, 'handled')),
      ),
    )
    .orderBy(asc(channelMessages.createdAt));
  return entriesOf(rows);
}

/**
 * Docs/decisions/0060: the project's conversation that names no work item, on every channel, newest `limit` entries
 * in time order. A message that became an issue moves to that item's conversation.
 */
export async function projectConversation(
  db: Db,
  projectId: string,
  limit = 40,
): Promise<ConversationEntry[]> {
  const rows = await db
    .select()
    .from(channelMessages)
    .where(
      and(
        eq(channelMessages.projectId, projectId),
        isNull(channelMessages.workItemId),
        or(eq(channelMessages.direction, 'out'), eq(channelMessages.status, 'handled')),
      ),
    )
    .orderBy(desc(channelMessages.createdAt))
    .limit(limit);
  return entriesOf(rows.reverse());
}

function entriesOf(rows: Array<typeof channelMessages.$inferSelect>): ConversationEntry[] {
  const out: ConversationEntry[] = [];
  const byKey = new Map<string, Extract<ConversationEntry, { from: 'factory' }>>();
  for (const r of rows) {
    if (r.direction === 'in') {
      out.push({
        id: r.id,
        from: 'person',
        channel: r.channel,
        author: r.authorName ?? r.authorId ?? 'someone',
        text: r.text,
        at: r.createdAt.toISOString(),
        note: r.note,
      });
      continue;
    }
    const delivery = { channel: r.channel, status: r.status, note: r.note };
    const same = r.idempotencyKey ? byKey.get(r.idempotencyKey) : undefined;
    if (same) {
      same.deliveries.push(delivery);
      // The tracker's copy is the record; a channel's copy may carry a header.
      if (isTrackerChannel(r.channel)) same.text = r.text;
      continue;
    }
    const entry = {
      id: r.id,
      from: 'factory' as const,
      text: r.text,
      at: r.createdAt.toISOString(),
      deliveries: [delivery],
    };
    if (r.idempotencyKey) byKey.set(r.idempotencyKey, entry);
    out.push(entry);
  }
  return out;
}
