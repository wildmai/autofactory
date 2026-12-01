import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeBin } from '@factory/fake-harness';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/claude';
import { CodexAdapter, parseCodexLine } from '../src/codex';
import {
  ProgressMonitor,
  type ToolActivity,
  WRAP_UP_PROMPT_HEADER,
  defaultWrapUp,
  wrapUpPrompt,
} from '../src/progress';
import { candidateFingerprint, runsFullTest } from '../src/test-progress';
import type { HarnessEvent } from '../src/types';
import { gitRepo, request, role, scenario, tmp, validReport } from './helpers';

// Docs/decisions/0066: a run that has done its work but keeps investigating is asked for its report.

let n = 0;
const call = (tool: string, command: string | null = null, writes = false): ToolActivity => ({
  type: 'call',
  id: `c${++n}`,
  tool,
  command,
  writes,
});
const result = (a: ToolActivity, isError = false): ToolActivity => ({ type: 'result', id: a.id, isError });

function feed(m: ProgressMonitor, ...xs: ToolActivity[]) {
  for (const x of xs) m.observe(x);
}

describe('ProgressMonitor', () => {
  it('hands repeated full suites back to Factory even while the suite is failing', () => {
    let fingerprint = 'candidate-1';
    const m = new ProgressMonitor(['npm test'], 20, { command: 'npm test', fingerprint: () => fingerprint });
    const first = call('Bash', 'cd app && npm test 2>&1 | tail -20');
    feed(m, first, result(first, true));
    expect(m.stalled()).toBeNull();
    // A real changed input permits a new run, including changes made through Bash.
    fingerprint = 'candidate-2';
    feed(m, call('Bash', 'npm test'));
    expect(m.stalled()).toBeNull();
    feed(m, call('Bash', 'npm test'));
    expect(m.stalled()).toContain('full test suite is being repeated');
  });

  it('stops an entire repeated-suite loop before waiting for it to finish', () => {
    const m = new ProgressMonitor(['npm test'], 20, { command: 'npm test', fingerprint: () => null });
    feed(m, call('Bash', 'for i in 1 2 3; do npm test; done'));
    expect(m.stalled()).toContain('full test suite is being repeated');
  });

  it('does not mistake focused tests, similarly named scripts or a duplicate stream event for another suite', () => {
    const m = new ProgressMonitor(['npm test'], 20, { command: 'npm test', fingerprint: () => 'same' });
    const first = call('Bash', 'npm test');
    feed(m, first, first, result(first), call('Bash', 'npm test -- tests/a.test.ts'));
    expect(m.stalled()).toBeNull();
    expect(runsFullTest('npm test:unit', 'npm test')).toBe(false);
    expect(runsFullTest('npm test -- -t button', 'npm test')).toBe(false);
    expect(runsFullTest('npm test -- tests/web', 'npm test')).toBe(false);
    expect(runsFullTest('npm test -- --reporter verbose', 'npm test')).toBe(true);
    expect(runsFullTest('npm test -- --runInBand', 'npm test')).toBe(true);
  });

  it('fingerprints actual dirty and untracked file contents', () => {
    const cwd = gitRepo();
    const before = candidateFingerprint(cwd);
    writeFileSync(join(cwd, 'README.md'), 'updated');
    const edited = candidateFingerprint(cwd);
    expect(edited).not.toBe(before);
    expect(candidateFingerprint(cwd)).toBe(edited);
    writeFileSync(join(cwd, 'new.test.js'), 'test input');
    expect(candidateFingerprint(cwd)).not.toBe(edited);
  });

  it('allows a new full check after dependencies are reinstalled', () => {
    const m = new ProgressMonitor(['npm test'], 20, { command: 'npm test', fingerprint: () => 'same' });
    feed(m, call('Bash', 'npm test'), call('Bash', 'npm ci'), call('Bash', 'npm test'));
    expect(m.stalled()).toBeNull();
  });

  it('allows separate environments and working directories to be checked', () => {
    const m = new ProgressMonitor(['npm test'], 20, { command: 'npm test', fingerprint: () => 'same' });
    feed(m, call('Bash', 'MODE=light npm test'), call('Bash', 'MODE=dark npm test'));
    feed(m, call('Bash', 'cd frontend && npm test'), call('Bash', 'cd backend && npm test'));
    expect(m.stalled()).toBeNull();
  });

  it('observes Codex commands at start and counts their completed events once', () => {
    const m = new ProgressMonitor(['npm test'], 20, { command: 'npm test', fingerprint: () => 'same' });
    const item = { id: 'cmd1', type: 'command_execution', command: 'npm test', exit_code: 0 };
    for (const type of ['item.started', 'item.completed'])
      feed(m, ...(parseCodexLine(JSON.stringify({ type, item })).activity ?? []));
    expect(m.stalled()).toBeNull();
    feed(
      m,
      ...(parseCodexLine(JSON.stringify({ type: 'item.started', item: { ...item, id: 'cmd2' } })).activity ??
        []),
    );
    expect(m.stalled()).toContain('full test suite is being repeated');
  });
  it('stops a run that keeps reading after its change passed every check', () => {
    const m = new ProgressMonitor(['npm test', 'npm run lint'], 3);
    feed(m, call('Edit', null, true));
    const t = call('Bash', 'npm test');
    const l = call('Bash', 'cd app && npm run lint');
    feed(m, t, result(t), l, result(l));
    expect(m.stalled()).toBeNull();
    feed(m, call('Read'), call('Grep'));
    expect(m.stalled()).toBeNull();
    feed(m, call('Bash', 'git log'));
    expect(m.stalled()).toMatch(
      /checks passed on your latest change, then 3 more tool calls changed nothing/,
    );
  });

  it('does not count checks that passed before any change, failed, or were followed by an edit', () => {
    const m = new ProgressMonitor(['npm test'], 2);
    // A baseline run before the work: nothing done yet.
    const base = call('Bash', 'npm test');
    feed(m, base, result(base), call('Read'), call('Read'), call('Read'));
    expect(m.stalled()).toBeNull();
    feed(m, call('Edit', null, true));
    const red = call('Bash', 'npm test');
    feed(m, red, result(red, true), call('Read'), call('Read'), call('Read'));
    expect(m.stalled()).toBeNull();
    const green = call('Bash', 'npm test');
    feed(m, green, result(green), call('Edit', null, true), call('Read'), call('Read'), call('Read'));
    expect(m.stalled()).toBeNull();
  });

  it('is off without check commands or with no quiet-call limit', () => {
    for (const m of [new ProgressMonitor([], 2), new ProgressMonitor(['npm test'], 0)]) {
      feed(m, call('Edit', null, true));
      const t = call('Bash', 'npm test');
      feed(m, t, result(t), call('Read'), call('Read'), call('Read'), call('Read'));
      expect(m.stalled()).toBeNull();
    }
  });

  it('keeps a fifth of the run, one to five minutes, for the wrap-up', () => {
    expect(defaultWrapUp(60_000).reserveMs).toBe(0);
    expect(defaultWrapUp(10 * 60_000).reserveMs).toBe(2 * 60_000);
    expect(defaultWrapUp(4 * 60_000).reserveMs).toBe(60_000);
    expect(defaultWrapUp(60 * 60_000).reserveMs).toBe(5 * 60_000);
    expect(wrapUpPrompt('time is up')).toContain(WRAP_UP_PROMPT_HEADER);
  });
});

describe('wrap-up turn', () => {
  const claude = () =>
    new ClaudeCodeAdapter({ bin: fakeBin('claude'), factoryHome: tmp(), killGraceMs: 200 });
  const quiet = Array.from({ length: 5 }, (_, i) => ({
    type: 'tool' as const,
    name: 'Read',
    input: { file_path: `src/extra-${i}.ts` },
  }));

  it('preserves the candidate and collects its report when the worker attempts a full-suite loop', async () => {
    const sc = scenario({
      turns: [
        {
          when: { resume: false },
          events: [{ type: 'tool', name: 'Bash', input: { command: 'for i in 1 2 3; do npm test; done' } }],
          sleep_ms: 30_000,
          report: validReport,
        },
        { when: { resume: true, prompt_includes: WRAP_UP_PROMPT_HEADER }, report: validReport },
      ],
    });
    const started = Date.now();
    const r = await claude().run(
      request(gitRepo(), {
        env: { FAKE_SCENARIO: sc },
        timeoutMs: 30_000,
        checkCommands: ['npm test'],
        fullTestCommand: 'npm test',
      }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status, r.error ?? undefined).toBe('succeeded');
    expect(r.output).toEqual(validReport);
    expect(r.wrapUp).toContain('full test suite is being repeated');
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it('ends the work turn when the checks passed and the agent keeps going, and reports in the same session', async () => {
    const sc = scenario({
      turns: [
        {
          when: { resume: false },
          events: [
            { type: 'tool', name: 'Edit', input: { file_path: 'src/a.ts' } },
            { type: 'tool', name: 'Bash', input: { command: 'npm test' } },
            ...quiet,
          ],
          sleep_ms: 30_000,
          report: validReport,
        },
        { when: { resume: true, prompt_includes: WRAP_UP_PROMPT_HEADER }, report: validReport },
      ],
    });
    const events: HarnessEvent[] = [];
    const started = Date.now();
    const r = await claude().run(
      request(gitRepo(), {
        env: { FAKE_SCENARIO: sc },
        timeoutMs: 60_000,
        checkCommands: ['npm test'],
        wrapUp: { reserveMs: 10_000, quietCallsAfterGreen: 4 },
      }),
      (e) => events.push(e),
      new AbortController().signal,
    );
    expect(r.status, r.error ?? undefined).toBe('succeeded');
    expect(r.output).toEqual(validReport);
    expect(r.wrapUp).toMatch(/checks passed on your latest change/);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(events.some((e) => e.text.startsWith('wrap-up turn:'))).toBe(true);
    // Both turns are in runs.argv; the second resumes the first's session.
    expect(r.argv.join(' ')).toContain('--resume');
  });

  it("asks for the report when the work time is up instead of discarding the run's work", async () => {
    const sc = scenario({
      turns: [
        { when: { resume: false }, sleep_ms: 30_000, report: validReport },
        {
          when: { resume: true, prompt_includes: 'Current step s1: compare the eight signatures.' },
          report: validReport,
        },
      ],
    });
    const r = await claude().run(
      request(gitRepo(), {
        env: { FAKE_SCENARIO: sc },
        timeoutMs: 6_000,
        reportScope: 'Current step s1: compare the eight signatures.',
        wrapUp: { reserveMs: 3_000, quietCallsAfterGreen: 0 },
      }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status, r.error ?? undefined).toBe('succeeded');
    expect(r.wrapUp).toMatch(/time for work is up/);
  });

  it('still times out when the wrap-up turn does not answer either', async () => {
    const sc = scenario({ turns: [{ sleep_ms: 30_000, report: validReport, times: 5 }] });
    const started = Date.now();
    const r = await claude().run(
      request(gitRepo(), {
        env: { FAKE_SCENARIO: sc },
        timeoutMs: 3_000,
        wrapUp: { reserveMs: 1_500, quietCallsAfterGreen: 0 },
      }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status, r.error ?? undefined).toBe('timeout');
    expect(r.wrapUp).toMatch(/time for work is up/);
    expect(Date.now() - started).toBeLessThan(8_000);
  });

  it('recognizes a successful declared probe at the checkpoint without a repository edit', async () => {
    const cmd = 'node -v';
    const sc = scenario({
      turns: [
        {
          events: [{ type: 'tool', name: 'Bash', input: { command: cmd } }],
          sleep_ms: 2600,
          report: validReport,
        },
      ],
    });
    const r = await claude().run(
      request(gitRepo(), {
        env: { FAKE_SCENARIO: sc },
        timeoutMs: 10_000,
        firstOutput: { afterMs: 1800, hasChanged: async () => false, evidenceCommands: [cmd] },
      }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status).toBe('succeeded');
    expect(r.firstOutputMissing).toBe(false);
    expect(r.argv).not.toContain('--resume');
  });

  it('keeps the unverified report and identifies a repair interrupted by the deadline', async () => {
    const sc = scenario({
      turns: [
        { when: { resume: false }, report: validReport },
        { when: { resume: true, prompt_includes: 'Current step s1' }, sleep_ms: 30_000, report: validReport },
      ],
    });
    const r = await claude().run(
      request(gitRepo(), {
        env: { FAKE_SCENARIO: sc },
        reportScope: 'Current step s1',
        validateOutput: () => ['Missing probe evidence'],
        timeoutMs: 5_000,
      }),
      () => {},
      new AbortController().signal,
    );
    expect(r).toMatchObject({
      status: 'timeout',
      output: validReport,
      validationErrors: ['Missing probe evidence'],
    });
    expect(r.error).toContain('report repair timed out');
  });

  it('works for Codex too: a completed command is its call and result', async () => {
    const sc = scenario({
      turns: [
        {
          when: { resume: false },
          events: [
            { type: 'tool', name: 'npm test' },
            { type: 'tool', name: 'cat a' },
            { type: 'tool', name: 'cat b' },
          ],
          files: { 'src/a.ts': 'x' },
          sleep_ms: 30_000,
          report: validReport,
        },
        { when: { resume: true }, report: validReport },
      ],
    });
    const codex = new CodexAdapter({ bin: fakeBin('codex'), factoryHome: tmp(), killGraceMs: 200 });
    const r = await codex.run(
      request(gitRepo(), {
        role: role({ harness: 'codex' }),
        env: { FAKE_SCENARIO: sc },
        timeoutMs: 6_000,
        checkCommands: ['npm test'],
        wrapUp: { reserveMs: 3_000, quietCallsAfterGreen: 0 },
      }),
      () => {},
      new AbortController().signal,
    );
    expect(r.status, r.error ?? undefined).toBe('succeeded');
    expect(r.wrapUp).toMatch(/time for work is up/);
    expect(readFileSync(r.transcriptPath, 'utf8')).toContain('thread.started');
  });
});
