import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Directory holding the fake `claude` and `codex` executables (FACTORY_FAKE_HARNESS). */
export const FAKE_HARNESS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
export const fakeBin = (name: 'claude' | 'codex'): string =>
  join(FAKE_HARNESS_DIR, process.platform === 'win32' ? `${name}.mjs` : name);

export type FakeTurn = {
  when?: { prompt_includes?: string; resume?: boolean; role_includes?: string };
  times?: number;
  events?: Array<
    | { type: 'text'; text: string }
    | { type: 'api_retry'; attempt: number; status_code?: number; retry_delay_ms?: number }
    | { type: 'tool'; name: string; input?: Record<string, unknown> }
    /** A tool call that fails; the agent is told and carries on (docs/decisions/0034). */
    | { type: 'tool_error'; name: string; input?: Record<string, unknown>; error?: string }
  >;
  files?: Record<string, string>;
  report?: unknown;
  /** Docs/decisions/0080: the report instead when a PreToolUse hook denied one of the turn's calls. */
  deny_report?: unknown;
  report_raw?: string;
  exit_code?: number;
  sleep_ms?: number;
  is_error?: boolean;
  cost_usd?: number;
  /** End like `--max-budget-usd` (error_max_budget_usd, empty usage); Claude only. */
  max_budget_stop?: boolean;
  input_tokens?: number;
  output_tokens?: number;
  /** Print what Claude Code does when the account's usage limit is reached, then exit 1. */
  usage_limit?: { resets_at?: number };
};
export type FakeScenario = { turns: FakeTurn[] };
