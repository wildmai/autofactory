// Section 5 of the spec is normative: names, types and constraints here must match it exactly.
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigserial,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });
const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const money = (name: string) => numeric(name, { precision: 10, scale: 4 });

export const provider = pgEnum('provider', ['github', 'linear']);
export const bindingStatus = pgEnum('binding_status', ['pending', 'verified', 'failed']);
export const workKind = pgEnum('work_kind', [
  'idea',
  'feature',
  'bug',
  'refactor',
  'docs',
  'ops',
  'question',
  'out_of_scope',
  'scheduled',
  'internal',
]);
export const workState = pgEnum('work_state', [
  'received',
  'triaging',
  'needs_info',
  'awaiting_human',
  'planning',
  'in_progress',
  'replanning',
  'accepting',
  'awaiting_approval',
  'done',
  'rejected',
  'escalated',
  'paused',
  'cancelled',
  'failed',
]);
export const taskState = pgEnum('task_state', [
  'pending',
  'ready',
  'running',
  'checking',
  'deciding',
  'accepted',
  'rework',
  'escalated',
  'failed',
  'cancelled',
  'superseded',
  // Docs/decisions/0080: a run deferred a call; the task waits for a person to approve or decline it.
  'held',
  'waiting',
]);
export const harnessKind = pgEnum('harness_kind', ['claude_code', 'codex']);
export const runKind = pgEnum('run_kind', [
  'worker',
  'supervisor',
  'reviewer',
  'jev_fallback',
  'test_run',
  'checker',
]);
export const runStatus = pgEnum('run_status', [
  'queued',
  'running',
  'succeeded',
  'failed',
  'timeout',
  'cancelled',
  'invalid_output',
  // Docs/decisions/0080: a call waits for a person; the task is held.
  'deferred',
]);
export const actAction = pgEnum('act_action', [
  'accept',
  'rework',
  'replan',
  'escalate',
  'abort',
  'retry',
  'recheck',
]);
export const findingStatus = pgEnum('finding_status', ['open', 'routed', 'fixed', 'unrouted']);
export const decidedBy = pgEnum('decided_by', ['rule', 'supervisor', 'human']);
export const judgeRoute = pgEnum('judge_route', ['auto', 'supervisor', 'human']);
export const judgeSource = pgEnum('judge_source', ['jev', 'llm_fallback', 'cache']);
export const outboxStatus = pgEnum('outbox_status', ['pending', 'sent', 'failed', 'dead', 'skipped']);

export const projects = pgTable('projects', {
  id: uuid('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  config: jsonb('config').notNull(),
  createdAt: tstz('created_at').notNull().defaultNow(),
  updatedAt: tstz('updated_at').notNull().defaultNow(),
});

export const secrets = pgTable('secrets', {
  id: uuid('id').primaryKey(),
  name: text('name').notNull().unique(),
  ciphertext: bytea('ciphertext').notNull(),
  createdAt: tstz('created_at').notNull().defaultNow(),
  rotatedAt: tstz('rotated_at'),
});

export const bindings = pgTable(
  'bindings',
  {
    id: uuid('id').primaryKey(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    provider: provider('provider').notNull(),
    externalRef: jsonb('external_ref').notNull(),
    status: bindingStatus('status').notNull().default('pending'),
    verification: jsonb('verification').notNull().default([]),
    verifiedAt: tstz('verified_at'),
    secretId: uuid('secret_id').references(() => secrets.id),
    webhookSecretId: uuid('webhook_secret_id').references(() => secrets.id),
    isStatusSource: boolean('is_status_source').notNull().default(false),
  },
  (t) => [unique().on(t.projectId, t.provider)],
);

export const workItems = pgTable(
  'work_items',
  {
    id: uuid('id').primaryKey(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id),
    provider: provider('provider').notNull(),
    externalId: text('external_id').notNull(),
    externalKey: text('external_key').notNull(),
    url: text('url').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    author: text('author').notNull(),
    labels: text('labels').array().notNull().default(sql`'{}'`),
    kind: workKind('kind'),
    state: workState('state').notNull().default('received'),
    riskFlags: text('risk_flags').array().notNull().default(sql`'{}'`),
    size: text('size'),
    parentWorkItemId: uuid('parent_work_item_id').references((): AnyPgColumn => workItems.id),
    triage: jsonb('triage'),
    // ADR 0108: historical cost reference, null means unspecified. Never limits execution.
    budgetUsd: money('budget_usd'),
    spentUsd: money('spent_usd').notNull().default('0'),
    pausedFrom: workState('paused_from'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique().on(t.projectId, t.provider, t.externalId),
    index('work_items_project_id_state_idx').on(t.projectId, t.state),
  ],
);

export const plans = pgTable(
  'plans',
  {
    id: uuid('id').primaryKey(),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id),
    version: integer('version').notNull(),
    body: jsonb('body').notNull(),
    runId: uuid('run_id'),
    active: boolean('active').notNull().default(true),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [unique().on(t.workItemId, t.version)],
);

export const tasks = pgTable(
  'tasks',
  {
    id: uuid('id').primaryKey(),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id),
    planId: uuid('plan_id')
      .notNull()
      .references(() => plans.id),
    key: text('key').notNull(),
    title: text('title').notNull(),
    roleId: text('role_id').notNull(),
    roleVersion: integer('role_version').notNull(),
    harness: harnessKind('harness').notNull(),
    dependsOn: text('depends_on').array().notNull().default(sql`'{}'`),
    acceptance: jsonb('acceptance').notNull(),
    allowedPaths: text('allowed_paths').array().notNull().default(sql`'{}'`),
    state: taskState('state').notNull().default('pending'),
    cycle: integer('cycle').notNull().default(1),
    sessionId: text('session_id'),
    branch: text('branch'),
    worktreePath: text('worktree_path'),
    lastFailureClass: text('last_failure_class'),
    sameFailureStreak: integer('same_failure_streak').notNull().default(0),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique().on(t.planId, t.key),
    index('tasks_work_item_id_state_idx').on(t.workItemId, t.state),
    index('tasks_pending_plan_idx').on(t.planId).where(sql`state = 'pending'`),
  ],
);

export const runs = pgTable(
  'runs',
  {
    id: uuid('id').primaryKey(),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id),
    taskId: uuid('task_id').references(() => tasks.id),
    kind: runKind('kind').notNull(),
    roleId: text('role_id').notNull(),
    roleVersion: integer('role_version').notNull(),
    harness: harnessKind('harness').notNull(),
    harnessVersion: text('harness_version').notNull(),
    cycle: integer('cycle'),
    argv: text('argv').array().notNull(),
    status: runStatus('status').notNull().default('queued'),
    exitCode: integer('exit_code'),
    sessionId: text('session_id'),
    startedAt: tstz('started_at'),
    endedAt: tstz('ended_at'),
    /** Docs/decisions/0085: the process that runs it, and until when its lease holds (renewed every 10 s). */
    leaseOwner: text('lease_owner'),
    leaseUntil: tstz('lease_until'),
    /** Docs/decisions/0085: a stop, replan or supersede asked for it to be killed, wherever it runs. */
    killRequestedAt: tstz('kill_requested_at'),
    usage: jsonb('usage'),
    transcriptPath: text('transcript_path'),
    output: jsonb('output'),
    outputValid: boolean('output_valid'),
    error: text('error'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('runs_task_id_created_at_idx').on(t.taskId, t.createdAt.desc()),
    index('runs_item_created_idx').on(t.workItemId, t.createdAt.desc()),
  ],
);

export const checks = pgTable('checks', {
  id: uuid('id').primaryKey(),
  taskId: uuid('task_id')
    .notNull()
    .references(() => tasks.id),
  cycle: integer('cycle').notNull(),
  name: text('name').notNull(),
  ok: boolean('ok').notNull(),
  summary: text('summary').notNull(),
  detail: jsonb('detail'),
  logPath: text('log_path'),
  createdAt: tstz('created_at').notNull().defaultNow(),
});

export const judgments = pgTable(
  'judgments',
  {
    id: uuid('id').primaryKey(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id),
    workItemId: uuid('work_item_id').references(() => workItems.id),
    taskId: uuid('task_id').references(() => tasks.id),
    checkpoint: text('checkpoint').notNull(),
    catalogVersion: integer('catalog_version').notNull(),
    modelRequested: text('model_requested').notNull(),
    modelResolved: text('model_resolved'),
    stateHash: text('state_hash').notNull(),
    request: jsonb('request').notNull(),
    answers: jsonb('answers').notNull(),
    route: judgeRoute('route').notNull(),
    source: judgeSource('source').notNull(),
    latencyMs: integer('latency_ms'),
    inputTokens: integer('input_tokens'),
    costUsd: money('cost_usd'),
    outcome: jsonb('outcome'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('judgments_project_created_idx').on(t.projectId, t.createdAt),
    index('judgments_checkpoint_created_at_idx').on(t.checkpoint, t.createdAt.desc()),
    uniqueIndex('judgments_cache')
      .on(t.checkpoint, t.catalogVersion, t.modelRequested, t.stateHash)
      .where(sql`source = 'jev'`),
  ],
);

export const decisions = pgTable('decisions', {
  id: uuid('id').primaryKey(),
  workItemId: uuid('work_item_id')
    .notNull()
    .references(() => workItems.id),
  taskId: uuid('task_id').references(() => tasks.id),
  cycle: integer('cycle'),
  action: actAction('action').notNull(),
  ruleId: text('rule_id'),
  reason: text('reason').notNull(),
  judgmentId: uuid('judgment_id').references(() => judgments.id),
  runId: uuid('run_id').references(() => runs.id),
  decidedBy: decidedBy('decided_by').notNull(),
  actor: text('actor'),
  createdAt: tstz('created_at').notNull().defaultNow(),
});

/** Problems one task found in another task's work, and reviewer findings (docs/decisions/0028). */
export const findings = pgTable(
  'findings',
  {
    id: uuid('id').primaryKey(),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id),
    /** The reporting task; null for the work item's checker (docs/decisions/0029). */
    taskId: uuid('task_id').references(() => tasks.id),
    runId: uuid('run_id').references(() => runs.id),
    cycle: integer('cycle').notNull(),
    severity: text('severity').notNull(),
    file: text('file').notNull(),
    line: integer('line'),
    title: text('title').notNull(),
    detail: text('detail').notNull(),
    criterionId: text('criterion_id'),
    ownerTaskId: uuid('owner_task_id').references(() => tasks.id),
    status: findingStatus('status').notNull().default('open'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [index('findings_work_item_id_status_idx').on(t.workItemId, t.status)],
);

export const roleVersions = pgTable(
  'role_versions',
  {
    roleId: text('role_id').notNull(),
    version: integer('version').notNull(),
    projectId: uuid('project_id').references(() => projects.id),
    spec: jsonb('spec').notNull(),
    prompt: text('prompt').notNull(),
    note: text('note').notNull(),
    createdBy: text('created_by').notNull(),
    published: boolean('published').notNull().default(false),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.roleId, t.version] })],
);

export const roles = pgTable('roles', {
  id: text('id').primaryKey(),
  currentVersion: integer('current_version').notNull(),
  archived: boolean('archived').notNull().default(false),
});

export const trackerLinks = pgTable(
  'tracker_links',
  {
    id: uuid('id').primaryKey(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id),
    provider: provider('provider').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: uuid('entity_id').notNull(),
    externalId: text('external_id').notNull(),
    externalNumber: text('external_number'),
    url: text('url'),
    lastSyncedHash: text('last_synced_hash'),
    lastSyncedAt: tstz('last_synced_at'),
  },
  (t) => [
    unique().on(t.provider, t.entityType, t.entityId),
    index('tracker_links_entity_idx').on(t.entityType, t.entityId),
  ],
);

export const outbox = pgTable(
  'outbox',
  {
    id: uuid('id').primaryKey(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id),
    provider: provider('provider').notNull(),
    op: text('op').notNull(),
    payload: jsonb('payload').notNull(),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    status: outboxStatus('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: tstz('next_attempt_at').notNull().defaultNow(),
    lastError: text('last_error'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('outbox_heads_idx')
      .on(t.projectId, t.provider, t.createdAt, t.id)
      .where(sql`status in ('pending','failed')`),
  ],
);

export const inboundEvents = pgTable('inbound_events', {
  id: uuid('id').primaryKey(),
  provider: provider('provider').notNull(),
  deliveryId: text('delivery_id').notNull().unique(),
  eventType: text('event_type').notNull(),
  payload: jsonb('payload').notNull(),
  receivedAt: tstz('received_at').notNull().defaultNow(),
  processedAt: tstz('processed_at'),
  error: text('error'),
});

export const commands = pgTable('commands', {
  id: uuid('id').primaryKey(),
  workItemId: uuid('work_item_id')
    .notNull()
    .references(() => workItems.id),
  sourceCommentId: text('source_comment_id').notNull().unique(),
  actor: text('actor').notNull(),
  command: text('command').notNull(),
  args: text('args').array().notNull().default(sql`'{}'`),
  accepted: boolean('accepted').notNull(),
  reason: text('reason'),
  createdAt: tstz('created_at').notNull().defaultNow(),
});

export const schedules = pgTable('schedules', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  name: text('name').notNull(),
  cron: text('cron').notNull(),
  timezone: text('timezone').notNull(),
  playbook: text('playbook').notNull(),
  issueTemplate: jsonb('issue_template').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  nextRunAt: tstz('next_run_at'),
  lastRunAt: tstz('last_run_at'),
});

export const events = pgTable(
  'events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    projectId: uuid('project_id').notNull(),
    workItemId: uuid('work_item_id'),
    taskId: uuid('task_id'),
    runId: uuid('run_id'),
    type: text('type').notNull(),
    data: jsonb('data').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('events_run_type_id_idx').on(t.runId, t.type, t.id).where(sql`run_id is not null`),
    index('events_project_id_id_idx').on(t.projectId, t.id),
    // Docs/decisions/0066: a work item's timeline (PDCA timing) reads its events in order.
    index('events_work_item_id_id_idx').on(t.workItemId, t.id),
    // Docs/decisions/0077: a task's ledger (Act, rework feedback, standstill, approvals) reads its events by type.
    index('events_task_id_type_idx').on(t.taskId, t.type, t.id),
  ],
);

/**
 * Docs/decisions/0048: what people decided on earlier issues that applies to later ones, distilled from their replies
 * and `/factory replan` notes. Numbered per project (P-1, P-2, ...); `/factory forget P-n` retires one.
 */
export const preferences = pgTable(
  'preferences',
  {
    id: uuid('id').primaryKey(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id),
    number: integer('number').notNull(),
    title: text('title').notNull(),
    decision: text('decision').notNull(),
    author: text('author').notNull(),
    workItemId: uuid('work_item_id').references(() => workItems.id),
    sourceCommentId: text('source_comment_id'),
    active: boolean('active').notNull().default(true),
    retiredBy: text('retired_by'),
    /** Docs/decisions/0082: why the weekly review retired it (`merged into P-12`, `superseded by P-9`). */
    retiredReason: text('retired_reason'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    retiredAt: tstz('retired_at'),
  },
  (t) => [unique('preferences_project_number').on(t.projectId, t.number)],
);

/**
 * Docs/decisions/0085: a lane's slots across processes (one liaison per conversation, a project's share of a queue,
 * the item's merge worktree). A job holds a free slot while it runs; its process renews the lease, and a slot whose
 * holder died lapses.
 */
export const laneLeases = pgTable(
  'lane_leases',
  {
    lane: text('lane').notNull(),
    slot: integer('slot').notNull(),
    owner: text('owner').notNull(),
    leaseUntil: tstz('lease_until').notNull(),
  },
  (t) => [primaryKey({ columns: [t.lane, t.slot] })],
);

/**
 * Docs/decisions/0083: a worker's wait. A blocked report with `wait` sets one; the schedules loop fires it at
 * `fire_at` (or `/factory wake` earlier) and the task's next run resumes the session with a note.
 */
export const timers = pgTable(
  'timers',
  {
    id: uuid('id').primaryKey(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id),
    runId: uuid('run_id'),
    sessionId: text('session_id'),
    fireAt: tstz('fire_at').notNull(),
    minutes: integer('minutes').notNull(),
    reason: text('reason').notNull(),
    /** pending | fired | cancelled */
    status: text('status').notNull().default('pending'),
    /** Who ended the wait early (`/factory wake`); null when the time was up. */
    firedBy: text('fired_by'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    firedAt: tstz('fired_at'),
    /** When a run took the wake-up note. */
    resumedAt: tstz('resumed_at'),
  },
  (t) => [
    index('timers_status_fire_at_idx').on(t.status, t.fireAt),
    index('timers_task_id_idx').on(t.taskId),
  ],
);

/**
 * Docs/decisions/0080: a tool call a role's ask rules held for a person. `pending` until someone allows or denies it
 * (`allowed`, `denied`), or the task ends first (`cancelled`). Decided rows of a session go to the hook of every later
 * run of that session.
 */
export const toolApprovals = pgTable(
  'tool_approvals',
  {
    id: uuid('id').primaryKey(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id),
    /** The run that deferred the call. */
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id),
    sessionId: text('session_id').notNull(),
    toolUseId: text('tool_use_id').notNull(),
    tool: text('tool').notNull(),
    input: jsonb('input').notNull(),
    /** The ask rule the call matched, for people to read. */
    rule: text('rule'),
    status: text('status').notNull().default('pending'),
    decidedBy: text('decided_by'),
    reason: text('reason'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    decidedAt: tstz('decided_at'),
  },
  (t) => [
    unique('tool_approvals_call').on(t.sessionId, t.toolUseId),
    index('tool_approvals_task_idx').on(t.taskId),
  ],
);

/** Docs/decisions/0054: the chat thread that belongs to a work item, one per channel. */
export const channelThreads = pgTable(
  'channel_threads',
  {
    id: uuid('id').primaryKey(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id),
    channel: text('channel').notNull(),
    chatId: text('chat_id').notNull(),
    rootMessageId: text('root_message_id').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('channel_threads_item').on(t.workItemId, t.channel),
    unique('channel_threads_root').on(t.channel, t.chatId, t.rootMessageId),
  ],
);

/**
 * Docs/decisions/0054: every chat message in or out, in one ledger with the work item it belongs to. Inbound rows are
 * deduplicated by the channel's message id; outbound rows by the idempotency key sent with them.
 */
export const channelMessages = pgTable(
  'channel_messages',
  {
    id: uuid('id').primaryKey(),
    projectId: uuid('project_id').references(() => projects.id),
    workItemId: uuid('work_item_id').references(() => workItems.id),
    channel: text('channel').notNull(),
    direction: text('direction').notNull(),
    chatId: text('chat_id').notNull(),
    messageId: text('message_id'),
    rootMessageId: text('root_message_id'),
    authorId: text('author_id'),
    authorName: text('author_name'),
    text: text('text').notNull(),
    idempotencyKey: text('idempotency_key'),
    /** received, ignored (and why), handled; queued, sent, failed. */
    status: text('status').notNull(),
    note: text('note'),
    /**
     * Docs/decisions/0079: a message for the liaison is `waiting` until one liaison run answers it together with every
     * other message waiting in the same conversation, then `answered`. Null for messages the liaison never reads.
     */
    liaison: text('liaison'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('channel_messages_message').on(t.channel, t.messageId),
    unique('channel_messages_key').on(t.channel, t.idempotencyKey),
    index('channel_messages_work_item_idx').on(t.workItemId),
  ],
);

/**
 * Docs/decisions/0074: command checks that passed, by the git tree they ran on. The same command on the same tree
 * passes again, so a task's checks are not repeated on the integration branch, and bisect skips probed commits.
 */
export const checkCache = pgTable(
  'check_cache',
  {
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id),
    tree: text('tree').notNull(),
    command: text('command').notNull(),
    summary: text('summary').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.tree, t.command] })],
);

/** Docs/decisions/0076: a harness account out of usage, until when; read on start so a restart still waits. */
export const harnessLimits = pgTable('harness_limits', {
  harness: text('harness').primaryKey(),
  until: tstz('until').notNull(),
  updatedAt: tstz('updated_at').notNull().defaultNow(),
});
