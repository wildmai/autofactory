// Docs/decisions/0077: the ledger keeps what it is for. Run logs of long-settled work and old poll cursors go.
import { type Db, sql } from '@factory/db';
import { TERMINAL_WORK_STATES } from '@factory/engine';

/** Run log lines of a work item settled this long ago are dropped; its runs, decisions and transitions stay. */
export const RUN_LOG_KEEP_DAYS = 30;

/**
 * Deletes `run.log` events of work items settled more than RUN_LOG_KEEP_DAYS ago, and every `reconcile.cursor` event
 * of the project but the newest per binding (the poll reads only that one). Returns how many rows went.
 */
export async function pruneEvents(db: Db, projectId: string, now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - RUN_LOG_KEEP_DAYS * 86_400_000).toISOString();
  const settled = [...TERMINAL_WORK_STATES];
  const logs = await db.execute(sql`
    delete from events e using work_items w
    where e.project_id = ${projectId} and e.type = 'run.log' and w.id = e.work_item_id
      and w.state in (${sql.join(
        settled.map((s) => sql`${s}`),
        sql`, `,
      )}) and w.updated_at < ${before}`);
  const cursors = await db.execute(sql`
    delete from events e
    where e.project_id = ${projectId} and e.type = 'reconcile.cursor'
      and e.id < (
        select max(n.id) from events n
        where n.project_id = e.project_id and n.type = 'reconcile.cursor' and n.data->>'binding' = e.data->>'binding')`);
  return (logs.rowCount ?? 0) + (cursors.rowCount ?? 0);
}
