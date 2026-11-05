// Docs/decisions/0058: the tracker as a channel. A person's comment on a tracked issue (or its pull request) is a
// message about the work item, like a Feishu reply or a console reply. The issue is the record, so nothing is mirrored
// back, and only someone with write access may command the factory (section 7.5).
import type { NormalizedComment, TrackerClient } from '@factory/trackers';
import type { AppContext } from '../context';
import { receiveMessage } from '../conversation';

export async function handleTrackerComment(
  ctx: AppContext,
  workItemId: string,
  comment: Pick<NormalizedComment, 'id' | 'author' | 'authorIsBot' | 'body'> & { issue?: string },
  tracker: TrackerClient,
): Promise<void> {
  // The factory's own comments, mirrored replies among them, are not messages from people.
  if (comment.authorIsBot) return;
  let canCommand: Promise<boolean> | null = null;
  await receiveMessage(ctx, {
    workItemId,
    channel: tracker.provider,
    messageId: comment.id,
    chatId: comment.issue ?? '',
    author: { id: comment.author, name: null },
    text: comment.body,
    // Asked at most once, and only when it matters (a command, or a reply that may become a preference).
    canCommand: () => {
      canCommand ??= tracker.actorCanCommand(comment.author);
      return canCommand;
    },
  });
}
