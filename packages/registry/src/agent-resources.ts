import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { type HarnessKind, operatorClaudeDir, operatorCodexHome } from '@factory/harness';
import type { z } from 'zod';
import {
  type McpFileSchema,
  type McpLibrary,
  type SkillLibrary,
  loadSkillDir,
  readMcpServer,
  skillDescription,
  skillFolders,
} from './roles';

type ResourceKind = 'skills' | 'mcp';
type McpFile = z.infer<typeof McpFileSchema>;
type SkillFile = { path: string; content: string; encoding?: 'base64' };

export class AgentResourceError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
export const resourceName = (name: string) =>
  /^[a-z0-9][a-z0-9_-]{0,79}$/i.test(name) && !RESERVED.test(name);

function nativeSkills(harness: HarnessKind) {
  return skillFolders(join(harness === 'codex' ? operatorCodexHome() : operatorClaudeDir(), 'skills'), true);
}

function retiredDir(configDir: string, kind: ResourceKind) {
  return join(configDir, kind, '.retired');
}

export function availableSkills(configDir: string, harness: HarnessKind) {
  const shared = skillFolders(join(configDir, 'skills'));
  const retired = skillFolders(retiredDir(configDir, 'skills'));
  const available = new Map<string, { dir: string; source: 'harness' | 'library' }>();
  for (const [name, dir] of nativeSkills(harness)) {
    if (resourceName(name) && !retired.has(name)) available.set(name, { dir, source: 'harness' });
  }
  for (const [name, dir] of shared) available.set(name, { dir, source: 'library' });
  return available;
}

export function listAgentSkills(configDir: string, harness: HarnessKind) {
  return [...availableSkills(configDir, harness)].map(([name, { dir, source }]) => ({
    name,
    source,
    description: skillDescription(readFileSync(join(dir, 'SKILL.md'), 'utf8')),
  }));
}

export function resolveAgentSkills(
  configDir: string,
  harness: HarnessKind,
  names: string[],
  repoDir?: string,
) {
  const lib: SkillLibrary = new Map();
  if (!names.length) return lib;
  const available = availableSkills(configDir, harness);
  const retired = skillFolders(retiredDir(configDir, 'skills'));
  const project = repoDir ? skillFolders(join(repoDir, '.factory', 'skills')) : undefined;
  for (const name of names) {
    const dir = project?.get(name) ?? available.get(name)?.dir ?? retired.get(name);
    if (dir) lib.set(name, loadSkillDir(dir, name));
  }
  return lib;
}

function mcpFiles(dir: string) {
  if (!existsSync(dir)) return new Map<string, string>();
  return new Map(
    readdirSync(dir, { withFileTypes: true })
      .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.json'))
      .map((entry) => [entry.name.slice(0, -5), join(dir, entry.name)]),
  );
}

export function resolveAgentMcp(configDir: string, names: string[]): McpLibrary {
  const lib: McpLibrary = new Map();
  if (!names.length) return lib;
  const active = mcpFiles(join(configDir, 'mcp'));
  const retired = mcpFiles(retiredDir(configDir, 'mcp'));
  for (const name of names) {
    const path = active.get(name) ?? retired.get(name);
    if (path) lib.set(name, { name, ...readMcpServer(path) });
  }
  return lib;
}

function target(configDir: string, kind: ResourceKind, name: string) {
  if (!resourceName(name)) throw new AgentResourceError(`Invalid resource name: ${name}`);
  return join(configDir, kind, kind === 'mcp' ? `${name}.json` : name);
}

function writeResources(
  configDir: string,
  kind: ResourceKind,
  entries: Array<{ name: string; write: (path: string) => void }>,
) {
  const destinations = entries.map(({ name, write }) => {
    const dest = target(configDir, kind, name);
    if (existsSync(dest)) throw new AgentResourceError(`${name} already exists`, 409);
    if (existsSync(join(retiredDir(configDir, kind), kind === 'mcp' ? `${name}.json` : name))) {
      throw new AgentResourceError(`${name} is reserved by a previous role version`, 409);
    }
    return { dest, write };
  });
  if (new Set(entries.map(({ name }) => name.toLowerCase())).size !== entries.length) {
    throw new AgentResourceError('Resource names must be unique');
  }
  const root = join(configDir, kind);
  mkdirSync(root, { recursive: true });
  const staging = mkdtempSync(join(root, '.import-'));
  const written: string[] = [];
  try {
    for (const [index, { write }] of destinations.entries()) write(join(staging, String(index)));
    for (const [index, { dest }] of destinations.entries()) {
      renameSync(join(staging, String(index)), dest);
      written.push(dest);
    }
  } catch (err) {
    for (const dest of written) rmSync(dest, { recursive: true, force: true });
    throw err;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export function addAgentSkill(configDir: string, name: string, files: SkillFile[]) {
  const main = files.find((file) => file.path === 'SKILL.md');
  const bytes = ({ content, encoding }: SkillFile) => Buffer.from(content, encoding ?? 'utf8');
  if (!main || !bytes(main).toString('utf8').trim())
    throw new AgentResourceError('A non-empty SKILL.md is required');
  const paths = new Set<string>();
  for (const { path } of files) {
    if (
      path
        .split('/')
        .some(
          (part) =>
            !part ||
            /[<>:"\\|?*\p{Cc}]|[. ]$/u.test(part) ||
            RESERVED.test(part) ||
            part.toLowerCase() === '.git',
        )
    )
      throw new AgentResourceError(`Invalid skill file path: ${path}`);
    if (paths.has(path.toLowerCase())) throw new AgentResourceError(`Duplicate skill file: ${path}`);
    paths.add(path.toLowerCase());
  }
  writeResources(configDir, 'skills', [
    {
      name,
      write: (dir) => {
        mkdirSync(dir);
        for (const file of files) {
          const path = join(dir, file.path);
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, bytes(file), { flag: 'wx' });
        }
      },
    },
  ]);
}

export function importAgentSkill(configDir: string, harness: HarnessKind, name: string) {
  const dir = nativeSkills(harness).get(name);
  if (!dir) throw new AgentResourceError(`Skill ${name} was not found in ${harness}`, 404);
  addAgentSkill(configDir, name, loadSkillDir(dir, name).files);
}

export function addAgentMcp(configDir: string, servers: Array<[string, McpFile]>) {
  writeResources(
    configDir,
    'mcp',
    servers.map(([name, server]) => ({
      name,
      write: (path) => writeFileSync(path, `${JSON.stringify(server, null, 2)}\n`, { mode: 0o600 }),
    })),
  );
}

export function deleteAgentResource(configDir: string, kind: ResourceKind, name: string, retain: boolean) {
  const path = target(configDir, kind, name);
  const files = kind === 'skills' ? skillFolders(join(configDir, kind)) : mcpFiles(join(configDir, kind));
  if (!files.has(name)) throw new AgentResourceError(`${name} was not found in the Factory library`, 404);
  if (retain) {
    const dir = retiredDir(configDir, kind);
    mkdirSync(dir, { recursive: true });
    renameSync(path, join(dir, kind === 'mcp' ? `${name}.json` : name));
  } else {
    rmSync(path, { recursive: kind === 'skills' });
  }
}
