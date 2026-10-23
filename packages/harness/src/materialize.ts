import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { harnessSchema } from '@factory/contracts';
import { execa } from 'execa';
import type { McpServerSpec, ResolvedRole, RunRequest } from './types';

export type SecretResolver = (name: string) => Promise<string>;

/** Every file the factory writes for one run. Resolved secrets live only in mcp.json / config.toml. */
export type RunPaths = {
  runDir: string;
  artifactDir: string;
  transcriptPath: string;
  schemaPath: string;
  promptPath: string;
  rolePromptPath: string;
  mcpPath: string;
  settingsPath: string;
  codexHome: string;
  lastMessagePath: string;
};

export function runPaths(factoryHome: string, runId: string): RunPaths {
  const runDir = join(factoryHome, 'runs', runId);
  const artifactDir = join(factoryHome, 'artifacts', runId);
  return {
    runDir,
    artifactDir,
    transcriptPath: join(artifactDir, 'transcript.jsonl'),
    schemaPath: join(runDir, 'schema.json'),
    promptPath: join(runDir, 'prompt.md'),
    rolePromptPath: join(runDir, 'role-prompt.md'),
    mcpPath: join(runDir, 'mcp.json'),
    settingsPath: join(runDir, 'settings.json'),
    codexHome: join(runDir, 'codex-home'),
    lastMessagePath: join(runDir, 'last-message.json'),
  };
}

/** Read denies added to every Claude Code run on top of the role's own rules (section 8.1). */
export const SECRET_READ_DENIES = ['Read(**/.env*)', 'Read(**/*.pem)', 'Read(**/*.key)', 'Read(**/id_rsa*)'];
export const SKILL_EXCLUDE = '.claude/skills/factory-*/';
export const MAX_INLINED_SKILLS_CHARS = 20_000;

async function resolveEnv(
  env: Record<string, string>,
  resolve: SecretResolver,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) out[k] = v.startsWith('secret:') ? await resolve(v.slice(7)) : v;
  return out;
}

async function resolveServers(servers: McpServerSpec[], resolve: SecretResolver): Promise<McpServerSpec[]> {
  return Promise.all(servers.map(async (s) => ({ ...s, env: await resolveEnv(s.env, resolve) })));
}

function writeFile(path: string, content: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode });
}

/** Rejects skill file paths that would escape the skill folder. */
function safeRelative(p: string): string {
  const n = normalize(p);
  if (isAbsolute(n) || n.startsWith('..')) throw new Error(`skill file path escapes its folder: ${p}`);
  return n;
}

async function gitCommonDir(cwd: string): Promise<string | null> {
  const r = await execa('git', ['rev-parse', '--git-common-dir'], { cwd, reject: false });
  if (r.exitCode !== 0) return null;
  const dir = String(r.stdout).trim();
  return isAbsolute(dir) ? dir : join(cwd, dir);
}

/** Adds the factory skill folder pattern to info/exclude so skills never show up in diffs. */
export async function excludeSkillsFromGit(cwd: string): Promise<void> {
  const common = await gitCommonDir(cwd);
  if (!common) return;
  const exclude = join(common, 'info', 'exclude');
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (current.split('\n').includes(SKILL_EXCLUDE)) return;
  mkdirSync(dirname(exclude), { recursive: true });
  appendFileSync(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}${SKILL_EXCLUDE}\n`);
}

export async function materializeClaude(
  req: RunRequest,
  paths: RunPaths,
  resolve: SecretResolver,
  rolePrompt: string = req.role.prompt,
): Promise<void> {
  mkdirSync(paths.artifactDir, { recursive: true });
  writeFile(paths.schemaPath, JSON.stringify(harnessSchema(req.outputSchema as Record<string, unknown>)));
  writeFile(paths.rolePromptPath, rolePrompt);
  writeFile(paths.promptPath, req.prompt);
  const servers = await resolveServers(req.role.mcpServers, resolve);
  const mcpServers = Object.fromEntries(
    servers.map((s) => [s.name, { command: s.command, args: s.args, env: s.env }]),
  );
  writeFile(paths.mcpPath, JSON.stringify({ mcpServers }, null, 2));
  writeFile(paths.settingsPath, JSON.stringify({ permissions: { deny: SECRET_READ_DENIES } }, null, 2));

  for (const skill of req.role.skills) {
    const dir = join(req.cwd, '.claude', 'skills', `factory-${skill.name}`);
    rmSync(dir, { recursive: true, force: true });
    for (const f of skill.files) writeFile(join(dir, safeRelative(f.path)), f.content, 0o644);
  }
  if (req.role.skills.length > 0) await excludeSkillsFromGit(req.cwd);
}

/** Role prompt plus inlined skills, capped at 20,000 characters of skill text (section 8.2). */
export function codexPromptHeader(role: ResolvedRole): string {
  const parts = [role.prompt.trim()];
  let budget = MAX_INLINED_SKILLS_CHARS;
  for (const skill of role.skills) {
    const main = skill.files.find((f) => f.path === 'SKILL.md') ?? skill.files[0];
    if (!main || budget <= 0) continue;
    const text = main.content.slice(0, budget);
    budget -= text.length;
    parts.push(`## Skill: ${skill.name}\n\n${text.trim()}`);
  }
  return `${parts.join('\n\n')}\n\n---\n\n`;
}

function tomlString(s: string): string {
  return JSON.stringify(s);
}

export function codexConfigToml(role: ResolvedRole, servers: McpServerSpec[], model: string | null): string {
  const lines: string[] = [];
  if (model) lines.push(`model = ${tomlString(model)}`);
  lines.push(`sandbox_mode = ${tomlString(role.permissions.codex.sandbox)}`);
  lines.push('approval_policy = "never"');
  lines.push('', '[sandbox_workspace_write]', 'network_access = false');
  for (const s of servers) {
    lines.push('', `[mcp_servers.${tomlString(s.name)}]`);
    lines.push(`command = ${tomlString(s.command)}`);
    lines.push(`args = [${s.args.map(tomlString).join(', ')}]`);
    if (Object.keys(s.env).length > 0) {
      lines.push(
        `env = { ${Object.entries(s.env)
          .map(([k, v]) => `${tomlString(k)} = ${tomlString(v)}`)
          .join(', ')} }`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

export async function materializeCodex(
  req: RunRequest,
  paths: RunPaths,
  resolve: SecretResolver,
  opts: { operatorAuthPath?: string } = {},
): Promise<void> {
  mkdirSync(paths.artifactDir, { recursive: true });
  mkdirSync(paths.codexHome, { recursive: true, mode: 0o700 });
  writeFile(paths.schemaPath, JSON.stringify(harnessSchema(req.outputSchema as Record<string, unknown>)));
  writeFile(paths.promptPath, req.resumeSessionId ? req.prompt : codexPromptHeader(req.role) + req.prompt);
  const servers = await resolveServers(req.role.mcpServers, resolve);
  writeFile(join(paths.codexHome, 'config.toml'), codexConfigToml(req.role, servers, req.role.model));

  // Subscription login instead of CODEX_API_KEY: link the operator's auth.json, mode 600.
  if (!req.env.CODEX_API_KEY) {
    const auth = opts.operatorAuthPath ?? join(homedir(), '.codex', 'auth.json');
    const link = join(paths.codexHome, 'auth.json');
    if (existsSync(auth) && !existsSync(link)) {
      chmodSync(auth, 0o600);
      symlinkSync(auth, link);
    }
  }
}

/** Deletes per-run config that may contain resolved secrets (section 9, MCP servers). */
export function cleanupRunSecrets(paths: RunPaths): void {
  rmSync(paths.mcpPath, { force: true });
  rmSync(join(paths.codexHome, 'config.toml'), { force: true });
  rmSync(join(paths.codexHome, 'auth.json'), { force: true });
}
