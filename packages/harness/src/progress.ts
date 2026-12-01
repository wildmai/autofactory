// Docs/decisions/0066: a run that has finished its work but keeps investigating is stopped and asked for its report.
import { runsFullTest } from './test-progress';

/** One tool call an agent made, or the result of one, as the CLI streams it. */
export type ToolActivity =
  | { type: 'call'; id: string; tool: string; command: string | null; writes: boolean }
  | { type: 'result'; id: string; isError: boolean };

/** When a run's work turn ends early and a wrap-up turn asks for the report (docs/decisions/0066). */
export type WrapUpPolicy = {
  /** Time kept back from the run's limit for the wrap-up turn; 0 lets the work turn use all of it. */
  reserveMs: number;
  /**
   * Tool calls that changed no file, after every project check command passed on the latest change, that end the
   * work turn. The agent has what it needs to report; more calls only widen the investigation. 0 switches it off.
   */
  quietCallsAfterGreen: number;
};

const MIN_RESERVE_MS = 60_000;
const MAX_RESERVE_MS = 5 * 60_000;

/**
 * The default policy for a run of `timeoutMs`: a fifth of it, between one and five minutes, is kept for the wrap-up,
 * and 20 quiet tool calls after green checks end the work turn. A run shorter than three minutes has no reserve.
 */
export function defaultWrapUp(timeoutMs: number): WrapUpPolicy {
  const reserveMs =
    timeoutMs < 3 * MIN_RESERVE_MS ? 0 : Math.min(MAX_RESERVE_MS, Math.max(MIN_RESERVE_MS, timeoutMs / 5));
  return { reserveMs, quietCallsAfterGreen: 20 };
}

export const WRAP_UP_PROMPT_HEADER =
  'Stop working now: do not open more files, run more commands or widen the investigation.';

/** The wrap-up turn's prompt: report what is done, with the evidence already gathered. */
export function wrapUpPrompt(reason: string): string {
  return [
    WRAP_UP_PROMPT_HEADER,
    `The factory ended your work turn: ${reason}.`,
    'Return your report now, matching the required JSON schema, from what you have already done and seen:',
    '- every acceptance criterion with the evidence you already have (file:line, the command you ran and its output);',
    '- a criterion you could not prove is reported as not met, with what is missing, not proven by more work now;',
    '- status `done` when the criteria are met, `partial` when some are not, `blocked` only with an open question.',
  ].join('\n');
}

const normalize = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * Follows a run's tool calls and says when its work turn should end: the run changed files, every project check
 * command passed after the last change, and the agent then made `quietCallsAfterGreen` more calls without changing a
 * file. Pure; the
 * adapter feeds it the activity it parses from the stream.
 */
export class ProgressMonitor {
  private calls = 0;
  private readonly pending = new Map<string, string>();
  private passed = new Set<string>();
  private greenAt: number | null = null;
  private wrote = false;
  private readonly checks: string[];
  private readonly tested = new Set<string>();
  private readonly observedCalls = new Set<string>();
  private repeatedTest: string | null = null;

  constructor(
    checkCommands: string[],
    private readonly quietCallsAfterGreen: number,
    private readonly fullTest?: { command: string; fingerprint: () => string | null },
  ) {
    this.checks = [...new Set(checkCommands.map(normalize).filter(Boolean))];
  }

  observe(a: ToolActivity): void {
    if (a.type === 'call') {
      if (this.observedCalls.has(a.id)) return;
      this.observedCalls.add(a.id);
      this.calls += 1;
      if (
        a.command &&
        /\b(?:npm|pnpm|yarn|bun|pip|pip3)\s+(?:ci|install|add|update|upgrade)\b/.test(a.command)
      )
        this.tested.clear();
      if (a.command && this.fullTest && runsFullTest(a.command, this.fullTest.command)) {
        const loop = /\b(?:for|while|until)\b[\s\S]*\b(?:do|in)\b|\bForEach-Object\b/i.test(a.command);
        const fingerprint = this.fullTest.fingerprint();
        const context = JSON.stringify(
          [
            ...a.command.matchAll(/\b[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s;&|]+)/g),
            ...a.command.matchAll(/\bcd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)/g),
          ].map((match) => match[0]),
        );
        const inputs = fingerprint === null ? null : `${fingerprint}\0${context}`;
        if (loop || (inputs !== null && this.tested.has(inputs)))
          this.repeatedTest =
            'the full test suite is being repeated without new candidate inputs; preserve the evidence and report the failed case or remaining gap so Factory can verify the candidate';
        if (inputs !== null) this.tested.add(inputs);
      }
      if (a.writes) {
        // A change needs the checks again before the work counts as verified.
        this.wrote = true;
        this.passed = new Set();
        this.greenAt = null;
        this.pending.clear();
        return;
      }
      const ran = a.command ? normalize(a.command) : '';
      const check = ran ? this.checks.find((c) => ran.includes(c)) : undefined;
      if (check) this.pending.set(a.id, check);
      return;
    }
    const check = this.pending.get(a.id);
    if (check === undefined) return;
    this.pending.delete(a.id);
    if (a.isError) {
      this.passed.delete(check);
      this.greenAt = null;
      return;
    }
    this.passed.add(check);
    // Only a run that changed something has finished work to report; checks passing before any change are a baseline.
    if (this.wrote && this.greenAt === null && this.checks.every((c) => this.passed.has(c)))
      this.greenAt = this.calls;
  }

  /** Why the work turn should end now, or null while the agent is still making progress. */
  stalled(): string | null {
    if (this.repeatedTest) return this.repeatedTest;
    if (!this.quietCallsAfterGreen || !this.checks.length || this.greenAt === null) return null;
    const quiet = this.calls - this.greenAt;
    if (quiet < this.quietCallsAfterGreen) return null;
    return `the project's checks passed on your latest change, then ${quiet} more tool calls changed nothing`;
  }
}
