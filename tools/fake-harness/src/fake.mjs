// Scripted stand-in for the `claude` and `codex` CLIs (spec section 18).
// FAKE_SCENARIO names a JSON file: { "turns": [Turn, ...] }. Each invocation consumes the first turn whose
// `when` matches and that has uses left (`times`, default 1); when none is left, the last matching turn repeats.
// Turn: { when?: { prompt_includes?, resume?, role_includes? }, times?, events?: [{type:'text'|'tool'|'tool_error', ...}],
//         files?: {path: content}, report?: object, report_raw?: string, exit_code?, sleep_ms?, is_error?,
//         cost_usd?, input_tokens?, output_tokens?, usage_limit?: { resets_at?: epoch seconds },
//         permission_denials?: [{ tool_name, tool_input }] (claude only; tool calls the CLI refused),
//         max_budget_stop? (claude only: ends like --max-budget-usd, error_max_budget_usd with an empty usage) }
// usage_limit replays what Claude Code 2.1.310 prints when the account's usage limit is reached.
// Claude runs the PreToolUse hooks of --settings for each tool event (matcher and `if`, docs/decisions/0080): `deny`
// fails the call, `defer` ends the run with stop_reason tool_deferred, and a later --resume of that session runs the
// hook again for the held call and goes on with the same turn (its `deny_report`, when set, if the call was denied).
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const [, , flavor, ...args] = process.argv;

function flag(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

if (args.includes('--version')) {
  const v =
    flavor === 'claude'
      ? (process.env.FAKE_CLAUDE_VERSION ?? '2.1.326')
      : (process.env.FAKE_CODEX_VERSION ?? '0.50.0');
  process.stdout.write(flavor === 'claude' ? `${v} (Claude Code)\n` : `codex-cli ${v}\n`);
  process.exit(0);
}

function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function loadScenario() {
  const path = process.env.FAKE_SCENARIO;
  if (!path || !existsSync(path)) {
    process.stderr.write(`fake-harness: FAKE_SCENARIO not set or missing (${path})\n`);
    process.exit(2);
  }
  return { path, scenario: JSON.parse(readFileSync(path, 'utf8')) };
}

function pickTurn(path, scenario, ctx) {
  const statePath = `${path}.state.json`;
  const used = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
  const turns = scenario.turns ?? [];
  const matches = (t) => {
    const w = t.when ?? {};
    if (w.prompt_includes && !ctx.prompt.includes(w.prompt_includes)) return false;
    if (w.role_includes && !ctx.role.includes(w.role_includes)) return false;
    if (w.resume !== undefined && w.resume !== Boolean(ctx.resume)) return false;
    return true;
  };
  let index = turns.findIndex((t, i) => matches(t) && (used[i] ?? 0) < (t.times ?? 1));
  if (index < 0) {
    for (let i = turns.length - 1; i >= 0; i--)
      if (matches(turns[i])) {
        index = i;
        break;
      }
  }
  if (index < 0) {
    process.stderr.write('fake-harness: no turn matches\n');
    process.exit(3);
  }
  used[index] = (used[index] ?? 0) + 1;
  writeFileSync(statePath, JSON.stringify(used));
  return turns[index];
}

function writeFiles(cwd, files) {
  for (const [rel, content] of Object.entries(files ?? {})) {
    const p = resolve(cwd, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
}

// Claude Code 2.1.311 restores a resumed session's cost: total_cost_usd and modelUsage cover the whole session,
// while usage covers this invocation (docs/decisions/0030).
function sessionTotals(path, sessionId, resumed, cost, usage) {
  const statePath = `${path}.sessions.json`;
  const all = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
  const before = resumed ? (all[sessionId] ?? { costUSD: 0, inputTokens: 0, outputTokens: 0 }) : null;
  const now = {
    costUSD: (before?.costUSD ?? 0) + cost,
    inputTokens: (before?.inputTokens ?? 0) + usage.input_tokens,
    outputTokens: (before?.outputTokens ?? 0) + usage.output_tokens,
  };
  all[sessionId] = now;
  writeFileSync(statePath, JSON.stringify(all));
  return now;
}

/** Docs/decisions/0072: the selected agent's prompt from an --agents file (or JSON string). */
function agentPromptOf(agents, name) {
  if (!agents || !name) return '';
  try {
    const defs = JSON.parse(agents.trim().startsWith('{') ? agents : readFileSync(agents, 'utf8'));
    return defs[name]?.prompt ?? '';
  } catch {
    return '';
  }
}

const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

/** Whether a permission rule (`Bash(npm publish:*)`, `Edit(src/**)`, `Bash`) matches a call, as a hook's `if` does. */
function ruleMatches(rule, name, input) {
  const m = /^([\w-]+)(?:\((.*)\))?$/s.exec(rule.trim());
  if (!m || m[1] !== name) return false;
  if (m[2] === undefined) return true;
  const subject = String(input.command ?? input.file_path ?? '').trim();
  const pattern = m[2].replace(/:\*$/, ' *').trim();
  const body = pattern
    .split('*')
    .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  const re = new RegExp(`^${body.endsWith(' .*') ? `${body.slice(0, -3)}(?: .*)?` : body}$`, 's');
  return re.test(subject);
}

/** The PreToolUse hooks of --settings for a call: deny > defer > ask > allow, or null when none decides. */
function preToolUse(sessionId, call) {
  const file = flag('--settings');
  if (!file) return null;
  let groups = [];
  try {
    const s = JSON.parse(file.trim().startsWith('{') ? file : readFileSync(file, 'utf8'));
    groups = s.hooks?.PreToolUse ?? [];
  } catch {
    return null;
  }
  const order = ['deny', 'defer', 'ask', 'allow'];
  let best = null;
  for (const g of groups) {
    if (g.matcher && !new RegExp(`^(?:${g.matcher})$`).test(call.name)) continue;
    for (const h of g.hooks ?? []) {
      if (h.type !== 'command' || (h.if && !ruleMatches(h.if, call.name, call.input))) continue;
      const r = spawnSync(h.command, {
        shell: true,
        encoding: 'utf8',
        input: JSON.stringify({
          session_id: sessionId,
          hook_event_name: 'PreToolUse',
          tool_name: call.name,
          tool_input: call.input,
          tool_use_id: call.id,
        }),
      });
      let decision = null;
      try {
        decision = JSON.parse(r.stdout || '{}').hookSpecificOutput ?? null;
      } catch {}
      // Exit 2 blocks the call, as in Claude Code.
      if (r.status === 2) decision = { permissionDecision: 'deny', permissionDecisionReason: r.stderr };
      if (!decision?.permissionDecision) continue;
      if (!best || order.indexOf(decision.permissionDecision) < order.indexOf(best.permissionDecision))
        best = decision;
    }
  }
  return best;
}

/** Calls held by a hook's `defer`, by session: the call and the rest of its turn. */
function heldCalls(path) {
  const p = `${path}.deferred.json`;
  return {
    all: existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {},
    save(all) {
      writeFileSync(p, JSON.stringify(all));
    },
  };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runClaude() {
  const prompt = readStdin();
  const resume = flag('--resume');
  const appendFile = flag('--append-system-prompt-file');
  const role = [
    agentPromptOf(flag('--agents'), flag('--agent')),
    appendFile ? readFileSync(appendFile, 'utf8') : '',
    flag('--append-system-prompt') ?? '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const { path, scenario } = loadScenario();
  const held = heldCalls(path);
  const pending = resume ? held.all[resume] : undefined;
  // A resumed session with a held call goes on with that call's turn; any other run picks its turn.
  const turn = pending ? pending.turn : pickTurn(path, scenario, { prompt, resume, role });
  const sessionId = resume ?? randomUUID();
  out({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fake-model', cwd: process.cwd() });
  const usage0 = { input_tokens: turn.input_tokens ?? 1000, output_tokens: turn.output_tokens ?? 200 };
  const deferRun = (call, rest) => {
    held.all[sessionId] = { call, turn: { ...turn, events: rest }, denied: pending?.denied ?? false };
    held.save(held.all);
    const session = sessionTotals(path, sessionId, Boolean(resume), turn.cost_usd ?? 0.01, usage0);
    out({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'tool_deferred',
      session_id: sessionId,
      num_turns: 1,
      total_cost_usd: session.costUSD,
      usage: usage0,
      modelUsage: { 'fake-model': session },
      result: '',
      deferred_tool_use: { id: call.id, name: call.name, input: call.input },
    });
    process.exit(0);
  };
  const toolResult = (id, failed, content) =>
    out({
      type: 'user',
      session_id: sessionId,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, is_error: failed, content }],
      },
    });
  let denied = pending?.denied ?? false;
  if (pending) {
    if (prompt.trim()) {
      process.stderr.write('fake-harness: a session with a deferred call resumes without a prompt\n');
      process.exit(1);
    }
    const d = preToolUse(sessionId, pending.call);
    if (d?.permissionDecision === 'defer') deferRun(pending.call, pending.turn.events ?? []);
    delete held.all[sessionId];
    held.save(held.all);
    const refused = d?.permissionDecision === 'deny';
    denied = denied || refused;
    toolResult(pending.call.id, refused, refused ? (d.permissionDecisionReason ?? 'denied') : 'ok');
  }
  if (turn.usage_limit) {
    const info = { status: 'rejected', resetsAt: turn.usage_limit.resets_at, rateLimitType: 'five_hour' };
    const limit = { api_error_status: 429, api_error: 'usage_limit_reached' };
    out({ type: 'rate_limit_event', rate_limit_info: info, session_id: sessionId });
    out({
      type: 'assistant',
      session_id: sessionId,
      message: {
        role: 'assistant',
        model: '<synthetic>',
        content: [{ type: 'text', text: "You've hit your limit" }],
      },
      error: 'rate_limit',
      ...limit,
      api_error_params: { rate_limit_info: info },
    });
    out({
      type: 'result',
      subtype: 'success',
      is_error: true,
      session_id: sessionId,
      total_cost_usd: 0,
      ...limit,
    });
    process.exit(1);
  }
  const events = turn.events ?? [];
  for (const [i, e] of events.entries()) {
    if (e.type === 'api_retry') {
      out({ ...e, type: 'system', subtype: 'api_retry', session_id: sessionId });
      continue;
    }
    const block =
      e.type === 'tool' || e.type === 'tool_error'
        ? { type: 'tool_use', id: randomUUID(), name: e.name, input: e.input ?? {} }
        : { type: 'text', text: e.text };
    out({ type: 'assistant', session_id: sessionId, message: { role: 'assistant', content: [block] } });
    // Every tool call gets its result; a tool that fails hands the error back to the agent, which carries on.
    if (e.type === 'tool' || e.type === 'tool_error') {
      const d = preToolUse(sessionId, { id: block.id, name: block.name, input: block.input });
      if (d?.permissionDecision === 'defer') deferRun(block, events.slice(i + 1));
      if (d?.permissionDecision === 'deny') {
        denied = true;
        toolResult(block.id, true, d.permissionDecisionReason ?? 'denied');
        continue;
      }
      const failed = e.type === 'tool_error';
      toolResult(block.id, failed, failed ? (e.error ?? 'tool failed') : (e.output ?? 'ok'));
    }
  }
  writeFiles(process.cwd(), turn.files);
  if (turn.sleep_ms) await sleep(turn.sleep_ms);
  const report =
    turn.report_raw !== undefined ? undefined : denied && turn.deny_report ? turn.deny_report : turn.report;
  const usage = { input_tokens: turn.input_tokens ?? 1000, output_tokens: turn.output_tokens ?? 200 };
  const session = sessionTotals(path, sessionId, Boolean(resume), turn.cost_usd ?? 0.01, usage);
  // --max-budget-usd stops the run with an empty usage; only the session totals are left.
  const budgetStop = Boolean(turn.max_budget_stop);
  const result = {
    type: 'result',
    subtype: budgetStop ? 'error_max_budget_usd' : turn.is_error ? 'error_during_execution' : 'success',
    is_error: Boolean(turn.is_error) || budgetStop,
    session_id: sessionId,
    num_turns: 1,
    total_cost_usd: session.costUSD,
    usage: budgetStop ? { input_tokens: 0, output_tokens: 0 } : usage,
    modelUsage: { 'fake-model': session },
    result: turn.report_raw ?? JSON.stringify(report ?? null),
  };
  if (report !== undefined) result.structured_output = report;
  if (turn.permission_denials)
    result.permission_denials = turn.permission_denials.map((d) => ({ tool_use_id: randomUUID(), ...d }));
  out(result);
  process.exit(turn.exit_code ?? 0);
}

async function runCodex() {
  const prompt = readStdin();
  const resumeAt = args.indexOf('resume');
  const resume = resumeAt >= 0 ? args[resumeAt + 1] : undefined;
  const cwd = flag('-C') ?? process.cwd();
  const lastMessage = flag('-o');
  const { path, scenario } = loadScenario();
  const turn = pickTurn(path, scenario, { prompt, resume, role: prompt.slice(0, 4000) });
  const threadId = resume ?? randomUUID();
  out({ type: 'thread.started', thread_id: threadId });
  out({ type: 'turn.started' });
  for (const e of turn.events ?? []) {
    if (e.type === 'tool' || e.type === 'tool_error') {
      out({
        type: 'item.completed',
        item: {
          id: randomUUID(),
          type: 'command_execution',
          command: e.name,
          exit_code: e.type === 'tool_error' ? 1 : 0,
          status: e.type === 'tool_error' ? 'failed' : 'completed',
        },
      });
    } else out({ type: 'item.completed', item: { id: randomUUID(), type: 'agent_message', text: e.text } });
  }
  writeFiles(cwd, turn.files);
  if (turn.sleep_ms) await sleep(turn.sleep_ms);
  const text = turn.report_raw ?? JSON.stringify(turn.report ?? null);
  if (lastMessage) {
    mkdirSync(dirname(lastMessage), { recursive: true });
    writeFileSync(lastMessage, text);
  }
  if (turn.is_error) out({ type: 'turn.failed', error: { message: 'scripted failure' } });
  else {
    out({ type: 'item.completed', item: { id: randomUUID(), type: 'agent_message', text } });
    out({
      type: 'turn.completed',
      usage: {
        input_tokens: turn.input_tokens ?? 1000,
        cached_input_tokens: 0,
        output_tokens: turn.output_tokens ?? 200,
      },
    });
  }
  process.exit(turn.exit_code ?? 0);
}

(flavor === 'claude' ? runClaude() : runCodex()).catch((err) => {
  process.stderr.write(String(err?.stack ?? err));
  process.exit(1);
});
