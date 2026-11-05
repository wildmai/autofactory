// Docs/decisions/0058: the console as a channel. A person signed in to the console asks for work with a form and answers
// the factory on the run page; both become the same conversation events as a Feishu message or an issue comment.
// The console reads the ledger and the live event stream, so nothing is delivered to it.
import { and, bindings, channelMessages, eq, newId } from '@factory/db';
import type { Provider } from '@factory/trackers';
import { type AppContext, issueProvider, loadProject } from '../context';
import { type ReceiveResult, askFactory, messageKey, receiveMessage, requestIssue } from '../conversation';
import type { Channel } from './channel';

export const CHANNEL = 'console';

/** Who writes from the console: the operator signed in with the admin token (13.3). */
export const OPERATOR = { id: 'console', name: 'Operator' } as const;

export const consoleChannel: Channel = {
  name: CHANNEL,
  // The console reads the ledger: the answer is a row there, shown under Ask the factory.
  async answer(ctx, a) {
    await ctx.db
      .insert(channelMessages)
      .values({
        id: newId(),
        projectId: a.projectId,
        workItemId: null,
        channel: CHANNEL,
        direction: 'out',
        chatId: CHANNEL,
        rootMessageId: a.origin.root,
        text: a.text,
        idempotencyKey: messageKey(a.key),
        status: 'sent',
      })
      .onConflictDoNothing();
  },
};

export class ConsoleInputError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/** The tracker a console request goes to, when the project has a binding for it. */
export async function requestTarget(ctx: AppContext, projectId: string): Promise<Provider | null> {
  const { config } = await loadProject(ctx.db, projectId);
  const provider = issueProvider(config);
  if (!provider) return null;
  const [b] = await ctx.db
    .select({ id: bindings.id })
    .from(bindings)
    .where(and(eq(bindings.projectId, projectId), eq(bindings.provider, provider)));
  return b ? provider : null;
}

/** The console's new-issue form: the factory opens the issue on the project's tracker and picks it up. */
export async function submitIssue(
  ctx: AppContext,
  projectId: string,
  input: { title: string; body: string; requestId?: string },
): Promise<{ requestId: string; provider: Provider; duplicate: boolean }> {
  const title = input.title.trim().replace(/\s+/g, ' ');
  const body = input.body.trim();
  if (!title) throw new ConsoleInputError('a title is required');
  if (title.length > 256) throw new ConsoleInputError('the title is longer than 256 characters');
  const provider = await requestTarget(ctx, projectId);
  if (!provider)
    throw new ConsoleInputError('connect GitHub or Linear in Settings before opening issues here', 409);
  // The form sends its own id, so a double submit or a retry opens one issue.
  const message = input.requestId ?? newId();
  const r = await requestIssue(ctx, {
    projectId,
    origin: { channel: CHANNEL, message },
    requester: OPERATOR,
    text: body ? `${title}\n\n${body}` : title,
    title,
    body: body || title,
  });
  return r ? { ...r, duplicate: false } : { requestId: message, provider, duplicate: true };
}

/** A reply on the run page: an answer to the factory's questions, or `/factory` commands, as the operator. */
export async function replyFromConsole(
  ctx: AppContext,
  workItemId: string,
  input: { text: string; messageId?: string },
): Promise<ReceiveResult> {
  const text = input.text.trim();
  if (!text) throw new ConsoleInputError('the reply is empty');
  return receiveMessage(ctx, {
    workItemId,
    channel: CHANNEL,
    messageId: input.messageId ?? newId(),
    chatId: CHANNEL,
    author: OPERATOR,
    text,
    // The console is signed in with the admin token: it may do what someone with write access may (13.1).
    canCommand: async () => true,
  });
}

/** Docs/decisions/0060: Ask the factory, on the Monitor: a question about the project, or a request for work. */
export async function askFromConsole(
  ctx: AppContext,
  projectId: string,
  input: { text: string; messageId?: string },
): Promise<'asked' | 'duplicate'> {
  const text = input.text.trim();
  if (!text) throw new ConsoleInputError('the message is empty');
  if (text.length > 20_000) throw new ConsoleInputError('the message is longer than 20000 characters');
  return askFactory(ctx, {
    projectId,
    channel: CHANNEL,
    messageId: input.messageId ?? newId(),
    chatId: CHANNEL,
    rootMessageId: null,
    author: OPERATOR,
    text,
    // Like the new-issue form: work asked for here opens an issue when the project has a tracker for it.
    canRequest: (await requestTarget(ctx, projectId)) !== null,
  });
}
