// Section 16 `notifications`: tell a person when a run escalates or an approval waits. Delivery is a job (never
// inline), to a webhook (Slack-compatible JSON) and/or email over SMTP, whichever the environment configures.
import { appendEvent, eq, workItems } from '@factory/db';
import { createTransport } from 'nodemailer';
import { type AppContext, loadProject } from './context';

export type NotifyData = { workItemId: string; state: string; reason: string | null };

export function wantsNotification(
  notifications: { email_on_escalation: boolean; notify_on_approval_waiting: boolean },
  state: string,
): boolean {
  if (state === 'escalated') return notifications.email_on_escalation;
  if (state === 'awaiting_approval') return notifications.notify_on_approval_waiting;
  return false;
}

export async function notifyJob(ctx: AppContext, d: NotifyData): Promise<string[]> {
  const [item] = await ctx.db.select().from(workItems).where(eq(workItems.id, d.workItemId));
  if (!item) return [];
  const { config } = await loadProject(ctx.db, item.projectId);
  if (!wantsNotification(config.notifications, d.state)) return [];
  const { FACTORY_NOTIFY_WEBHOOK: webhook, FACTORY_SMTP_URL: smtp, FACTORY_NOTIFY_EMAIL: to } = ctx.env;
  if (!webhook && !(smtp && to)) return [];

  const subject = `${d.state === 'escalated' ? 'Escalated' : 'Approval waiting'}: ${item.externalKey} ${item.title}`;
  const runUrl = ctx.env.FACTORY_PUBLIC_URL ? `${ctx.env.FACTORY_PUBLIC_URL}/runs/${item.id}` : null;
  const text = [subject, d.reason, runUrl ? `Run: ${runUrl}` : null, `Issue: ${item.url}`]
    .filter(Boolean)
    .join('\n');
  const channels: string[] = [];
  if (webhook) {
    const res = await fetch(webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text,
        subject,
        work_item: { id: item.id, key: item.externalKey, state: d.state, url: item.url, run_url: runUrl },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`notification webhook returned ${res.status}`);
    channels.push('webhook');
  }
  if (smtp && to) {
    await createTransport(smtp).sendMail({
      from: ctx.env.FACTORY_NOTIFY_FROM ?? 'factory@localhost',
      to,
      subject,
      text,
    });
    channels.push('email');
  }
  await appendEvent(ctx.db, {
    projectId: item.projectId,
    workItemId: item.id,
    type: 'notification.sent',
    data: { state: d.state, channels },
  });
  ctx.notify();
  return channels;
}
