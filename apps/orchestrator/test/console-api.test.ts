import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newId, outbox } from '@factory/db';
import { getRoleVersion, resolveRole } from '@factory/registry';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestApp, createTestApp, skeleton } from '../src/testing';

let app: TestApp;
let projectId: string;
const configDir = mkdtempSync(join(tmpdir(), 'factory-user-config-'));
beforeAll(async () => {
  cpSync(join(__dirname, '../../../config'), configDir, { recursive: true });
  app = await createTestApp({ ...skeleton, configDir });
  await app.start('api');
  projectId = (
    (await app.request('POST', '/api/projects', { config: { project: { slug: 'c', name: 'C' } } })).json as {
      id: string;
    }
  ).id;
});
afterAll(async () => {
  await app.stop();
  rmSync(configDir, { recursive: true, force: true });
});

type RoleRow = {
  id: string;
  currentVersion: number;
  current: { spec: Record<string, unknown>; prompt: string };
  draft: { version: number } | null;
};

describe('console API', () => {
  it('lists the seeded roles with their current version', async () => {
    const roles = (await app.request('GET', '/api/roles')).json as RoleRow[];
    expect(roles.map((r) => r.id)).toEqual(
      expect.arrayContaining([
        'supervisor',
        'analyst',
        'architect',
        'backend',
        'frontend',
        'tester',
        'reviewer',
        'deployer',
      ]),
    );
    expect(roles.find((r) => r.id === 'backend')!.draft).toBeNull();
  });

  it('saves a draft, edits it in place, discards it, then publishes a new one', async () => {
    const backend = ((await app.request('GET', '/api/roles')).json as RoleRow[]).find(
      (r) => r.id === 'backend',
    )!;
    const v = backend.currentVersion;
    const spec = {
      ...backend.current.spec,
      budget: { ...(backend.current.spec.budget as object), max_minutes: 45 },
    };
    const first = await app.request('POST', '/api/roles/backend/versions', {
      spec,
      prompt: 'p1',
      note: 'longer budget',
    });
    expect(first.status).toBe(201);
    expect(first.json).toMatchObject({ version: v + 1, published: false });
    const again = await app.request('POST', '/api/roles/backend/versions', { spec, prompt: 'p2' });
    expect(again.json).toMatchObject({ version: v + 1, prompt: 'p2', note: 'longer budget' });

    expect((await app.request('DELETE', `/api/roles/backend/versions/${v + 1}`)).json).toEqual({
      discarded: true,
    });
    expect((await app.request('DELETE', `/api/roles/backend/versions/${v}`)).status).toBe(404);

    await app.request('POST', '/api/roles/backend/versions', { spec, prompt: 'p3', note: 'n' });
    expect((await app.request('POST', `/api/roles/backend/versions/${v + 1}/publish`)).json).toEqual({
      published: v + 1,
    });
    const after = ((await app.request('GET', '/api/roles')).json as RoleRow[]).find(
      (r) => r.id === 'backend',
    )!;
    expect(after.currentVersion).toBe(v + 1);
    const versions = (await app.request('GET', '/api/roles/backend/versions')).json as Array<{
      version: number;
    }>;
    expect(versions[0]!.version).toBe(v + 1);
  });

  it('rejects an invalid draft and unknown skills', async () => {
    expect(
      (await app.request('POST', '/api/roles/backend/versions', { spec: { name: 'x' }, prompt: '' })).status,
    ).toBe(400);
    const backend = ((await app.request('GET', '/api/roles')).json as RoleRow[]).find(
      (r) => r.id === 'backend',
    )!;
    const bad = await app.request('POST', '/api/roles/backend/versions', {
      spec: { ...backend.current.spec, skills: ['no-such-skill'] },
      prompt: 'p',
    });
    expect(bad).toMatchObject({ status: 400, json: { error: 'unknown skill no-such-skill' } });
  });

  it('serves the registry, catalog, harnesses and metrics', async () => {
    const skills = (await app.request('GET', '/api/skills')).json as Array<{ name: string }>;
    expect(skills.length).toBeGreaterThan(10);
    const catalog = (await app.request('GET', '/api/judgments/catalog')).json as Array<{ id: string }>;
    expect(catalog.map((c) => c.id)).toEqual(
      expect.arrayContaining(['intake.triage', 'check.acceptance', 'act.failure_class']),
    );
    const harnesses = (await app.request('GET', `/api/harnesses?project=${projectId}`)).json as Array<{
      kind: string;
    }>;
    expect(harnesses.map((h) => h.kind)).toEqual(['claude_code', 'codex']);
    const m = (await app.request('GET', `/api/metrics?project=${projectId}`)).json as Record<string, unknown>;
    expect(m).toMatchObject({
      activeItems: 0,
      awaiting: { total: 0 },
      dailyCap: expect.any(Number),
      intakePaused: false,
    });
    expect(
      ((await app.request('GET', `/api/events?project=${projectId}`)).json as unknown[]).length,
    ).toBeGreaterThan(0);
  });

  it('discovers and binds a user skill added after startup without a restart', async () => {
    expect((await app.request('GET', '/api/skills')).json).not.toContainEqual(
      expect.objectContaining({ name: 'my-process' }),
    );
    const folder = join(configDir, 'skills', 'my-process');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'SKILL.md'), '---\ndescription: User supplied workflow\n---\n# My process\n');
    const catalog = (await app.request('GET', '/api/skills')).json as Array<{ name: string }>;
    expect(catalog.map((skill) => skill.name)).toContain('my-process');
    const analyst = ((await app.request('GET', '/api/roles')).json as RoleRow[]).find(
      (role) => role.id === 'analyst',
    )!;
    const draft = await app.request('POST', '/api/roles/analyst/versions', {
      spec: { ...analyst.current.spec, skills: ['my-process'] },
      prompt: analyst.current.prompt,
    });
    expect(draft.status).toBe(201);
    expect(draft.json).toMatchObject({ spec: { skills: ['my-process'] } });
    const version = (draft.json as { version: number }).version;
    await app.request('DELETE', `/api/roles/analyst/versions/${version}`);
  });

  it('blocks deletion while an MCP server is selected and retains it for older versions', async () => {
    const path = '/api/mcp-servers';
    const name = 'historical-mcp';
    const server = { name, command: 'node', args: ['mcp.js'], env: { TOKEN: 'secret:example' } };
    expect((await app.request('POST', path, server)).status).toBe(201);
    const catalog = (await app.request('GET', path)).json;
    expect(catalog).toContainEqual({ name, command: 'node', description: '' });
    const analyst = ((await app.request('GET', '/api/roles')).json as RoleRow[]).find(
      (role) => role.id === 'analyst',
    )!;
    const versions = '/api/roles/analyst/versions';
    const draft = await app.request('POST', versions, {
      spec: { ...analyst.current.spec, mcp_servers: [name] },
      prompt: analyst.current.prompt,
    });
    expect(draft.status).toBe(201);
    const { version } = draft.json as { version: number };
    expect((await app.request('DELETE', `${path}/${name}`)).status).toBe(409);
    expect((await app.request('POST', `${versions}/${version}/publish`)).status).toBe(200);
    expect((await app.request('DELETE', `${path}/${name}`)).status).toBe(409);
    const next = await app.request('POST', versions, analyst.current);
    expect(next.status).toBe(201);
    expect((await app.request('POST', `${versions}/${version + 1}/publish`)).status).toBe(200);
    expect((await app.request('DELETE', `${path}/${name}`)).status).toBe(200);
    expect((await app.request('GET', path)).json).not.toContainEqual(expect.objectContaining({ name }));
    expect(
      resolveRole((await getRoleVersion(app.ctx.db, 'analyst', version))!, { configDir }).mcpServers,
    ).toEqual([server]);
  });

  // Docs/decisions/0084
  it('reports how loud the factory was, and resumes a proactive feature', async () => {
    const r = await app.request('GET', `/api/projects/${projectId}/noise?days=3`);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({
      days: 3,
      messages: { total: 0, perItem: null },
      asks: { total: 0, pct: null },
      proactive: [
        { feature: 'follow_ups', on: false, quiet: false },
        { feature: 'main_health', on: false, quiet: false },
      ],
    });
    expect(
      (await app.request('GET', '/api/projects/00000000-0000-0000-0000-000000000000/noise')).status,
    ).toBe(404);
    // Docs/decisions/0086: only a quiet feature resumes, and only in a project that exists.
    const notQuiet = await app.request('POST', `/api/projects/${projectId}/proactive/follow_ups/resume`, {});
    expect(notQuiet.status).toBe(409);
    expect(
      (
        await app.request(
          'POST',
          '/api/projects/00000000-0000-0000-0000-000000000000/proactive/follow_ups/resume',
          {},
        )
      ).status,
    ).toBe(404);
    for (const days of [30, 25, 20])
      await app.ctx.db.insert(outbox).values({
        id: newId(),
        projectId,
        provider: 'github',
        op: 'issue.create',
        payload: { op: { op: 'issue.create', title: `Follow-ups ${days}`, body: 'b' } },
        idempotencyKey: `${newId()}:proposal`,
        status: 'sent',
        createdAt: new Date(Date.now() - days * 86_400_000),
      });
    const resumed = await app.request('POST', `/api/projects/${projectId}/proactive/follow_ups/resume`, {});
    expect(resumed.json).toEqual({ resumed: 'follow_ups' });
    expect(
      (await app.request('POST', `/api/projects/${projectId}/proactive/everything/resume`, {})).status,
    ).toBe(400);
  });
});
