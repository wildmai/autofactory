// Docs/decisions/0084: how loud the factory is, and proactive features that keep their place. Everything here is
// read from what the factory already records: the outbox (what it said on trackers), channel messages, the ledger
// (what it asked and who answered) and the work items its proactive issues became.
import { events, type Db, and, appendEvent, desc, eq, gte, inArray, sql, workItems } from '@factory/db';
import { MAIN_HEALTH_SCHEDULE } from './main-health';

/** Proactive features that open issues nobody asked for. */
export const PROACTIVE = ['follow_ups', 'main_health'] as const;
export type ProactiveFeature = (typeof PROACTIVE)[number];
/** This many of a feature's issues in a row that people did not want, and it goes quiet. */
export const QUIET_AFTER = 3;
/** A proposal nobody took up in this long counts as not wanted. */
export const IGNORED_AFTER_DAYS = 14;
/** An ask counts as answered when a person writes on the item within this long. */
export const ANSWER_HOURS = 24;

const DAY_MS = 86_400_000;

/** `neutral`: settled, but saying nothing either way (the factory itself found nothing to do). */
export type Outcome = 'wanted' | 'unwanted' | 'neutral' | 'open';
/** Ends of an item that are a person's: they stopped it, closed its pull request, or closed its issue. */
const PERSON_ENDINGS = new Set(['command.stop', 'pr.closed', 'issue.closed']);
/** Transitions that are a person acting on the tracker: an answer to what the factory asked. */
const PERSON_ACTS = new Set(['pr.merged', 'pr.closed', 'issue.closed', 'command.stop']);
/** How many of a feature's newest issues its record reads. */
const RECORD_LIMIT = 200;
export type ProactiveRecord = {
  feature: ProactiveFeature;
  /** Newest first, since the feature was last resumed. */
  outcomes: Array<{ at: Date; outcome: Outcome; key: string | null }>;
  quiet: boolean;
};

/** A follow-up proposal's marker: the work item that noted the follow-ups. */
export const proposalMarkerOf = (sourceItemId: string) => `kind=proposal from=${sourceItemId}`;

async function resumedAt(db: Db, projectId: string, feature: ProactiveFeature): Promise<Date> {
  const [row] = await db
    .select({ at: events.createdAt })
    .from(events)
    .where(
      and(
        eq(events.projectId, projectId),
        eq(events.type, 'proactive.resumed'),
        sql`${events.data}->>'feature' = ${feature}`,
      ),
    )
    .orderBy(desc(events.id))
    .limit(1);
  return row?.at ?? new Date(0);
}

/**
 * What became of a feature's issues, newest first. Follow-up proposals: wanted once someone starts work on one (it
 * became a work item), unwanted after 14 days without. Default-branch bugs (worked at once): wanted when fixed or still
 * being worked, unwanted when a person rejected or cancelled the item. `quiet` when the newest three settled outcomes
 * since the feature was last resumed were all unwanted.
 */
export async function proactiveRecord(
  db: Db,
  projectId: string,
  feature: ProactiveFeature,
  now = new Date(),
): Promise<ProactiveRecord> {
  const since = await resumedAt(db, projectId, feature);
  const outcomes: ProactiveRecord['outcomes'] = [];
  if (feature === 'follow_ups') {
    const proposals = await db.execute<{ key: string; title: string; at: Date; from_id: string }>(sql`
      select o.idempotency_key as key, o.payload->'op'->>'title' as title, o.created_at as at,
        split_part(o.idempotency_key, ':', 1) as from_id
      from outbox o
      where o.project_id = ${projectId} and o.status = 'sent' and o.idempotency_key like '%:proposal'
        and o.created_at > ${since}
      order by o.created_at desc limit ${RECORD_LIMIT}`);
    for (const p of proposals.rows) {
      const taken = await db.execute<{ id: string }>(sql`
        select id from work_items where project_id = ${projectId}
          and (body like ${`%${proposalMarkerOf(p.from_id)}%`} or title = ${p.title}) limit 1`);
      const at = new Date(p.at);
      outcomes.push({
        at,
        key: p.title,
        outcome: taken.rows.length
          ? 'wanted'
          : now.getTime() - at.getTime() > IGNORED_AFTER_DAYS * DAY_MS
            ? 'unwanted'
            : 'open',
      });
    }
  } else {
    // How each item ended: the event of its last transition. Only a person's ending says the issue was not wanted
    // (docs/decisions/0086); the factory's own verdicts (no change needed, a duplicate, a lost claim) say nothing.
    const items = await db.execute<{ key: string; state: string; at: Date; ended_by: string | null }>(sql`
      select w.external_key as key, w.state, w.created_at as at,
        (select e.data->>'event' from events e where e.work_item_id = w.id and e.type = 'work_item.state'
          order by e.id desc limit 1) as ended_by
      from work_items w
      where w.project_id = ${projectId} and w.body like ${`%schedule=${MAIN_HEALTH_SCHEDULE}%`}
        and w.created_at >= ${since}
      order by w.created_at desc limit ${RECORD_LIMIT}`);
    for (const w of items.rows)
      outcomes.push({
        at: new Date(w.at),
        key: w.key,
        outcome:
          w.state === 'done'
            ? 'wanted'
            : (w.state === 'rejected' || w.state === 'cancelled') && PERSON_ENDINGS.has(w.ended_by ?? '')
              ? 'unwanted'
              : w.state === 'rejected' || w.state === 'cancelled'
                ? 'neutral'
                : 'open',
      });
  }
  const settled = outcomes
    .filter((o) => o.outcome === 'wanted' || o.outcome === 'unwanted')
    .slice(0, QUIET_AFTER);
  return {
    feature,
    outcomes,
    quiet: settled.length === QUIET_AFTER && settled.every((o) => o.outcome === 'unwanted'),
  };
}

/**
 * Before a proactive feature opens an issue: false when it is quiet. The first time it goes quiet, a
 * `proactive.quieted` event says why (the console shows it, with Resume).
 */
export async function mayPropose(db: Db, projectId: string, feature: ProactiveFeature): Promise<boolean> {
  const record = await proactiveRecord(db, projectId, feature);
  if (!record.quiet) return true;
  const since = await resumedAt(db, projectId, feature);
  const [told] = await db
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.projectId, projectId),
        eq(events.type, 'proactive.quieted'),
        sql`${events.data}->>'feature' = ${feature}`,
        gte(events.createdAt, since),
      ),
    )
    .limit(1);
  if (!told)
    await appendEvent(db, {
      projectId,
      type: 'proactive.quieted',
      data: {
        feature,
        unwanted: record.outcomes
          .filter((o) => o.outcome === 'unwanted')
          .slice(0, QUIET_AFTER)
          .map((o) => o.key),
      },
    });
  return false;
}

/** The console's Resume: the feature starts over, as if it had no record. */
export async function resumeProactive(
  db: Db,
  projectId: string,
  feature: ProactiveFeature,
  actor: string,
): Promise<void> {
  await appendEvent(db, { projectId, type: 'proactive.resumed', data: { feature, actor } });
}

export type NoiseReport = {
  days: number;
  /** Work items the factory wrote about on their tracker or channels. */
  items: number;
  messages: { total: number; perItem: number | null; comments: number; issues: number; chat: number };
  /** Times the factory needed a person (attention opened), and how many a person answered within a day. */
  asks: { total: number; answered: number; pct: number | null };
  reminders: { sent: number; answered: number };
  proactive: Array<{
    feature: ProactiveFeature;
    on: boolean;
    quiet: boolean;
    wanted: number;
    unwanted: number;
    open: number;
  }>;
};

/** The noise report of one project over the last `days`. */
export async function noiseReport(
  db: Db,
  project: {
    id: string;
    config: { policies: { propose_follow_ups: boolean; watch_default_branch: boolean } };
  },
  days: number,
  now = new Date(),
): Promise<NoiseReport> {
  const since = new Date(now.getTime() - days * DAY_MS);
  // Comments and issues the factory wrote, once each; a person's chat message mirrored to the issue is theirs.
  const sent = await db.execute<{ op: string; item: string | null }>(sql`
    select o.op, w.id as item from outbox o
    left join work_items w on w.id::text = split_part(o.idempotency_key, ':', 1)
    where o.project_id = ${project.id} and o.status = 'sent' and o.created_at >= ${since}
      and o.op in ('comment.upsert', 'issue.create') and o.idempotency_key not like '%:relay:%'`);
  const chat = await db.execute<{ item: string | null }>(sql`
    select work_item_id as item from channel_messages
    where project_id = ${project.id} and direction = 'out' and status = 'sent' and created_at >= ${since}
      and channel not in ('github', 'linear')`);
  const touched = new Set([...sent.rows, ...chat.rows].map((r) => r.item).filter(Boolean));
  const comments = sent.rows.filter((r) => r.op === 'comment.upsert').length;
  const issues = sent.rows.length - comments;
  const total = sent.rows.length + chat.rows.length;

  // Asks and their answers, in order per item. A person's answer is a reply, a command, or an act on the tracker
  // (merging or closing the pull request, closing the issue).
  const ledger = await db
    .select({ item: events.workItemId, type: events.type, data: events.data, at: events.createdAt })
    .from(events)
    .where(
      and(
        eq(events.projectId, project.id),
        gte(events.createdAt, since),
        sql`${events.workItemId} is not null`,
        inArray(events.type, [
          'attention.changed',
          'reminder.sent',
          'message.received',
          'command.received',
          'work_item.state',
        ]),
      ),
    )
    .orderBy(events.id);
  type Entry = (typeof ledger)[number];
  const isAnswer = (e: Entry) =>
    e.type === 'message.received' ||
    (e.type === 'command.received' && (e.data as { actor?: string }).actor !== 'factory') ||
    (e.type === 'work_item.state' && PERSON_ACTS.has((e.data as { event?: string }).event ?? ''));
  const byItem = new Map<string, Entry[]>();
  for (const e of ledger) byItem.set(e.item!, [...(byItem.get(e.item!) ?? []), e]);
  /** Answered within the window; null while the window is still open and nobody answered yet. */
  const answeredAfter = (list: Entry[], i: number): boolean | null => {
    const e = list[i]!;
    const limit = e.at.getTime() + ANSWER_HOURS * 3_600_000;
    for (let j = i + 1; j < list.length; j++) {
      const n = list[j]!;
      if (n.at.getTime() > limit) return false;
      if (isAnswer(n)) return true;
    }
    return limit > now.getTime() ? null : false;
  };
  let asks = 0;
  let answered = 0;
  let reminders = 0;
  let remindersAnswered = 0;
  for (const list of byItem.values())
    list.forEach((e, i) => {
      const asked = e.type === 'attention.changed' && (e.data as { open?: boolean }).open;
      if (!asked && e.type !== 'reminder.sent') return;
      const a = answeredAfter(list, i);
      // An ask from the last day that nobody has answered yet is not counted either way.
      if (a === null) return;
      if (asked) {
        asks++;
        if (a) answered++;
      } else {
        reminders++;
        if (a) remindersAnswered++;
      }
    });

  const proactive: NoiseReport['proactive'] = [];
  for (const feature of PROACTIVE) {
    const r = await proactiveRecord(db, project.id, feature, now);
    const count = (o: Outcome) => r.outcomes.filter((x) => x.outcome === o).length;
    proactive.push({
      feature,
      on:
        feature === 'follow_ups'
          ? project.config.policies.propose_follow_ups
          : project.config.policies.watch_default_branch,
      quiet: r.quiet,
      wanted: count('wanted'),
      unwanted: count('unwanted'),
      open: count('open'),
    });
  }
  return {
    days,
    items: touched.size,
    messages: {
      total,
      perItem: touched.size ? Math.round((total / touched.size) * 10) / 10 : null,
      comments,
      issues,
      chat: chat.rows.length,
    },
    asks: { total: asks, answered, pct: asks ? Math.round((answered / asks) * 100) : null },
    reminders: { sent: reminders, answered: remindersAnswered },
    proactive,
  };
}
