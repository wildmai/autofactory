// Docs/decisions/0054: Feishu as a channel for everything that needs a person. What the factory asks or reports on an
// issue also goes to the project's Feishu chat, in one thread per work item; a reply there from an allowed person is a
// comment on the item (answers, `/factory` commands, approvals), mirrored onto the issue; and a top-level message that
// mentions the bot opens an issue. Every message in or out is a `channel_messages` row: one ledger for all channels.
import { createHash } from 'node:crypto';
import {
  type Db,
  and,
  appendEvent,
  asc,
  channelMessages,
  channelThreads,
  eq,
  newId,
  projects,
  workItems,
} from '@factory/db';
import type { FactoryConfig } from '@factory/registry';
import { type Provider, marker, parseCommands, parseMarker } from '@factory/trackers';
import { applyCommand } from '../commands';
import { type AppContext, configOf, loadProject } from '../context';
import { enqueueOutbox } from '../outbox';
import { ASKING_STATES, queueLearn } from '../preferences';
import { FeishuEvent, type Lark, plainText } from './lark';

export const CHANNEL = 'feishu';

/** Comments whose outbox key names one of these go to Feishu (`${item}:comment:<template>:…` or `${item}:<kind>:…`). */
const ATTENTION = new Set([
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
]);
const KINDS = new Set(['preferences', 'autonomy', 'command']);

/** The work item and whether to forward, from a sent comment's outbox idempotency key; null when it is not one. */
export function forwardable(
  key: string,
  forward: FactoryConfig['channels']['feishu']['forward'],
): { workItemId: string } | null {
  const [itemId, kind, template] = key.split(':');
  if (!itemId || !/^[0-9a-f-]{36}$/.test(itemId) || !kind) return null;
  if (KINDS.has(kind) || (forward === 'all' && kind === 'plan-comment')) return { workItemId: itemId };
  if (kind !== 'comment' || !template) return null;
  return ATTENTION.has(template) ? { workItemId: itemId } : null;
}

/** The comment body as chat text: the factory marker removed. */
export const chatText = (body: string): string => body.replace(/^<!-- factory:v1 [^>]*-->\n?/gm, '').trim();

/** Feishu keeps one message per idempotency key of at most 50 characters. */
export const sendKey = (key: string): string =>
  `af-${createHash('sha256').update(key).digest('hex').slice(0, 40)}`;

export function feishuConfig(config: FactoryConfig) {
  const f = config.channels.feishu;
  return f.enabled && f.chat_id ? f : null;
}

/** After the outbox sent a comment: queue it for the item's Feishu thread when the project uses Feishu. */
export async function forwardSent(
  ctx: AppContext,
  row: { projectId: string; idempotencyKey: string },
  body: string,
): Promise<boolean> {
  if (!ctx.lark) return false;
  const { project } = await loadProject(ctx.db, row.projectId);
  const f = feishuConfig(configOf(project));
  if (!f) return false;
  const target = forwardable(row.idempotencyKey, f.forward);
  if (!target) return false;
  await queueChannel(ctx, project.id, target.workItemId, chatText(body), row.idempotencyKey);
  return true;
}

export type ChannelJobData = { workItemId: string; key: string };

/** Records the outgoing message and queues its delivery (a job: never inline, section 3). */
export async function queueChannel(
  ctx: AppContext,
  projectId: string,
  workItemId: string,
  text: string,
  key: string,
): Promise<void> {
  const [project] = await ctx.db.select().from(projects).where(eq(projects.id, projectId));
  const chatId = project ? configOf(project).channels.feishu.chat_id : '';
  const inserted = await ctx.db
    .insert(channelMessages)
    .values({
      id: newId(),
      projectId,
      workItemId,
      channel: CHANNEL,
      direction: 'out',
      chatId,
      text,
      idempotencyKey: sendKey(key),
      status: 'queued',
    })
    .onConflictDoNothing()
    .returning({ id: channelMessages.id });
  if (!inserted.length) return;
  await ctx.queue.send('channel', { workItemId, key: sendKey(key) } satisfies ChannelJobData, {
    singletonKey: `channel:${sendKey(key)}`,
  });
}

/** Sends one queued message: the first of an item starts its thread, later ones reply in it. Retried safely by key. */
export async function channelJob(ctx: AppContext, d: ChannelJobData): Promise<void> {
  if (!ctx.lark) return;
  const [msg] = await ctx.db
    .select()
    .from(channelMessages)
    .where(and(eq(channelMessages.channel, CHANNEL), eq(channelMessages.idempotencyKey, d.key)));
  if (!msg || msg.status === 'sent') return;
  const [item] = await ctx.db.select().from(workItems).where(eq(workItems.id, d.workItemId));
  if (!item) return;
  const thread = await threadOf(ctx.db, item.id);
  try {
    let messageId: string | undefined;
    if (thread) {
      const r = await ctx.lark.run<{ message_id?: string }>(
        [
          'im',
          '+messages-reply',
          '--message-id',
          thread.rootMessageId,
          '--reply-in-thread',
          '--markdown',
          '-',
          '--idempotency-key',
          d.key,
        ],
        msg.text,
      );
      messageId = r?.message_id;
    } else {
      const text = `**${item.externalKey}** ${item.title}\n${item.url}\n\n${msg.text}`;
      const r = await ctx.lark.run<{ message_id?: string }>(
        ['im', '+messages-send', '--chat-id', msg.chatId, '--markdown', '-', '--idempotency-key', d.key],
        text,
      );
      messageId = r?.message_id;
      if (!messageId) throw new Error('Feishu returned no message_id for a new thread');
      await ctx.db
        .insert(channelThreads)
        .values({
          id: newId(),
          projectId: item.projectId,
          workItemId: item.id,
          channel: CHANNEL,
          chatId: msg.chatId,
          rootMessageId: messageId,
        })
        .onConflictDoNothing();
    }
    await ctx.db
      .update(channelMessages)
      .set({
        status: 'sent',
        messageId: messageId ?? null,
        rootMessageId: thread?.rootMessageId ?? messageId ?? null,
      })
      .where(eq(channelMessages.id, msg.id));
  } catch (err) {
    await ctx.db
      .update(channelMessages)
      .set({ status: 'failed', note: String((err as Error).message).slice(0, 500) })
      .where(eq(channelMessages.id, msg.id));
    throw err;
  }
  ctx.notify();
}

export async function threadOf(db: Db, workItemId: string) {
  const [t] = await db
    .select()
    .from(channelThreads)
    .where(and(eq(channelThreads.workItemId, workItemId), eq(channelThreads.channel, CHANNEL)));
  return t ?? null;
}

/** Messages people wrote about the item in Feishu, oldest first, for briefings (they are the item's comments too). */
export async function channelComments(
  db: Db,
  workItemId: string,
): Promise<Array<{ author: string; body: string; createdAt: string }>> {
  const rows = await db
    .select()
    .from(channelMessages)
    .where(
      and(
        eq(channelMessages.workItemId, workItemId),
        eq(channelMessages.direction, 'in'),
        eq(channelMessages.status, 'handled'),
      ),
    )
    .orderBy(asc(channelMessages.createdAt));
  return rows.map((r) => ({
    author: `${r.authorName ?? r.authorId ?? 'someone'} (Feishu)`,
    body: r.text,
    createdAt: r.createdAt.toISOString(),
  }));
}

/**
 * The item's comments from people, wherever they wrote them: the issue's (not the factory's own, which include the
 * mirrored Feishu replies) and the Feishu thread's, in time order. Every briefing reads comments through this.
 */
export async function peopleComments(
  db: Db,
  workItemId: string,
  issueComments: ReadonlyArray<{ author: string; authorIsBot: boolean; body: string; createdAt: string }>,
): Promise<Array<{ author: string; body: string; createdAt: string }>> {
  const tracker = issueComments
    .filter((c) => !c.authorIsBot)
    .map((c) => ({ author: c.author, body: c.body, createdAt: c.createdAt }));
  const chat = await channelComments(db, workItemId).catch(() => []);
  return [...tracker, ...chat].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export type InboundResult =
  | 'duplicate'
  | 'not_a_project_chat'
  | 'not_a_person'
  | 'not_allowed'
  | 'not_a_factory_thread'
  | 'ignored'
  | 'comment'
  | 'commands'
  | 'issue_requested';

/**
 * The project a message is for: the one whose thread it replies in; else, in a group, the project that names the chat;
 * in a direct chat with the bot, the one project that lists the sender (a person on several must write in a thread).
 */
async function projectFor(ctx: AppContext, e: FeishuEvent) {
  const root = e.root_id || null;
  const [thread] = root
    ? await ctx.db
        .select()
        .from(channelThreads)
        .where(
          and(
            eq(channelThreads.channel, CHANNEL),
            eq(channelThreads.chatId, e.chat_id),
            eq(channelThreads.rootMessageId, root),
          ),
        )
    : [];
  const all = (await ctx.db.select().from(projects)).filter((p) => feishuConfig(configOf(p)));
  if (thread) return { project: all.find((p) => p.id === thread.projectId) ?? null, thread };
  if (e.chat_type === 'group')
    return {
      project: all.find((p) => configOf(p).channels.feishu.chat_id === e.chat_id) ?? null,
      thread: null,
    };
  const mine = all.filter((p) => configOf(p).channels.feishu.allowed.some((a) => a.id === e.sender_id));
  return { project: mine.length === 1 ? mine[0]! : null, thread: null };
}

/** A top-level message asks the bot for work: in a direct chat always, in a group when it mentions the bot. */
function addressesBot(e: FeishuEvent, botOpenId: string): boolean {
  if (e.chat_type === 'p2p') return true;
  return botOpenId ? e.mentions.some((m) => m.id === botOpenId) : e.mentions.length > 0;
}

/** One message the bot received. */
export async function handleFeishuEvent(ctx: AppContext, raw: unknown): Promise<InboundResult> {
  const e = FeishuEvent.parse(raw);
  const { project, thread } = await projectFor(ctx, e);
  if (!project) return 'not_a_project_chat';
  const config = configOf(project);
  const f = config.channels.feishu;
  const allowed = f.allowed.find((a) => a.id === e.sender_id);
  const text = plainText(e);
  const root = e.root_id || null;
  const record = async (status: string, note: string | null, workItemId: string | null = null) =>
    ctx.db
      .insert(channelMessages)
      .values({
        id: newId(),
        projectId: project.id,
        workItemId,
        channel: CHANNEL,
        direction: 'in',
        chatId: e.chat_id,
        messageId: e.message_id,
        rootMessageId: root ?? e.message_id,
        authorId: e.sender_id,
        authorName: allowed?.name ?? null,
        text,
        status,
        note,
      })
      .onConflictDoNothing()
      .returning({ id: channelMessages.id });

  if (e.sender_type !== 'user')
    return (await record('ignored', 'not a person')).length ? 'not_a_person' : 'duplicate';
  // Like write access on the tracker: only people on the list may answer, approve, command or ask for work.
  if (!allowed)
    return (await record('ignored', 'not on the allowed list')).length ? 'not_allowed' : 'duplicate';

  if (!thread) {
    if (root)
      return (await record('ignored', 'a thread the factory does not own')).length
        ? 'not_a_factory_thread'
        : 'duplicate';
    if (!f.intake || !text || !addressesBot(e, f.bot_open_id))
      return (await record('ignored', 'not a request')).length ? 'ignored' : 'duplicate';
    if (!(await record('handled', 'opened an issue')).length) return 'duplicate';
    await requestIssue(ctx, project.id, config, e, text, allowed.name ?? e.sender_id);
    return 'issue_requested';
  }
  if (!(await record('handled', null, thread.workItemId)).length) return 'duplicate';
  const [item] = await ctx.db.select().from(workItems).where(eq(workItems.id, thread.workItemId));
  if (!item) return 'ignored';
  const who = allowed.name ?? e.sender_id;
  // The issue keeps the whole conversation: the reply is mirrored there as the factory's (it is not read back as one).
  await enqueueOutbox(ctx.db, {
    projectId: item.projectId,
    provider: item.provider as Provider,
    op: {
      op: 'comment.upsert',
      issue: item.externalId,
      body: `${marker('relay', { channel: CHANNEL, message: e.message_id })}\n**${who}** on Feishu:\n\n${text}`,
    },
    idempotencyKey: `${item.id}:relay:${e.message_id}`,
  });
  await appendEvent(ctx.db, {
    projectId: item.projectId,
    workItemId: item.id,
    type: 'channel.message',
    data: { channel: CHANNEL, message: e.message_id, author: who },
  });
  const commands = config.sync.comment_commands ? parseCommands(text) : [];
  if (commands.length) {
    for (const [i, parsed] of commands.entries()) {
      const [fresh] = await ctx.db.select().from(workItems).where(eq(workItems.id, item.id));
      await applyCommand(ctx, {
        item: fresh ?? item,
        actor: `${who} (Feishu)`,
        sourceId: `feishu:${e.message_id}${commands.length > 1 ? `#${i}` : ''}`,
        parsed,
        hasWriteAccess: true,
        reply: true,
      });
    }
    return 'commands';
  }
  if (ASKING_STATES.has(item.state))
    await queueLearn(ctx, item, {
      commentId: `feishu:${e.message_id}`,
      author: who,
      body: text,
      kind: 'reply',
    });
  await ctx.engine.workItem(item.id, { type: 'comment.added', authorIsBot: false });
  ctx.notify();
  return 'comment';
}

/** `@bot <request>`: the factory opens an issue for it; its work item takes the message's thread (`bindRequestedThread`). */
async function requestIssue(
  ctx: AppContext,
  projectId: string,
  config: FactoryConfig,
  e: FeishuEvent,
  text: string,
  who: string,
): Promise<void> {
  const [first = text, ...rest] = text.split('\n');
  const title = first.length > 80 ? `${first.slice(0, 79)}…` : first;
  await enqueueOutbox(ctx.db, {
    projectId,
    provider: config.bindings.github ? 'github' : 'linear',
    op: {
      op: 'issue.create',
      title,
      body: [
        marker('channel', { channel: CHANNEL, chat: e.chat_id, message: e.message_id }),
        rest.join('\n').trim() || text,
        '',
        `_Requested on Feishu by ${who}._`,
      ].join('\n'),
      labels: [config.triggers.label],
    },
    idempotencyKey: `feishu-intake:${e.message_id}`,
  });
  ctx.notify();
}

/** The Feishu message an issue was opened for, from its marker; intake trusts it only when the factory wrote the issue. */
export function channelRequest(body: string): { chat: string; message: string } | null {
  const m = parseMarker(body);
  if (m?.kind !== 'channel' || m.attrs.channel !== CHANNEL || !m.attrs.chat || !m.attrs.message) return null;
  return { chat: m.attrs.chat, message: m.attrs.message };
}

/** A work item made from a Feishu request takes the request's thread, and the requester hears where it went. */
export async function bindRequestedThread(
  ctx: AppContext,
  item: { id: string; projectId: string; externalKey: string; url: string },
  request: { chat: string; message: string },
): Promise<void> {
  await ctx.db
    .insert(channelThreads)
    .values({
      id: newId(),
      projectId: item.projectId,
      workItemId: item.id,
      channel: CHANNEL,
      chatId: request.chat,
      rootMessageId: request.message,
    })
    .onConflictDoNothing();
  await ctx.db
    .update(channelMessages)
    .set({ workItemId: item.id })
    .where(and(eq(channelMessages.channel, CHANNEL), eq(channelMessages.messageId, request.message)));
  await queueChannel(
    ctx,
    item.projectId,
    item.id,
    `Picked up as ${item.externalKey}: ${item.url}`,
    `${item.id}:picked_up`,
  );
}

/** Runs the event consumer while the process lives, restarting it with backoff like dsh-superagent's Feishu Source. */
export async function runFeishuConsumer(ctx: AppContext, lark: Lark, signal: AbortSignal): Promise<void> {
  let retry = 1000;
  while (!signal.aborted) {
    const began = Date.now();
    try {
      await lark.consume(
        async (raw) => {
          try {
            const r = await handleFeishuEvent(ctx, raw);
            // The ids an operator needs for channels.feishu (docs/decisions/0054), never the text.
            const m = raw as { chat_id?: string; sender_id?: string; message_id?: string };
            ctx.logger.info(
              { channel: CHANNEL, result: r, chat: m.chat_id, sender: m.sender_id, message: m.message_id },
              'feishu message',
            );
          } catch (err) {
            ctx.logger.warn({ err, channel: CHANNEL }, 'feishu message failed');
          }
        },
        () => ctx.logger.info({ channel: CHANNEL }, 'listening for Feishu messages'),
        signal,
      );
    } catch (err) {
      if (!signal.aborted) ctx.logger.warn({ err, channel: CHANNEL }, 'feishu consumer stopped');
    }
    if (signal.aborted) return;
    retry = Date.now() - began >= 60_000 ? 1000 : Math.min(retry * 2, 60_000);
    await new Promise((r) => setTimeout(r, retry));
  }
}
