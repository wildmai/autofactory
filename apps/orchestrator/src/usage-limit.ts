// Docs/decisions/0076: while a harness's account is out of usage, nothing starts a run on it: tasks, the checker, the
// supervisor (plan, decide, triage, learn), the analyst, investigations, Jev fallbacks and conversations all wait.
import { harnessLimits, sql } from '@factory/db';
import type { HarnessKind } from '@factory/harness';
import type { AppContext } from './context';

/** Thrown where a run would start on a usage-limited harness; the job that hit it runs again at the reset. */
export class UsageLimited extends Error {
  constructor(
    readonly harness: HarnessKind,
    readonly until: Date,
  ) {
    super(`the ${harness} account's usage limit is reached until ${until.toISOString()}`);
    this.name = 'UsageLimited';
  }
}

export const isUsageLimited = (err: unknown): err is UsageLimited =>
  err instanceof UsageLimited || (err as { name?: string } | null)?.name === 'UsageLimited';

/** When the harness is usage-limited, until when; null when it may run. */
export function limitedUntil(ctx: Pick<AppContext, 'usageLimitedUntil'>, harness: HarnessKind): Date | null {
  const until = ctx.usageLimitedUntil[harness];
  return until && until.getTime() > Date.now() ? until : null;
}

/** Throws UsageLimited when a run on `harness` would hit the account's limit. */
export function assertNotLimited(ctx: Pick<AppContext, 'usageLimitedUntil'>, harness: HarnessKind): void {
  const until = limitedUntil(ctx, harness);
  if (until) throw new UsageLimited(harness, until);
}

/** A finished run that hit the limit: the work it was for waits, like a run that never started. */
export function throwIfLimited(
  ctx: Pick<AppContext, 'usageLimitedUntil'>,
  harness: HarnessKind,
  result: { usageLimit?: { resetsAt: string | null } | undefined },
): void {
  if (result.usageLimit) assertNotLimited(ctx, harness);
}

/** Stores a limit, so a restart before the reset still waits (it lived only in memory before). */
export async function saveLimit(
  ctx: Pick<AppContext, 'db'>,
  harness: HarnessKind,
  until: Date,
): Promise<void> {
  await ctx.db
    .insert(harnessLimits)
    .values({ harness, until })
    .onConflictDoUpdate({ target: harnessLimits.harness, set: { until, updatedAt: sql`now()` } });
}

/** Reads the limits still in force on start. */
export async function loadLimits(ctx: Pick<AppContext, 'db' | 'usageLimitedUntil'>): Promise<void> {
  const rows = await ctx.db.select().from(harnessLimits);
  for (const r of rows)
    if (r.until.getTime() > Date.now()) ctx.usageLimitedUntil[r.harness as HarnessKind] = r.until;
}
