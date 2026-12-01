import {
  AGENTS_FILE_SINCE,
  agentName,
  agentPrompt,
  agentTools,
  mcpToolRules,
  runAgentDefinition,
  versionAtLeast,
} from './agents';
import { CliAdapter, type LineInfo, type TurnState, jsonFromText } from './cli-adapter';
import { type RunPaths, type SecretResolver, claudeSchema, materializeClaude } from './materialize';
import { WRITE_TOOLS, isUnrestricted, ruleTool, suggestRule } from './tool-rules';
import type { HarnessEvent, RunRequest, Usage } from './types';

/** Supervisor and other control roles are always read-only (section 8.1). */
export const CONTROL_TOOLS = ['Read', 'Grep', 'Glob'];

/**
 * A control run's tool rules (docs/decisions/0035): the read tools plus whatever else the role allows (`gh` reads,
 * WebSearch, an MCP tool), but never a write tool, which is denied outright on top of plan mode.
 */
export function controlRules(
  tools: { allow: string[]; deny: string[] },
  nativePlan = false,
): {
  allow: string[];
  deny: string[];
} {
  return {
    allow: [...new Set([...CONTROL_TOOLS, ...tools.allow.filter((r) => !WRITE_TOOLS.has(ruleTool(r)))])],
    deny: [
      ...new Set([
        ...tools.deny,
        ...[...WRITE_TOOLS].filter((t) => !nativePlan || (t !== 'Write' && t !== 'Edit')),
      ]),
    ],
  };
}

/**
 * Exact Bash rules for the project's check commands and each part of a compound one (Claude Code asks for
 * every part of `a || b`). A command with a comma or a newline is left out: it cannot sit in --allowedTools.
 */
export function checkCommandRules(commands: string[]): string[] {
  const rules = new Set<string>();
  for (const cmd of commands) {
    const parts = [cmd, ...cmd.split(/&&|\|\||;/)].map((p) => p.trim()).filter(Boolean);
    for (const p of parts) if (!/[,\n]/.test(p)) rules.add(`Bash(${p})`);
  }
  return [...rules];
}

/**
 * Everyday file and read-only git commands a writing agent may run (docs/decisions/0023). Past runs were denied
 * exactly these while checking their own work; the role's deny list still applies on top.
 */
export const WORKER_UTILITIES = [
  'ls',
  'cat',
  'head',
  'tail',
  'wc',
  'sort',
  'uniq',
  'diff',
  'grep',
  'find',
  'sed',
  'awk',
  'tr',
  'cut',
  'mkdir',
  'cp',
  'mv',
  'touch',
  'echo',
  'printf',
  'test',
  'true',
  'sha256sum',
  'git status',
  'git diff',
  'git log',
  'git show',
  'git restore',
  'git checkout --',
].map((c) => `Bash(${c}:*)`);

/**
 * The programs the project's check commands run (`node` for `node --test tests/*.test.mjs`), with any arguments
 * (docs/decisions/0023). A writing agent can already run any code through those checks; refusing `node -e` only
 * stopped agents from checking their work. Paths and shell syntax are left out.
 */
export function runtimeRules(commands: string[]): string[] {
  const rules = new Set<string>();
  for (const cmd of commands)
    for (const part of cmd.split(/&&|\|\||;|\|/)) {
      const prog = part
        .trim()
        .split(/\s+/)
        .find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
      if (prog && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(prog)) rules.add(`Bash(${prog}:*)`);
    }
  return [...rules];
}

/** A writing worker: it changes the worktree, so it may run the project's runtime and everyday tools. */
const writes = (req: RunRequest) =>
  req.role.group !== 'control' && req.role.permissions.claude.permission_mode !== 'plan';

/**
 * What the CLI on this host supports (0071, 0072, 0111): an empty main agent preserves the native prompt while
 * --append-system-prompt-file adds Factory context. Older CLIs get the same context through the append text flag.
 */
export type ClaudeFeatures = { agents: boolean; effort?: boolean };

/** The note a writing run gets about its scratch folder. */
export const scratchNote = (req: RunRequest, paths: RunPaths): string =>
  writes(req)
    ? [
        `\n\nFor scratch files outside the repository use ${paths.scratchDir} (also $TMPDIR), not /tmp.`,
        ...(process.platform === 'win32'
          ? [
              `On Windows, use this exact native path for Write/Edit and Node: ${paths.scratchDir.replaceAll('\\', '/')}. In Bash, use "$TMPDIR" or convert it with cygpath -m for a native runtime. Native file tools do not interpret /c/ or /e/ as drive letters. Use the supplied directory literally. A script in scratch resolves dependencies from its own location; resolve project dependencies from the candidate working directory.`,
            ]
          : []),
      ].join('\n')
    : '';

export function buildClaudeArgv(
  req: RunRequest,
  paths: RunPaths,
  resumeSessionId: string | null,
  features: ClaudeFeatures = { agents: false, effort: false },
  reportOnly = false,
): string[] {
  const control = req.role.group === 'control' && req.supervisorWorkspace !== 'isolated-write';
  const nativePlan = req.supervisorWorkspace === 'native-plan';
  const mode = reportOnly ? 'default' : control ? 'plan' : req.role.permissions.claude.permission_mode;
  const checks = req.checkCommands ?? [];
  // Docs/decisions/0062: no rules at all; the CLI allows every tool and asks for nothing.
  const open = isUnrestricted(req.role, 'claude_code');
  const deny = open ? [] : control ? controlRules(req.role.tools, nativePlan).deny : req.role.tools.deny;
  const allow = open
    ? []
    : control
      ? controlRules({ ...req.role.tools, allow: [...req.role.tools.allow, ...mcpToolRules(req.role)] }).allow
      : [
          ...new Set([
            ...req.role.tools.allow,
            ...mcpToolRules(req.role),
            ...checkCommandRules(checks),
            ...(writes(req) ? [...runtimeRules(checks), ...WORKER_UTILITIES] : []),
          ]),
        ];
  const argv = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--json-schema',
    JSON.stringify(claudeSchema(req.outputSchema as Record<string, unknown>)),
    // ADR 0111: never replace the native coding instructions with Factory's shorter role context.
    ...(features.agents
      ? [
          '--agents',
          paths.agentsPath,
          '--agent',
          agentName(req.role.id),
          '--append-system-prompt-file',
          paths.rolePromptPath,
        ]
      : ['--append-system-prompt', agentPrompt(req.role, scratchNote(req, paths))]),
    '--permission-mode',
    mode,
  ];
  if (reportOnly) {
    argv.push('--tools', '', '--mcp-config', '{"mcpServers":{}}');
  } else {
    if (allow.length > 0) argv.push('--allowedTools', allow.join(','));
    if (deny.length > 0) argv.push('--disallowedTools', deny.join(','));
    argv.push('--mcp-config', paths.mcpPath);
    if (writes(req)) argv.push('--add-dir', paths.scratchDir);
  }
  argv.push('--strict-mcp-config', '--settings', paths.settingsPath);
  if (req.role.model) argv.push('--model', req.role.model);
  if (req.role.effort && features.effort) argv.push('--effort', req.role.effort);
  if (resumeSessionId) {
    argv.push('--resume', resumeSessionId);
    // Existing sessions may have recorded the old replacement prompt. Rebuild before continuing their work.
    if (features.agents) argv.push('--system-prompt-snapshot', 'off');
  }
  return argv;
}

type ContentBlock = {
  type: string;
  id?: string;
  tool_use_id?: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
};

function toolSummary(block: ContentBlock): string {
  const input = block.input ?? {};
  const detail = input.command ?? input.file_path ?? input.pattern ?? input.path ?? '';
  return `${block.name ?? 'tool'}${detail ? `: ${String(detail).slice(0, 200)}` : ''}`;
}

type TokenCounts = { input: number; cache5m: number; cache1h: number; cacheRead: number; output: number };

/** Relative token prices, the same for every Claude model: input 1, 5-minute cache write 1.25, 1-hour 2, read 0.1, output 5. */
const priceWeight = (t: TokenCounts): number =>
  t.input + 1.25 * t.cache5m + 2 * t.cache1h + 0.1 * t.cacheRead + 5 * t.output;
const tokenSum = (t: TokenCounts): number => t.input + t.cache5m + t.cache1h + t.cacheRead + t.output;

/**
 * This invocation's cost (docs/decisions/0030). A resumed session reports `total_cost_usd` and `modelUsage` for the
 * whole session, earlier invocations included, while `usage` covers this invocation only. When the two differ, the
 * invocation's share of the session cost is its price-weighted tokens over the session's. A run stopped by
 * `--max-budget-usd` reports an empty `usage`: then `known` is false and the cost is the session's, which the adapter
 * corrects when it knows what the session had cost before.
 */
export function invocationCost(e: Record<string, unknown>): {
  costUsd: number;
  sessionUsd: number;
  known: boolean;
} {
  const total = typeof e.total_cost_usd === 'number' ? e.total_cost_usd : 0;
  const u = (e.usage ?? {}) as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' ? v : 0);
  const created = n(u.cache_creation_input_tokens);
  const split = (u.cache_creation ?? {}) as Record<string, unknown>;
  const cache1h = Math.min(created, n(split.ephemeral_1h_input_tokens));
  const run: TokenCounts = {
    input: n(u.input_tokens),
    cache5m: created - cache1h,
    cache1h,
    cacheRead: n(u.cache_read_input_tokens),
    output: n(u.output_tokens),
  };
  const models = Object.values((e.modelUsage ?? {}) as Record<string, Record<string, unknown>>);
  const whole = { costUsd: total, sessionUsd: total, known: true };
  if (!models.length) return whole;
  const session: TokenCounts = { input: 0, cache5m: 0, cache1h: 0, cacheRead: 0, output: 0 };
  for (const m of models) {
    const made = n(m.cacheCreationInputTokens);
    const oneHour = Math.min(made, n(m.cacheCreationEphemeral1hInputTokens));
    session.input += n(m.inputTokens);
    session.cache5m += made - oneHour;
    session.cache1h += oneHour;
    session.cacheRead += n(m.cacheReadInputTokens);
    session.output += n(m.outputTokens);
  }
  if (tokenSum(session) <= tokenSum(run)) return whole;
  if (tokenSum(run) === 0) return { ...whole, known: false };
  return { ...whole, costUsd: total * Math.min(1, priceWeight(run) / priceWeight(session)) };
}

function toolResultText(b: ContentBlock): string {
  const c = (b as { content?: unknown }).content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c))
    return c
      .map((x) => (x && typeof x === 'object' && typeof x.text === 'string' ? x.text : ''))
      .join(' ')
      .trim();
  return '';
}

/** Maps one Claude Code stream-json line (verified against 2.1.x in M0, see docs/decisions/0001). */
export function parseClaudeLine(line: string): LineInfo {
  const e = JSON.parse(line) as Record<string, unknown>;
  const ts = new Date().toISOString();
  const info: LineInfo = { events: [] };
  const activity: NonNullable<LineInfo['activity']> = [];
  if (typeof e.session_id === 'string') info.sessionId = e.session_id;
  // A usage limit (seen with 2.1.310): a rejected rate_limit_event, then a synthetic 429 assistant message and
  // an error result. Accepted calls also send rate_limit_event, with status "allowed".
  const limitInfo = (
    e.type === 'rate_limit_event'
      ? e.rate_limit_info
      : (e.api_error_params as { rate_limit_info?: unknown } | undefined)?.rate_limit_info
  ) as { status?: unknown; resetsAt?: unknown } | undefined;
  if (
    (e.type === 'rate_limit_event' && limitInfo?.status === 'rejected') ||
    e.api_error_status === 429 ||
    e.api_error === 'usage_limit_reached'
  ) {
    const reset = limitInfo?.resetsAt;
    info.usageLimit = { resetsAt: typeof reset === 'number' ? new Date(reset * 1000).toISOString() : null };
  }
  switch (e.type) {
    case 'system':
      if (e.subtype === 'init')
        info.events.push({ ts, kind: 'message', text: `session started (${String(e.model)})` });
      if (e.subtype === 'api_retry') {
        const numeric = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
        info.apiRetry = {
          attempt: numeric(e.attempt),
          status: typeof e.status_code === 'number' ? e.status_code : null,
          delayMs: numeric(e.retry_delay_ms),
        };
        info.events.push({
          ts,
          kind: 'error',
          text: `API retry ${info.apiRetry.attempt}: status ${info.apiRetry.status ?? 'unknown'}, next attempt in ${Math.round(info.apiRetry.delayMs)} ms`,
        });
      }
      break;
    case 'assistant': {
      const content = ((e.message as { content?: ContentBlock[] })?.content ?? []) as ContentBlock[];
      info.modelOutput = content.length > 0 && !e.error && !e.api_error;
      for (const b of content) {
        if (b.type === 'text' && b.text)
          info.events.push({ ts, kind: 'message', text: b.text.slice(0, 2000) });
        else if (b.type === 'tool_use') {
          info.events.push({ ts, kind: 'tool', text: toolSummary(b) });
          const command = b.input?.command;
          activity.push({
            type: 'call',
            id: b.id ?? '',
            tool: b.name ?? 'tool',
            command: typeof command === 'string' ? command : null,
            writes: WRITE_TOOLS.has(b.name ?? ''),
          });
        }
      }
      break;
    }
    case 'user': {
      // A tool that failed (a command's non-zero exit, a refused edit) is the agent's to handle; it is only logged.
      const content = (e.message as { content?: unknown })?.content;
      for (const b of Array.isArray(content) ? (content as ContentBlock[]) : []) {
        if (b.type !== 'tool_result') continue;
        const isError = (b as { is_error?: boolean }).is_error === true;
        if (isError)
          info.events.push({ ts, kind: 'tool', text: `tool failed: ${toolResultText(b).slice(0, 500)}` });
        activity.push({ type: 'result', id: b.tool_use_id ?? '', isError });
      }
      break;
    }
    case 'result': {
      const u = (e.usage ?? {}) as Record<string, number | undefined>;
      const cost = invocationCost(e);
      info.sessionCost = { usd: cost.sessionUsd, known: cost.known };
      const usage: Partial<Usage> = {
        inputTokens:
          (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
        outputTokens: u.output_tokens ?? 0,
        costUsd: cost.costUsd,
        costKnown: typeof e.total_cost_usd === 'number',
      };
      info.usage = usage;
      const denied = Array.isArray(e.permission_denials)
        ? (e.permission_denials as Array<{ tool_name?: string; tool_input?: Record<string, unknown> }>)
        : [];
      if (denied.length)
        info.refusals = denied.map((d) => {
          const input = d.tool_input ?? {};
          const what = input.command ?? input.file_path ?? input.path ?? input.url ?? '';
          const tool = d.tool_name ?? 'tool';
          return {
            tool,
            detail: String(what).replace(/\s+/g, ' ').slice(0, 160),
            rule: suggestRule(tool, input),
          };
        });
      // Docs/decisions/0080: an approval hook deferred a call; the turn ended to wait for a person.
      const pending = e.deferred_tool_use as
        | { id?: string; name?: string; input?: Record<string, unknown> }
        | undefined;
      if (e.stop_reason === 'tool_deferred' && pending?.id)
        info.deferred = { id: pending.id, tool: pending.name ?? 'tool', input: pending.input ?? {} };
      const isError =
        e.is_error === true ||
        (typeof e.subtype === 'string' && e.subtype !== 'success') ||
        // The deferred call's tool is gone in the resumed session (an MCP server that did not connect).
        e.stop_reason === 'tool_deferred_unavailable';
      const text = typeof e.result === 'string' ? e.result : null;
      const output = e.structured_output !== undefined ? e.structured_output : jsonFromText(text);
      info.final = {
        isError,
        output: output ?? null,
        text,
        reason: isError
          ? e.stop_reason === 'tool_deferred_unavailable'
            ? `the deferred call's tool is not available: ${text ?? ''}`.trim()
            : String(e.subtype)
          : undefined,
      };
      const events: HarnessEvent[] = [
        {
          ts,
          kind: 'usage',
          text: `cost $${usage.costUsd?.toFixed(4)} · ${usage.inputTokens} in / ${usage.outputTokens} out`,
        },
        { ts, kind: 'result', text: isError ? `error: ${String(e.subtype)}` : 'finished' },
      ];
      info.events.push(...events);
      break;
    }
    default:
      break;
  }
  if (activity.length) info.activity = activity;
  return info;
}

export class ClaudeCodeAdapter extends CliAdapter {
  readonly kind = 'claude_code' as const;
  protected readonly costSource = 'reported' as const;

  private features(): ClaudeFeatures {
    const recent = versionAtLeast(this.detectedVersion, AGENTS_FILE_SINCE);
    return { agents: recent && this.opts.agentDefinitions !== false, effort: recent };
  }

  /** Docs/decisions/0080: a container run's sessions folder is shared, so a later run can resume them. */
  protected override extraMounts(paths: RunPaths): string[] {
    return [paths.claudeSessions];
  }

  protected materialize(req: RunRequest, paths: RunPaths, resolve: SecretResolver): Promise<void> {
    const agents = this.features().agents;
    const allowed = agentTools(req.role).tools;
    const readers = ['Read', 'Grep', 'Glob'];
    const explore =
      agents &&
      !req.container &&
      req.role.group === 'worker' &&
      req.role.workspace === 'worktree' &&
      req.role.outputSchema === 'work_report' &&
      (req.outputSchema as { title?: string }).title === 'TaskExecution' &&
      !!req.firstOutput &&
      (!allowed ||
        (readers.every((tool) => allowed.includes(tool)) &&
          ['Task', 'Agent'].some((tool) => allowed.includes(tool)))) &&
      ![...req.role.tools.deny, ...(req.role.tools.ask ?? [])].some((rule) =>
        [...readers, 'Task', 'Agent'].includes(ruleTool(rule)),
      );
    const extra =
      scratchNote(req, paths) +
      (explore
        ? '\n\nYou may delegate one bounded, read-only lookup to readonly-evidence-lookup if it can run while you make progress on the task. Give it a specific question and ask for file locations and evidence. Keep implementation and required verification in this session.'
        : '');
    return materializeClaude(
      req,
      paths,
      resolve,
      agentPrompt(req.role, extra),
      this.opts.operator,
      agents ? runAgentDefinition(req.role, explore) : null,
    );
  }

  protected buildArgv(
    req: RunRequest,
    paths: RunPaths,
    resumeSessionId: string | null,
    reportOnly?: boolean,
  ): string[] {
    return buildClaudeArgv(req, paths, resumeSessionId, this.features(), reportOnly);
  }

  protected childEnv(req: RunRequest, paths: RunPaths): Record<string, string> {
    // In a container the operator's ~/.claude is not there; the run's copy is (materializeClaude).
    return withTempDir(
      {
        ...this.baseEnv(),
        ...req.env,
        ...(req.container ? { CLAUDE_CONFIG_DIR: paths.claudeConfigDir } : {}),
      },
      paths.scratchDir,
    );
  }

  protected parseLine(line: string): LineInfo {
    return parseClaudeLine(line);
  }

  protected override readOutput(paths: RunPaths, turn: TurnState, req: RunRequest): unknown {
    const output = super.readOutput(paths, turn, req);
    if (
      (req.outputSchema as { title?: string }).title === 'TaskExecution' &&
      output &&
      typeof output === 'object' &&
      'result' in output
    ) {
      const report = output.result;
      if (
        report &&
        typeof report === 'object' &&
        'wait' in report &&
        report.wait &&
        typeof report.wait === 'object' &&
        !Array.isArray(report.wait) &&
        !Object.keys(report.wait).length
      )
        return { ...output, result: { ...report, wait: null } };
    }
    if (
      (req.outputSchema as { title?: string }).title !== 'WorkReport' ||
      !output ||
      typeof output !== 'object' ||
      !('wait' in output)
    )
      return output;
    const wait = output.wait;
    return wait && typeof wait === 'object' && !Array.isArray(wait) && !Object.keys(wait).length
      ? { ...output, wait: null }
      : output;
  }

  protected finishUsage(u: Usage): Usage {
    return {
      ...u,
      costUsd: round4(u.costUsd),
      costSource: 'reported',
      costKnown: u.costKnown === true && !u.incomplete,
    };
  }
}

export const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

/**
 * Docs/decisions/0069: every temporary file of the run lands in its scratch folder, which goes when the run ends.
 * Unix tools read TMPDIR, Windows tools TEMP and TMP; Windows names are case-insensitive, so a `Temp` from the
 * operator's environment is replaced, not kept beside it.
 */
export function withTempDir(env: Record<string, string>, dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env))
    if (!['TMPDIR', 'TEMP', 'TMP'].includes(k.toUpperCase())) out[k] = v;
  return { ...out, TMPDIR: dir, TEMP: dir, TMP: dir };
}
