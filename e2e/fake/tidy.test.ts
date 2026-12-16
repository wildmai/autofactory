// Docs/decisions/0069, fake mode: a task's checkout goes once its work is merged, a run's temporary files go when it
// ends, and a done item has its pull request made sure of and leaves no worktree, local branch or scratch folder.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { events, and, eq, outbox, projects, runs, trackerLinks, workItems } from '@factory/db';
import { runPaths } from '@factory/harness';
import { waitFor } from '@factory/orchestrator/testing';
import { slugKey } from '@factory/workspace';
import { afterEach, describe, expect, it } from 'vitest';
import { greetFiles } from './helpers';
import { type Stack, edgeTest, featurePlan, startStack, turns } from './pdca';

const scratch = mkdtempSync(join(tmpdir(), 'e2e-tidy-'));
let stack: Stack | null = null;
afterEach(async () => {
  await stack?.stop();
  stack = null;
});

const scenario = () => ({
  turns: [
    turns.plan(featurePlan()),
    turns.task('be', greetFiles),
    turns.task('qa', edgeTest),
    turns.review('rv'),
  ],
});

async function tidied(s: Stack, workItemId: string) {
  return waitFor(
    async () => {
      const [e] = await s.app.ctx.db
        .select()
        .from(events)
        .where(and(eq(events.workItemId, workItemId), eq(events.type, 'workspace.tidied')));
      return e?.data as { branches: string[]; worktrees: boolean; pr: string; scratch: number } | undefined;
    },
    { what: 'workspace.tidied' },
  );
}

async function workspaceOf(s: Stack, externalKey: string) {
  const [p] = await s.app.ctx.db.select().from(projects).where(eq(projects.id, s.projectId));
  const ws = await s.app.ctx.workspace(p!);
  const [item] = await s.app.ctx.db.select().from(workItems).where(eq(workItems.externalKey, externalKey));
  return { ws, slug: p!.slug, item: item! };
}

const localBranches = (repo: string) =>
  execFileSync('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], { cwd: repo })
    .toString()
    .split('\n')
    .filter(Boolean);

describe('cleaning up after work (0069)', () => {
  it('removes accepted tasks’ worktrees, and everything of a merged item once it is done', async () => {
    stack = await startStack(scratch, [], scenario(), { policies: { auto_merge: true } });
    const issue = await stack.openIssue();
    await stack.reach(issue.externalKey, 'done');
    const { ws, slug, item } = await workspaceOf(stack, issue.externalKey);
    const t = await tidied(stack, item.id);

    expect(t.worktrees).toBe(true);
    const key = slugKey(issue.externalKey);
    expect(t.branches.sort()).toEqual(
      [
        `factory/${key}`,
        `factory/tasks/${key}/be`,
        `factory/tasks/${key}/qa`,
        `factory/tasks/${key}/rv`,
      ].sort(),
    );
    expect(existsSync(join(ws.root, 'worktrees', key))).toBe(false);
    expect(existsSync(join(ws.root, 'merge', key))).toBe(false);
    expect(existsSync(join(ws.root, 'checker', key))).toBe(false);
    expect(localBranches(ws.repoDir).filter((b) => b.includes(key))).toEqual([]);
    expect(execFileSync('git', ['worktree', 'list'], { cwd: ws.repoDir }).toString()).not.toContain(key);
    // The clone is back on the default branch.
    expect(execFileSync('git', ['branch', '--show-current'], { cwd: ws.repoDir }).toString().trim()).toBe(
      'main',
    );
    // No run left a scratch folder; its prompt stays with its record. A task run invokes its CLI once per TODO
    // step, each in its own run folder named in the record's argv (docs/decisions/0114), so check every one of those.
    const itemRuns = await stack.app.ctx.db.select().from(runs).where(eq(runs.workItemId, item.id));
    expect(itemRuns.length).toBeGreaterThan(3);
    for (const r of itemRuns) {
      const folders = [
        ...new Set(
          (r.argv ?? []).flatMap((a) => [...a.matchAll(/runs\/([0-9a-f-]{36})\//g)].map((m) => m[1]!)),
        ),
      ];
      expect(folders.length, `${r.kind} ${r.id} names its run folders`).toBeGreaterThan(0);
      for (const id of folders) {
        const p = runPaths(stack.app.ctx.env.FACTORY_HOME, id, slug);
        expect(existsSync(p.scratchDir), `${r.kind} ${id} scratch`).toBe(false);
        expect(existsSync(p.promptPath), `${r.kind} ${id} prompt`).toBe(true);
      }
    }
    // The PR was there, and merged; its branch stays on the remote.
    expect(t.pr).toBe('exists');
    expect([...stack.app.tracker.prs.values()].some((p) => p.merged)).toBe(true);
    expect(execFileSync('git', ['ls-remote', '--heads', stack.remote]).toString()).toContain(
      `refs/heads/factory/${key}`,
    );
  });

  it('frees each task’s worktree as soon as it is accepted, before the item is done', async () => {
    stack = await startStack(scratch, [], scenario());
    const issue = await stack.openIssue();
    await stack.reach(issue.externalKey, 'awaiting_approval');
    const { ws } = await workspaceOf(stack, issue.externalKey);
    const key = slugKey(issue.externalKey);
    for (const task of ['be', 'qa', 'rv'])
      expect(existsSync(ws.worktreePath(issue.externalKey, task))).toBe(false);
    // The work itself is merged on the integration branch, which stays until the item is done.
    expect(await ws.branchExists(`factory/${key}`)).toBe(true);
  });

  it('sends a pull request that never reached the tracker when the item is approved', async () => {
    stack = await startStack(scratch, [], scenario());
    const issue = await stack.openIssue();
    await stack.reach(issue.externalKey, 'awaiting_approval');
    const { item } = await workspaceOf(stack, issue.externalKey);
    const db = stack.app.ctx.db;
    // As if GitHub refused every write of the PR: no link, the writes dead.
    await db
      .delete(trackerLinks)
      .where(and(eq(trackerLinks.entityType, 'pr'), eq(trackerLinks.entityId, item.id)));
    await db.update(outbox).set({ status: 'dead' }).where(eq(outbox.op, 'pr.upsert'));

    await stack.app.request('POST', `/api/work-items/${item.id}/commands`, { command: 'approve' });
    await stack.reach(issue.externalKey, 'done');
    expect((await tidied(stack, item.id)).pr).toBe('revived');
    // The write went again and the PR is linked to the item.
    await waitFor(
      async () =>
        (
          await db
            .select()
            .from(trackerLinks)
            .where(and(eq(trackerLinks.entityType, 'pr'), eq(trackerLinks.entityId, item.id)))
        ).length === 1,
      { what: 'PR link' },
    );
  });
});
