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
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { harnessSchema } from '@factory/contracts';
import { execa } from 'execa';
import { stringify as stringifyToml } from 'smol-toml';
import { agentPrompt } from './agents';
import { approvalHooks } from './approvals';
import {
  copyLogin,
  operatorClaudeDir,
  operatorClaudeJson,
  operatorCodexHome,
  readCodexConfig,
  writeBackLogin,
} from './local-config';
import { codexRulesSection, isUnrestricted } from './tool-rules';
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
  /** Docs/decisions/0072: the run's agent definition (`--agents`), Claude Code 2.1.281 and later. */
  agentsPath: string;
  mcpPath: string;
  settingsPath: string;
  codexHome: string;
  /** Shared by every Codex run, so a rework cycle can resume the session an earlier run started. */
  codexSessions: string;
  /** Container runs only: a copy of the operator's Claude config and login (CLAUDE_CONFIG_DIR). */
  claudeConfigDir: string;
  /**
   * Container runs only: Claude Code's sessions (`projects/` of CLAUDE_CONFIG_DIR), shared by every run like
   * codexSessions, so a later run resumes the session an earlier one started (docs/decisions/0080).
   */
  claudeSessions: string;
  lastMessagePath: string;
  /** The run's own directory for scratch files outside the worktree (TMPDIR; docs/decisions/0023). */
  scratchDir: string;
};

/** A project's folder in the factory home (docs/decisions/0057): its settings, checkouts and run files. */
export function projectDir(factoryHome: string, slug: string): string {
  return join(factoryHome, 'projects', slug);
}

/**
 * Where a run's files go. A project's run keeps everything in projects/<slug>/runs/<runId>/: the transcript there,
 * and what the CLI is given (prompts, settings, MCP config with resolved secrets, scratch) in its run/ folder.
 */
export function runPaths(factoryHome: string, runId: string, projectSlug?: string): RunPaths {
  const base = projectSlug ? join(projectDir(factoryHome, projectSlug), 'runs', runId) : null;
  const runDir = base ? join(base, 'run') : join(factoryHome, 'runs', runId);
  const artifactDir = base ?? join(factoryHome, 'artifacts', runId);
  return {
    runDir,
    artifactDir,
    transcriptPath: join(artifactDir, 'transcript.jsonl'),
    schemaPath: join(runDir, 'schema.json'),
    promptPath: join(runDir, 'prompt.md'),
    rolePromptPath: join(runDir, 'role-prompt.md'),
    agentsPath: join(runDir, 'agents.json'),
    mcpPath: join(runDir, 'mcp.json'),
    settingsPath: join(runDir, 'settings.json'),
    codexHome: join(runDir, 'codex-home'),
    codexSessions: join(factoryHome, 'codex', 'sessions'),
    claudeConfigDir: join(runDir, 'claude-config'),
    claudeSessions: join(factoryHome, 'claude', 'projects'),
    lastMessagePath: join(runDir, 'last-message.json'),
    scratchDir: join(runDir, 'scratch'),
  };
}

/** Read denies added to every Claude Code run on top of the role's own rules (section 8.1). */
export const SECRET_READ_DENIES = [
  'Read(//**/.env*)',
  'Read(//**/factory.env*)',
  'Read(//**/project.env*)',
  'Read(//**/*.pem)',
  'Read(//**/*.key)',
  'Read(//**/id_rsa*)',
];
export const SKILL_EXCLUDE = '.claude/skills/factory-*/';
/** Codex has no skill folder of its own here: the full skills sit in the worktree and the prompt points to them. */
export const CODEX_SKILLS_DIR = '.codex/skills';
export const CODEX_SKILL_EXCLUDE = `${CODEX_SKILLS_DIR}/factory-*/`;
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

function writeFile(path: string, content: string | Buffer, mode = 0o600): void {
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
export async function excludeSkillsFromGit(cwd: string, pattern = SKILL_EXCLUDE): Promise<void> {
  const common = await gitCommonDir(cwd);
  if (!common) return;
  const exclude = join(common, 'info', 'exclude');
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (current.split('\n').includes(pattern)) return;
  mkdirSync(dirname(exclude), { recursive: true });
  appendFileSync(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}${pattern}\n`);
}

/** Writes each skill's whole folder to <cwd>/<root>/factory-<name>/, hidden from git by `exclude`. */
async function writeSkills(
  cwd: string,
  skills: ResolvedRole['skills'],
  root: string,
  exclude: string,
): Promise<void> {
  for (const skill of skills) {
    const dir = join(cwd, root, `factory-${skill.name}`);
    rmSync(dir, { recursive: true, force: true });
    for (const f of skill.files)
      writeFile(
        join(dir, safeRelative(f.path)),
        f.encoding ? Buffer.from(f.content, f.encoding) : f.content,
        0o644,
      );
  }
  if (skills.length > 0) await excludeSkillsFromGit(cwd, exclude);
}

/** Where the operator's own config lives; overridable for tests. */
export type OperatorConfig = { claudeDir?: string; claudeJson?: string; codexHome?: string };

export function responseContract(schema: string): string {
  return `## Response contract\nReturn one JSON object containing the answer and evidence. Use the field names in properties and values of the stated types. The JSON Schema below describes the object. Do not copy the schema or write a report file.\n${schema}\n`;
}

export function claudeSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const wire = harnessSchema(schema);
  const properties = wire.properties as Record<string, unknown> | undefined;
  if (wire.title === 'TaskExecution' && properties?.result) {
    const result = properties.result as { anyOf: Record<string, unknown>[] };
    return {
      ...wire,
      properties: { ...properties, result: { ...result, anyOf: result.anyOf.map(claudeSchema) } },
    };
  }
  if (wire.title !== 'WorkReport' || !properties?.wait) return wire;
  return {
    ...wire,
    properties: {
      ...properties,
      wait: {
        description:
          'Use {} when no external timer is required. A real external wait requires minutes and reason.',
        anyOf: [properties.wait, { type: 'object', properties: {}, additionalProperties: false }],
      },
    },
  };
}

export async function materializeClaude(
  req: RunRequest,
  paths: RunPaths,
  resolve: SecretResolver,
  rolePrompt: string = agentPrompt(req.role),
  operator: OperatorConfig = {},
  agents: Record<string, unknown> | null = null,
): Promise<void> {
  mkdirSync(paths.artifactDir, { recursive: true });
  const schema = JSON.stringify(claudeSchema(req.outputSchema as Record<string, unknown>));
  writeFile(paths.schemaPath, schema);
  writeFile(paths.rolePromptPath, rolePrompt);
  if (agents) writeFile(paths.agentsPath, JSON.stringify(agents, null, 2));
  // Some Claude-compatible providers return text and do not enforce --json-schema.
  writeFile(paths.promptPath, req.prompt ? `${req.prompt}\n\n${responseContract(schema)}` : '');
  const servers = await resolveServers(req.role.mcpServers, resolve);
  const mcpServers = Object.fromEntries(
    servers.map((s) => [s.name, { command: s.command, args: s.args, env: s.env }]),
  );
  writeFile(paths.mcpPath, JSON.stringify({ mcpServers }, null, 2));
  // Docs/decisions/0080: the role's ask rules are hooks that hold a matching call for a person.
  // Docs/decisions/0086: the hook and the decisions are in its command, which Claude Code reads once at start.
  const hooks = approvalHooks(
    req.role.tools.ask ?? [],
    req.canDefer ? 'defer' : 'deny',
    req.approvals ?? [],
    req.container ? 'node' : process.execPath,
  );
  writeFile(
    paths.settingsPath,
    JSON.stringify({ permissions: { deny: SECRET_READ_DENIES }, ...(hooks ? { hooks } : {}) }, null, 2),
  );
  // Locally the CLI reads ~/.claude and ~/.claude.json itself (HOME is passed). A container cannot see them, so it
  // gets copies: user settings, instructions, account state and the login (written back if refreshed).
  if (req.container) {
    const dir = operator.claudeDir ?? operatorClaudeDir();
    mkdirSync(paths.claudeConfigDir, { recursive: true, mode: 0o700 });
    for (const f of ['settings.json', 'CLAUDE.md'])
      if (existsSync(join(dir, f)))
        writeFile(join(paths.claudeConfigDir, f), readFileSync(join(dir, f), 'utf8'));
    const state = operator.claudeJson ?? operatorClaudeJson();
    if (existsSync(state))
      writeFile(join(paths.claudeConfigDir, '.claude.json'), readFileSync(state, 'utf8'));
    copyLogin(join(dir, '.credentials.json'), join(paths.claudeConfigDir, '.credentials.json'));
    mkdirSync(paths.claudeSessions, { recursive: true, mode: 0o700 });
    const sessions = join(paths.claudeConfigDir, 'projects');
    if (!existsSync(sessions)) symlinkSync(paths.claudeSessions, sessions);
  }

  await writeSkills(req.cwd, req.role.skills, join('.claude', 'skills'), SKILL_EXCLUDE);
}

/**
 * Role prompt, the role's deny rules in words (decision 0025) and inlined skills, capped at 20,000 characters of
 * skill text (section 8.2). Every skill also names its folder in the worktree, which holds the whole skill: the
 * rest of a cut SKILL.md, a skill past the cap and the skill's other files (decision 0026).
 */
export function codexPromptHeader(role: ResolvedRole): string {
  const parts = [agentPrompt(role).trim()];
  const rules = isUnrestricted(role, 'codex') ? '' : codexRulesSection(role.tools.deny);
  if (rules) parts.push(rules);
  let budget = MAX_INLINED_SKILLS_CHARS;
  for (const skill of role.skills) {
    const main = skill.files.find((f) => f.path === 'SKILL.md') ?? skill.files[0];
    if (!main) continue;
    const dir = `${CODEX_SKILLS_DIR}/factory-${skill.name}`;
    const text = main.content.slice(0, Math.max(0, budget));
    budget -= text.length;
    const lines = [`## Skill: ${skill.name}`, ''];
    if (text) lines.push(text.trim());
    if (text.length < main.content.length)
      lines.push(
        text
          ? `\n[Cut at the prompt's skill limit. The rest is in ${dir}/${main.path}.]`
          : `Not inlined: the prompt's skill limit is reached. Read ${dir}/${main.path} before you start.`,
      );
    const others = skill.files.filter((f) => f !== main).map((f) => f.path);
    if (others.length) lines.push(`\nThis skill's other files are in ${dir}/: ${others.join(', ')}`);
    parts.push(lines.join('\n'));
  }
  return `${parts.join('\n\n')}\n\n---\n\n`;
}

/** The `description:` line of a SKILL.md's front matter, or null. */
function skillDescription(content: string): string | null {
  const front = /^---\n([\s\S]*?)\n---/.exec(content);
  const m = front && /^description:\s*(.+)$/m.exec(front[1]!);
  return m ? m[1]!.trim().replace(/^(['"])(.*)\1$/, '$2') : null;
}

/**
 * The header of a resumed Codex run (decision 0027). Claude Code gets its role prompt on every turn through
 * --append-system-prompt; a Codex session has it only in its first prompt, which compaction can drop. So a resume
 * repeats the role prompt and rules, and lists the skills by folder instead of inlining them again.
 */
export function codexResumeHeader(role: ResolvedRole): string {
  const parts = [agentPrompt(role).trim()];
  const rules = isUnrestricted(role, 'codex') ? '' : codexRulesSection(role.tools.deny);
  if (rules) parts.push(rules);
  if (role.skills.length) {
    const lines = [
      '## Skills',
      '',
      'Your skills, as in the first cycle. Read a skill again when you need it:',
    ];
    for (const skill of role.skills) {
      const main = skill.files.find((f) => f.path === 'SKILL.md') ?? skill.files[0];
      if (!main) continue;
      const about = skillDescription(main.content);
      lines.push(
        `- ${skill.name}${about ? ` (${about})` : ''}: ${CODEX_SKILLS_DIR}/factory-${skill.name}/${main.path}`,
      );
    }
    parts.push(lines.join('\n'));
  }
  return `${parts.join('\n\n')}\n\n---\n\n`;
}

/**
 * The run's config.toml: the operator's own (model, providers, profiles, auth method) with the factory's safety
 * settings on top — sandbox, no approvals, no network in workspace-write, and only the role's MCP servers.
 */
export function codexConfigToml(
  role: ResolvedRole,
  servers: McpServerSpec[],
  model: string | null,
  base: Record<string, unknown> = {},
): string {
  const config: Record<string, unknown> = {
    ...base,
    ...(model ? { model } : {}),
    // Docs/decisions/0071: Codex has no `max`; its highest is `xhigh`.
    ...(role.effort ? { model_reasoning_effort: role.effort === 'max' ? 'xhigh' : role.effort } : {}),
    sandbox_mode: role.permissions.codex.sandbox,
    approval_policy: 'never',
    sandbox_workspace_write: {
      ...((base.sandbox_workspace_write as object | undefined) ?? {}),
      network_access: false,
    },
    mcp_servers: Object.fromEntries(
      servers.map((s) => [
        s.name,
        { command: s.command, args: s.args, ...(Object.keys(s.env).length ? { env: s.env } : {}) },
      ]),
    ),
  };
  return `${stringifyToml(config)}\n`;
}

export async function materializeCodex(
  req: RunRequest,
  paths: RunPaths,
  resolve: SecretResolver,
  opts: { operatorAuthPath?: string; operator?: OperatorConfig } = {},
): Promise<void> {
  mkdirSync(paths.artifactDir, { recursive: true });
  mkdirSync(paths.codexHome, { recursive: true, mode: 0o700 });
  writeFile(paths.schemaPath, JSON.stringify(harnessSchema(req.outputSchema as Record<string, unknown>)));
  const header = req.resumeSessionId ? codexResumeHeader(req.role) : codexPromptHeader(req.role);
  writeFile(paths.promptPath, header + req.prompt);
  // Rewritten on resume as well: the resume header points at these files.
  await writeSkills(req.cwd, req.role.skills, CODEX_SKILLS_DIR, CODEX_SKILL_EXCLUDE);
  const servers = await resolveServers(req.role.mcpServers, resolve);
  const home = opts.operator?.codexHome ?? operatorCodexHome();
  writeFile(
    join(paths.codexHome, 'config.toml'),
    codexConfigToml(req.role, servers, req.role.model, readCodexConfig(home)),
  );
  mkdirSync(paths.codexSessions, { recursive: true, mode: 0o700 });
  const sessions = join(paths.codexHome, 'sessions');
  if (!existsSync(sessions)) symlinkSync(paths.codexSessions, sessions);

  // The operator's login (ChatGPT sign-in or stored key) unless CODEX_API_KEY is set: linked locally, copied into
  // a container (a symlink would point outside it) and written back if Codex refreshed it.
  if (!req.env.CODEX_API_KEY) {
    const auth = opts.operatorAuthPath ?? join(home, 'auth.json');
    const link = join(paths.codexHome, 'auth.json');
    if (existsSync(auth) && !existsSync(link)) {
      chmodSync(auth, 0o600);
      if (req.container) copyLogin(auth, link);
      else symlinkSync(auth, link);
    }
  }
}

/** After a container run: logins the CLI refreshed go back to the operator's files (see writeBackLogin). */
export function writeBackLogins(
  paths: RunPaths,
  operator: OperatorConfig & { codexAuth?: string } = {},
): void {
  writeBackLogin(
    join(paths.claudeConfigDir, '.credentials.json'),
    join(operator.claudeDir ?? operatorClaudeDir(), '.credentials.json'),
  );
  writeBackLogin(
    join(paths.codexHome, 'auth.json'),
    operator.codexAuth ?? join(operator.codexHome ?? operatorCodexHome(), 'auth.json'),
  );
}

/** Deletes per-run config that may contain resolved secrets (section 9, MCP servers). */
export function cleanupRunSecrets(paths: RunPaths): void {
  rmSync(paths.mcpPath, { force: true });
  rmSync(join(paths.codexHome, 'config.toml'), { force: true });
  rmSync(join(paths.codexHome, 'auth.json'), { force: true });
  rmSync(join(paths.codexHome, 'auth.json.sha256'), { force: true });
  rmSync(paths.claudeConfigDir, { recursive: true, force: true, ...RETRY });
}

/** Windows: a file the CLI or a test process held a moment ago may still be locked (EBUSY, EPERM). */
const RETRY = { maxRetries: 5, retryDelay: 200 };

/**
 * Docs/decisions/0069: the run's scratch folder (its TMPDIR, TEMP and TMP) goes when the run ends. The prompt, the
 * schema, the settings and the transcript stay with the run for its record.
 */
export function cleanupRunScratch(paths: RunPaths): void {
  try {
    rmSync(paths.scratchDir, { recursive: true, force: true, ...RETRY });
  } catch {
    // A file still locked is left for the item's tidy job (docs/decisions/0069).
  }
}
