import { appendFileSync, cpSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from '@factory/db';
import { resetTestDb } from '@factory/db/testing';
import { COMMON_TOOLS } from '@factory/harness';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDraft,
  currentRoleVersion,
  listRoleVersions,
  loadMcpServers,
  loadRoles,
  loadSkills,
  parseFactoryConfig,
  parseRoleSpec,
  publishVersion,
  resolveRole,
  seedRoles,
  thresholdsFor,
  tierModel,
} from '../src/index';

const root = join(__dirname, '../../..');
const configDir = join(root, 'config');

describe('factory config', () => {
  it('parses factory.example.yaml with the section 16 values', () => {
    const c = parseFactoryConfig(readFileSync(join(root, 'factory.example.yaml'), 'utf8'));
    expect(c.project.slug).toBe('storefront');
    expect(c.jev.thresholds).toEqual({ auto: 0.8, supervisor: 0.5 });
    expect(c.harnesses.claude_code.pinned_version).toBe('2.1.128');
    expect(c.status_mapping.github.in_progress).toBe('In progress');
    expect(c.schedules[0]!.playbook).toBe('deps-update');
  });

  it('fills defaults from a minimal document', () => {
    const c = parseFactoryConfig({ project: { slug: 'demo', name: 'Demo' } });
    expect(c.triggers.label).toBe('factory');
    expect(c.policies.max_parallel_tasks).toBe(3);
    expect(c.harnesses.claude_code.slots).toBe(10);
    expect(c.harnesses.codex.slots).toBe(4);
    expect(c.budgets.per_work_item_usd).toBe(40);
    expect(c.checks).not.toHaveProperty('max_diff_lines');
    expect(thresholdsFor(c, 'intake.triage')).toEqual({ auto: 0.8, supervisor: 0.5 });
  });

  it('caps legacy Claude Code slot settings while preserving explicit lower values and Codex settings', () => {
    const project = { slug: 'demo', name: 'Demo' };
    for (const [value, slots] of [
      [0, 0],
      [4, 4],
      [10, 10],
      [20, 10],
    ]) {
      const c = parseFactoryConfig({
        project,
        harnesses: { claude_code: { slots: value }, codex: { slots: 12 } },
      });
      expect(c.harnesses.claude_code.slots).toBe(slots);
      expect(c.harnesses.codex.slots).toBe(12);
    }
  });

  it('loads an old max_diff_lines and drops it: there is no change-size limit (0066)', () => {
    for (const max_diff_lines of [-1, 0, 300, 800])
      expect(
        parseFactoryConfig({ project: { slug: 'demo', name: 'Demo' }, checks: { max_diff_lines } }).checks,
      ).not.toHaveProperty('max_diff_lines');
  });

  it('lists host variables for agents, never factory secrets (0035)', () => {
    const project = { slug: 'demo', name: 'Demo' };
    expect(parseFactoryConfig({ project }).harnesses.env_passthrough).toEqual([]);
    expect(
      parseFactoryConfig({ project, harnesses: { env_passthrough: ['GITHUB_TOKEN'] } }).harnesses
        .env_passthrough,
    ).toEqual(['GITHUB_TOKEN']);
    for (const bad of ['FACTORY_GITHUB_TOKEN', 'jev_api_key', 'DATABASE_URL', 'A B'])
      expect(() => parseFactoryConfig({ project, harnesses: { env_passthrough: [bad] } })).toThrow(
        /harnesses.env_passthrough/,
      );
  });

  it('names the invalid field', () => {
    expect(() => parseFactoryConfig({ project: { slug: 'Bad Slug', name: 'x' } })).toThrow(/project.slug/);
  });
});

describe('cost reference compatibility (0108)', () => {
  const role = (budget: object) =>
    parseRoleSpec({
      id: 'x',
      name: 'X',
      group: 'worker',
      harness: 'claude_code',
      output_schema: 'work_report',
      budget,
    }).budget;

  it('keeps numeric and zero role references and reads unlimited or null as unspecified', () => {
    expect(role({ max_minutes: 5 }).max_cost_usd).toBe(20);
    expect(role({ max_minutes: 5, max_cost_usd: 35 }).max_cost_usd).toBe(35);
    expect(role({ max_minutes: 5, max_cost_usd: 'unlimited' }).max_cost_usd).toBeNull();
    expect(role({ max_minutes: 5, max_cost_usd: null }).max_cost_usd).toBeNull();
    expect(role({ max_minutes: 5, max_cost_usd: 0 }).max_cost_usd).toBe(0);
    // Older role.yaml files may still carry the 0063 counts; they are dropped.
    expect(role({ max_minutes: 5, max_cycles: 3, max_turns: 80 })).toEqual({
      max_minutes: 5,
      max_cost_usd: 20,
    });
  });

  it('lets the totals be unlimited, and keeps their defaults', () => {
    const project = { slug: 'p', name: 'P' };
    expect(parseFactoryConfig({ project }).budgets).toMatchObject({ daily_usd: 150, per_work_item_usd: 40 });
    expect(
      parseFactoryConfig({ project, budgets: { daily_usd: 'unlimited', per_work_item_usd: null } }).budgets,
    ).toMatchObject({ daily_usd: null, per_work_item_usd: null });
    // Removed count policies (0063) still load and are dropped.
    const c = parseFactoryConfig({ project, policies: { max_cycles_per_task: 3, auto_recoveries: 2 } });
    expect(c.policies).not.toHaveProperty('max_cycles_per_task');
  });
});

describe('seed content', () => {
  const roles = loadRoles(configDir);
  const skills = loadSkills(configDir);
  const mcp = loadMcpServers(configDir);

  it('has the eight seed roles from section 9, the checker (0029) and the liaison (0059)', () => {
    expect(roles.map((r) => r.spec.id).sort()).toEqual([
      'analyst',
      'architect',
      'backend',
      'checker',
      'deployer',
      'frontend',
      'liaison',
      'reviewer',
      'supervisor',
      'tester',
    ]);
  });

  it('keeps the legacy role reference defaults visible', () => {
    for (const { spec } of roles) expect(spec.budget.max_cost_usd, spec.id).toBeGreaterThanOrEqual(20);
  });

  it('lets every role use the common tools; a role that writes nothing lists no write tool (0037)', () => {
    for (const { spec } of roles) {
      const writes = spec.workspace !== 'readonly_checkout' && !spec.tools.deny.includes('Edit');
      expect(spec.tools.allow, spec.id).toEqual(
        writes
          ? [...COMMON_TOOLS]
          : COMMON_TOOLS.filter((t) => !['Edit', 'Write', 'NotebookEdit'].includes(t)),
      );
      expect(spec.tools.deny, spec.id).toContain('Bash(git push:*)');
    }
    const bare = parseRoleSpec({
      ...roles[0]!.spec,
      tools: undefined,
    });
    expect(bare.tools).toEqual({ allow: COMMON_TOOLS, deny: [], ask: [] });
  });

  it('resolves every role against the skill and MCP libraries', () => {
    for (const { spec, prompt } of roles) {
      const r = resolveRole({ roleId: spec.id, version: 1, spec, prompt }, { skills, mcp });
      expect(r.prompt.length).toBeGreaterThan(50);
      expect(r.skills.every((s) => s.sha256.length === 64)).toBe(true);
    }
  });

  it('starts roles with no skill bindings and resolves the user-selected set', () => {
    for (const role of roles) expect(role.spec.skills, role.spec.id).toEqual([]);
    const backend = roles.find((role) => role.spec.id === 'backend')!;
    const userSkill = {
      name: 'my-method',
      sha256: 'a'.repeat(64),
      files: [{ path: 'SKILL.md', content: '# My method' }],
      description: '',
      source: 'project' as const,
    };
    const resolved = resolveRole(
      {
        roleId: 'backend',
        version: 1,
        prompt: backend.prompt,
        spec: { ...backend.spec, skills: ['my-method'] },
      },
      { skills: new Map([['my-method', userSkill]]), mcp },
    );
    expect(resolved.skills.map((skill) => skill.name)).toEqual(['my-method']);
  });

  it('skills are content-addressed', () => {
    const a = loadSkills(configDir).get('house-testing')!;
    expect(a.sha256).toBe(skills.get('house-testing')!.sha256);
    expect(a.description).toBe('Test layout, fixtures and naming');
  });

  it('a plan may override the harness', () => {
    const backend = roles.find((r) => r.spec.id === 'backend')!;
    expect(
      resolveRole({ roleId: 'backend', version: 1, ...backend }, { skills, mcp, harness: 'codex' }).harness,
    ).toBe('codex');
  });
});

describe('role versions', () => {
  let database: Database;
  beforeAll(async () => {
    database = await resetTestDb();
  });
  afterAll(async () => {
    await database.close();
  });

  it('seeds once, drafts do not run, publish makes them current', async () => {
    expect((await seedRoles(database.db, configDir)).length).toBe(10);
    expect(await seedRoles(database.db, configDir)).toEqual([]);
    const v1 = (await currentRoleVersion(database.db, 'backend'))!;
    expect(v1.version).toBe(1);

    const draft = await createDraft(database.db, 'backend', {
      spec: v1.spec,
      prompt: `${v1.prompt}\nBe brief.`,
      note: 'shorter',
      createdBy: 'ava',
    });
    expect(draft.version).toBe(2);
    expect(draft.published).toBe(false);
    expect((await currentRoleVersion(database.db, 'backend'))!.version).toBe(1);

    await publishVersion(database.db, 'backend', 2);
    expect((await currentRoleVersion(database.db, 'backend'))!.prompt).toContain('Be brief.');
    expect((await listRoleVersions(database.db, 'backend')).map((v) => v.version)).toEqual([2, 1]);
  });

  it('brings roles nobody edited up to date with config/, and leaves edited ones alone (0035)', async () => {
    const changed = mkdtempSync(join(tmpdir(), 'roles-'));
    cpSync(configDir, changed, { recursive: true });
    for (const id of ['supervisor', 'backend'])
      appendFileSync(join(changed, 'roles', id, 'prompt.md'), '\nA new seed line.\n');

    expect(await seedRoles(database.db, changed)).toEqual(['supervisor']);
    const sup = (await currentRoleVersion(database.db, 'supervisor'))!;
    expect(sup).toMatchObject({
      version: 2,
      note: 'Updated from config/',
      createdBy: 'seed',
      published: true,
    });
    expect(sup.prompt).toContain('A new seed line.');
    // backend has a version from the console: config/ never overwrites it.
    expect((await currentRoleVersion(database.db, 'backend'))!.prompt).toContain('Be brief.');
    expect(await seedRoles(database.db, changed)).toEqual([]);
  });

  it('rejects a draft whose spec names another role', async () => {
    const v = (await currentRoleVersion(database.db, 'tester'))!;
    await expect(
      createDraft(database.db, 'backend', { spec: v.spec, prompt: 'x', note: 'x', createdBy: 'x' }),
    ).rejects.toThrow(/does not match/);
  });
});

describe('model tiers (docs/decisions/0071)', () => {
  const project = { slug: 'demo', name: 'Demo' };
  const lib = { skills: loadSkills(configDir), mcp: new Map() };
  const spec = (over: Record<string, unknown> = {}) =>
    parseRoleSpec({
      id: 'r',
      name: 'R',
      group: 'worker',
      harness: 'claude_code',
      output_schema: 'work_report',
      ...over,
    });

  it('maps tiers to models per harness; a harness model or a role model wins', () => {
    const c = parseFactoryConfig({ project });
    expect(c.harnesses.claude_code.tiers).toEqual({ deep: 'opus', standard: 'sonnet', light: 'haiku' });
    const at = tierModel(c);
    expect([at('claude_code', 'deep'), at('claude_code', 'light'), at('codex', 'deep')]).toEqual([
      'opus',
      'haiku',
      null,
    ]);
    const pinned = parseFactoryConfig({ project, harnesses: { claude_code: { model: 'claude-haiku-4-5' } } });
    expect(tierModel(pinned)('claude_code', 'deep')).toBe('claude-haiku-4-5');
    const row = (s: ReturnType<typeof spec>) => ({ roleId: 'r', version: 1, spec: s, prompt: 'p' });
    expect(resolveRole(row(spec({ tier: 'deep' })), { ...lib, defaultModel: at }).model).toBe('opus');
    expect(resolveRole(row(spec({ tier: 'deep', model: 'x' })), { ...lib, defaultModel: at }).model).toBe(
      'x',
    );
  });

  it('a run profile changes the tier and effort, not a role model', () => {
    const at = tierModel(parseFactoryConfig({ project }));
    const row = { roleId: 'r', version: 1, spec: spec({ tier: 'deep', effort: 'high' }), prompt: 'p' };
    expect(resolveRole(row, { ...lib, defaultModel: at })).toMatchObject({ model: 'opus', effort: 'high' });
    expect(
      resolveRole(row, { ...lib, defaultModel: at, profile: { tier: 'light', effort: 'low' } }),
    ).toMatchObject({ model: 'haiku', effort: 'low' });
  });

  it('every seeded role names a tier and an effort', () => {
    for (const { spec: s } of loadRoles(configDir)) {
      expect(s.tier).toMatch(/^(deep|standard|light)$/);
      expect(s.effort).not.toBeNull();
    }
  });
});
