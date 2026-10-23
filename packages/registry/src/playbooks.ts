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
  description: z.string().default(''),
  requires: z.array(z.string()).default([]),
  order_rules: z.array(z.enum(ORDER_RULES)).default([]),
  spec_when_readiness_below: z.number().int().min(1).max(6).nullable().default(null),
  approval: z.enum(['required', 'none']).default('required'),
  default_chain: z.string().default(''),
});
export type Playbook = z.infer<typeof PlaybookSchema>;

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
