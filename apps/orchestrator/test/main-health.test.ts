import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { events, type Database, appendEvent, newId, outbox, projects, workItems } from '@factory/db';
import { resetTestDb, truncateAll } from '@factory/db/testing';
import { parseFactoryConfig } from '@factory/registry';
import { WorkspaceManager } from '@factory/workspace';
import { bareRemote } from '@factory/workspace/testing';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppContext, ProjectRow } from '../src/context';
import { MAIN_HEALTH_SCHEDULE, mainHealth } from '../src/main-health';
import { readScheduledMarker } from '../src/schedules';

let database: Database;
let home: string;

const passing = { 'tests/a.test.mjs': "import { test } from 'node:test';\ntest('ok', () => {});\n" };
const failing = {
  'tests/a.test.mjs':
    "import { test } from 'node:test';\nimport assert from 'node:assert';\ntest('sum', () => assert.equal(1 + 1, 3));\n",
};

async function setup(files: Record<string, string>, watch = true) {
  const remote = bareRemote(files);
  const config = parseFactoryConfig({
    project: {
      slug: `p${Math.floor(Math.random() * 1e6)}`,
      name: 'P',
      timezone: 'UTC',
      default_branch: 'main',
    },
    bindings: { github: { owner: 'acme', repo: 'site' }, repo_url: remote },
    checks: { test: 'node --test tests/*.test.mjs' },
    policies: { watch_default_branch: watch },
  });
  const id = newId();
  await database.db.insert(projects).values({ id, slug: config.project.slug, name: 'P', config });
  const [project] = await database.db.select().from(projects);
  const ws = new WorkspaceManager({
    factoryHome: home,
    projectSlug: config.project.slug,
    remoteUrl: remote,
    defaultBranch: 'main',
  });
  const ctx = {
    db: database.db,
    env: { FACTORY_HOME: home },
    logger: pino({ level: 'silent' }),
    workspace: async () => ws,
  } as unknown as AppContext;
  return { ctx, project: project as ProjectRow, remote };
}

/** Pushes a new commit to the remote's main with `files`. */
function push(remote: string, files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'mh-push-'));
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['clone', '-q', remote, dir]);
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  for (const [p, c] of Object.entries(files)) writeFileSync(join(dir, p), c);
  git('add', '-A');
  git('commit', '-qm', 'change');
  git('push', '-q', 'origin', 'main');
  rmSync(dir, { recursive: true, force: true });
}

beforeAll(async () => {
  database = await resetTestDb();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await truncateAll(database);
  home = mkdtempSync(join(tmpdir(), 'mh-home-'));
});

describe('watching the default branch (docs/decisions/0051)', () => {
  it('does nothing unless the project watches its default branch', async () => {
    const { ctx, project } = await setup(failing, false);
    expect(await mainHealth(ctx, project)).toBe('off');
    expect(await database.db.select().from(outbox)).toEqual([]);
  });

  it('checks each new head once, and stays quiet while it is green', async () => {
    const { ctx, project } = await setup(passing);
    expect(await mainHealth(ctx, project)).toBe('healthy');
    expect(await mainHealth(ctx, project)).toBe('unchanged');
    expect(await database.db.select().from(outbox)).toEqual([]);
  });

  it('opens one bug issue for itself when a required check fails, with the output', async () => {
    const { ctx, project, remote } = await setup(passing);
    expect(await mainHealth(ctx, project)).toBe('healthy');
    push(remote, failing);
    expect(await mainHealth(ctx, project)).toBe('opened');
    const [row] = await database.db.select().from(outbox);
    const op = (row!.payload as { op: { title: string; body: string; labels: string[] } }).op;
    expect(op.title).toBe('main fails test');
    expect(op.labels).toEqual(['factory', 'factory:scheduled']);
    expect(readScheduledMarker(op.body)).toEqual({ scheduleId: MAIN_HEALTH_SCHEDULE, playbook: 'bug' });
    expect(op.body).toContain('node --test tests/*.test.mjs');
    expect(op.body).toMatch(/do not skip or delete a failing test/);
    const checked = (await database.db.select().from(events)).filter((e) => e.type === 'main_health.checked');
    expect(checked.map((e) => (e.data as { failed: string[] }).failed)).toEqual([[], ['test']]);

    // While the factory works on it, a newer red head opens nothing more.
    await database.db.insert(workItems).values({
      id: newId(),
      projectId: project.id,
      provider: 'github',
      externalId: '9',
      externalKey: 'GH #9',
      url: 'u',
      title: op.title,
      body: op.body,
      author: 'factory',
      kind: 'scheduled',
      state: 'in_progress',
      budgetUsd: '15',
    });
    push(remote, { 'tests/b.test.mjs': 'x' });
    expect(await mainHealth(ctx, project)).toBe('open_already');
    expect(await database.db.select().from(outbox)).toHaveLength(1);
  });

  it('goes quiet once people rejected its last three issues (0084)', async () => {
    const { ctx, project, remote } = await setup(passing);
    expect(await mainHealth(ctx, project)).toBe('healthy');
    for (const n of [1, 2, 3]) {
      const id = newId();
      await database.db.insert(workItems).values({
        id,
        projectId: project.id,
        provider: 'github',
        externalId: String(n),
        externalKey: `GH #${n}`,
        url: 'u',
        title: 'main fails test',
        body: `<!-- factory:v1 kind=scheduled schedule=${MAIN_HEALTH_SCHEDULE} playbook=bug -->`,
        author: 'factory',
        kind: 'scheduled',
        state: 'rejected',
        budgetUsd: '15',
      });
      // A person closed the pull request each time (docs/decisions/0086: the factory's own verdicts do not count).
      await appendEvent(database.db, {
        projectId: project.id,
        workItemId: id,
        type: 'work_item.state',
        data: { from: 'awaiting_approval', to: 'rejected', event: 'pr.closed' },
      });
    }
    push(remote, failing);
    expect(await mainHealth(ctx, project)).toBe('quiet');
    expect(await database.db.select().from(outbox)).toEqual([]);
  });
});
