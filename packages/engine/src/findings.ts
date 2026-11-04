// Docs/decisions/0028: a problem one task finds in another task's work goes back to the task that owns it.
import { type Finding, pathGlobs } from '@factory/contracts';
import picomatch from 'picomatch';

export type FindingRoute = 'routed' | 'unrouted' | 'open';

/** A task of the active plan, as routing sees it. */
export type RoutingTask = {
  id: string;
  key: string;
  state: string;
  allowedPaths: string[];
  /** `files_changed` of the task's latest report. */
  filesChanged: string[];
};

export type RoutedFinding = { finding: Finding; status: FindingRoute; ownerId: string | null };

const matcher = (globs: string[]) =>
  globs.length ? picomatch(pathGlobs(globs), { dot: true }) : () => false;

/**
 * Finds the owner of each finding, in code. A `minor` finding stays `open` (stored, not acted on). A blocker or
 * major one is `routed` to the one accepted task, other than the reporter, whose allowed paths match the file
 * (several: the one whose report changed it). A file inside the reporter's own paths, or no single owner, is
 * `unrouted`: the reporter's Act rules handle it as before.
 */
export function routeFindings(
  found: Finding[],
  reporter: { id: string; allowedPaths: string[] },
  planTasks: RoutingTask[],
): RoutedFinding[] {
  const own = matcher(reporter.allowedPaths);
  const candidates = planTasks
    .filter((t) => t.id !== reporter.id && t.state === 'accepted')
    .map((t) => ({ task: t, owns: matcher(t.allowedPaths) }));
  return found.map((finding) => {
    if (finding.severity === 'minor') return { finding, status: 'open', ownerId: null };
    const file = finding.file.replace(/^\.?\//, '');
    if (own(file)) return { finding, status: 'unrouted', ownerId: null };
    let owners = candidates.filter((c) => c.owns(file));
    if (owners.length > 1) owners = owners.filter((c) => c.task.filesChanged.includes(file));
    return owners.length === 1
      ? { finding, status: 'routed', ownerId: owners[0]!.task.id }
      : { finding, status: 'unrouted', ownerId: null };
  });
}
