// Docs/decisions/0060, fake mode: the factory watches its own pull request. Failing CI replans it once per head
// commit; a branch behind the default branch is brought up to date and pushed; a conflict is reported, not pushed.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from '@factory/db';
import { waitFor } from '@factory/orchestrator/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { greetFiles, remoteFile } from './helpers';
import { type Stack, edgeTest, featurePlan, startStack, turns } from './pdca';

const scratch = mkdtempSync(join(tmpdir(), 'e2e-watch-'));
let stack: Stack | null = null;
afterEach(async () => {
  await stack?.stop();
  stack = null;
});

const fullRun = () => ({
  turns: [
    turns.plan(featurePlan()),
    turns.task('be', greetFiles),
    turns.task('qa', edgeTest),
    turns.review('rv'),
  ],
});

/** Someone lands a commit on the remote's main. */
function landOnMain(remote: string, files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-watch-main-'));
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['clone', '-q', remote, dir]);
  git('config', 'user.email', 'bob@example.com');
  git('config', 'user.name', 'Bob');
  for (const [p, c] of Object.entries(files)) {
    execFileSync('mkdir', ['-p', join(dir, p, '..')]);
    writeFileSync(join(dir, p), c);
  }
  git('add', '.');
  git('commit', '-qm', 'main moves on');
  git('push', '-q', 'origin', 'main');
}

const refreshed = async (s: Stack) =>
  (
    await s.app.ctx.db.execute<{ outcome: string; conflicts: string[] | null }>(
      sql`select data->>'outcome' as outcome, data->'conflicts' as conflicts from events
          where type = 'pr.refreshed' order by id`,
    )
  ).rows;

async function awaitingReview(s: Stack) {
  const issue = await s.openIssue();
  await s.reach(issue.externalKey, 'awaiting_approval');
  const pr = await waitFor(async () => [...s.app.tracker.prs.values()].find((p) => !p.draft), {
    what: 'a ready pull request',
  });
  return { issue, pr };
}

describe('pull request watcher (0060)', () => {
  it('brings a branch behind main up to date, and reports a conflict without pushing', async () => {
    stack = await startStack(scratch, [], fullRun());
    const s = stack;
    const { issue, pr } = await awaitingReview(s);

    landOnMain(s.remote, { 'docs/notes.md': 'notes\n' });
    pr.mergeable = 'behind';
    await s.reconcile();
    await waitFor(async () => (await refreshed(s)).some((r) => r.outcome === 'pushed'), {
      what: 'refresh pushed',
    });
    expect(remoteFile(s.remote, pr.head, 'docs/notes.md')).toBe('notes\n');
    expect(remoteFile(s.remote, pr.head, 'src/greet.js')).toBe(greetFiles['src/greet.js']);
    await waitFor(
      async () =>
        s.app.tracker
          .commentsOn(issue.externalId)
          .some((c) => c.body.includes('brought the pull request up to date with `main`')),
      { what: 'refresh comment' },
    );

    // Main changes the same file: nothing is pushed, and people hear which file conflicts.
    landOnMain(s.remote, { 'src/greet.js': 'export const greet = (name) => `Hey ${name}`;\n' });
    pr.mergeable = 'conflicting';
    await s.reconcile();
    await waitFor(async () => (await refreshed(s)).some((r) => r.outcome === 'conflict'), {
      what: 'refresh conflict',
    });
    expect((await refreshed(s)).find((r) => r.outcome === 'conflict')!.conflicts).toEqual(['src/greet.js']);
    expect(remoteFile(s.remote, pr.head, 'src/greet.js')).toBe(greetFiles['src/greet.js']);
    await waitFor(
      async () =>
        s.app.tracker
          .commentsOn(issue.externalId)
          .some((c) => c.body.includes('`src/greet.js` conflict. Nothing was pushed.')),
      { what: 'conflict comment' },
    );
    // A second look at the same head and base does nothing more.
    await s.reconcile();
    await new Promise((r) => setTimeout(r, 1500));
    expect((await refreshed(s)).filter((r) => r.outcome === 'conflict')).toHaveLength(1);
    expect(await s.detail(issue.externalKey).then((d) => d.item.state)).toBe('awaiting_approval');
  });

  it('replans once per head commit when CI fails on the pull request', async () => {
    stack = await startStack(scratch, [], {
      turns: [...fullRun().turns, turns.replan(featurePlan('2'))],
    });
    const s = stack;
    const { issue, pr } = await awaitingReview(s);
    pr.headSha = 'abc123def4567890';
    pr.checks = { state: 'failing', failing: [{ name: 'ci / test', url: 'https://ci.test/run/1' }] };
    await s.reconcile();
    await waitFor(async () => (await s.detail(issue.externalKey)).item.state !== 'awaiting_approval', {
      what: 'replan',
    });
    const cmds = await s.app.ctx.db.execute<{ actor: string; accepted: boolean; args: string[] }>(
      sql`select actor, accepted, args from commands where source_comment_id = ${`ci:${pr.number}:${pr.headSha}`}`,
    );
    expect(cmds.rows).toHaveLength(1);
    expect(cmds.rows[0]).toMatchObject({ actor: 'factory', accepted: true });
    expect(cmds.rows[0]!.args[0]).toContain('ci / test (https://ci.test/run/1)');
    expect(cmds.rows[0]!.args[0]).toContain('Do not skip or delete a failing test');
    await waitFor(
      async () =>
        s.app.tracker
          .commentsOn(issue.externalId)
          .some((c) => c.body.includes('saw CI fail on the pull request (ci / test')),
      { what: 'CI comment' },
    );
    // The factory's own replan neither earns nor spends autonomy (0050).
    const left = await s.app.ctx.db.execute<{ by: string | null }>(
      sql`select data->>'by' as by from events where type = 'work_item.state'
          and data->>'from' = 'awaiting_approval' order by id desc limit 1`,
    );
    expect(left.rows[0]!.by).toBe('factory');
  });
});
