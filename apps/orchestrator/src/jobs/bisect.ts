// Docs/decisions/0029: a check that fails on the merged branch is placed on the task merge that broke it, in code.
import { join } from 'node:path';
import { type CheckCache, type CheckOutcome, type CommandCheck, runCommandCheck } from '@factory/checks';
import type { WorkspaceManager } from '@factory/workspace';

/**
 * The first of `n` merges at which `fails` is true, oldest first. The head (index `n`) is known to fail and the
 * base is known to pass. Returns `n` when no merge fails: the head broke it in a commit that is not a task merge.
 */
export async function firstBadMerge(n: number, fails: (i: number) => Promise<boolean>): Promise<number> {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (await fails(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** The task key in a merge subject (`factory: merge <key> for <item>`, work.ts), or null. */
export const mergedTaskKey = (subject: string): string | null =>
  /^factory: merge (\S+) for /.exec(subject)?.[1] ?? null;

export type BisectResult =
  /** It passed when run again. */
  | { kind: 'flaky'; check: CheckOutcome }
  /** It fails at the integration branch's base: the default branch was already broken. */
  | { kind: 'broken_base'; check: CheckOutcome }
  /** The first merge where it fails; `taskKey` is null when that commit is not a task merge. */
  | { kind: 'placed'; check: CheckOutcome; taskKey: string | null; commit: string | null; probes: number };

/** Places one failed command check: run it again, then at the base, then binary-search the task merges. */
export async function bisectCheck(i: {
  ws: WorkspaceManager;
  externalKey: string;
  baseRef: string;
  check: CommandCheck;
  /** The integration branch's checkout, where the check failed. */
  checkout: string;
  logDir: string;
  /** Docs/decisions/0074, 0077: probes reuse passes by tree; every run gets the checks' environment. */
  cache?: CheckCache;
  env?: Record<string, string>;
}): Promise<BisectResult> {
  let probes = 0;
  const run = async (cwd: string, tag: string) => {
    probes++;
    // The rerun asks whether the failure repeats, so it always runs; probes of other commits may use the cache.
    const cache = tag === 'rerun' ? undefined : i.cache;
    return runCommandCheck(i.check, {
      cwd,
      logDir: join(i.logDir, tag),
      ...(cache ? { cache } : {}),
      ...(i.env ? { env: i.env } : {}),
    });
  };
  const again = await run(i.checkout, 'rerun');
  if (again.ok) return { kind: 'flaky', check: again };
  const base = await i.ws.integrationBase(i.externalKey, i.baseRef);
  // Docs/decisions/0131: probes run in the environment the failing checkout had, so they test the code, not it.
  const probe = async (commit: string) => {
    const dir = await i.ws.probeWorktree(i.externalKey, commit);
    await i.ws.carryEnvironment(i.checkout, dir, 'copy');
    return dir;
  };
  const atBase = await run(await probe(base), 'base');
  if (!atBase.ok) return { kind: 'broken_base', check: atBase };
  const merges = await i.ws.taskMerges(i.externalKey, base);
  const at = await firstBadMerge(merges.length, async (k) => {
    const r = await run(await probe(merges[k]!.commit), `probe-${k}`);
    return !r.ok;
  });
  const merge = merges[at];
  return {
    kind: 'placed',
    check: again,
    taskKey: merge ? mergedTaskKey(merge.subject) : null,
    commit: merge?.commit ?? null,
    probes,
  };
}
