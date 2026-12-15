import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { type Review, reviewOutputErrors, validateAgainst } from '@factory/contracts';
import { versionAtLeast } from './agents';
import { DEFER_SINCE, type DeferredCall } from './approvals';
import { type ContainerOptions, containerCommand } from './container';
import { type GhBrokerLink, withoutGhLogin, writeGhShim } from './gh-broker';
import { passthroughEnv } from './local-config';
import {
  type OperatorConfig,
  type RunPaths,
  type SecretResolver,
  cleanupRunScratch,
  cleanupRunSecrets,
  responseContract,
  runPaths,
  writeBackLogins,
} from './materialize';
import { capture, spawnStreaming } from './process';
import {
  ProgressMonitor,
  type ToolActivity,
  type WrapUpPolicy,
  defaultWrapUp,
  wrapUpPrompt,
} from './progress';
import { redactArgv, redactText, secretValues } from './redact';
import { candidateFingerprint } from './test-progress';
import { type ToolRefusal, refusalText } from './tool-rules';
import {
  type HarnessAdapter,
  type HarnessEvent,
  type HarnessKind,
  type RunRequest,
  type RunResult,
  type Usage,
  emptyUsage,
} from './types';

/** What one stream line contributed. */
export type LineInfo = {
  apiRetry?: { attempt: number; status: number | null; delayMs: number };
  modelOutput?: boolean;
  sessionId?: string;
  events: HarnessEvent[];
  usage?: Partial<Usage>;
  final?: { isError: boolean; output: unknown | null; text: string | null; reason?: string };
  /** The account's usage limit was hit; resetsAt (ISO) when the CLI reports it. */
  usageLimit?: { resetsAt: string | null };
  /** Tool calls the CLI refused (docs/decisions/0023, 0037). */
  refusals?: ToolRefusal[];
  /** Tool calls and their results, for the progress monitor (docs/decisions/0066). */
  activity?: ToolActivity[];
  /**
   * Claude: the session's cost so far, and whether usage.costUsd is this invocation's alone (docs/decisions/0030).
   * When it is not, a resumed turn's cost is this minus what the session had cost before.
   */
  sessionCost?: { usd: number; known: boolean };
  /** Docs/decisions/0080: the turn ended on a call deferred for a person. */
  deferred?: DeferredCall;
};

export type TurnState = {
  sessionId: string | null;
  usage: Usage;
  sessionCost: LineInfo['sessionCost'] | null;
  final: LineInfo['final'] | null;
  usageLimit: LineInfo['usageLimit'] | null;
  deferred: DeferredCall | null;
};

export type CliAdapterOptions = {
  /** Path to the CLI binary (the real one, or tools/fake-harness/<name>). */
  bin: string;
  factoryHome: string;
  resolveSecret?: SecretResolver;
  /** Base env passed to every run; PATH and HOME are needed for the CLIs to work. */
  baseEnv?: Record<string, string>;
  killGraceMs?: number;
  /** Runtime for roles with `workspace: container` when the request names none; else those runs fail clearly. */
  container?: ContainerOptions;
  /** Where the operator's Claude and Codex config live (defaults: ~/.claude, ~/.claude.json, ~/.codex). */
  operator?: OperatorConfig;
  /** Claude Code: select an empty main agent and append role context (0111); false uses the legacy text append. */
  agentDefinitions?: boolean;
  /** Docs/decisions/0081: the orchestrator's `gh` broker; without one, agents' `gh` has no login at all. */
  ghBroker?: GhBrokerLink;
};

export const REPAIR_PROMPT_HEADER =
  'Your last answer did not match the required JSON schema. Fix these errors and answer again with only the corrected object:';
const REPORT_REPAIR_MS = 120_000;
const FIRST_OUTPUT_REPORT_MS = 180_000;
const API_UNAVAILABLE =
  'harness_api_unavailable: initial provider requests failed before any model output; restore the configured model gateway or provider before retrying';

/** Shared run loop for CLI harnesses: materialize, spawn, stream, validate, one repair turn, clean up. */
export abstract class CliAdapter implements HarnessAdapter {
  abstract readonly kind: HarnessKind;
  protected abstract readonly costSource: Usage['costSource'];

  constructor(protected readonly opts: CliAdapterOptions) {}

  protected abstract materialize(req: RunRequest, paths: RunPaths, resolve: SecretResolver): Promise<void>;
  protected abstract buildArgv(
    req: RunRequest,
    paths: RunPaths,
    resumeSessionId: string | null,
    reportOnly?: boolean,
  ): string[];
  protected abstract childEnv(req: RunRequest, paths: RunPaths): Record<string, string>;
  protected abstract parseLine(line: string): LineInfo;
  /** Turns final token counts into a usage record (Codex estimates cost from pricing). */
  protected abstract finishUsage(u: Usage): Usage;
  protected readOutput(_paths: RunPaths, turn: TurnState, _req: RunRequest): unknown | null {
    return turn.final?.output ?? null;
  }

  async version(): Promise<string> {
    const out = await capture(this.opts.bin, ['--version'], this.baseEnv());
    return parseVersion(out);
  }

  /** The CLI's version, read once before the first run; null when it could not be read (docs/decisions/0072). */
  protected detectedVersion: string | null = null;
  private versionRead: Promise<void> | null = null;
  private detectVersion(): Promise<void> {
    this.versionRead ??= this.version().then(
      (v) => {
        this.detectedVersion = v;
      },
      () => {
        this.detectedVersion = null;
      },
    );
    return this.versionRead;
  }

  /** The operator's environment as far as the CLIs need it (local-config passthroughEnv), never factory secrets. */
  protected baseEnv(): Record<string, string> {
    return { ...passthroughEnv(process.env, this.extraEnvNames()), ...this.opts.baseEnv };
  }

  protected extraEnvNames(): string[] {
    return [];
  }

  /** Host paths a container run needs besides the worktree, run directory and git directory. */
  protected extraMounts(_paths: RunPaths): string[] {
    return [];
  }

  async run(input: RunRequest, onEvent: (e: HarnessEvent) => void, signal: AbortSignal): Promise<RunResult> {
    const container =
      input.container ?? (input.role.workspace === 'container' ? this.opts.container : undefined);
    const req: RunRequest = container ? { ...input, container } : input;
    const paths = runPaths(this.opts.factoryHome, req.runId, req.projectSlug);
    const resolve: SecretResolver =
      this.opts.resolveSecret ??
      (async (name) => {
        throw new Error(`no secret resolver configured for secret:${name}`);
      });
    let env = this.childEnv(req, paths);
    const argvLog: string[] = [];
    const denials: ToolRefusal[] = [];
    const usage = emptyUsage(this.costSource);
    let deadline = Date.now() + req.timeoutMs;
    // Docs/decisions/0066: the work turn ends before the deadline, or when the work is done but the agent keeps
    // going, and a wrap-up turn in the same session asks for the report. A timeout no longer throws the work away.
    const policy = req.wrapUp ?? defaultWrapUp(req.timeoutMs);
    const workDeadline = deadline - policy.reserveMs;
    const monitor = new ProgressMonitor(
      req.checkCommands ?? [],
      policy.quietCallsAfterGreen,
      req.fullTestCommand
        ? { command: req.fullTestCommand, fingerprint: () => candidateFingerprint(req.cwd) }
        : undefined,
    );
    let wrappedUp: string | null = null;
    let firstOutputMissing = false;
    let sessionId: string | null = req.resumeSessionId ?? null;
    let exitCode: number | null = null;
    const fail = (status: RunResult['status'], error: string | null): RunResult => ({
      status,
      exitCode,
      sessionId,
      output: null,
      validationErrors: [],
      usage: this.finishUsage(usage),
      transcriptPath: paths.transcriptPath,
      argv: argvLog,
      error,
      permissionDenials: denials.map(refusalText),
      toolRefusals: denials,
      wrapUp: wrappedUp,
      firstOutputMissing,
    });
    // Docs/decisions/0080: a call waits for a person. Not a failure, and no repair or wrap-up turn follows.
    const deferred = (call: DeferredCall): RunResult => ({ ...fail('deferred', null), deferred: call });

    try {
      if ((req.role.tools.ask ?? []).length && this.kind !== 'claude_code')
        throw new Error(
          `approval rules (tools.ask) need Claude Code: this ${this.kind} run could not hold ${req.role.tools.ask!.join(', ')} for a person (docs/decisions/0080)`,
        );
      if (req.role.workspace === 'container' && !req.container)
        throw new Error('role needs workspace: container, but no runner image is configured (sandbox.image)');
      mkdirSync(paths.runDir, { recursive: true });
      mkdirSync(paths.scratchDir, { recursive: true });
      // Docs/decisions/0081: no GitHub login in the agent's environment; reads go through the broker. A container
      // cannot reach it, so there `gh` has no login.
      const grant = req.container ? null : (this.opts.ghBroker?.open(req.runId, req.cwd) ?? null);
      env = withoutGhLogin(env, paths.runDir, grant ? writeGhShim(paths.runDir, grant) : null);
      await this.detectVersion();
      // Docs/decisions/0086: an older Claude Code ignores `defer` and would run a held call unasked.
      if ((req.role.tools.ask ?? []).length && !versionAtLeast(this.detectedVersion, DEFER_SINCE))
        throw new Error(
          `approval rules (tools.ask) need Claude Code ${DEFER_SINCE} or later; this one is ${this.detectedVersion ?? 'unknown'}`,
        );
      await this.materialize(req, paths, resolve);
      mkdirSync(dirname(paths.transcriptPath), { recursive: true });

      let turn = await this.turn(
        req,
        paths,
        env,
        sessionId,
        workDeadline,
        onEvent,
        signal,
        argvLog,
        denials,
        req.resumeSessionCostUsd,
        monitor,
        req.briefingOnly,
      );
      exitCode = turn.exitCode;
      sessionId = turn.state.sessionId ?? sessionId;
      addUsage(usage, turn.state.usage);
      usage.sessionCostUsd = turn.state.sessionCost?.usd;
      if (turn.aborted) return fail('failed', 'cancelled');
      if (turn.apiUnavailable) return fail('failed', API_UNAVAILABLE);
      if (turn.state.deferred) return deferred(turn.state.deferred);
      // A turn the factory stopped may still print an error result; only a successful one is finished work.
      const finished = !!turn.state.final && !turn.state.final.isError;
      const cut =
        !finished && !turn.state.usageLimit
          ? (turn.stalled ??
            (turn.timedOut && policy.reserveMs > 0
              ? `its time for work is up (${Math.round((req.timeoutMs - policy.reserveMs) / 60_000)} of ${Math.round(req.timeoutMs / 60_000)} minutes; the rest is for this report)`
              : null))
          : null;
      if (turn.firstOutputMissing) {
        firstOutputMissing = true;
        wrappedUp = turn.stalled;
        deadline = Math.min(deadline, Date.now() + FIRST_OUTPUT_REPORT_MS);
      }
      if (cut && sessionId) {
        wrappedUp = cut;
        const schema = readFileSync(paths.schemaPath, 'utf8');
        writeFileSync(
          paths.promptPath,
          [wrapUpPrompt(cut), req.reportScope, responseContract(schema)].filter(Boolean).join('\n\n'),
        );
        try {
          onEvent({ ts: new Date().toISOString(), kind: 'error', text: `wrap-up turn: ${cut}` });
        } catch {}
        turn = await this.turn(
          req,
          paths,
          env,
          sessionId,
          deadline,
          onEvent,
          signal,
          argvLog,
          denials,
          usage.sessionCostUsd ?? req.resumeSessionCostUsd ?? 0,
          undefined,
          true,
        );
        exitCode = turn.exitCode;
        sessionId = turn.state.sessionId ?? sessionId;
        addUsage(usage, turn.state.usage);
        usage.sessionCostUsd = turn.state.sessionCost?.usd ?? usage.sessionCostUsd;
        if (turn.aborted) return fail('failed', 'cancelled');
        if (turn.apiUnavailable) return fail('failed', API_UNAVAILABLE);
        if (turn.state.deferred) return deferred(turn.state.deferred);
      }
      if (turn.timedOut) return fail('timeout', `timed out after ${Math.round(req.timeoutMs / 1000)} s`);

      let output = stripNul(this.readOutput(paths, turn.state, req));
      if (turn.state.usageLimit && (output === null || turn.state.final?.isError)) {
        const at = turn.state.usageLimit.resetsAt;
        return {
          ...fail(
            'failed',
            `usage_limit: the agent's usage limit is reached${at ? `; it resets at ${at}` : ''}`,
          ),
          usageLimit: turn.state.usageLimit,
        };
      }
      const resultReason = turn.state.final?.reason;
      if (resultReason === 'error_max_budget_usd') return fail('failed', 'provider_budget_exceeded');
      if (
        output === null &&
        (!turn.state.final ||
          (turn.state.final.isError && resultReason !== 'error_max_structured_output_retries'))
      ) {
        const why =
          turn.state.final?.reason ?? (turn.stderr.trim().split('\n').slice(-3).join(' ') || 'no result');
        return fail('failed', `exit ${turn.exitCode}: ${why}`);
      }

      const exitGate =
        (req.outputSchema as { title?: string }).title === 'Review'
          ? (value: unknown) => [
              ...reviewOutputErrors(value as Review),
              ...(req.validateOutput?.(value) ?? []),
            ]
          : req.validateOutput;
      const checkOutput = (value: unknown) => {
        const schema = validateAgainst(req.outputSchema, value);
        if (!schema.ok) return schema;
        const errors = exitGate?.(value) ?? [];
        return { ok: !errors.length, errors };
      };
      let check = checkOutput(output);
      if (!check.ok && sessionId && Date.now() < deadline) {
        const errors = output === null ? ['/ no structured output was returned'] : check.errors;
        const schema = readFileSync(paths.schemaPath, 'utf8');
        const previous = output === null ? turn.state.final?.text?.trim().slice(0, 8000) : null;
        const evidence = [
          req.reportScope,
          previous ? `\nPrevious answer text, supplied as evidence only:\n${JSON.stringify(previous)}\n` : '',
        ]
          .filter(Boolean)
          .join('\n');
        writeFileSync(
          paths.promptPath,
          `${exitGate ? 'Your last answer failed the required exit gate. Correct the cited violations using the evidence already in this session; do not weaken criteria or invent evidence.' : REPAIR_PROMPT_HEADER}\nUse the evidence, commands and files already recorded in this session. Do not run commands, change files, or claim results that were not observed.${exitGate ? '' : ' Preserve the original outcome and evidence references.'}\n\n${errors.map((e) => `- ${e}`).join('\n')}\n${evidence}\n${responseContract(schema)}`,
        );
        try {
          onEvent({
            ts: new Date().toISOString(),
            kind: 'error',
            text: stripNul(`output invalid, repair turn: ${errors.join('; ')}`),
          });
        } catch {}
        turn = await this.turn(
          req,
          paths,
          env,
          sessionId,
          Math.min(deadline, Date.now() + REPORT_REPAIR_MS),
          onEvent,
          signal,
          argvLog,
          denials,
          usage.sessionCostUsd,
          undefined,
          true,
        );
        exitCode = turn.exitCode;
        addUsage(usage, turn.state.usage);
        usage.sessionCostUsd = turn.state.sessionCost?.usd ?? usage.sessionCostUsd;
        if (turn.aborted) return fail('failed', 'cancelled');
        if (turn.apiUnavailable) return fail('failed', API_UNAVAILABLE);
        if (turn.state.deferred) return deferred(turn.state.deferred);
        if (turn.timedOut)
          return {
            ...fail('timeout', 'report repair timed out before a corrected report was received'),
            output,
            validationErrors: errors,
          };
        if (turn.state.final?.reason === 'error_max_budget_usd') {
          return { ...fail('failed', 'provider_budget_exceeded'), output };
        }
        if (!turn.timedOut && !turn.state.final?.isError) {
          output = stripNul(this.readOutput(paths, turn.state, req)) ?? output;
          check = checkOutput(output);
        }
      }
      if (!check.ok) {
        return {
          ...fail(
            'invalid_output',
            exitGate
              ? 'output did not pass its exit gate after one repair turn'
              : 'output did not match the schema after one repair turn',
          ),
          output,
          validationErrors: output === null ? ['no structured output'] : check.errors,
          ...(turn.state.usageLimit ? { usageLimit: turn.state.usageLimit } : {}),
        };
      }
      return {
        status: 'succeeded',
        exitCode,
        sessionId,
        output,
        validationErrors: [],
        usage: this.finishUsage(usage),
        transcriptPath: paths.transcriptPath,
        argv: argvLog,
        error: null,
        permissionDenials: denials.map(refusalText),
        toolRefusals: denials,
        wrapUp: wrappedUp,
        firstOutputMissing,
      };
    } catch (err) {
      if (req.container && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        const runtime = req.container.runtime ?? 'docker';
        return fail(
          'failed',
          `container runtime ${runtime} not found: this role runs in a container (install ${runtime})`,
        );
      }
      return fail('failed', err instanceof Error ? err.message : String(err));
    } finally {
      this.opts.ghBroker?.close(req.runId);
      if (req.container) writeBackLogins(paths, this.opts.operator);
      cleanupRunSecrets(paths);
      cleanupRunScratch(paths);
    }
  }

  private async turn(
    req: RunRequest,
    paths: RunPaths,
    childEnv: Record<string, string>,
    resumeSessionId: string | null,
    deadline: number,
    onEvent: (e: HarnessEvent) => void,
    signal: AbortSignal,
    argvLog: string[],
    denials: ToolRefusal[],
    sessionBefore: number | undefined,
    monitor?: ProgressMonitor,
    reportOnly = false,
  ) {
    let env = childEnv;
    let bin = this.opts.bin;
    let argv = this.buildArgv(req, paths, resumeSessionId, reportOnly);
    if (req.container) {
      const wrapped = containerCommand(req.container, {
        bin,
        argv,
        cwd: req.cwd,
        runDir: paths.runDir,
        env,
        mounts: this.extraMounts(paths),
        readOnlyMounts: req.memoryDir ? [req.memoryDir] : [],
      });
      bin = wrapped.bin;
      argv = wrapped.argv;
      env = wrapped.env;
    }
    // runs.argv holds every turn; a literal '&&' separates the repair turn from the first.
    if (argvLog.length > 0) argvLog.push('&&');
    const secrets = secretValues(env);
    argvLog.push(...redactArgv([bin, ...argv], secrets));
    const state: TurnState = {
      sessionId: null,
      usage: emptyUsage(this.costSource),
      sessionCost: null,
      final: null,
      usageLimit: null,
      deferred: null,
    };
    // The work turn can be ended by the progress monitor as well as by the run's signal (docs/decisions/0066).
    const local = new AbortController();
    const forward = () => local.abort();
    if (signal.aborted) local.abort();
    else signal.addEventListener('abort', forward, { once: true });
    let stalled: string | null = null;
    let firstOutputMissing = false;
    let initialRetries = 0;
    let modelOutput = false;
    let apiUnavailable = false;
    const firstOutput = monitor && !reportOnly ? req.firstOutput : undefined;
    const expectedCommands = new Set(firstOutput?.evidenceCommands);
    const pendingEvidence = new Set<string>();
    let commandObserved = false;
    const active = () => !local.signal.aborted && !state.final && !state.deferred && !state.usageLimit;
    let ended = false;
    const firstOutputTimer =
      firstOutput && firstOutput.afterMs < deadline - Date.now()
        ? setTimeout(async () => {
            if (!active() || ended || commandObserved) return;
            const hasChanged = await firstOutput.hasChanged().catch(() => {
              try {
                onEvent({
                  ts: new Date().toISOString(),
                  kind: 'error',
                  text: 'Could not verify the first output in the worktree.',
                });
              } catch {}
              return true;
            });
            if (hasChanged || commandObserved || !active() || ended) return;
            firstOutputMissing = true;
            stalled =
              'the first output checkpoint expired without a new change in the task paths or an observed step check';
            local.abort();
          }, firstOutput.afterMs)
        : undefined;
    const res = await spawnStreaming(bin, argv, {
      cwd: req.cwd,
      env,
      stdinFile: paths.promptPath,
      timeoutMs: Math.max(1, deadline - Date.now()),
      killGraceMs: this.opts.killGraceMs,
      signal: local.signal,
      onLine: (line) => {
        const safeLine = redactText(line, secrets);
        try {
          appendFileSync(paths.transcriptPath, `${safeLine}\n`);
        } catch {
          // A full disk or a removed run folder loses transcript lines, not the run.
        }
        let info: LineInfo;
        try {
          info = this.parseLine(safeLine);
        } catch {
          info = {
            events: [{ ts: new Date().toISOString(), kind: 'message', text: safeLine.slice(0, 500) }],
          };
        }
        if (info.sessionId && !state.sessionId) state.sessionId = info.sessionId;
        if (info.usage) addUsage(state.usage, info.usage);
        if (info.sessionCost) state.sessionCost = info.sessionCost;
        if (info.final) state.final = info.final;
        if (info.deferred) state.deferred = info.deferred;
        if (info.usageLimit)
          state.usageLimit = { resetsAt: info.usageLimit.resetsAt ?? state.usageLimit?.resetsAt ?? null };
        if (info.refusals) denials.push(...info.refusals);
        for (const e of info.events) {
          try {
            onEvent({ ...e, text: stripNul(e.text) });
          } catch {
            // The factory's log or database failed to take an event: the agent keeps working.
          }
        }
        modelOutput ||= info.modelOutput === true;
        if (info.apiRetry && !modelOutput && active() && ++initialRetries >= 3) {
          apiUnavailable = true;
          local.abort();
        }
        if (monitor && info.activity && !stalled && !state.final) {
          for (const a of info.activity) {
            monitor.observe(a);
            if (
              a.type === 'call' &&
              a.command &&
              expectedCommands.size &&
              expectedCommands.has(a.command.split('&&').at(-1)!.trim())
            )
              pendingEvidence.add(a.id);
            if (a.type === 'result' && pendingEvidence.delete(a.id) && !a.isError) commandObserved = true;
          }
          stalled = monitor.stalled();
          if (stalled) local.abort();
        }
      },
    }).finally(() => {
      ended = true;
      clearTimeout(firstOutputTimer);
      signal.removeEventListener('abort', forward);
    });
    if (res.leftovers > 0)
      try {
        onEvent({
          ts: new Date().toISOString(),
          kind: 'error',
          text: `Ended ${res.leftovers} process(es) the agent left running after it finished (0122).`,
        });
      } catch {}
    // Docs/decisions/0030: a resumed session that could not split its cost reported the whole session's.
    if (modelOutput && !state.final && !state.sessionCost) state.usage.incomplete = true;
    const before = resumeSessionId ? sessionBefore : 0;
    if (state.sessionCost && !state.sessionCost.known && before !== undefined)
      state.usage.costUsd = Math.max(0, state.sessionCost.usd - before);
    // Only the run's own signal cancels it; the monitor's stop is a stall, followed by the wrap-up turn.
    return {
      ...res,
      stderr: redactText(res.stderr, secrets),
      aborted: res.aborted && signal.aborted,
      stalled: stalled && !signal.aborted ? stalled : null,
      firstOutputMissing: firstOutputMissing && !signal.aborted,
      apiUnavailable: apiUnavailable && !signal.aborted,
      state,
    };
  }
}

/**
 * Agent output may hold NUL characters (a tool that printed a binary file). Postgres refuses them in text and
 * jsonb, so one would fail every write of the run; they are dropped here (docs/decisions/0034).
 */
export function stripNul<T>(v: T): T {
  if (typeof v === 'string') return (v.includes('\u0000') ? v.split('\u0000').join('') : v) as T;
  if (Array.isArray(v)) return v.map(stripNul) as T;
  if (v && typeof v === 'object')
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [stripNul(k), stripNul(x)])) as T;
  return v;
}

function addUsage(target: Usage, add: Partial<Usage>): void {
  if (add.incomplete) target.incomplete = true;
  if (add.costKnown !== undefined) target.costKnown = (target.costKnown ?? true) && add.costKnown;
  target.inputTokens += add.inputTokens ?? 0;
  target.outputTokens += add.outputTokens ?? 0;
  target.costUsd += add.costUsd ?? 0;
}

export function parseVersion(out: string): string {
  const m = out.match(/\d+\.\d+\.\d+(?:[-+.][\w.]+)?/);
  return m ? m[0] : out.trim();
}

/** Last resort when no structured output field exists: parse JSON from the final text (section 8.1). */
export function jsonFromText(text: string | null | undefined): unknown | null {
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = (fenced?.[1] ?? text).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

export function readJsonFile(path: string): unknown | null {
  try {
    return jsonFromText(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}
