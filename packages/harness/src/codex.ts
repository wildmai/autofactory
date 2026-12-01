import { round4 } from './claude';
import {
  CliAdapter,
  type CliAdapterOptions,
  type LineInfo,
  type TurnState,
  readJsonFile,
} from './cli-adapter';
import { codexEnvKeys, operatorCodexHome, readCodexConfig } from './local-config';
import { type RunPaths, type SecretResolver, materializeCodex } from './materialize';
import type { RunRequest, Usage } from './types';

/** USD per million tokens, from factory.yaml `pricing.codex`. */
export type TokenPricing = { input: number | null; output: number | null };

export function buildCodexArgv(
  req: RunRequest,
  paths: RunPaths,
  resumeSessionId: string | null,
  reportOnly = false,
): string[] {
  const common = ['--json', '--output-schema', paths.schemaPath, '-o', paths.lastMessagePath];
  if (reportOnly) common.push('--disable', 'shell_tool', '--disable', 'unified_exec', '-c', 'mcp_servers={}');
  if (resumeSessionId)
    return [
      'exec',
      ...common,
      ...(reportOnly ? ['--sandbox', 'read-only'] : []),
      'resume',
      resumeSessionId,
      '-',
    ];
  const sandbox =
    reportOnly || req.role.group === 'control' || req.role.outputSchema === 'review'
      ? 'read-only'
      : req.role.permissions.codex.sandbox;
  const argv = ['exec', ...common, '--sandbox', sandbox, '-C', req.cwd];
  if (req.role.model) argv.push('--model', req.role.model);
  argv.push('-');
  return argv;
}

type CodexItem = {
  id?: string;
  type?: string;
  text?: string;
  command?: string;
  exit_code?: number | null;
  changes?: Array<{ path: string; kind: string }>;
  server?: string;
  tool?: string;
  message?: string;
};

/** Maps one `codex exec --json` line. Event names follow the Codex docs; verify in M0 when installed. */
export function parseCodexLine(line: string): LineInfo {
  const e = JSON.parse(line) as Record<string, unknown>;
  const ts = new Date().toISOString();
  const info: LineInfo = { events: [] };
  switch (e.type) {
    case 'item.started': {
      const item = (e.item ?? {}) as CodexItem;
      if (item.type === 'command_execution')
        info.activity = [
          {
            type: 'call',
            id: String(item.id ?? ts),
            tool: 'Bash',
            command: item.command ?? null,
            writes: false,
          },
        ];
      break;
    }
    case 'thread.started':
      if (typeof e.thread_id === 'string') info.sessionId = e.thread_id;
      info.events.push({ ts, kind: 'message', text: 'session started' });
      break;
    case 'item.completed': {
      const item = (e.item ?? {}) as CodexItem;
      if (item.type === 'agent_message' && item.text)
        info.events.push({ ts, kind: 'message', text: item.text.slice(0, 2000) });
      else if (item.type === 'command_execution') {
        info.events.push({
          ts,
          kind: 'tool',
          text: `Bash: ${item.command ?? ''} (exit ${item.exit_code ?? '?'})`,
        });
        // Docs/decisions/0066: a completed command is its call and its result at once.
        const id = String(item.id ?? `cmd-${ts}-${item.command ?? ''}`);
        info.activity = [
          { type: 'call', id, tool: 'Bash', command: item.command ?? null, writes: false },
          { type: 'result', id, isError: item.exit_code !== 0 },
        ];
      } else if (item.type === 'file_change') {
        info.events.push({
          ts,
          kind: 'tool',
          text: `Edit: ${(item.changes ?? []).map((c) => c.path).join(', ')}`,
        });
        info.activity = [
          { type: 'call', id: String(item.id ?? ts), tool: 'Edit', command: null, writes: true },
        ];
      } else if (item.type === 'mcp_tool_call')
        info.events.push({ ts, kind: 'tool', text: `MCP ${item.server}.${item.tool}` });
      else if (item.type === 'error') info.events.push({ ts, kind: 'error', text: item.message ?? 'error' });
      break;
    }
    case 'turn.completed': {
      const u = (e.usage ?? {}) as Record<string, number | undefined>;
      info.usage = {
        inputTokens: (u.input_tokens ?? 0) + (u.cached_input_tokens ?? 0),
        outputTokens: u.output_tokens ?? 0,
        costKnown: typeof u.input_tokens === 'number' && typeof u.output_tokens === 'number',
      };
      info.final = { isError: false, output: null, text: null };
      info.events.push({
        ts,
        kind: 'usage',
        text: `${info.usage.inputTokens} in / ${info.usage.outputTokens} out`,
      });
      info.events.push({ ts, kind: 'result', text: 'finished' });
      break;
    }
    case 'turn.failed': {
      const message = (e.error as { message?: string } | undefined)?.message ?? 'turn failed';
      info.final = { isError: true, output: null, text: null, reason: message };
      info.events.push({ ts, kind: 'error', text: message });
      break;
    }
    case 'error':
      info.events.push({ ts, kind: 'error', text: String(e.message ?? 'error') });
      break;
    default:
      break;
  }
  return info;
}

export type CodexAdapterOptions = CliAdapterOptions & { pricing?: TokenPricing; operatorAuthPath?: string };

export class CodexAdapter extends CliAdapter {
  readonly kind = 'codex' as const;
  protected readonly costSource = 'estimated' as const;

  constructor(protected override readonly opts: CodexAdapterOptions) {
    super(opts);
  }

  protected materialize(req: RunRequest, paths: RunPaths, resolve: SecretResolver): Promise<void> {
    return materializeCodex(req, paths, resolve, {
      operatorAuthPath: this.opts.operatorAuthPath,
      operator: this.opts.operator,
    });
  }

  protected buildArgv(
    req: RunRequest,
    paths: RunPaths,
    resumeSessionId: string | null,
    reportOnly?: boolean,
  ): string[] {
    return buildCodexArgv(req, paths, resumeSessionId, reportOnly);
  }

  /** Provider keys the operator's config.toml names by `env_key` pass through to codex. */
  protected override extraEnvNames(): string[] {
    try {
      return codexEnvKeys(readCodexConfig(this.opts.operator?.codexHome ?? operatorCodexHome()));
    } catch {
      return [];
    }
  }

  protected override extraMounts(paths: RunPaths): string[] {
    return [paths.codexSessions];
  }

  protected childEnv(req: RunRequest, paths: RunPaths): Record<string, string> {
    return { ...this.baseEnv(), ...req.env, CODEX_HOME: paths.codexHome };
  }

  protected parseLine(line: string): LineInfo {
    return parseCodexLine(line);
  }

  protected override readOutput(paths: RunPaths, turn: TurnState): unknown | null {
    if (turn.final?.isError) return null;
    return readJsonFile(paths.lastMessagePath);
  }

  protected finishUsage(u: Usage): Usage {
    return {
      ...u,
      costUsd: estimateCost(u, this.opts.pricing),
      costSource: 'estimated',
      costKnown:
        u.costKnown === true &&
        !u.incomplete &&
        this.opts.pricing?.input != null &&
        this.opts.pricing?.output != null,
    };
  }
}

export function estimateCost(u: Pick<Usage, 'inputTokens' | 'outputTokens'>, pricing?: TokenPricing): number {
  const input = pricing?.input ?? 0;
  const output = pricing?.output ?? 0;
  return round4((u.inputTokens * input + u.outputTokens * output) / 1_000_000);
}
