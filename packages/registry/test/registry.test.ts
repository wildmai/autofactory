import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from '@factory/db';
import { resetTestDb } from '@factory/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDraft,
  currentRoleVersion,
  listRoleVersions,
  loadMcpServers,
  loadRoles,
  loadSkills,
  parseFactoryConfig,
  publishVersion,
  resolveRole,
  seedRoles,
  thresholdsFor,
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
    expect(c.checks.max_diff_lines).toBe(800);
    expect(c.schedules[0]!.playbook).toBe('deps-update');
  });

  it('fills defaults from a minimal document', () => {
    const c = parseFactoryConfig({ project: { slug: 'demo', name: 'Demo' } });
    expect(c.triggers.label).toBe('factory');
    expect(c.policies.max_parallel_tasks).toBe(3);
    expect(c.budgets.per_work_item_usd).toBe(15);
    expect(thresholdsFor(c, 'intake.triage')).toEqual({ auto: 0.8, supervisor: 0.5 });
  });

  it('names the invalid field', () => {
    expect(() => parseFactoryConfig({ project: { slug: 'Bad Slug', name: 'x' } })).toThrow(/project.slug/);
  });
});

describe('seed content', () => {
  const roles = loadRoles(configDir);
  const skills = loadSkills(configDir);
  const mcp = loadMcpServers(configDir);

  it('has the eight seed roles from section 9, and the checker (0029)', () => {
    expect(roles.map((r) => r.spec.id).sort()).toEqual([
      'analyst',
      'architect',
      'backend',
      'checker',
      'deployer',
      'frontend',
      'reviewer',
      'supervisor',
      'tester',
    ]);
  });

  it('resolves every role against the skill and MCP libraries', () => {
    for (const { spec, prompt } of roles) {
      const r = resolveRole({ roleId: spec.id, version: 1, spec, prompt }, { skills, mcp });
      expect(r.prompt.length).toBeGreaterThan(50);
      expect(r.skills.every((s) => s.sha256.length === 64)).toBe(true);
    }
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
    expect((await seedRoles(database.db, configDir)).length).toBe(9);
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

  it('rejects a draft whose spec names another role', async () => {
    const v = (await currentRoleVersion(database.db, 'tester'))!;
    await expect(
      createDraft(database.db, 'backend', { spec: v.spec, prompt: 'x', note: 'x', createdBy: 'x' }),
    ).rejects.toThrow(/does not match/);
  });
});
