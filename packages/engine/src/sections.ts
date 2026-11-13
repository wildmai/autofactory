// Docs/decisions/0073: a briefing as named sections, so a resumed session gets only what changed since its last run.
import { createHash } from 'node:crypto';
import { withRetiredNotice } from './retired';

/**
 * One part of a briefing. `fresh` sections (rework feedback, findings, a recheck, what changed in the settings) are
 * news by nature and always go to a resumed session; the others go again only when their text changed.
 */
export type Section = { name: string; text: string; fresh?: boolean };

export type Briefing = {
  /** The first line of a full briefing (`# Task fe: Page`). */
  title: string;
  sections: Section[];
  /** The nonce the briefing's fences use; it is left out of the hashes so an unchanged section hashes the same. */
  nonce: string;
};

/** Section name → hash of its text, stored with the run (run.started `briefing`). */
export type SectionHashes = Record<string, string>;

export function sectionHashes(b: Briefing): SectionHashes {
  const out: SectionHashes = {};
  for (const s of b.sections)
    out[s.name] = createHash('sha256').update(s.text.split(b.nonce).join('')).digest('hex').slice(0, 16);
  return out;
}

/** The whole briefing, for a new session. */
export function renderBriefing(b: Briefing): string {
  return withRetiredNotice(`${b.sections.map((s) => s.text).join('\n\n')}\n`);
}

export const RESUME_INTRO =
  'This session already holds your briefing and your work from the last run. Only what changed since follows; everything else in the briefing still holds.';

/**
 * What a resumed session is sent: the fresh sections and the sections whose text changed since the run it resumes.
 * Without the hashes of that run (an older run, or one that never started), the whole briefing.
 */
export function resumeBriefing(
  b: Briefing,
  previous: SectionHashes | null,
  heading: string,
): { text: string; resumed: boolean; sent: string[] } {
  if (!previous) return { text: renderBriefing(b), resumed: false, sent: b.sections.map((s) => s.name) };
  const now = sectionHashes(b);
  // The heading stands in for the header, whose cycle number changes every round.
  const changed = b.sections.filter(
    (s) => s.name !== 'header' && (s.fresh || previous[s.name] !== now[s.name]),
  );
  const text = [`${heading}\n\n${RESUME_INTRO}`, ...changed.map((s) => s.text)].join('\n\n');
  return { text: withRetiredNotice(`${text}\n`), resumed: true, sent: changed.map((s) => s.name) };
}
