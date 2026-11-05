// Docs/decisions/0054 and 0058: Feishu, a channel for everything that needs a person. Messages the factory posts go
// to the project's Feishu chat, in one thread per work item; a reply there from an allowed person is a message about
// that item; and a top-level message that mentions the bot is a request for work. What those mean is the
// conversation's (conversation.ts); this adapter only knows Feishu: chats, threads, mentions, the allowed list and
// lark-cli.
import { type Db, and, channelMessages, channelThreads, eq, newId, projects, workItems } from '@factory/db';
import type { FactoryConfig } from '@factory/registry';
import { type AppContext, configOf } from '../context';
import { askFactory, itemNamed, messageKey, projectExchange, receiveMessage } from '../conversation';
import type { Channel } from './channel';
import { FeishuEvent, type Lark, plainText } from './lark';

export const CHANNEL = 'feishu';

export function feishuConfig(config: FactoryConfig) {
  const f = config.channels.feishu;
  return f.enabled && f.chat_id ? f : null;
}

/** The Feishu channel: posted messages go to the item's thread (plans too with `forward: all`). */
export const feishuChannel: Channel = {
  name: CHANNEL,
  async deliver(ctx, config, projectId, message) {
    if (!ctx.lark) return false;
    const f = feishuConfig(config);
    if (!f || (message.kind === 'plan' && f.forward !== 'all')) return false;
    await queueChannel(ctx, projectId, message.workItemId, message.text, message.key);
    return true;
  },
  // Docs/decisions/0060: the answer to a message that named no item, in that message's thread.
  async answer(ctx, a) {
    await queueChannel(ctx, a.projectId, null, a.text, a.key, a.origin.root);
  },
  // A work item made from a Feishu request takes the request's thread, and the requester hears where it went.
  async pickedUp(ctx, item, origin) {
    if (!origin.chat) return;
    await ctx.db
      .insert(channelThreads)
      .values({
        id: newId(),
        projectId: item.projectId,
        workItemId: item.id,
        channel: CHANNEL,
        chatId: origin.chat,
        rootMessageId: origin.message,
      })
      .onConflictDoNothing();
    await queueChannel(
      ctx,
      item.projectId,
      item.id,
      `Picked up as ${item.externalKey}: ${item.url}`,
      `${item.id}:picked_up`,
    );
  },
};

/** `workItemId` null: an answer about the project, a reply to the message that rooted its thread (0060). */
export type ChannelJobData = { workItemId: string | null; key: string };

/** Records the outgoing message and queues its delivery (a job: never inline, section 3). */
export async function queueChannel(
  ctx: AppContext,
  projectId: string,
  workItemId: string | null,
  text: string,
  key: string,
  replyTo: string | null = null,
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
      rootMessageId: replyTo,
      idempotencyKey: messageKey(key),
      status: 'queued',
    })
    .onConflictDoNothing()
    .returning({ id: channelMessages.id });
  if (!inserted.length) return;
  await ctx.queue.send('channel', { workItemId, key: messageKey(key) } satisfies ChannelJobData, {
    singletonKey: `channel:${messageKey(key)}`,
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
  if (!d.workItemId) return projectReply(ctx, ctx.lark, d, msg);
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

/** An answer about the project: a reply in the thread of the message it answers. */
async function projectReply(
  ctx: AppContext,
  lark: Lark,
  d: ChannelJobData,
  msg: typeof channelMessages.$inferSelect,
): Promise<void> {
  if (!msg.rootMessageId) throw new Error('a project answer needs the message it replies to');
  try {
    const r = await lark.run<{ message_id?: string }>(
      [
        'im',
        '+messages-reply',
        '--message-id',
        msg.rootMessageId,
        '--reply-in-thread',
        '--markdown',
        '-',
        '--idempotency-key',
        d.key,
      ],
      msg.text,
    );
    await ctx.db
      .update(channelMessages)
      .set({ status: 'sent', messageId: r?.message_id ?? null })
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

export type InboundResult =
  | 'duplicate'
  | 'not_a_project_chat'
  | 'not_a_person'
  | 'not_allowed'
  | 'not_a_factory_thread'
  | 'ignored'
  | 'comment'
  | 'commands'
  | 'issue_requested'
  | 'asked';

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

  const ask = (rootMessageId: string | null) =>
    askFactory(ctx, {
      projectId: project.id,
      channel: CHANNEL,
      messageId: e.message_id,
      chatId: e.chat_id,
      rootMessageId,
      author: { id: e.sender_id, name: allowed.name ?? null },
      text,
      canRequest: f.intake,
    });
  if (!thread) {
    // Docs/decisions/0060: a reply in the thread of an earlier question to the factory continues that exchange.
    if (root && text && (await projectExchange(ctx.db, project.id, CHANNEL, root))) return ask(root);
    if (root)
      return (await record('ignored', 'a thread the factory does not own')).length
        ? 'not_a_factory_thread'
        : 'duplicate';
    if (!text || !addressesBot(e, f.bot_open_id))
      return (await record('ignored', 'not a request')).length ? 'ignored' : 'duplicate';
    // Docs/decisions/0059: "how is #12 going?" is a message to #12, not a new request.
    const named = await itemNamed(ctx.db, project.id, text);
    if (named) {
      const r = await receiveMessage(ctx, {
        workItemId: named.id,
        channel: CHANNEL,
        messageId: e.message_id,
        chatId: e.chat_id,
        rootMessageId: null,
        author: { id: e.sender_id, name: allowed.name ?? null },
        text,
        canCommand: async () => true,
      });
      return r === 'no_item' ? 'ignored' : r;
    }
    // Docs/decisions/0060: a question about the project, or a request for work: the liaison reads it first. When it is
    // work, the issue it opens takes this message's thread.
    return ask(null);
  }
  // Like write access on the tracker: the allowed list may answer, approve and command.
  const r = await receiveMessage(ctx, {
    workItemId: thread.workItemId,
    channel: CHANNEL,
    messageId: e.message_id,
    chatId: e.chat_id,
    rootMessageId: root,
    author: { id: e.sender_id, name: allowed.name ?? null },
    text,
    canCommand: async () => true,
  });
  return r === 'no_item' ? 'ignored' : r;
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
