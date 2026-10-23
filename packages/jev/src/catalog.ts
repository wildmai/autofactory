// Section 10.2: config/judgments/<checkpoint>.yaml.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

const Noul = z.object({
  type: z.literal('noul'),
  instructions: z.string(),
  criteria: z.object({ true: z.string(), false: z.string() }).optional(),
});
const Choice = z.object({
  type: z.literal('choice'),
  instructions: z.string(),
  criteria: z.record(z.string(), z.string()),
});
const Score = z.object({
  type: z.literal('score'),
  instructions: z.string(),
  criteria: z.array(z.string()).min(1).max(10),
});
export const QuestionSchema = z.discriminatedUnion('type', [Noul, Choice, Score]);
export type Question = z.infer<typeof QuestionSchema>;

export const CheckpointSchema = z.object({
  id: z.string(),
  version: z.number().int().positive(),
  model: z.string(),
  state_builder: z.string(),
  route_on: z.string(),
  questions: z.record(z.string(), QuestionSchema),
});
export type Checkpoint = z.infer<typeof CheckpointSchema>;
export type Catalog = Map<string, Checkpoint>;

export function loadCatalog(configDir: string): Catalog {
  const root = join(configDir, 'judgments');
  const out: Catalog = new Map();
  if (!existsSync(root)) return out;
  for (const f of readdirSync(root)
    .filter((x) => x.endsWith('.yaml'))
    .sort()) {
    const cp = CheckpointSchema.parse(parseYaml(readFileSync(join(root, f), 'utf8')));
    const choice = Object.values(cp.questions).find(
      (q) =>
        q.type === 'choice' && (Object.keys(q.criteria).length < 1 || Object.keys(q.criteria).length > 255),
    );
    if (choice) throw new Error(`${cp.id}: choice questions need 1-255 options`);
    if (!cp.questions[cp.route_on])
      throw new Error(`${cp.id}: route_on names unknown question ${cp.route_on}`);
    out.set(cp.id, cp);
  }
  return out;
}
