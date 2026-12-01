// The fake stack behind the console Playwright specs: orchestrator on :7399 serving apps/console/dist, fake Jev,
// fake harness and fake tracker. A small control server on :7398 lets a spec open an issue in the fake tracker.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent, newId, outbox } from '@factory/db';
import { LogBuffer, createLogger } from '@factory/orchestrator/logger';
import { greetFiles, report } from '../fake/helpers';
import { featurePlan, startStack, turns } from '../fake/pdca';

export const APP_PORT = 7399;
export const CONTROL_PORT = 7398;

const scratch = mkdtempSync(join(tmpdir(), 'e2e-console-'));
const consoleDir = join(import.meta.dirname, '../../apps/console/dist');
const configDir = join(scratch, 'config');
cpSync(join(import.meta.dirname, '../../config'), configDir, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = join(scratch, 'claude');
process.env.CODEX_HOME = join(scratch, 'codex');
for (const [home, name] of [
  [process.env.CLAUDE_CONFIG_DIR, 'fixture-claude-skill'],
  [process.env.CODEX_HOME, 'fixture-codex-skill'],
] as const) {
  const dir = join(home, 'skills', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\ndescription: ${name} description\n---\n`);
}
const logs = new LogBuffer();
const stack = await startStack(
  scratch,
  // An issue opened from the console with this title is too vague: the factory asks (docs/decisions/0058).
  [
    {
      checkpoint: 'intake.triage',
      state_includes: 'Vague console request',
      times: 1,
      answers: {
        readiness: { score: 1, probabilities: [0.1, 0.8, 0.05, 0.03, 0.02] },
        high_risk: { noul: 0.05 },
      },
    },
  ],
  {
    turns: [
      {
        when: { prompt_includes: 'Mode: clarify' },
        report: report({
          summary: 'The greeting for an empty name is not stated.',
          files_changed: [],
          acceptance: [],
          open_questions: ['What should greet() return for an empty name?'],
        }),
      },
      // Docs/decisions/0060: Ask the factory on the Monitor.
      {
        when: { prompt_includes: 'Mode: project', role_includes: "factory's voice" },
        times: 3,
        report: { reply: 'One item waits on you: it needs an answer.', action: 'none', note: null },
      },
      turns.plan(featurePlan(), 5),
      // Slow enough that the board shows the item in Do before it moves on.
      { ...turns.task('be', greetFiles), sleep_ms: 4000 },
      turns.task('qa', {
        'tests/greet-edge.test.js':
          "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { greet } from '../src/greet.js';\ntest('empty', () => assert.equal(greet(''), 'Hello, !'));\n",
      }),
      turns.review('rv'),
      turns.task('sample', { 'README.md': '# sample\n\nRun `npm test` to run the tests.\n' }),
    ],
  },
  {},
  // The Logs screen reads this buffer (docs/decisions/0016).
  {
    port: APP_PORT,
    configDir,
    env: { FACTORY_CONSOLE_DIR: consoleDir },
    logs,
    logger: createLogger('info', { stdout: false, buffer: logs }),
  },
);

createServer(async (req, res) => {
  try {
    if (req.method === 'POST' && req.url === '/open-issue') {
      const issue = await stack.openIssue();
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(issue));
      return;
    }
    if (req.method === 'POST' && req.url === '/failed-writes') {
      const ids = [newId(), newId()];
      await stack.app.ctx.db.insert(outbox).values(
        ids.map((id) => ({
          id,
          projectId: stack.projectId,
          provider: 'github' as const,
          op: 'milestone.upsert',
          payload: { op: { op: 'milestone.upsert', title: 'Failed milestone' } },
          idempotencyKey: `console-fixture:${id}`,
          status: 'dead' as const,
          attempts: 8,
          lastError: 'gh: Validation Failed (HTTP 422)',
        })),
      );
      await appendEvent(stack.app.ctx.db, {
        projectId: stack.projectId,
        type: 'attention.changed',
        data: { open: true, outbox_id: ids[0] },
      });
      stack.app.ctx.notify();
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ids }));
      return;
    }
    res.writeHead(404).end();
  } catch (err) {
    res.writeHead(500).end(String(err));
  }
}).listen(CONTROL_PORT, '127.0.0.1');

const stop = async () => {
  await stack.stop();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
console.log(`console stack on http://127.0.0.1:${APP_PORT}`);
