// Section 11.1 plan validation (code) and section 7.4 due dates.
import { type Plan, pathGlobs } from '@factory/contracts';
import type { Playbook } from '@factory/registry';
import picomatch from 'picomatch';
import { isRetiredCriterion } from './retired';

export type PlanTask = Plan['tasks'][number];

export type PlanValidationContext = {
  /** Roles with a published version, with whether they write files. */
  /** unavailable: why the role cannot run on this host (decision 0020), e.g. it needs a container runtime. */
  roles: Map<string, { writes: boolean; unavailable?: string }>;
  installedHarnesses: Set<'claude_code' | 'codex'>;
  playbook: Playbook | null;
  readiness: number | null;
  /** Minutes the work item may take; estimates may use at most 80% of it. */
  budgetMinutes: number;
  /**
   * Docs/decisions/0066: a small issue (isSmallIssue). The playbook's required roles and order rules do not apply;
   * the plan has at most the playbook's `small.max_tasks` tasks.
   */
  small?: boolean;
};

const DEVELOPER_ROLES = new Set(['backend', 'frontend', 'deployer']);

/** Returns a topological order, or null when the graph has a cycle. */
export function topoOrder(tasks: Pick<PlanTask, 'key' | 'depends_on'>[]): string[] | null {
  const keys = new Set(tasks.map((t) => t.key));
  const indeg = new Map(tasks.map((t) => [t.key, t.depends_on.filter((d) => keys.has(d)).length]));
  const order: string[] = [];
  const queue = tasks.filter((t) => indeg.get(t.key) === 0).map((t) => t.key);
  while (queue.length) {
    const k = queue.shift()!;
    order.push(k);
    for (const t of tasks) {
      if (t.depends_on.includes(k)) {
        indeg.set(t.key, indeg.get(t.key)! - 1);
        if (indeg.get(t.key) === 0) queue.push(t.key);
      }
    }
  }
  return order.length === tasks.length ? order : null;
}

/** Every key reachable through depends_on from `key` (its ancestors). */
export function ancestors(tasks: Pick<PlanTask, 'key' | 'depends_on'>[], key: string): Set<string> {
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const out = new Set<string>();
  const stack = [...(byKey.get(key)?.depends_on ?? [])];
  while (stack.length) {
    const k = stack.pop()!;
    if (out.has(k)) continue;
    out.add(k);
    stack.push(...(byKey.get(k)?.depends_on ?? []));
  }
  return out;
}

/** The shared contract work that frontend and backend must finish before either starts. */
export function contractTaskKeys(tasks: Pick<PlanTask, 'key' | 'role' | 'depends_on'>[]): Set<string> {
  const implementations = tasks.filter((task) => ['frontend', 'backend'].includes(task.role));
  if (
    !implementations.some((task) => task.role === 'frontend') ||
    !implementations.some((task) => task.role === 'backend')
  )
    return new Set();
  const prerequisites = implementations.map((task) => ancestors(tasks, task.key));
  return new Set(
    tasks
      .filter((task) => task.role === 'architect' && prerequisites.some((before) => before.has(task.key)))
      .map((task) => task.key),
  );
}

const inDocsPath = (path: string, dir: string): boolean =>
  pathGlobs([path]).some((glob) => glob === `docs/${dir}` || glob.startsWith(`docs/${dir}/`));
export const contractDocumentPath = (path: string): boolean =>
  inDocsPath(path, 'contracts') || inDocsPath(path, 'adr');
export const specDocumentPath = (path: string): boolean => inDocsPath(path, 'specs');

/**
 * Docs/decisions/0044: the tasks that reproduce a bug. In a `bug` work item, a tester task that no developer task
 * comes before, and that a developer task builds on, writes a test that fails until the fix lands.
 */
export function reproduceTaskKeys(
  kind: string | null,
  tasks: Array<Pick<PlanTask, 'key' | 'depends_on'> & { role: string }>,
): Set<string> {
  const out = new Set<string>();
  if (kind !== 'bug') return out;
  const devs = tasks.filter((t) => DEVELOPER_ROLES.has(t.role));
  for (const t of tasks) {
    if (t.role !== 'tester') continue;
    const before = ancestors(tasks, t.key);
    if (devs.some((d) => before.has(d.key))) continue;
    if (devs.some((d) => ancestors(tasks, d.key).has(t.key))) out.add(t.key);
  }
  return out;
}

/** The literal directory prefix of a glob, as path segments ('src/api/**' → ['src', 'api']). */
export function globPrefix(glob: string): string[] {
  const segs = glob.split('/').filter(Boolean);
  const out: string[] = [];
  for (const s of segs) {
    if (/[*?[\]{}!]/.test(s)) break;
    out.push(s);
  }
  return out;
}

/** Conservative overlap test: two globs overlap when one literal prefix contains the other. */
export function globsOverlap(a: string, b: string): boolean {
  const pa = globPrefix(a);
  const pb = globPrefix(b);
  const n = Math.min(pa.length, pb.length);
  for (let i = 0; i < n; i++) if (pa[i] !== pb[i]) return false;
  return true;
}

function hasRole(tasks: PlanTask[], roles: string[]): PlanTask[] {
  return tasks.filter((t) => roles.includes(t.role));
}

export function validatePlan(plan: Plan, ctx: PlanValidationContext): string[] {
  const errors: string[] = [];
  const tasks = plan.tasks;
  // Docs/decisions/0045: a plan that changes nothing has a reason and no tasks; nothing else applies to it.
  if (plan.no_change !== null) {
    if (!plan.no_change.trim())
      errors.push('no_change is empty: give the reason with the files that show it, or null.');
    if (tasks.length) errors.push('A plan with no_change has no tasks: set no_change to null to plan work.');
    return errors;
  }
  if (tasks.length === 0) errors.push('The plan has no tasks.');

  const seen = new Set<string>();
  for (const t of tasks) {
    if (seen.has(t.key)) errors.push(`Task key "${t.key}" repeats.`);
    seen.add(t.key);
  }
  for (const t of tasks) {
    for (const d of t.depends_on)
      if (!seen.has(d)) errors.push(`Task "${t.key}" depends on unknown task "${d}".`);
    if (t.depends_on.includes(t.key)) errors.push(`Task "${t.key}" depends on itself.`);
  }
  if (tasks.length && seen.size === tasks.length && !topoOrder(tasks))
    errors.push('The task graph has a cycle.');

  for (const t of tasks) {
    const role = ctx.roles.get(t.role);
    if (!role)
      errors.push(`Task "${t.key}" uses role "${t.role}", which is unknown or has no published version.`);
    else if (role.unavailable)
      errors.push(`Task "${t.key}" uses role "${t.role}", which cannot run here: ${role.unavailable}.`);
    if (t.harness && !ctx.installedHarnesses.has(t.harness))
      errors.push(`Task "${t.key}" asks for harness ${t.harness}, which is not installed.`);
    if (t.acceptance.length === 0) errors.push(`Task "${t.key}" has no acceptance criteria.`);
    // Docs/decisions/0068: the change-size limit is gone; a plan built around it is out of date.
    for (const c of t.acceptance)
      if (isRetiredCriterion(c))
        errors.push(
          `Task "${t.key}" criterion ${c.id} is about the size of the change (diff_size, a changed-lines limit). The factory has no such limit any more: drop the criterion, and any split or goal that only served it.`,
        );
    if (role?.writes && t.allowed_paths.length === 0)
      errors.push(`Task "${t.key}" uses writing role "${t.role}" but has no allowed_paths.`);
    if (t.estimate_minutes <= 0) errors.push(`Task "${t.key}" needs a positive estimate_minutes.`);
  }

  // Two tasks that can run at the same time must not share paths.
  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      const a = tasks[i]!;
      const b = tasks[j]!;
      if (ancestors(tasks, a.key).has(b.key) || ancestors(tasks, b.key).has(a.key)) continue;
      const clash = a.allowed_paths.flatMap((pa) =>
        b.allowed_paths.filter((pb) => globsOverlap(pa, pb)).map((pb) => `${pa} / ${pb}`),
      );
      if (clash.length)
        errors.push(
          `Tasks "${a.key}" and "${b.key}" can run at the same time but share paths: ${clash.slice(0, 3).join(', ')}.`,
        );
    }
  }

  if (ctx.playbook && ctx.small) {
    const max = ctx.playbook.small.max_tasks;
    if (tasks.length > max)
      errors.push(
        `This is a small issue: plan at most ${max} task(s) (${ctx.playbook.small.chain}). The checker verifies the merged work, so leave out separate spec, test, review and report tasks.`,
      );
  } else if (ctx.playbook) errors.push(...playbookViolations(plan, ctx.playbook, ctx.readiness));

  const total = tasks.reduce((n, t) => n + Math.max(0, t.estimate_minutes), 0);
  if (total > ctx.budgetMinutes * 0.8) {
    errors.push(
      `Estimates add up to ${total} minutes, more than 80% of the ${ctx.budgetMinutes}-minute budget.`,
    );
  }
  return errors;
}

function playbookViolations(plan: Plan, pb: Playbook, readiness: number | null): string[] {
  const errors: string[] = [];
  const tasks = plan.tasks;
  const missing = pb.requires.filter((r) => !tasks.some((t) => t.role === r));
  if (missing.length) errors.push(`The ${pb.kind} playbook requires role(s): ${missing.join(', ')}.`);
  const dependsOnAll = (t: PlanTask, others: PlanTask[]) => {
    const anc = ancestors(tasks, t.key);
    return others.every((o) => o.key === t.key || anc.has(o.key));
  };
  for (const rule of pb.order_rules) {
    if (rule === 'contract_before_parallel') {
      const fe = hasRole(tasks, ['frontend']);
      const be = hasRole(tasks, ['backend']);
      if (fe.length && be.length) {
        const keys = contractTaskKeys(tasks);
        const contracts = tasks.filter((task) => keys.has(task.key));
        if (!contracts.length || ![...fe, ...be].every((task) => dependsOnAll(task, contracts))) {
          errors.push(
            'Frontend and backend tasks must both depend on the same architect contract tasks (contract_before_parallel).',
          );
        }
        for (const contract of contracts) {
          if (
            !contract.allowed_paths.some((path) => inDocsPath(path, 'contracts')) ||
            contract.allowed_paths.some((path) => !contractDocumentPath(path))
          ) {
            errors.push(
              `Contract task "${contract.key}" must write under docs/contracts/ (and optionally docs/adr/). Move scaffolding and implementation to a dependent developer task.`,
            );
          }
          const before = ancestors(tasks, contract.key);
          for (const task of tasks) {
            if (task.key === contract.key) continue;
            const writesSpec = task.role === 'analyst' && before.has(task.key);
            if (writesSpec && (!task.allowed_paths.length || !task.allowed_paths.every(specDocumentPath))) {
              errors.push(`Specification task "${task.key}" must write under docs/specs/ only.`);
            }
            if (before.has(task.key) && DEVELOPER_ROLES.has(task.role)) {
              errors.push(
                `Implementation task "${task.key}" must follow the contract alignment gate, not precede "${contract.key}".`,
              );
            }
            if (
              !keys.has(task.key) &&
              task.allowed_paths.some((path) =>
                pathGlobs([path]).some(
                  (normalized) =>
                    globsOverlap(normalized.toLowerCase(), 'docs/contracts/**') ||
                    (!writesSpec && globsOverlap(normalized.toLowerCase(), 'docs/specs/**')),
                ),
              )
            ) {
              errors.push(
                `Task "${task.key}" may not change the specification or contract owned by the prerequisites of "${contract.key}".`,
              );
            }
          }
        }
      }
    }
    if (
      rule === 'spec_first' &&
      pb.spec_when_readiness_below !== null &&
      readiness !== null &&
      readiness < pb.spec_when_readiness_below
    ) {
      const spec = hasRole(tasks, ['analyst']);
      const rest = tasks.filter((t) => t.role !== 'analyst');
      if (!spec.length || !rest.every((t) => spec.some((s) => ancestors(tasks, t.key).has(s.key)))) {
        errors.push(
          `Readiness ${readiness} is below ${pb.spec_when_readiness_below}: an analyst spec task must come first (spec_first).`,
        );
      }
    }
    if (rule === 'reproduce_first') {
      const devs = tasks.filter((t) => DEVELOPER_ROLES.has(t.role));
      const testers = hasRole(tasks, ['tester']);
      if (devs.length && !devs.every((d) => testers.some((t) => ancestors(tasks, d.key).has(t.key)))) {
        errors.push('A tester task must reproduce the bug before any developer task (reproduce_first).');
      }
    }
    if (rule === 'tester_after_developers') {
      const devs = tasks.filter((t) => DEVELOPER_ROLES.has(t.role) && t.role !== 'deployer');
      const testers = hasRole(tasks, ['tester']);
      if (devs.length && testers.length && !testers.some((t) => dependsOnAll(t, devs))) {
        errors.push('A tester task must depend on every developer task (tester_after_developers).');
      }
    }
    if (rule === 'reviewer_last') {
      const reviewers = hasRole(tasks, ['reviewer']);
      const others = tasks.filter((t) => !['reviewer', 'deployer'].includes(t.role));
      if (reviewers.length && !reviewers.some((r) => dependsOnAll(r, others))) {
        errors.push('The reviewer task must depend on every task except the deployer (reviewer_last).');
      }
    }
  }
  return errors;
}

/** Length in minutes of the longest dependency chain. */
export function criticalPathMinutes(
  tasks: Pick<PlanTask, 'key' | 'depends_on' | 'estimate_minutes'>[],
): number {
  const order = topoOrder(tasks) ?? tasks.map((t) => t.key);
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const finish = new Map<string, number>();
  for (const k of order) {
    const t = byKey.get(k)!;
    const start = Math.max(0, ...t.depends_on.map((d) => finish.get(d) ?? 0));
    finish.set(k, start + Math.max(0, t.estimate_minutes));
  }
  return Math.max(0, ...finish.values());
}

function localDate(d: Date, timeZone: string): { y: number; m: number; day: number; weekday: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  return { y: Number(get('year')), m: Number(get('month')), day: Number(get('day')), weekday };
}

/**
 * Section 7.4: now + critical path × 1.5, rounded up to the next working day (Mon–Fri) in the
 * project timezone. Returns YYYY-MM-DD.
 */
export function dueDate(
  tasks: Pick<PlanTask, 'key' | 'depends_on' | 'estimate_minutes'>[],
  now: Date,
  timeZone: string,
): string {
  const end = new Date(now.getTime() + criticalPathMinutes(tasks) * 1.5 * 60_000);
  let { y, m, day, weekday } = localDate(end, timeZone);
  let cursor = Date.UTC(y, m - 1, day);
  while (weekday === 0 || weekday === 6) {
    cursor += 86_400_000;
    weekday = (weekday + 1) % 7;
  }
  const d = new Date(cursor);
  ({ y, m, day } = { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, day: d.getUTCDate() });
  return `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Docs/decisions/0049: P1 found that a task needed files outside its allowed paths. A replan that keeps the task under
 * the same key gets those files added to its allowed paths, except any that policy forbids: the planner keeps the
 * split, code keeps the scope the checks proved necessary.
 */
export function widenNeededPaths<T extends { key: string; allowed_paths: string[] }>(
  tasks: T[],
  needed: Map<string, string[]>,
  forbidden: string[],
): { tasks: T[]; widened: Array<{ key: string; paths: string[] }> } {
  const isForbidden = forbidden.length ? picomatch(pathGlobs(forbidden), { dot: true }) : () => false;
  const widened: Array<{ key: string; paths: string[] }> = [];
  const out = tasks.map((t) => {
    const want = needed.get(t.key) ?? [];
    if (!want.length || !t.allowed_paths.length) return t;
    const allowed = picomatch(pathGlobs(t.allowed_paths), { dot: true });
    const add = [...new Set(want)].filter((f) => !allowed(f) && !isForbidden(f));
    if (!add.length) return t;
    widened.push({ key: t.key, paths: add });
    return { ...t, allowed_paths: [...t.allowed_paths, ...add] };
  });
  return { tasks: out, widened };
}
