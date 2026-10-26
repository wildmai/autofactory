// Terminal output for the CLI: short status lines on stderr, so stdout stays the log stream.
import type { EnvCheck } from '@factory/orchestrator/doctor';
import type { RunningFactory } from './start';

export type Printer = {
  step(text: string): void;
  note(text: string): void;
  warn(text: string): void;
  checks(lines: string[]): void;
  banner(f: RunningFactory, extra: { envFile: string }): void;
};

const tty = () => process.stderr.isTTY === true && !process.env.NO_COLOR;
const paint = (code: number) => (s: string) => (tty() ? `\x1b[${code}m${s}\x1b[0m` : s);
export const bold = paint(1);
export const dim = paint(2);
export const red = paint(31);
export const green = paint(32);
export const yellow = paint(33);
export const cyan = paint(36);

export function formatChecks(checks: EnvCheck[], all = false): string[] {
  return checks
    .filter((c) => all || c.status !== 'ok')
    .map((c) => {
      const mark = c.status === 'ok' ? green('ok  ') : c.status === 'warn' ? yellow('warn') : red('fail');
      return `  ${mark}  ${c.label.padEnd(12)} ${c.detail}${c.fix && c.status !== 'ok' ? dim(`\n              ${c.fix}`) : ''}`;
    });
}

export function printer(write: (s: string) => void = (s) => process.stderr.write(`${s}\n`)): Printer {
  return {
    step: (t) => write(dim(`› ${t}`)),
    note: (t) => write(cyan(t)),
    warn: (t) => write(yellow(t)),
    checks(lines) {
      if (!lines.length) return;
      write(bold('Environment'));
      for (const l of lines) write(l);
    },
    banner(f, extra) {
      const project = f.project
        ? `${f.project.project.slug} (${f.project.action}${f.project.bound.length ? `; ${f.project.bound.join(', ')} bound, verifying` : ''})`
        : null;
      const rows: Array<[string, string]> = [
        ['Console', f.url],
        ['Sign in', f.signInUrl],
        [
          'Database',
          f.database.embedded
            ? `embedded Postgres 16 in ${f.home}/postgres`
            : f.database.url.replace(/:[^:@/]+@/, ':***@'),
        ],
        ['Logs', f.logFile ? `${f.logFile}  ${dim('(factory logs -f)')}` : 'stdout only'],
        ['Settings', extra.envFile],
      ];
      if (project) rows.push(['Project', project]);
      write('');
      write(`${bold(green('Factory is running'))}`);
      for (const [k, v] of rows) write(`  ${dim(k.padEnd(9))} ${v}`);
      const label = (f.project?.project.config as { triggers?: { label?: string } } | undefined)?.triggers
        ?.label;
      write(
        `  ${dim('Next'.padEnd(9))} ${
          f.project
            ? `when the binding shows Verified in Settings, label an issue "${label ?? 'factory'}" to start work${pickup(f.app.ctx.env)}`
            : 'open the sign-in link and finish setup in the browser'
        }`,
      );
      write(dim('  Press Ctrl+C to stop.'));
      write('');
    },
  };
}

/** Without webhooks a labelled issue waits for the next reconcile poll (docs/decisions/0017): say how long. */
function pickup(env: { FACTORY_PUBLIC_URL?: string; FACTORY_POLL_SECONDS: number }): string {
  if (env.FACTORY_PUBLIC_URL) return '';
  const s = env.FACTORY_POLL_SECONDS;
  return dim(` (picked up within ${s % 60 === 0 ? `${s / 60} min` : `${s} s`}; FACTORY_POLL_SECONDS)`);
}
