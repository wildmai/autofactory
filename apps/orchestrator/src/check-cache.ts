// Docs/decisions/0074: a command check that passed on a tree passes on that tree again; it is not run twice.
import type { CheckCache } from '@factory/checks';
import { type Db, and, checkCache, eq, lt, sql } from '@factory/db';

/** Passes are kept this long; the nightly cleanup drops older ones. */
export const CHECK_CACHE_DAYS = 14;

/** The project's cache of passed command checks, by tree hash and command. */
export function checkCacheFor(db: Db, projectId: string): CheckCache {
  return {
    async get(tree, command) {
      const [row] = await db
        .select({ summary: checkCache.summary })
        .from(checkCache)
        .where(
          and(
            eq(checkCache.projectId, projectId),
            eq(checkCache.tree, tree),
            eq(checkCache.command, command),
          ),
        );
      return row ? { summary: row.summary } : null;
    },
    async put(tree, command, summary) {
      await db
        .insert(checkCache)
        .values({ projectId, tree, command, summary })
        .onConflictDoUpdate({
          target: [checkCache.projectId, checkCache.tree, checkCache.command],
          set: { summary, createdAt: sql`now()` },
        });
    },
  };
}

/** Drops passes older than CHECK_CACHE_DAYS; returns how many. */
export async function pruneCheckCache(db: Db, now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - CHECK_CACHE_DAYS * 86_400_000);
  const r = await db
    .delete(checkCache)
    .where(lt(checkCache.createdAt, before))
    .returning({ t: checkCache.tree });
  return r.length;
}
