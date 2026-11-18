// Docs/decisions/0080: approval rules. A role's `tools.ask` rules become PreToolUse hooks; a matching call is deferred
// (Claude Code ends the turn with `stop_reason: tool_deferred`) until a person decides, and a later run resumes the
// session with the decision, which the same hook answers from.
//
// Docs/decisions/0086: the hook and its decisions live in the hook's command line, not in files. Claude Code reads its
// hooks once, when it starts, and the agent can write its run folder, so a file there could approve the agent's own
// call. The hook fails closed: anything it cannot read blocks the call.
import { ruleTool } from './tool-rules';

/** Claude Code defers a call from a hook from this version on (docs/decisions/0080); older ones would run it. */
export const DEFER_SINCE = '2.1.326';

/** A tool call Claude Code deferred: its id, tool and input, from the result's `deferred_tool_use`. */
export type DeferredCall = { id: string; tool: string; input: Record<string, unknown> };

/** A person's decision on a deferred call, as the hook reads it. */
export type ToolApproval = DeferredCall & { behavior: 'allow' | 'deny'; reason: string | null };

/**
 * The hook, run by `node -e` (CommonJS, no imports, so a container runs it too). Its arguments: the decisions as
 * base64 JSON, and what to do with an undecided call (`defer`, or `deny` in a run that cannot wait for a person).
 * Claude Code starts it only for calls a rule's `if` matches. A decision answers the same tool with the same input:
 * the call the person saw, or the same call issued again, as the agent does for the rest of a parallel batch.
 */
export const APPROVAL_HOOK = `const fail = (why) => {
  process.stderr.write('The approval check could not run (' + why + '), so this call is blocked.\\n');
  process.exit(2);
};
process.on('uncaughtException', (e) => fail(String((e && e.message) || e)));
const canon = (v) =>
  Array.isArray(v)
    ? '[' + v.map(canon).join(',') + ']'
    : v && typeof v === 'object'
      ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}'
      : JSON.stringify(v);
// The description is the agent's words about the call, not the call: a call issued again may word it differently.
const canonical = (input) => {
  const { description, ...rest } = input || {};
  return canon(rest);
};
let decisions = null;
try {
  decisions = JSON.parse(Buffer.from(process.argv[2] || '', 'base64').toString('utf8'));
} catch {}
if (!Array.isArray(decisions)) fail('no decisions');
const mode = process.argv[3];
if (mode !== 'defer' && mode !== 'deny') fail('no mode');
let raw = '';
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', () => {
  let call = null;
  try {
    call = JSON.parse(raw);
  } catch {}
  if (!call || typeof call.tool_name !== 'string') fail('no call');
  const d = decisions.find((x) => x.tool === call.tool_name && canonical(x.input) === canonical(call.tool_input));
  const out = d
    ? {
        permissionDecision: d.behavior === 'allow' ? 'allow' : 'deny',
        permissionDecisionReason:
          d.behavior === 'allow'
            ? 'A person approved this call.'
            : 'A person declined this call' + (d.reason ? ': ' + d.reason : '.'),
      }
    : mode === 'deny'
      ? {
          permissionDecision: 'deny',
          permissionDecisionReason:
            'This call needs a person to approve it, and this run cannot wait for one. Do the rest of the work without it and say in your report that it is needed.',
        }
      : { permissionDecision: 'defer', permissionDecisionReason: 'This call waits for a person to approve it.' };
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...out } }));
});
`;

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
const quote = (p: string): string => `"${p.replace(/(["\\$`])/g, '\\$1')}"`;

/** The hook's command line: this hook and these decisions, fixed when Claude Code starts (docs/decisions/0086). */
export function approvalHookCommand(
  decisions: ToolApproval[],
  undecided: 'defer' | 'deny',
  node = 'node',
): string {
  const loader = `eval(Buffer.from(process.argv[1],'base64').toString())`;
  return `${node === 'node' ? 'node' : quote(node)} -e "${loader}" ${b64(APPROVAL_HOOK)} ${b64(JSON.stringify(decisions))} ${undecided}`;
}

/**
 * The PreToolUse hooks for a role's ask rules, for the run's settings.json: one handler per rule, its tool as the
 * matcher and the rule as `if`, so Claude Code matches the rule and the hook only starts for matching calls. A run
 * that can wait (a task's) defers an undecided call; any other run denies it.
 */
export function approvalHooks(
  ask: string[],
  undecided: 'defer' | 'deny',
  decisions: ToolApproval[] = [],
  node = 'node',
): Record<string, unknown> | null {
  const rules = [...new Set(ask.map((r) => r.trim()).filter(Boolean))];
  if (!rules.length) return null;
  const command = approvalHookCommand(decisions, undecided, node);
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
