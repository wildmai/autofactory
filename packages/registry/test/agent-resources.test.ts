import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  addAgentMcp,
  addAgentSkill,
  deleteAgentResource,
  importAgentSkill,
  listAgentSkills,
  loadMcpServers,
  resolveRole,
} from '../src';

let root: string;
let configDir: string;
const main = { path: 'SKILL.md', content: '---\ndescription: >-\n  A multiline\n  description\n---\n' };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'factory-agent-resources-'));
  configDir = join(root, 'config');
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude'));
  vi.stubEnv('CODEX_HOME', join(root, 'codex'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function role(harness: 'claude_code' | 'codex', skills: string[], mcp_servers: string[] = []) {
  return {
    roleId: 'worker',
    version: 1,
    prompt: 'Do the work.',
    spec: {
      id: 'worker',
      name: 'Worker',
      group: 'worker',
      harness,
      skills,
      mcp_servers,
      output_schema: 'work_report',
    },
  };
}

it('discovers native skills per role harness and copies reference files when a skill is imported', () => {
  const dir = join(root, 'claude', 'skills', 'category', 'native-skill');
  mkdirSync(join(dir, 'references'), { recursive: true });
  writeFileSync(join(dir, main.path), main.content);
  writeFileSync(join(dir, 'references', 'sample.bin'), Buffer.from([0, 128, 255]));
  expect(listAgentSkills(configDir, 'claude_code')).toEqual([
    { name: 'native-skill', source: 'harness', description: 'A multiline description' },
  ]);
  expect(listAgentSkills(configDir, 'codex')).toEqual([]);
  expect(
    resolveRole(role('claude_code', ['native-skill']), { configDir, harness: 'codex' }).skills[0]?.files,
  ).toContainEqual({ path: 'references/sample.bin', encoding: 'base64', content: 'AID/' });
  expect(() => resolveRole(role('codex', ['native-skill']), { configDir })).toThrow('unknown skills');

  importAgentSkill(configDir, 'claude_code', 'native-skill');
  expect(listAgentSkills(configDir, 'codex')).toEqual([
    { name: 'native-skill', source: 'library', description: 'A multiline description' },
  ]);
  expect(resolveRole(role('codex', ['native-skill']), { configDir }).skills[0]?.files).toContainEqual({
    path: 'references/sample.bin',
    encoding: 'base64',
    content: 'AID/',
  });
  deleteAgentResource(configDir, 'skills', 'native-skill', false);
  expect(listAgentSkills(configDir, 'codex')).toEqual([]);
  expect(listAgentSkills(configDir, 'claude_code')[0]?.source).toBe('harness');
});

it('rejects invalid paths and duplicate MCP names without adding partial imports', () => {
  expect(() => addAgentSkill(configDir, 'bad-path', [main, { path: '../outside', content: 'bad' }])).toThrow(
    'Invalid skill file path',
  );
  expect(listAgentSkills(configDir, 'codex')).toEqual([]);
  const mcp = { command: 'node', args: [], env: {}, description: '' };
  addAgentMcp(configDir, [['existing', mcp]]);
  expect(() =>
    addAgentMcp(configDir, [
      ['new-server', mcp],
      ['existing', mcp],
    ]),
  ).toThrow('already exists');
  expect([...loadMcpServers(configDir).keys()]).toEqual(['existing']);
});

it('keeps retired resources available to versions that reference them', () => {
  addAgentSkill(configDir, 'old-skill', [main]);
  const mcp = { command: 'node', args: ['old.js'], env: { TOKEN: 'secret:old' }, description: '' };
  addAgentMcp(configDir, [['old-server', mcp]]);
  deleteAgentResource(configDir, 'skills', 'old-skill', true);
  deleteAgentResource(configDir, 'mcp', 'old-server', true);
  expect(listAgentSkills(configDir, 'codex')).toEqual([]);
  expect(loadMcpServers(configDir).size).toBe(0);
  const resolved = resolveRole(role('codex', ['old-skill'], ['old-server']), { configDir });
  expect(resolved.skills[0]?.files).toEqual([main]);
  expect(resolved.mcpServers).toEqual([
    { name: 'old-server', command: 'node', args: ['old.js'], env: mcp.env },
  ]);
  expect(() => addAgentMcp(configDir, [['old-server', mcp]])).toThrow('reserved by a previous role version');
});
