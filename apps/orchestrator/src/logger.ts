import { pino } from 'pino';

export type Logger = pino.Logger;

/** JSON logs to stdout; child loggers carry project, work_item, task, run and job ids. */
export function createLogger(level: string): Logger {
  return pino({ level, base: { service: 'orchestrator' }, timestamp: pino.stdTimeFunctions.isoTime });
}
