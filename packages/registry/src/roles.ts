import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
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
  // ADR 0108: cost values are references only; max_minutes is a recoverable invocation timeout.
  // Older role.yaml files and stored versions may still carry max_cycles and max_turns; they are dropped.
  budget: z
    .object({
      max_minutes: z.number().positive().default(30),
      // Legacy cost reference; numeric, zero, null and unlimited remain readable.
      max_cost_usd: costLimit(20),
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
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.name === '.git') return [];
    if (entry.isDirectory()) return walk(path);
    return entry.isFile() ? [path] : [];
  });
}

export function skillDescription(markdown: string): string {
  const frontmatter = markdown.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/)?.[1];
  if (!frontmatter) return '';
  try {
    const data = parseYaml(frontmatter) as { description?: unknown } | null;
    return typeof data?.description === 'string' ? data.description.trim() : '';
  } catch {
    return '';
  }
}

/** A skill folder, content-addressed by SHA-256 over its sorted files (section 9). */
export function loadSkillDir(
  dir: string,
  name: string,
): SkillBundle & { description: string; source: 'library' | 'project' } {
  const files = walk(dir)
    .map((p) => {
      const bytes = readFileSync(p);
      const path = relative(dir, p).replaceAll('\\', '/');
      const content = bytes.toString('utf8');
      return path === 'SKILL.md' || Buffer.from(content).equals(bytes)
        ? { path, content }
        : { path, content: bytes.toString('base64'), encoding: 'base64' as const };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
  const hash = createHash('sha256');
  for (const f of files) {
    hash.update(`${f.path}\0`);
    hash.update(f.content, f.encoding ?? 'utf8');
    hash.update('\0');
  }
  const main = files.find((f) => f.path === 'SKILL.md')?.content ?? '';
  return { name, sha256: hash.digest('hex'), files, description: skillDescription(main), source: 'library' };
}

export type SkillLibrary = Map<string, ReturnType<typeof loadSkillDir>>;

export function skillFolders(root: string, nested = false): Map<string, string> {
  const folders = new Map<string, string>();
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (entry.name.startsWith('.') && !(nested && entry.name === '.system')) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const path = join(dir, entry.name);
      const file = join(path, 'SKILL.md');
      const main = existsSync(file) ? lstatSync(file, { throwIfNoEntry: false }) : undefined;
      if (main?.isFile()) {
        if (!folders.has(entry.name)) folders.set(entry.name, path);
      } else if (nested && entry.isDirectory()) visit(path);
    }
  };
  if (existsSync(root)) visit(root);
  return folders;
}

/** Library skills from config/skills, overridden by project skills in <repo>/.factory/skills. */
export function loadSkills(configDir: string, repoDir?: string): SkillLibrary {
  const lib: SkillLibrary = new Map();
  const add = (root: string, source: 'library' | 'project') => {
    for (const [name, dir] of skillFolders(root)) {
      lib.set(name, { ...loadSkillDir(dir, name), source });
    }
  };
  add(join(configDir, 'skills'), 'library');
  if (repoDir) add(join(repoDir, '.factory', 'skills'), 'project');
  return lib;
}

export const McpFileSchema = z.object({
  command: z.string().trim().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  description: z.string().default(''),
});

export type McpLibrary = Map<string, McpServerSpec & { description: string }>;

export function readMcpServer(path: string) {
  return McpFileSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

export function loadMcpServers(configDir: string): McpLibrary {
  const root = join(configDir, 'mcp');
  const lib: McpLibrary = new Map();
  if (!existsSync(root)) return lib;
  for (const file of readdirSync(root)
    .filter((f) => f.endsWith('.json'))
    .sort()) {
    const name = file.replace(/\.json$/, '');
    const spec = readMcpServer(join(root, file));
    lib.set(name, { name, ...spec });
  }
  return lib;
}
