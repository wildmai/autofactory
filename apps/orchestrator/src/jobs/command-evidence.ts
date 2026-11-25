import { createReadStream } from 'node:fs';
import { basename, dirname } from 'node:path';
import { createInterface } from 'node:readline';

export type CommandObservation = { invocation: string; command: string; output: string; ok: boolean };

/** Match a reported command to a real tool call; model prose and unpaired results are never observations. */
export async function commandEvidence(
  path: string | null,
  claims: Array<{ cmd: string }>,
  secrets: string[] = [],
): Promise<CommandObservation[]> {
  if (!path || !claims.length) return [];
  const requested = new Set(claims.map((c) => c.cmd.replace(/\s+#.*$/, '').trim()).filter(Boolean));
  const pending = new Map<string, string>();
  const observed = new Map<string, CommandObservation>();
  const lines = createInterface({
    input: createReadStream(path, { encoding: 'utf8' }),
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  const record = (command: string, output: string, ok: boolean) => {
    if (!output.trim() || command.length > 1000) return;
    const match = [...requested].find(
      (cmd) =>
        command === cmd || (command.startsWith(cmd) && /^\s*(?:&&|;|\n)/.test(command.slice(cmd.length))),
    );
    if (!match) return;
    const redact = (value: string) =>
      secrets.reduce(
        (text, secret) => (secret.length >= 6 ? text.replaceAll(secret, '[redacted]') : text),
        value,
      );
    const cleaned = redact(output);
    const excerpt = cleaned.length <= 1100 ? cleaned : `${cleaned.slice(0, 350)}\n…\n${cleaned.slice(-740)}`;
    observed.set(match, {
      invocation: basename(dirname(path)),
      command: redact(command),
      output: excerpt,
      ok,
    });
  };
  try {
    for await (const line of lines) {
      let event = null;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (
        event?.type === 'item.completed' &&
        event.item?.type === 'command_execution' &&
        typeof event.item.command === 'string' &&
        typeof event.item.aggregated_output === 'string'
      )
        record(event.item.command, event.item.aggregated_output, event.item.exit_code === 0);
      if (!Array.isArray(event?.message?.content)) continue;
      for (const block of event.message.content) {
        if (
          event.type === 'assistant' &&
          block?.type === 'tool_use' &&
          block.name === 'Bash' &&
          typeof block.id === 'string' &&
          typeof block.input?.command === 'string' &&
          block.input.command.length <= 1000
        )
          pending.set(block.id, block.input.command);
        if (event.type !== 'user' || block?.type !== 'tool_result') continue;
        const cmd = pending.get(block.tool_use_id);
        pending.delete(block.tool_use_id);
        if (!cmd) continue;
        const output =
          typeof block.content === 'string'
            ? block.content
            : Array.isArray(block.content)
              ? block.content
                  .filter(
                    (b: { type?: string; text?: string }) => b?.type === 'text' && typeof b.text === 'string',
                  )
                  .map((b: { text: string }) => b.text)
                  .join('\n')
              : '';
        record(cmd, output, !block.is_error);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  } finally {
    lines.close();
  }
  return [...observed.values()].slice(0, 8);
}
