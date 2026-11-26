// Docs/decisions/0054: the Feishu bot's lark-cli, as dsh-superagent-prototype runs it: a bot-only configuration
// (`config strict-mode bot`) behind a wrapper the operator names in FACTORY_FEISHU_CLI. Commands return `{ ok, data }`
// JSON; `event consume im.message.receive_v1` streams one message per line.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { cliCommand } from '@factory/harness';
import { z } from 'zod';

const QUIET = { LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' };
const TIMEOUT_MS = 90_000;

export class LarkError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

/** What the factory needs from Feishu; tests give a stub. */
export interface Lark {
  /** Runs one command as the bot and returns its `data`. `input` goes to standard input (`--markdown -`). */
  run<T>(args: string[], input?: string): Promise<T>;
  /** Streams received messages until `signal` aborts or the consumer exits (then it rejects). */
  consume(onEvent: (raw: unknown) => Promise<void>, onReady: () => void, signal: AbortSignal): Promise<void>;
}

export class LarkCli implements Lark {
  constructor(private readonly bin: string) {}

  run<T>(args: string[], input?: string): Promise<T> {
    return new Promise((resolve, reject) => {
      const child = spawn(...cliCommand(this.bin, [...args, '--as', 'bot', '--format', 'json']), {
        env: { ...process.env, ...QUIET },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let out = '';
      let err = '';
      const timer = setTimeout(() => child.kill('SIGTERM'), TIMEOUT_MS);
      child.stdout.on('data', (d) => {
        out += d;
      });
      child.stderr.on('data', (d) => {
        err += d;
      });
      child.once('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        let parsed: { ok?: boolean; data?: T; error?: { code?: number; message?: string } } | null = null;
        try {
          parsed = JSON.parse(out);
        } catch {
          parsed = null;
        }
        if (parsed?.ok) return resolve(parsed.data as T);
        const message =
          parsed?.error?.message ?? (err.trim().split('\n').at(-1) || `lark-cli exited ${code}`);
        // Never echo the arguments: they hold message text.
        reject(new LarkError(`lark-cli ${args.slice(0, 2).join(' ')}: ${message}`, parsed?.error?.code));
      });
      child.stdin.end(input ?? '');
    });
  }

  consume(onEvent: (raw: unknown) => Promise<void>, onReady: () => void, signal: AbortSignal): Promise<void> {
    const child = spawn(
      ...cliCommand(this.bin, ['event', 'consume', 'im.message.receive_v1', '--as', 'bot']),
      {
        env: { ...process.env, ...QUIET },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const stop = () => {
      child.stdin.end();
      child.kill('SIGTERM');
    };
    signal.addEventListener('abort', stop, { once: true });
    let diagnostic = '';
    let chain = Promise.resolve();
    createInterface({ input: child.stderr }).on('line', (line) => {
      diagnostic = line.slice(0, 2000);
      if (line.startsWith('[event] ready')) onReady();
    });
    createInterface({ input: child.stdout }).on('line', (line) => {
      // One at a time, in order: a reply must not overtake the message it answers.
      chain = chain.then(() => onEvent(JSON.parse(line))).catch(() => {});
    });
    return new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => {
        signal.removeEventListener('abort', stop);
        void chain.then(() =>
          signal.aborted
            ? resolve()
            : reject(new Error(`lark-cli event consume exited (${code}): ${diagnostic}`)),
        );
      });
    });
  }
}

/** A received message as `event consume im.message.receive_v1` prints it (lark-cli 1.0.9x). */
export const FeishuEvent = z.looseObject({
  message_id: z.string(),
  chat_id: z.string(),
  chat_type: z.enum(['p2p', 'group']),
  sender_id: z.string(),
  sender_type: z.string(),
  content: z.string(),
  create_time: z.string().optional(),
  mentions: z
    .array(
      z.looseObject({ id: z.string().optional(), key: z.string().optional(), name: z.string().optional() }),
    )
    .default([]),
  root_id: z.string().optional(),
  reply_to: z.string().optional(),
  parent_id: z.string().optional(),
  thread_id: z.string().optional(),
});
export type FeishuEvent = z.infer<typeof FeishuEvent>;

/** The text without mention placeholders such as `@_user_1`. */
export const plainText = (e: FeishuEvent): string =>
  e.mentions
    .reduce((t, m) => (m.key ? t.split(m.key).join('') : t), e.content)
    .replace(/[ \t]+/g, ' ')
    .trim();
