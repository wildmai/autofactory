// Contract test for the gh CLI and the GitHub sub-issues API (section 7.2, "verify in M0").
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const live = process.env.FACTORY_LIVE_TESTS === '1';
const repo = process.env.FACTORY_SANDBOX_REPO; // owner/repo
const token = process.env.GH_TOKEN;

const gh = (...args: string[]) =>
  execFileSync('gh', args, { env: { ...process.env, GH_TOKEN: token }, encoding: 'utf8' }).trim();

describe.skipIf(!live || !repo || !token)(
  'gh live contract (skipped: needs FACTORY_LIVE_TESTS=1, GH_TOKEN and FACTORY_SANDBOX_REPO)',
  () => {
    it('token is valid and has push access', () => {
      expect(gh('api', 'user', '--jq', '.login')).not.toBe('');
      expect(['ADMIN', 'MAINTAIN', 'WRITE']).toContain(
        gh('repo', 'view', repo!, '--json', 'viewerPermission', '--jq', '.viewerPermission'),
      );
    });

    it('creates, links, lists and removes a sub-issue', () => {
      const parent = JSON.parse(
        gh('api', `repos/${repo}/issues`, '-f', 'title=factory contract parent', '-f', 'body=contract test'),
      );
      const child = JSON.parse(
        gh('api', `repos/${repo}/issues`, '-f', 'title=factory contract child', '-f', 'body=contract test'),
      );
      try {
        gh(
          'api',
          '-X',
          'POST',
          `repos/${repo}/issues/${parent.number}/sub_issues`,
          '-F',
          `sub_issue_id=${child.id}`,
        );
        const subs = JSON.parse(gh('api', `repos/${repo}/issues/${parent.number}/sub_issues`));
        expect(subs.map((s: { id: number }) => s.id)).toContain(child.id);
        gh(
          'api',
          '-X',
          'DELETE',
          `repos/${repo}/issues/${parent.number}/sub_issue`,
          '-F',
          `sub_issue_id=${child.id}`,
        );
      } finally {
        for (const n of [parent.number, child.number]) gh('issue', 'close', String(n), '-R', repo!);
      }
    });
  },
);
