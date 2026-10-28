import type { DbOrTx } from './client';
import { events } from './schema';

export type EventInput = {
  projectId: string;
  workItemId?: string | null;
  taskId?: string | null;
  runId?: string | null;
  type: string;
  data: Record<string, unknown>;
};

/** Postgres refuses NUL in jsonb text; event data often quotes agent output (docs/decisions/0034). */
function jsonSafe(v: unknown): unknown {
  if (typeof v === 'string') return v.includes('\u0000') ? v.split('\u0000').join('') : v;
  if (Array.isArray(v)) return v.map(jsonSafe);
  if (v && typeof v === 'object' && !(v instanceof Date))
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, jsonSafe(x)]));
  return v;
}

/** Appends one row to the events ledger; callers pass the transaction that made the change. */
export async function appendEvent(db: DbOrTx, e: EventInput): Promise<number> {
  const [row] = await db
    .insert(events)
    .values({
      projectId: e.projectId,
      workItemId: e.workItemId ?? null,
      taskId: e.taskId ?? null,
      runId: e.runId ?? null,
      type: e.type,
      data: jsonSafe(e.data) as Record<string, unknown>,
    })
    .returning({ id: events.id });
  return row!.id;
}
