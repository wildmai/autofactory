// Docs/decisions/0058: a channel is where people are (a chat, the console, the tracker itself). It turns its own input
// into the conversation's events (conversation.ts) and delivers what the factory posts. Nothing about a work item's
// conversation depends on which channels a project uses.
import type { FactoryConfig } from '@factory/registry';
import type { AppContext } from '../context';

/** Every channel a message can travel on. The trackers are channels too: the issue is the record. */
export type ChannelName = 'github' | 'linear' | 'feishu' | 'console';
/** Channels a person can ask for work on, other than opening the issue themselves. */
export const REQUEST_CHANNELS = ['feishu', 'console'] as const;
export type RequestChannel = (typeof REQUEST_CHANNELS)[number];

/** How a person's messages are labelled in briefings, relays and the console: `Alice (Feishu)`. */
export const CHANNEL_LABEL: Record<ChannelName, string> = {
  github: 'GitHub',
  linear: 'Linear',
  feishu: 'Feishu',
  console: 'the factory console',
};

export const isTrackerChannel = (c: string): c is 'github' | 'linear' => c === 'github' || c === 'linear';

/** What the factory said to people about a work item, once the tracker has it (the `message.posted` event). */
export type PostedMessage = {
  workItemId: string;
  /** `attention`: asks or tells a person (questions, approvals, escalations...). `plan`: the plan comment. */
  kind: 'attention' | 'plan';
  text: string;
  /** The outbox idempotency key of the tracker comment: one message, whichever channels carry it. */
  key: string;
};

/** Where a requested issue came from: the channel's own message id, and its chat when the channel has chats. */
export type RequestOrigin = { channel: RequestChannel; message: string; chat?: string };

export interface Channel {
  readonly name: Exclude<ChannelName, 'github' | 'linear'>;
  /**
   * Delivers a posted message to this channel, when the project uses it. Queues a job (never sends inline, section 3)
   * and says whether it did.
   */
  deliver?(
    ctx: AppContext,
    config: FactoryConfig,
    projectId: string,
    message: PostedMessage,
  ): Promise<boolean>;
  /**
   * Docs/decisions/0060: answers a message that named no work item, where it was written (a Feishu thread, the
   * console's exchange). Records the answer in the ledger; queues any delivery.
   */
  answer?(
    ctx: AppContext,
    a: { projectId: string; origin: { message: string; root: string }; text: string; key: string },
  ): Promise<void>;
  /** The issue a person requested on this channel became a work item: tell them, where they asked. */
  pickedUp?(
    ctx: AppContext,
    item: { id: string; projectId: string; externalKey: string; url: string },
    origin: RequestOrigin,
  ): Promise<void>;
}
