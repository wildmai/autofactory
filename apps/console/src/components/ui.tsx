import type { FactoryEvent } from '../api';

const KIND_TONE: Record<string, string> = {
  feature: 'tone-run',
  bug: 'tone-fail',
  idea: 'tone-idea',
  question: 'tone-idea',
  refactor: 'tone-idle',
  docs: 'tone-idle',
  ops: 'tone-idle',
  scheduled: 'tone-ok',
  internal: 'tone-idle',
};

export const label = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1).replace(/_/g, ' ') : s);

export function KindPill({ kind, extra }: { kind: string | null; extra?: string }) {
  return (
    <span className={`pill ${KIND_TONE[kind ?? ''] ?? 'tone-idle'}`} style={{ fontSize: 11 }}>
      {kind ? label(kind) : 'Untriaged'}
      {extra ? ` · ${extra}` : ''}
    </span>
  );
}

const TASK_TONE: Record<string, string> = {
  accepted: 'tone-ok',
  running: 'tone-run',
  checking: 'tone-run',
  deciding: 'tone-run',
  rework: 'tone-warn',
  ready: 'tone-idle',
  pending: 'tone-idle',
  escalated: 'tone-fail',
  // Docs/decisions/0080: waits for a person's approval.
  held: 'tone-warn',
  // Docs/decisions/0083: waits on a timer it set.
  waiting: 'tone-idle',
  failed: 'tone-fail',
  cancelled: 'tone-idle',
  superseded: 'tone-idle',
};
export const taskTone = (state: string) => TASK_TONE[state] ?? 'tone-idle';

export function StateTag({ state }: { state: string }) {
  return <span className={`tag ${taskTone(state)}`}>{label(state)}</span>;
}

const s = (v: unknown) => (v === undefined || v === null ? '' : String(v));

const CHANNEL_NAME: Record<string, string> = {
  github: 'GitHub',
  linear: 'Linear',
  feishu: 'Feishu',
  console: 'the console',
};
/** Where a message travelled (docs/decisions/0058). */
export const channelName = (c: string): string => CHANNEL_NAME[c] ?? c;

/** One line of plain text for an events row (Monitor, Run detail). */
export function describeEvent(e: FactoryEvent): string {
  const d = e.data;
  switch (e.type) {
    case 'work_item.created':
      return `opened: ${s(d.title)}`;
    case 'work_item.state':
      return `${label(s(d.from))} → ${label(s(d.to))}`;
    case 'task.state':
      return `${s(d.key)} ${s(d.from)} → ${s(d.to)}`;
    case 'run.started':
      return `${label(s(d.role))} started${d.label ? ` (${s(d.label)})` : ''}`;
    case 'run.finished':
      return `run ${s(d.status)}${d.cost_usd !== undefined ? ` · $${Number(d.cost_usd).toFixed(2)}` : ''}`;
    case 'decision.created':
      return `${label(s(d.action))}${d.rule ? ` (${s(d.rule)})` : ''}: ${s(d.reason)}`;
    case 'judgment.created':
      return `${s(d.checkpoint)} → ${s(d.route)} at ${Number(d.p).toFixed(2)}${d.source !== 'jev' ? ` (${s(d.source)})` : ''}`;
    case 'attention.changed':
      return d.open ? `needs attention: ${s(d.reason)}` : 'attention cleared';
    case 'command.received':
      return `/factory ${s(d.command)} by ${s(d.actor)}${d.accepted ? '' : ` refused: ${s(d.reason)}`}`;
    case 'plan.applied':
      return `plan v${s(d.version)} applied · ${s(d.tasks)} tasks`;
    case 'plan.rejected':
      return 'plan rejected by validation';
    case 'integration.checked':
      return `integration checks ${d.ok ? 'passed' : 'failed'}`;
    case 'outbox.failed':
      return `tracker write ${s(d.op)} failed`;
    case 'schedule.fired':
      return `schedule ${s(d.name)} fired`;
    case 'ownership.reverted':
      return 'factory labels restored after a hand edit';
    case 'harness.health':
      return `${s(d.harness) === 'codex' ? 'Codex' : 'Claude Code'} ${d.ok ? `healthy (${s(d.version)})` : `check failed: ${s(d.reason)}`}`;
    case 'jev.health':
      return `Jev model ${s(d.model)} ${d.ok ? 'served' : 'not served; using fallback'}`;
    case 'cleanup.finished':
      return `cleanup removed ${s(d.removed)} workspaces`;
    case 'workspace.tidied': {
      const n = (d.branches as string[] | undefined)?.length ?? 0;
      const parts = [
        d.worktrees ? 'worktrees removed' : null,
        n ? `${n} local branch${n === 1 ? '' : 'es'} deleted` : null,
        d.scratch ? `${s(d.scratch)} temp folder${d.scratch === 1 ? '' : 's'} removed` : null,
        d.pr === 'published' || d.pr === 'revived' ? 'pull request sent again' : null,
      ].filter(Boolean);
      return `workspace tidied${parts.length ? `: ${parts.join(', ')}` : ''}`;
    }
    case 'calibration.filled':
      return `calibration filled ${s(d.filled)} outcomes`;
    case 'retro.finished':
      return `role retro: ${(d.proposed as string[] | undefined)?.length ? `proposed ${(d.proposed as string[]).join(', ')}` : 'no proposals'}`;
    case 'binding.verified':
      return `binding ${d.ok ? 'verified' : 'failed verification'}`;
    case 'issue.requested':
      return `${s(d.by)} asked for "${s(d.title)}" on ${channelName(s(d.channel))}`;
    case 'message.received':
      return `${s(d.author)} wrote on ${channelName(s(d.channel))}`;
    case 'message.answered':
      return d.action && d.action !== 'none'
        ? `factory answered and asked to ${s(d.action)}${d.accepted === false ? ' (refused)' : ''}`
        : d.replied
          ? 'factory answered'
          : 'factory read a message not meant for it';
    case 'watchdog.healed':
      return d.probe === 'outbox'
        ? `tracker writes retried (${s(d.revived)})`
        : `watchdog restarted the ${s(d.probe)}`;
    case 'watchdog.recovered':
      return `${s(d.probe)} back after ${Math.round(Number(d.down_ms) / 1000)} s`;
    case 'pr.refreshed':
      return d.outcome === 'pushed'
        ? 'pull request brought up to date with the default branch'
        : d.outcome === 'conflict'
          ? `pull request conflicts with the default branch (${((d.conflicts as string[] | undefined) ?? []).join(', ')})`
          : d.outcome === 'checks_failed'
            ? `pull request not refreshed: ${((d.failed as string[] | undefined) ?? []).join(', ')} failed`
            : 'pull request already up to date';
    case 'reminder.sent':
      return `reminder ${s(d.n)} of ${s(d.of)} sent (${label(s(d.state))})`;
    case 'follow_ups.checked':
      return Number(d.proposed)
        ? `proposed ${s(d.proposed)} follow-ups as an issue`
        : 'no follow-ups to propose';
    case 'message.posted':
      return `factory posted to ${((d.channels as string[] | undefined) ?? []).map(channelName).join(', ')}`;
    default:
      return e.type.replace(/[._]/g, ' ');
  }
}

export function Bar({ pct, tone }: { pct: number; tone?: 'good' | 'bad' | 'grey' }) {
  return (
    <div className="bar">
      <div className={tone ?? ''} style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} />
    </div>
  );
}

/**
 * Docs/decisions/0064: a spending limit in USD that can also be unlimited (null). Unchecking Unlimited starts from
 * `fallback`, the shipped default.
 */
export function CostField({
  text,
  value,
  fallback,
  onChange,
  step = 1,
  min = 0,
  hint,
  testId,
}: {
  text: string;
  value: number | null;
  fallback: number;
  onChange: (v: number | null) => void;
  step?: number;
  min?: number;
  hint?: string;
  testId?: string;
}) {
  const unlimited = value === null;
  return (
    <div className="field cost-field" data-testid={testId}>
      <label className="stack" style={{ gap: 6 }}>
        {text}
        <input
          className="input"
          type="number"
          min={min}
          step={step}
          disabled={unlimited}
          value={unlimited ? '' : value}
          placeholder={unlimited ? 'No reference' : undefined}
          aria-label={text}
          onChange={(e) => onChange(Number(e.target.value))}
        />
      </label>
      <label className="small ink-2 row" style={{ gap: 6, fontWeight: 400 }}>
        <input type="checkbox" checked={unlimited} onChange={() => onChange(unlimited ? fallback : null)} />
        No reference
      </label>
      {hint && (
        <span className="small muted" style={{ fontWeight: 400 }}>
          {hint}
        </span>
      )}
    </div>
  );
}

/** A limit for display: `$20.00`, or `unlimited` for null. */
export const limitText = (v: number | string | null | undefined): string =>
  v === null || v === undefined || v === 'Infinity' ? 'not set' : `$${Number(v).toFixed(2)}`;
