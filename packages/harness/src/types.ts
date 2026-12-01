import type { SchemaName } from '@factory/contracts';
import type { DeferredCall, ToolApproval } from './approvals';
import type { ContainerOptions } from './container';
import type { WrapUpPolicy } from './progress';
import type { ToolRefusal } from './tool-rules';

export type HarnessKind = 'claude_code' | 'codex';

export type SkillBundle = {
  name: string;
  sha256: string;
  files: Array<{ path: string; content: string; encoding?: 'base64' }>;
};
export type McpServerSpec = { name: string; command: string; args: string[]; env: Record<string, string> };

/** A role version with its prompt, skills and MCP servers loaded, ready to materialize for one run. */
export type ResolvedRole = {
  id: string;
  version: number;
  name: string;
  group: 'control' | 'worker';
  harness: HarnessKind;
  model: string | null;
  /** Docs/decisions/0071: the reasoning effort the run asks for; null leaves the CLI's default. */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null;
  prompt: string;
  workspace: 'worktree' | 'readonly_checkout' | 'container';
  permissions: {
    claude: { permission_mode: 'acceptEdits' | 'plan' | 'default' | 'bypassPermissions' };
    codex: { sandbox: 'read-only' | 'workspace-write' | 'danger-full-access' };
  };
  /** ask: calls a person approves first (docs/decisions/0080); Claude Code only. */
  tools: { allow: string[]; deny: string[]; ask?: string[] };
  skills: SkillBundle[];
  mcpServers: McpServerSpec[];
  /** Legacy cost reference only; max_minutes bounds one recoverable invocation (0108). */
  budget: { max_minutes: number; max_cost_usd: number | null };
  outputSchema: SchemaName;
};

export type RunRequest = {
  runId: string;
  /**
   * Docs/decisions/0057: the project the run belongs to; its files go to <home>/projects/<slug>/runs/<runId>/.
   * Absent (role test runs) they go to <home>/runs and <home>/artifacts.
   */
  projectSlug?: string;
  cwd: string;
  role: ResolvedRole;
  prompt: string;
  outputSchema: object;
  /** The current assignment's reporting boundary, repeated in tool-free follow-up turns. */
  reportScope?: string;
  /** Additional role-specific exit rules, evaluated after the structured output matches its schema. */
  validateOutput?: (output: unknown) => string[];
  /** A control task whose briefing contains all the evidence it may use. */
  briefingOnly?: boolean;
  /** Native plan files, or a detached checkout for explicitly configured file editing. */
  supervisorWorkspace?: 'native-plan' | 'isolated-write';
  resumeSessionId?: string;
  /** What the resumed session had cost before this run (its last run's usage.sessionCostUsd), docs/decisions/0030. */
  resumeSessionCostUsd?: number;
  timeoutMs: number;
  env: Record<string, string>;
  /** The project's check commands, which a worker may run as they are (docs/decisions/0014). */
  checkCommands?: string[];
  /** The configured full suite; repeated unchanged runs end work and hand the candidate to Factory. */
  fullTestCommand?: string;
  /** Run inside this container (the project's Docker sandbox); absent means the local worktree. */
  container?: ContainerOptions;
  /** Factory-owned shared and per-task JSON memory, mounted read-only in a container. */
  memoryDir?: string;
  /** When the work turn ends and a wrap-up turn asks for the report; absent: defaultWrapUp (docs/decisions/0066). */
  wrapUp?: WrapUpPolicy;
  /** Writing tasks supply a worktree check for the first observable output of this attempt. */
  firstOutput?: { afterMs: number; hasChanged: () => Promise<boolean>; evidenceCommands?: string[] };
  /**
   * Docs/decisions/0080: people's decisions on calls this session deferred. With them the run resumes the session
   * with no prompt, and the approval hook answers the pending call from them.
   */
  approvals?: ToolApproval[];
  /**
   * Docs/decisions/0080: the caller can hold the work while a person decides on a call the role's ask rules match,
   * so such a call ends the run `deferred`. Otherwise the call is denied.
   */
  canDefer?: boolean;
};

export type Usage = {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  costSource: 'reported' | 'estimated';
  /** False when cost or pricing is unavailable; never an execution gate. */
  costKnown?: boolean;
  /** Productive CLI turns ended without final accounting. The cost is a known subtotal. */
  incomplete?: boolean;
  /** Claude: the session's cost at the end of the run, earlier runs included (docs/decisions/0030). */
  sessionCostUsd?: number;
};

export type RunResult = {
  /** deferred: a call waits for a person (docs/decisions/0080); `deferred` says which. */
  status: 'succeeded' | 'failed' | 'timeout' | 'invalid_output' | 'deferred';
  exitCode: number | null;
  sessionId: string | null;
  output: unknown | null;
  validationErrors: string[];
  usage: Usage;
  transcriptPath: string;
  /** argv of every process the run started, with secrets redacted, for runs.argv. */
  argv: string[];
  error: string | null;
  /** The agent's account hit its usage limit (decision 0019): when it resets (ISO), or null if not reported. */
  usageLimit?: { resetsAt: string | null };
  /** Tool calls the CLI refused during the run (docs/decisions/0023), as `Tool: input`. */
  permissionDenials?: string[];
  /** The same calls with the rule that would allow each (docs/decisions/0037). */
  toolRefusals?: ToolRefusal[];
  /** Docs/decisions/0066: why the work turn was ended and a wrap-up turn asked for the report; null when it was not. */
  wrapUp?: string | null;
  firstOutputMissing?: boolean;
  /** Docs/decisions/0080: the call that waits for a person, when the status is `deferred`. */
  deferred?: DeferredCall;
};

export type HarnessEvent = {
  ts: string;
  kind: 'tool' | 'message' | 'error' | 'usage' | 'result';
  text: string;
};

export interface HarnessAdapter {
  kind: HarnessKind;
  version(): Promise<string>;
  run(req: RunRequest, onEvent: (e: HarnessEvent) => void, signal: AbortSignal): Promise<RunResult>;
}

export const emptyUsage = (costSource: Usage['costSource']): Usage => ({
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costSource,
});
