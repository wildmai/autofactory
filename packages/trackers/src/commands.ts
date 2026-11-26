// Section 7.5: `/factory` lines in comments, parsed by code. Permission is checked by the caller per author.
export const COMMANDS = [
  'approve',
  'replan',
  'retry',
  'pause',
  'resume',
  'stop',
  'type',
  'budget',
  'forget',
  'restore',
  'wake',
  // Docs/decisions/0080: a call a role's ask rules held for a person.
  'allow',
  'deny',
] as const;
export type CommandName = (typeof COMMANDS)[number];
export const KINDS = ['feature', 'bug', 'refactor', 'docs', 'ops', 'idea', 'question'] as const;

export type ParsedCommand =
  | { ok: true; command: CommandName; args: string[] }
  | { ok: false; command: string; args: string[]; reason: string };

/** Validates one command and its arguments (shared by comments and the console API). */
export function checkCommand(command: string, args: string[]): ParsedCommand {
  const name = command.toLowerCase();
  if (!(COMMANDS as readonly string[]).includes(name))
    return {
      ok: false,
      command: name,
      args,
      reason: `unknown command \`${name}\`; known: ${COMMANDS.join(', ')}`,
    };
  const c = name as CommandName;
  if (c === 'type') {
    const kind = (args[0] ?? '').toLowerCase();
    if (!(KINDS as readonly string[]).includes(kind))
      return { ok: false, command: c, args, reason: `\`type\` needs one of ${KINDS.join(', ')}` };
    return { ok: true, command: c, args: [kind] };
  }
  if (c === 'budget') {
    // ADR 0108: adjust a cost reference only; legacy unlimited clears it.
    if ((args[0] ?? '').toLowerCase() === 'unlimited') return { ok: true, command: c, args: ['unlimited'] };
    const usd = Number((args[0] ?? '').replace(/^\$/, ''));
    if (!args[0]?.trim() || !Number.isFinite(usd) || usd < 0)
      return {
        ok: false,
        command: c,
        args,
        reason: '`budget` needs an amount in USD, like `/factory budget 25`, or `unlimited`',
      };
    return { ok: true, command: c, args: [String(usd)] };
  }
  // Docs/decisions/0048: `/factory forget P-3` (or `3`) retires a project preference; 0082: `restore` undoes it.
  if (c === 'forget' || c === 'restore') {
    const n = (args[0] ?? '').match(/^(?:P-?)?(\d+)$/i)?.[1];
    if (!n || Number(n) < 1)
      return {
        ok: false,
        command: c,
        args,
        reason: `\`${c}\` needs a preference number, like \`/factory ${c} P-3\``,
      };
    return { ok: true, command: c, args: [n] };
  }
  if (c === 'replan') return { ok: true, command: c, args: args.length ? [args.join(' ')] : [] };
  // Docs/decisions/0080: `/factory allow [task]`, `/factory deny [task] [reason]`. Whether the first word names a
  // held task is the work item's to say, so the words are kept as they are.
  if (c === 'allow' || c === 'deny') return { ok: true, command: c, args: args.filter(Boolean) };
  // Docs/decisions/0083: `/factory wake [task]` ends a wait now.
  if (c === 'wake') return { ok: true, command: c, args: args.filter(Boolean).slice(0, 1) };
  return { ok: true, command: c, args: [] };
}

/** Every line of a comment that starts with `/factory`, in order. Lines inside code fences are ignored. */
export function parseCommands(body: string): ParsedCommand[] {
  const out: ParsedCommand[] = [];
  let fenced = false;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('```') || line.startsWith('~~~')) {
      fenced = !fenced;
      continue;
    }
    if (fenced || !/^\/factory(\s|$)/.test(line)) continue;
    const [, word = '', ...args] = line.split(/\s+/);
    // `/factory replan: <note>` reads as `/factory replan <note>` (docs/decisions/0036).
    const command = word.replace(/:$/, '');
    if (!command) {
      out.push({
        ok: false,
        command: '',
        args: [],
        reason: `a command is missing; known: ${COMMANDS.join(', ')}`,
      });
      continue;
    }
    out.push(checkCommand(command, args));
  }
  return out;
}
