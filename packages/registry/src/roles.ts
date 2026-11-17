import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { SCHEMA_NAMES } from '@factory/contracts';
import { COMMON_TOOLS, type McpServerSpec, type SkillBundle } from '@factory/harness';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { EFFORTS, MODEL_TIERS, costLimit } from './config';

/** role.yaml (section 9). */
export const RoleSpecSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/),
  name: z.string(),
  group: z.enum(['control', 'worker']),
  description: z.string().default(''),
  harness: z.enum(['claude_code', 'codex']),
  model: z.string().nullable().default(null),
  // Docs/decisions/0071: with no model of its own, a role runs on its tier's model (harnesses.<h>.tiers), at its effort.
  tier: z.enum(MODEL_TIERS).default('standard'),
  effort: z.enum(EFFORTS).nullable().default(null),
  prompt_file: z.string().default('prompt.md'),
  workspace: z.enum(['worktree', 'readonly_checkout', 'container']).default('worktree'),
  permissions: z
    .object({
      claude: z
        .object({ permission_mode: z.enum(['acceptEdits', 'plan', 'default', 'bypassPermissions']) })
        .prefault({ permission_mode: 'acceptEdits' }),
      codex: z
        .object({ sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']) })
        .prefault({ sandbox: 'workspace-write' }),
    })
    .prefault({}),
  // Docs/decisions/0037: a role that names no allow list may use the common tools.
  tools: z
    .object({
      allow: z.array(z.string()).default(() => [...COMMON_TOOLS]),
      deny: z.array(z.string()).default([]),
      // Docs/decisions/0080: calls a person approves first; a task's run waits for the decision.
      ask: z.array(z.string()).default([]),
    })
    .prefault({}),
  skills: z.array(z.string()).default([]),
  mcp_servers: z.array(z.string()).default([]),
  // Docs/decisions/0063: no cycle or turn counts; a run ends by time or cost, a task's loop by the cost limits.
  // Older role.yaml files and stored versions may still carry max_cycles and max_turns; they are dropped.
  budget: z
    .object({
      max_minutes: z.number().positive().default(30),
      // Docs/decisions/0064: what the role's agent may spend on one task (on one issue for a role without tasks),
      // across all its runs; $20 unless set, `unlimited` or null for none. A 0 meant "no cap of its own" (0030).
      max_cost_usd: costLimit(20).transform((v) => (v === 0 ? null : v)),
    })
    .prefault({}),
  output_schema: z.enum(SCHEMA_NAMES),
});
export type RoleSpec = z.infer<typeof RoleSpecSchema>;

export function parseRoleSpec(raw: unknown): RoleSpec {
  const r = RoleSpecSchema.safeParse(raw);
  if (!r.success)
    throw new Error(
      `Invalid role: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  return r.data;
}

export function loadRoleDir(dir: string): { spec: RoleSpec; prompt: string } {
  const spec = parseRoleSpec(parseYaml(readFileSync(join(dir, 'role.yaml'), 'utf8')));
  const prompt = readFileSync(join(dir, spec.prompt_file), 'utf8');
  return { spec, prompt };
}

export function loadRoles(configDir: string): Array<{ spec: RoleSpec; prompt: string }> {
  const root = join(configDir, 'roles');
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((d) => existsSync(join(root, d, 'role.yaml')))
    .sort()
    .map((d) => loadRoleDir(join(root, d)));
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** A skill folder, content-addressed by SHA-256 over its sorted files (section 9). */
export function loadSkillDir(
  dir: string,
  name: string,
): SkillBundle & { description: string; source: 'library' | 'project' } {
  const files = walk(dir)
    .map((p) => ({ path: relative(dir, p), content: readFileSync(p, 'utf8') }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const hash = createHash('sha256');
  for (const f of files) hash.update(`${f.path}\0${f.content}\0`);
  const main = files.find((f) => f.path === 'SKILL.md')?.content ?? '';
  const description = main.match(/^description:\s*(.+)$/m)?.[1]?.trim() ?? '';
  return { name, sha256: hash.digest('hex'), files, description, source: 'library' };
}

export type SkillLibrary = Map<string, ReturnType<typeof loadSkillDir>>;

/** Library skills from config/skills, overridden by project skills in <repo>/.factory/skills. */
export function loadSkills(configDir: string, repoDir?: string): SkillLibrary {
  const lib: SkillLibrary = new Map();
  const add = (root: string, source: 'library' | 'project') => {
    if (!existsSync(root)) return;
    for (const name of readdirSync(root).sort()) {
      if (existsSync(join(root, name, 'SKILL.md')))
        lib.set(name, { ...loadSkillDir(join(root, name), name), source });
    }
  };
  add(join(configDir, 'skills'), 'library');
  if (repoDir) add(join(repoDir, '.factory', 'skills'), 'project');
  return lib;
}

const McpFileSchema = z.object({
  command: z.string(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  description: z.string().default(''),
});

export type McpLibrary = Map<string, McpServerSpec & { description: string }>;

export function loadMcpServers(configDir: string): McpLibrary {
  const root = join(configDir, 'mcp');
  const lib: McpLibrary = new Map();
  if (!existsSync(root)) return lib;
  for (const file of readdirSync(root)
    .filter((f) => f.endsWith('.json'))
    .sort()) {
    const name = file.replace(/\.json$/, '');
    const spec = McpFileSchema.parse(JSON.parse(readFileSync(join(root, file), 'utf8')));
    lib.set(name, { name, ...spec });
  }
  return lib;
}
