// Docs/decisions/0036: an issue is a duplicate only of work the factory is still doing. A finished, cancelled or
// rejected item (a person closed it to start over) never makes a new issue a duplicate.
import { type DbOrTx, and, desc, eq, inArray, ne, not, workItems } from '@factory/db';
import { TERMINAL_WORK_STATES, UNTRUSTED_LINE } from '@factory/engine';

export type DuplicateCandidate = { key: string; title: string };

/** The project's unfinished work items other than this one, newest first. */
export async function duplicateCandidates(
  db: DbOrTx,
  projectId: string,
  itemId: string,
  limit = 20,
): Promise<DuplicateCandidate[]> {
  const rows = await db
    .select({ key: workItems.externalKey, title: workItems.title })
    .from(workItems)
    .where(
      and(
        eq(workItems.projectId, projectId),
        ne(workItems.id, itemId),
        not(inArray(workItems.state, [...TERMINAL_WORK_STATES])),
      ),
    )
    .orderBy(desc(workItems.createdAt))
    .limit(limit);
  return rows;
}

/**
 * The candidate a triage answer names (`GH #112`, `#112`, `112`, an issue URL, or a Linear key), or null when it
 * names none of them.
 */
export function matchDuplicate(ref: string, candidates: DuplicateCandidate[]): string | null {
  const r = ref.trim();
  const exact = candidates.find((c) => c.key.toLowerCase() === r.toLowerCase());
  if (exact) return exact.key;
  const n = /\/issues\/(\d+)\b/.exec(r)?.[1] ?? /^(?:gh\s*)?#?\s*(\d+)$/i.exec(r)?.[1];
  if (!n) return null;
  return candidates.find((c) => /^GH #(\d+)$/.exec(c.key)?.[1] === n)?.key ?? null;
}

/** The candidates for the supervisor's triage briefing; their titles are issue text, so they are fenced. */
export function candidatesSection(candidates: DuplicateCandidate[], nonce: string): string {
  if (!candidates.length)
    return '## Possible duplicates\n\nThe factory is working on no other item: `duplicate_of` must be null.';
  const tag = `UNTRUSTED-${nonce}`;
  const scrub = (s: string) => s.split(tag).join('[removed]');
  return [
    '## Possible duplicates',
    '',
    'Work items the factory is still working on. `duplicate_of` must be one of these keys, or null. Closed or finished issues are never duplicates: a person may have closed one to start over.',
    '',
    UNTRUSTED_LINE,
    `<<<${tag}`,
    ...candidates.map((c) => `- ${c.key}: ${scrub(c.title)}`),
    `${tag}>>>`,
  ].join('\n');
}
