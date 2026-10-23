// Decision 0010, fake mode: a project with the Docker sandbox runs its workers through the container runtime (a
// stand-in for docker that runs the fake CLIs), with copies of the operator config instead of the host's files.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { greetFiles } from './helpers';
import { type Stack, edgeTest, featurePlan, startStack, turns } from './pdca';

const scratch = mkdtempSync(join(tmpdir(), 'e2e-sandbox-'));
const FAKE_DOCKER = join(import.meta.dirname, '../../packages/harness/test/fixtures/fake-docker.mjs');
let stack: Stack | null = null;
afterEach(async () => {
  await stack?.stop();
  stack = null;
  Reflect.deleteProperty(process.env, 'FAKE_DOCKER_LOG');
  Reflect.deleteProperty(process.env, 'FAKE_DOCKER_BIN_DIR');
});

describe('Docker sandbox (fake runtime)', () => {
  it('runs every worker in the runner image and the supervisor locally', async () => {
    const log = join(scratch, 'docker.log');
    process.env.FAKE_DOCKER_LOG = log;
    process.env.FAKE_DOCKER_BIN_DIR = join(import.meta.dirname, '../../tools/fake-harness');
    stack = await startStack(
      scratch,
      [],
      {
        turns: [
          turns.plan(featurePlan()),
          turns.task('be', greetFiles),
          turns.task('qa', edgeTest),
          turns.review('rv'),
        ],
      },
      { sandbox: { mode: 'docker', image: 'factory-runner:test' } },
      { env: { FACTORY_CONTAINER_RUNTIME: FAKE_DOCKER } },
    );
    const s = stack;
    const issue = await s.openIssue();
    await s.reach(issue.externalKey, 'awaiting_approval');

    const d = (await s.app.request('GET', `/api/work-items/${(await s.detail(issue.externalKey)).item.id}`))
      .json as { runs: Array<{ kind: string; argv: string[]; roleId: string }> };
    const workers = d.runs.filter((r) => r.kind === 'worker' || r.kind === 'reviewer');
    expect(workers.length).toBe(3);
    for (const r of workers) {
      expect(r.argv[0]).toBe(FAKE_DOCKER);
      expect(r.argv).toEqual(expect.arrayContaining(['--read-only', 'factory-runner:test']));
    }
    expect(d.runs.filter((r) => r.kind === 'supervisor').every((r) => r.argv[0] !== FAKE_DOCKER)).toBe(true);
    const calls = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as string[]);
    expect(calls.length).toBeGreaterThanOrEqual(3);
    // Claude reads its config from the run's copy, not the host's ~/.claude.
    expect(calls.some((c) => c.includes('CLAUDE_CONFIG_DIR'))).toBe(true);
  });
});
