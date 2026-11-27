import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

export const ORDER_RULES = [
  'contract_before_parallel',
  'reproduce_first',
  'tester_after_developers',
  'reviewer_last',
  'spec_first',
] as const;

/** config/playbooks/<kind>.yaml (section 11.2). */
export const PlaybookSchema = z.object({
  kind: z.string(),
  /** Legacy and customized playbooks remain mandatory unless explicitly made advisory. */
  enforcement: z.enum(['required', 'recommended']).default('required'),
  description: z.string().default(''),
  requires: z.array(z.string()).default([]),
  order_rules: z.array(z.enum(ORDER_RULES)).default([]),
  spec_when_readiness_below: z.number().int().min(1).max(6).nullable().default(null),
  approval: z.enum(['required', 'none']).default('required'),
  default_chain: z.string().default(''),
  /**
   * Docs/decisions/0066: a small issue (triage size in `sizes`, not high risk, the checker on) skips the required
   * roles and order rules: at most `max_tasks` tasks, each developer writing the tests for its own change, and the
   * checker verifies the merged work. `chain` says so to the supervisor.
   */
  small: z
    .object({
      sizes: z.array(z.enum(['XS', 'S', 'M', 'L', 'XL'])).default(['XS', 'S']),
      max_tasks: z.number().int().min(1).default(2),
      chain: z
        .string()
        .default(
          'one developer task per area that changes (usually one), which writes or updates the tests that prove its change',
        ),
    })
    .prefault({}),
});
export type Playbook = z.infer<typeof PlaybookSchema>;

/** Docs/decisions/0066: whether the playbook's small-issue path applies to a work item. */
export function isSmallIssue(
  pb: Pick<Playbook, 'small'> | null,
  triage: { size?: string | null; highRisk?: boolean } | null,
  checkerOn: boolean,
): boolean {
  if (!pb || !triage?.size || triage.highRisk || !checkerOn) return false;
  return (pb.small.sizes as string[]).includes(triage.size);
}

export function loadPlaybooks(configDir: string): Map<string, Playbook> {
  const root = join(configDir, 'playbooks');
  const out = new Map<string, Playbook>();
  if (!existsSync(root)) return out;
  for (const f of readdirSync(root)
    .filter((x) => x.endsWith('.yaml'))
    .sort()) {
    const pb = PlaybookSchema.parse(parseYaml(readFileSync(join(root, f), 'utf8')));
    out.set(pb.kind, pb);
  }
  return out;
}
