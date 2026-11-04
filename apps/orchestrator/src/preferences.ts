// Docs/decisions/0048: project preferences. A reply from a person with write access, or a `/factory replan` note,
// may decide something for later work too ("copy stays Chinese", "new projects go in the allowlist test"). The
// supervisor distills it once, the factory records it as P-n and says so on the issue, and every later briefing of
// the project carries it, so nobody has to say it again. `/factory forget P-n` retires one.
import {
  type Db,
  type TxContext,
  and,
  appendEvent,
  asc,
  eq,
  newId,
  preferences,
  projects,
  sql,
  withTx,
  workItems,
} from '@factory/db';
import { type BriefingSection, type Preference, newNonce, preferencesSection } from '@factory/engine';
import { type Provider, marker, parseMarker } from '@factory/trackers';
import { type AppContext, type LearnInput, configOf, loadProject } from './context';
import { enqueueOutbox } from './outbox';

/** At most this many preferences come from one reply; longer text is cut. */
export const MAX_PER_REPLY = 3;
const TITLE_CHARS = 80;
const DECISION_CHARS = 500;
/** Briefings carry the newest this many. */
export const MAX_IN_BRIEFING = 30;

/** States in which the factory waited on a person: a plain reply there answers it. */
export const ASKING_STATES: ReadonlySet<string> = new Set(['needs_info', 'escalated', 'awaiting_human']);

export type LearnJobData = {
  workItemId: string;
  commentId: string;
  author: string;
  body: string;
  kind: LearnInput['reply']['kind'];
};

export async function activePreferences(db: Db, projectId: string): Promise<Preference[]> {
  const rows = await db
    .select({ number: preferences.number, title: preferences.title, decision: preferences.decision })
    .from(preferences)
    .where(and(eq(preferences.projectId, projectId), eq(preferences.active, true)))
    .orderBy(asc(preferences.number));
  return rows.slice(-MAX_IN_BRIEFING);
}

/** The preferences section of a supervisor or analyst briefing, or null. */
export async function preferencesBriefing(db: Db, projectId: string): Promise<BriefingSection | null> {
  const text = preferencesSection(await activePreferences(db, projectId), newNonce());
  return text ? { name: 'preferences', full: text } : null;
}

/** Queues the learn job for a person's reply, when the project learns and the text is long enough to decide anything. */
export async function queueLearn(
  ctx: AppContext,
  item: { id: string; projectId: string },
  data: Omit<LearnJobData, 'workItemId'>,
  tx?: TxContext,
): Promise<boolean> {
  const { project } = await loadProject(tx?.db ?? ctx.db, item.projectId);
  if (!configOf(project).policies.learn_preferences || !ctx.supervisor.learn) return false;
  if (data.body.trim().length < 8) return false;
  await ctx.queue.send('learn', { ...data, workItemId: item.id } satisfies LearnJobData, {
    singletonKey: `learn:${item.id}:${data.commentId}`,
    ...(tx ? { tx } : {}),
  });
  return true;
}

export async function learnJob(ctx: AppContext, data: LearnJobData): Promise<void> {
  const [item] = await ctx.db.select().from(workItems).where(eq(workItems.id, data.workItemId));
  if (!item || !ctx.supervisor.learn) return;
  const { project } = await loadProject(ctx.db, item.projectId);
  const existing = await activePreferences(ctx.db, project.id);
  const asked = await lastFactoryComment(ctx, project.id, item, data.commentId);
  const out = await ctx.supervisor.learn(project, item, {
    reply: { author: data.author, body: data.body, kind: data.kind },
    asked,
    existing,
  });
  const found = out.preferences
    .map((p) => ({ title: clip(p.title, TITLE_CHARS), decision: clip(p.decision, DECISION_CHARS) }))
    .filter((p) => p.title && p.decision)
    .slice(0, MAX_PER_REPLY);
  await recordPreferences(ctx, item, data, found);
}

/** Stores the preferences with the next numbers of the project and tells the issue, in one transaction. */
export async function recordPreferences(
  ctx: AppContext,
  item: { id: string; projectId: string; externalId: string; externalKey: string; provider: string },
  source: { commentId: string; author: string },
  found: Array<{ title: string; decision: string }>,
): Promise<Preference[]> {
  if (!found.length) {
    await appendEvent(ctx.db, {
      projectId: item.projectId,
      workItemId: item.id,
      type: 'preference.none',
      data: { comment_id: source.commentId },
    });
    return [];
  }
  const recorded = await withTx(ctx.database.pool, async (tx) => {
    // Numbers are per project: lock the project row so two replies at once do not take the same one.
    await tx.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, item.projectId))
      .for('update');
    const [{ max }] = (await tx.db
      .select({ max: sql<number>`coalesce(max(${preferences.number}), 0)` })
      .from(preferences)
      .where(eq(preferences.projectId, item.projectId))) as [{ max: number }];
    const rows = found.map((p, i) => ({
      id: newId(),
      projectId: item.projectId,
      number: Number(max) + i + 1,
      title: p.title,
      decision: p.decision,
      author: source.author,
      workItemId: item.id,
      sourceCommentId: source.commentId,
    }));
    await tx.db.insert(preferences).values(rows);
    for (const r of rows)
      await appendEvent(tx.db, {
        projectId: item.projectId,
        workItemId: item.id,
        type: 'preference.recorded',
        data: { number: r.number, title: r.title, author: r.author, comment_id: source.commentId },
      });
    await enqueueOutbox(tx.db, {
      projectId: item.projectId,
      provider: item.provider as Provider,
      op: {
        op: 'comment.upsert',
        issue: item.externalId,
        body: [
          marker('status', { item: item.externalKey, step: `preferences-${source.commentId}` }),
          `**Factory** will remember this for later work in the project (from @${source.author}):`,
          '',
          ...rows.map((r) => `- **P-${r.number}** ${r.title}: ${r.decision}`),
          '',
          `If one is wrong or only meant for this issue, reply \`/factory forget P-${rows[0]!.number}\`.`,
        ].join('\n'),
      },
      idempotencyKey: `${item.id}:preferences:${source.commentId}`,
    });
    return rows.map((r) => ({ number: r.number, title: r.title, decision: r.decision }));
  });
  ctx.notify();
  return recorded;
}

/** `/factory forget P-n`: retires the preference; returns why it cannot, or null. */
export async function forgetPreference(
  tx: TxContext,
  a: { projectId: string; workItemId: string | null; number: number; actor: string },
): Promise<string | null> {
  const retired = await tx.db
    .update(preferences)
    .set({ active: false, retiredAt: new Date(), retiredBy: a.actor })
    .where(
      and(
        eq(preferences.projectId, a.projectId),
        eq(preferences.number, a.number),
        eq(preferences.active, true),
      ),
    )
    .returning({ id: preferences.id });
  if (!retired.length) return `there is no active preference P-${a.number} in this project`;
  await appendEvent(tx.db, {
    projectId: a.projectId,
    workItemId: a.workItemId,
    type: 'preference.retired',
    data: { number: a.number, actor: a.actor },
  });
  return null;
}

async function lastFactoryComment(
  ctx: AppContext,
  projectId: string,
  item: { provider: string; externalId: string },
  beforeCommentId: string,
): Promise<string | null> {
  try {
    const tracker = await ctx.trackers.forProject(projectId, item.provider as Provider);
    const issue = tracker ? await tracker.getIssue(item.externalId) : null;
    const comments = issue?.comments ?? [];
    const at = comments.findIndex((c) => c.id === beforeCommentId);
    const before = at >= 0 ? comments.slice(0, at) : comments;
    // A mirrored Feishu reply is the factory's comment too, but it is the person's words (docs/decisions/0054).
    const last = before.filter((c) => c.authorIsBot && parseMarker(c.body)?.kind !== 'relay').at(-1);
    return last ? clip(last.body, 2000) : null;
  } catch {
    return null;
  }
}

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
