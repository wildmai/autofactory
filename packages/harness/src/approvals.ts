// Docs/decisions/0080: approval rules. A role's `tools.ask` rules become PreToolUse hooks; a matching call is deferred
// (Claude Code ends the turn with `stop_reason: tool_deferred`) until a person decides, and a later run resumes the
// session with the decision in approvals.json, which the same hook answers from.
import { join } from 'node:path';
import { ruleTool } from './tool-rules';

/** A tool call Claude Code deferred: its id, tool and input, from the result's `deferred_tool_use`. */
export type DeferredCall = { id: string; tool: string; input: Record<string, unknown> };

/** A person's decision on a deferred call, as the hook reads it. */
export type ToolApproval = DeferredCall & { behavior: 'allow' | 'deny'; reason: string | null };

export const APPROVAL_HOOK_FILE = 'approval-hook.mjs';
export const APPROVALS_FILE = 'approvals.json';

/**
 * The hook. Claude Code starts it only for calls a rule's `if` matches. It answers from the decisions file: the same
 * call (its id), or the same tool with the same input (a call the agent issues again, as it does for the rest of a
 * parallel batch), and defers anything else, or denies it in a run that cannot wait for a person (its third
 * argument is `deny`). Plain Node with no imports beyond node:fs, so a container runs it too.
 */
export const APPROVAL_HOOK = `// Written by the software factory for this run: calls the role's ask rules match wait for a person's decision.
import { existsSync, readFileSync } from 'node:fs';
const canon = (v) =>
  Array.isArray(v)
    ? '[' + v.map(canon).join(',') + ']'
    : v && typeof v === 'object'
      ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}'
      : JSON.stringify(v);
// The description is the agent's words about the call, not the call: a call issued again may word it differently.
const canonical = (input) => {
  const { description, ...rest } = input ?? {};
  return canon(rest);
};
let raw = '';
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', () => {
  let call = {};
  try {
    call = JSON.parse(raw);
  } catch {}
  let decisions = [];
  try {
    const file = process.argv[2];
    if (file && existsSync(file)) decisions = JSON.parse(readFileSync(file, 'utf8'));
  } catch {}
  const same = (d) =>
    d.id === call.tool_use_id || (d.tool === call.tool_name && canonical(d.input) === canonical(call.tool_input));
  const d = decisions.find(same);
  const out = d
    ? {
        permissionDecision: d.behavior === 'allow' ? 'allow' : 'deny',
        permissionDecisionReason:
          d.behavior === 'allow'
            ? 'A person approved this call.'
            : 'A person declined this call' + (d.reason ? ': ' + d.reason : '.'),
      }
    : process.argv[3] === 'deny'
      ? {
          permissionDecision: 'deny',
          permissionDecisionReason:
            'This call needs a person to approve it, and this run cannot wait for one. Do the rest of the work without it and say in your report that it is needed.',
        }
      : { permissionDecision: 'defer', permissionDecisionReason: 'This call waits for a person to approve it.' };
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...out } }));
});
`;

const quote = (p: string): string => `"${p.replace(/"/g, '\\"')}"`;

/**
 * The PreToolUse hooks for a role's ask rules, for the run's settings.json: one handler per rule, its tool as the
 * matcher and the rule as `if`, so Claude Code matches the rule and the hook only starts for matching calls. A run
 * that can wait (a task's) defers an undecided call; any other run denies it.
 */
export function approvalHooks(
  ask: string[],
  runDir: string,
  undecided: 'defer' | 'deny',
): Record<string, unknown> | null {
  const rules = [...new Set(ask.map((r) => r.trim()).filter(Boolean))];
  if (!rules.length) return null;
  const command = `node ${quote(join(runDir, APPROVAL_HOOK_FILE))} ${quote(join(runDir, APPROVALS_FILE))} ${undecided}`;
  const byTool = new Map<string, string[]>();
  for (const r of rules) byTool.set(ruleTool(r), [...(byTool.get(ruleTool(r)) ?? []), r]);
  return {
    PreToolUse: [...byTool].map(([tool, list]) => ({
      matcher: tool,
      hooks: list.map((rule) =>
        // A bare tool name matches every call of the tool: no `if` needed.
        rule === tool ? { type: 'command', command } : { type: 'command', if: rule, command },
      ),
    })),
  };
}

/** The ask rule a deferred call matched, for people to read; the first rule of its tool when none says more. */
export function matchingAskRule(
  ask: string[],
  call: { tool: string; input: Record<string, unknown> },
): string | null {
  const mine = ask.filter((r) => ruleTool(r) === call.tool);
  const command = typeof call.input.command === 'string' ? call.input.command.trim() : null;
  const path = typeof call.input.file_path === 'string' ? call.input.file_path : null;
  for (const rule of mine) {
    const arg = /\((.*)\)$/s.exec(rule)?.[1];
    if (arg === undefined) return rule;
    const pattern = arg.replace(/:\*$/, ' *');
    const subject = command ?? path;
    if (subject !== null && globMatches(pattern, subject)) return rule;
  }
  return mine[0] ?? null;
}

/** `*` matches any text; a trailing ` *` also matches nothing (`npm publish *` matches `npm publish`). */
function globMatches(pattern: string, text: string): boolean {
  const body = pattern
    .trim()
    .split('*')
    .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  const re = new RegExp(`^${body.endsWith(' .*') ? `${body.slice(0, -3)}(?: .*)?` : body}$`, 's');
  return re.test(text.trim());
}
