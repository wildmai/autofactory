// Markdown renderers shared by GitHub and Linear (section 7.4, comment format).

export type MarkerAttrs = Record<string, string | number>;

/** First line of every factory comment; lets comment.upsert find and edit it, and people see what it is. */
export function marker(kind: string, attrs: MarkerAttrs = {}): string {
  const parts = Object.entries(attrs).map(([k, v]) => `${k}=${String(v).replace(/\s+/g, '_')}`);
  return `<!-- factory:v1 kind=${kind}${parts.length ? ` ${parts.join(' ')}` : ''} -->`;
}

export function parseMarker(body: string): { kind: string; attrs: Record<string, string> } | null {
  const m = body.match(/^<!-- factory:v1 ([^>]*) -->/);
  if (!m) return null;
  const attrs: Record<string, string> = {};
  for (const pair of m[1]!.trim().split(/\s+/)) {
    const i = pair.indexOf('=');
    if (i > 0) attrs[pair.slice(0, i)] = pair.slice(i + 1);
  }
  const { kind, ...rest } = attrs;
  return kind ? { kind, attrs: rest } : null;
}

/**
 * The factory wrote this comment. With a personal token the factory posts as a person, not a bot account, so the
 * author alone cannot tell its comments from human ones (docs/decisions/0011).
 */
export const isFactoryComment = (body: string): boolean => parseMarker(body) !== null;

/** One factory installation: its database (its run history) and a name people recognize (docs/decisions/0033). */
export type FactoryInstance = { id: string; name: string };
export type Claim = { instance: string; name: string; commentId: string; author: string; createdAt: string };

/**
 * Docs/decisions/0033: a factory claims an issue with its picked-up comment (`claim=<id>` in the marker), or, for
 * an item picked up before claims existed, with this comment. The earliest claim wins.
 */
export function renderClaim(i: FactoryInstance): string {
  return [
    marker('claim', { instance: i.id, name: i.name }),
    `**Factory** \`${i.name}\` works on this issue. When several factories watch this repository, the earliest claim wins and the others leave the issue alone.`,
  ].join('\n');
}

/** What a factory leaves of its picked-up comment when another factory's claim came first. */
export function renderYield(p: { externalKey: string; name: string; owner: string }): string {
  return [
    marker('status', { item: p.externalKey, step: 'yielded' }),
    `**Factory** \`${p.name}\` leaves ${p.externalKey} to factory \`${p.owner}\`, which claimed it first.`,
  ].join('\n');
}

/** Claims among the comments, earliest first (creation time, then comment id, so every factory sees one order). */
export function claimsOf(
  comments: Array<{ id: string; author: string; body: string; createdAt: string }>,
): Claim[] {
  const out: Claim[] = [];
  for (const c of comments) {
    const m = parseMarker(c.body);
    const instance = m?.kind === 'claim' ? m.attrs.instance : m?.attrs.claim;
    if (!m || !instance) continue;
    out.push({
      instance,
      name: m.attrs.name ?? m.attrs.by ?? instance,
      commentId: c.id,
      author: c.author,
      createdAt: c.createdAt,
    });
  }
  const byId = (a: string, b: string) =>
    /^\d+$/.test(a) && /^\d+$/.test(b) ? Number(a) - Number(b) : a < b ? -1 : a > b ? 1 : 0;
  return out.sort((a, b) =>
    a.createdAt === b.createdAt ? byId(a.commentId, b.commentId) : a.createdAt < b.createdAt ? -1 : 1,
  );
}

const PHASE_LABEL = { plan: 'Plan', do: 'Do', check: 'Check', act: 'Act' } as const;
export type Phase = keyof typeof PHASE_LABEL;

export type TriageSummary = {
  kind: string;
  readiness: number;
  size: string | null;
  highRisk: boolean;
  route: 'auto' | 'supervisor' | 'human';
  reason: string;
};

const ROUTED = {
  auto: 'routed automatically',
  supervisor: 'routed by the supervisor',
  human: 'waiting for a person to confirm the type',
} as const;

/** What triage led to, for the picked-up comment's first line; a plan is the default. */
const NEXT: Record<string, string> = {
  needs_info: 'Questions follow here; a plan comes once they are answered.',
  awaiting_human: 'A plan follows once a person confirms the type.',
  rejected: 'It will not be worked on; the reason follows here.',
};

/** The picked-up comment; after triage (scenario 3) the same comment is edited to show the result. */
export function renderPickedUp(p: {
  externalKey: string;
  consoleUrl?: string | null;
  triage?: TriageSummary | null;
  /** The work item's state after triage. */
  state?: string | null;
  /** The factory that holds the issue (docs/decisions/0033); kept on every edit of the comment. */
  claim?: FactoryInstance | null;
}): string {
  const t = p.triage;
  return [
    marker('status', {
      item: p.externalKey,
      step: 'picked_up',
      ...(p.claim ? { claim: p.claim.id, by: p.claim.name } : {}),
    }),
    t
      ? `**Factory:** picked up ${p.externalKey}. ${NEXT[p.state ?? ''] ?? 'A plan follows here.'}`
      : `**Factory:** picked up ${p.externalKey}. Triage and a plan follow here.`,
    t
      ? `\n**Triage:** ${t.kind} · readiness ${t.readiness}/5${t.size ? ` · size ${t.size}` : ''} · ${t.highRisk ? 'high risk' : 'no risk flags'} (${ROUTED[t.route]})\n> ${t.reason.replace(/\n+/g, ' ').slice(0, 400)}`
      : '',
    p.consoleUrl ? `\n[Open in the console](${p.consoleUrl})` : '',
    '',
    'Steer with `/factory pause`, `/factory replan <note>` or `/factory stop`.',
  ]
    .filter((l) => l !== '')
    .join('\n');
}

export type PlanTaskLine = {
  key: string;
  title: string;
  role: string;
  harness: string;
  ref?: string | null;
  done: boolean;
  dependsOn: string[];
  /** Where an unfinished task stands (`running · cycle 2`), shown after it. */
  status?: string | null;
};

export function renderPlanComment(p: {
  version: number;
  summary: string;
  tasks: PlanTaskLine[];
  dueOn: string | null;
  risks: string[];
}): string {
  const lines = [
    marker('plan', { version: p.version }),
    `### Factory plan v${p.version}`,
    '',
    p.summary,
    '',
    ...p.tasks.map((t) => {
      const deps = t.dependsOn.length ? ` · after ${t.dependsOn.join(', ')}` : '';
      const status = !t.done && t.status ? ` · _${t.status}_` : '';
      return `- [${t.done ? 'x' : ' '}] **${t.key}** ${t.title} — ${t.role} on ${t.harness}${t.ref ? ` (${t.ref})` : ''}${deps}${status}`;
    }),
  ];
  if (p.dueOn) lines.push('', `Due ${p.dueOn}.`);
  if (p.risks.length) lines.push('', '**Risks**', ...p.risks.map((r) => `- ${r}`));
  return lines.join('\n');
}

export function renderPhaseComment(p: {
  taskKey: string;
  taskTitle: string;
  cycle: number;
  phase: Phase;
  lines: string[];
}): string {
  return [
    marker('phase', { task: p.taskKey, cycle: p.cycle, phase: p.phase }),
    `**${p.taskKey} · ${p.taskTitle}** — cycle ${p.cycle} · ${PHASE_LABEL[p.phase]}`,
    '',
    ...p.lines,
  ].join('\n');
}

/** The awaiting-approval comment; the final `step=done` comment comes after approval or merge. */
export function renderDone(p: {
  externalKey: string;
  prUrl: string | null;
  summary: string;
  /** The factory merges the PR itself (docs/decisions/0024). */
  autoMerge?: boolean;
}): string {
  return [
    marker('status', { item: p.externalKey, step: 'ready_for_review' }),
    p.autoMerge
      ? `**Factory:** work on ${p.externalKey} is done; the factory is merging the pull request.`
      : `**Factory:** work on ${p.externalKey} is ready for review.`,
    '',
    p.summary,
    p.prUrl ? `\nPull request: ${p.prUrl}` : '',
    '',
    p.autoMerge
      ? 'If GitHub refuses the merge, merge it yourself or ask for changes with `/factory replan <note>`.'
      : 'Approve with `/factory approve`, or ask for changes with `/factory replan <note>`.',
  ]
    .filter((l) => l !== '')
    .join('\n');
}

/** Enough of a failed check's output to recognize the failure; the full log stays in the console. */
const ESCALATION_TAIL_LINES = 12;

export function renderEscalation(p: {
  externalKey: string;
  reason: string;
  questions: string[];
  stepId: string;
  /** The task cycle's failed checks, so the reader can tell retry from replan without opening the console. */
  failedChecks?: Array<{ name: string; summary: string; tail: string | null }>;
}): string {
  const checks = p.failedChecks ?? [];
  return [
    marker('escalation', { item: p.externalKey, step: p.stepId }),
    `**Factory needs a person:** ${p.reason}`,
    ...(p.questions.length ? ['', ...p.questions.map((q) => `- ${q}`)] : []),
    ...(checks.length
      ? [
          '',
          '**Failed checks**',
          ...checks.flatMap((c) => [
            `- \`${c.name}\`: ${c.summary}`,
            ...(c.tail
              ? [
                  '  ```',
                  ...c.tail
                    .split('\n')
                    .slice(-ESCALATION_TAIL_LINES)
                    .map((l) => `  ${l}`),
                  '  ```',
                ]
              : []),
          ]),
        ]
      : []),
    '',
    'Reply with one of:',
    '- `/factory retry`: run the escalated task again.',
    '- `/factory replan <note>`: plan the rest of the work again, with your note.',
    '- `/factory approve`: accept the escalated task as it is and let the plan finish. It is refused when the run or a required check failed.',
    '- `/factory stop`: stop work on this issue.',
  ].join('\n');
}

export function renderTaskIssueBody(p: {
  parentRef: string;
  goal: string;
  criteria: Array<{ id: string; text: string }>;
  blockedBy: string[];
  allowedPaths: string[];
}): string {
  return [
    marker('task'),
    `Part of ${p.parentRef}.`,
    '',
    p.goal,
    '',
    '**Acceptance criteria**',
    ...p.criteria.map((c) => `- [ ] ${c.id}: ${c.text}`),
    ...(p.allowedPaths.length
      ? ['', `Allowed paths: ${p.allowedPaths.map((x) => `\`${x}\``).join(', ')}`]
      : []),
    ...(p.blockedBy.length ? ['', ...p.blockedBy.map((b) => `Blocked by ${b}`)] : []),
  ].join('\n');
}

export function renderPrBody(p: {
  issueRef: string;
  summary: string;
  tasks: Array<{ title: string; ref: string | null }>;
  /** Minor findings the factory did not act on (docs/decisions/0028). */
  minorFindings?: Array<{ title: string; file: string; line: number | null }>;
  /** Criteria the checker proved but Jev judged below the auto threshold (docs/decisions/0029). */
  uncertain?: Array<{ id: string; text: string }>;
}): string {
  const minor = p.minorFindings ?? [];
  const uncertain = p.uncertain ?? [];
  return [
    marker('pr'),
    `Closes ${p.issueRef}`,
    '',
    p.summary,
    '',
    '**Tasks**',
    ...p.tasks.map((t) => `- ${t.title}${t.ref ? ` (${t.ref})` : ''}`),
    '',
    ...(minor.length
      ? [
          '**Known minor findings**',
          ...minor.map((f) => `- ${f.title} (\`${f.file}${f.line === null ? '' : `:${f.line}`}\`)`),
          '',
        ]
      : []),
    ...(uncertain.length
      ? [
          // The checker reported these met and the checks passed; only the second judgment was unsure (0123).
          '**Judged uncertain** (the checker reported these met, but the independent judgment was not sure: a person should check them before merging)',
          ...uncertain.map((c) => `- ${c.id}: ${c.text}`),
          '',
        ]
      : []),
    '_Opened by the software factory. A person merges._',
  ].join('\n');
}
