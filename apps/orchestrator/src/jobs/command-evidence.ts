import { createReadStream } from 'node:fs';
import { basename, dirname } from 'node:path';
import { createInterface } from 'node:readline';

export type CommandObservation = { invocation: string; command: string; output: string; ok: boolean };

/** One shell command an agent actually ran, as its transcript records it, or one other tool call. */
type TranscriptCall =
  | { kind: 'command'; command: string; output: string; ok: boolean }
  | { kind: 'tool'; name: string };

const redactor = (secrets: string[]) => (value: string) =>
  secrets.reduce(
    (text, secret) => (secret.length >= 6 ? text.replaceAll(secret, '[redacted]') : text),
    value,
  );

const toolResultText = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .filter((b: { type?: string; text?: string }) => b?.type === 'text' && typeof b.text === 'string')
          .map((b: { text: string }) => b.text)
          .join('\n')
      : '';

/**
 * The calls a transcript records, in order: shell commands paired with their results by tool ID (Claude Code) or
 * completed command items (Codex), and every other tool call by name. Model prose and unpaired results never count.
 */
async function* transcriptCalls(path: string): AsyncGenerator<TranscriptCall> {
  const pending = new Map<string, string>();
  const lines = createInterface({
    input: createReadStream(path, { encoding: 'utf8' }),
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  try {
    for await (const line of lines) {
      let event = null;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event?.type === 'item.completed' && event.item?.type === 'command_execution') {
        if (typeof event.item.command === 'string' && typeof event.item.aggregated_output === 'string')
          yield {
            kind: 'command',
            command: event.item.command,
            output: event.item.aggregated_output,
            ok: event.item.exit_code === 0,
          };
        continue;
      }
      if (
        event?.type === 'item.completed' &&
        typeof event.item?.type === 'string' &&
        event.item.type.endsWith('_call')
      )
        yield { kind: 'tool', name: String(event.item.name ?? event.item.type) };
      if (!Array.isArray(event?.message?.content)) continue;
      for (const block of event.message.content) {
        if (event.type === 'assistant' && block?.type === 'tool_use' && typeof block.id === 'string') {
          if (block.name === 'Bash' && typeof block.input?.command === 'string')
            pending.set(block.id, block.input.command);
          else if (typeof block.name === 'string') yield { kind: 'tool', name: block.name };
        }
        if (event.type !== 'user' || block?.type !== 'tool_result') continue;
        const cmd = pending.get(block.tool_use_id);
        pending.delete(block.tool_use_id);
        if (cmd === undefined) continue;
        yield { kind: 'command', command: cmd, output: toolResultText(block.content), ok: !block.is_error };
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  } finally {
    lines.close();
  }
}

/** Match a reported command to a real tool call; model prose and unpaired results are never observations. */
export async function commandEvidence(
  path: string | null,
  claims: Array<{ cmd: string }>,
  secrets: string[] = [],
): Promise<CommandObservation[]> {
  if (!path || !claims.length) return [];
  const requested = new Set(claims.map((c) => c.cmd.replace(/\s+#.*$/, '').trim()).filter(Boolean));
  const redact = redactor(secrets);
  const observed = new Map<string, CommandObservation>();
  for await (const call of transcriptCalls(path)) {
    if (call.kind !== 'command') continue;
    const { command, output, ok } = call;
    if (!output.trim() || command.length > 1000) continue;
    const match = [...requested].find(
      (cmd) =>
        command === cmd || (command.startsWith(cmd) && /^\s*(?:&&|;|\n)/.test(command.slice(cmd.length))),
    );
    if (!match) continue;
    const cleaned = redact(output);
    const excerpt = cleaned.length <= 1100 ? cleaned : `${cleaned.slice(0, 350)}\n…\n${cleaned.slice(-740)}`;
    observed.set(match, {
      invocation: basename(dirname(path)),
      command: redact(command),
      output: excerpt,
      ok,
    });
  }
  return [...observed.values()].slice(0, 8);
}

/**
 * Docs/decisions/0131: what a run actually did, as the harness recorded it, apart from what its report says: every
 * shell command with its outcome and the tail of its output, and how often each other tool was called.
 */
export type ObservedActions = {
  commands: Array<{ command: string; ok: boolean; tail: string }>;
  /** Shell commands beyond the ones listed. */
  moreCommands: number;
  tools: Record<string, number>;
};

export async function observedActions(
  path: string | null,
  secrets: string[] = [],
  limit = 30,
): Promise<ObservedActions> {
  const out: ObservedActions = { commands: [], moreCommands: 0, tools: {} };
  if (!path) return out;
  const redact = redactor(secrets);
  for await (const call of transcriptCalls(path)) {
    if (call.kind === 'tool') {
      out.tools[call.name] = (out.tools[call.name] ?? 0) + 1;
      continue;
    }
    if (out.commands.length >= limit) {
      out.moreCommands++;
      continue;
    }
    const command = redact(call.command.length > 300 ? `${call.command.slice(0, 300)}…` : call.command);
    const text = redact(call.output.trim());
    out.commands.push({ command, ok: call.ok, tail: text.length <= 300 ? text : `…${text.slice(-300)}` });
  }
  return out;
}

/** The observed actions as plain lines, for a judgment or a decision to read. */
export function observedText(o: ObservedActions): string {
  const lines = o.commands.map(
    (c) =>
      `- \`${c.command}\` → ${c.ok ? 'ok' : 'failed'}${c.tail ? `: ${c.tail.replace(/\s+/g, ' ').slice(-160)}` : ''}`,
  );
  if (o.moreCommands) lines.push(`- … and ${o.moreCommands} more shell command(s)`);
  const tools = Object.entries(o.tools)
    .sort((a, b) => b[1] - a[1])
    .map(([name, n]) => `${name} ×${n}`);
  if (!lines.length) lines.push('- no shell command was run');
  if (tools.length) lines.push(`Other tools called: ${tools.join(', ')}`);
  return lines.join('\n');
}
