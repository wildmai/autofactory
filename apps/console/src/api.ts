// Thin client for the orchestrator API (section 13.1). Types mirror the JSON the routes return.
import { QueryClient, useQuery } from '@tanstack/react-query';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) throw new ApiError(res.status, (json as { error?: string } | null)?.error ?? res.statusText);
  return json as T;
}

export const queryClient = new QueryClient({
  defaultOptions: {
    // Live data comes from the stream; refetch at most every 30 s (13.2).
    queries: {
      staleTime: 30_000,
      refetchInterval: 30_000,
      retry: (n, err) => !(err instanceof ApiError && err.status === 401) && n < 2,
    },
  },
});

export type WorkState =
  | 'received'
  | 'triaging'
  | 'needs_info'
  | 'awaiting_human'
  | 'planning'
  | 'in_progress'
  | 'replanning'
  | 'accepting'
  | 'awaiting_approval'
  | 'escalated'
  | 'paused'
  | 'done'
  | 'rejected'
  | 'cancelled'
  | 'failed';

export type Binding = {
  id: string;
  provider: 'github' | 'linear';
  status: string;
  externalRef: Record<string, unknown>;
  verification: Array<{
    check: string;
    ok: boolean;
    detail: string;
    fix: string | null;
    warning?: boolean;
  }> | null;
  verifiedAt: string | null;
};
export type Project = { id: string; slug: string; name: string; config: Config; bindings: Binding[] };
// biome-ignore lint/suspicious/noExplicitAny: factory.yaml-equivalent document, edited field by field
export type Config = Record<string, any>;

export type BoardCard = {
  stage: 'Triage' | 'Plan' | 'Do' | 'Check' | 'Act' | null;
  agents: string;
  cycle: number;
  live: boolean;
  flag: string | null;
  tone: 'warn' | 'fail' | 'run' | 'idle' | null;
};
export type WorkItem = {
  id: string;
  projectId: string;
  provider: 'github' | 'linear';
  externalKey: string;
  externalId: string;
  url: string;
  title: string;
  body: string;
  kind: string | null;
  state: WorkState;
  size: string | null;
  riskFlags: string[];
  /** Null: unlimited (docs/decisions/0064). */
  budgetUsd: string | null;
  spentUsd: string;
  triage: { reason?: string; readiness?: number } | null;
  createdAt: string;
  updatedAt: string;
  board: BoardCard | null;
};
export type Task = {
  id: string;
  key: string;
  title: string;
  roleId: string;
  roleVersion: number;
  harness: 'claude_code' | 'codex';
  state: string;
  cycle: number;
  dependsOn: string[];
  acceptance: Array<{ id: string; text: string }>;
  branch: string | null;
  worktreePath: string | null;
  updatedAt: string;
};
export type Run = {
  id: string;
  taskId: string | null;
  kind: string;
  roleId: string;
  roleVersion: number;
  harness: 'claude_code' | 'codex';
  cycle: number | null;
  status: string;
  sessionId: string | null;
  startedAt: string | null;
  endedAt: string | null;
  usage: { cost_usd?: number; incomplete?: boolean; cost_known?: boolean } | null;
  output: Record<string, unknown> | null;
  error: string | null;
};
export type Check = {
  id: string;
  taskId: string;
  cycle: number;
  name: string;
  ok: boolean;
  summary: string;
  detail?: { skipped?: boolean; status?: string } | null;
  createdAt: string;
};
export type Judgment = {
  id: string;
  taskId: string | null;
  checkpoint: string;
  answers: Record<
    string,
    { noul?: number; choice?: string; probabilities?: Record<string, number> | number[]; score?: number }
  >;
  request: { state?: { criterion?: { id: string; text: string } } };
  modelRequested: string;
  source: string;
  route: string;
  createdAt: string;
};
export type Decision = {
  id: string;
  taskId: string | null;
  cycle: number | null;
  action: string;
  ruleId: string | null;
  reason: string;
  decidedBy: string;
  createdAt: string;
};
export type TrackerLink = {
  entityType: string;
  entityId: string;
  externalId: string;
  externalNumber: string | null;
  url: string | null;
};
export type WorkItemDetail = {
  item: WorkItem;
  plan: { id: string; version: number; body: { summary: string; risks: string[] }; createdAt: string } | null;
  tasks: Task[];
  taskTodos?: Array<{
    id: number;
    taskId: string;
    type: string;
    data: {
      cycle?: number;
      strategy?: string;
      attempt?: number;
      correcting?: boolean;
      errors?: string[];
      key?: string;
      commit?: string;
      plan?: {
        tasks: Array<{
          key: string;
          title: string;
          goal: string;
          acceptance: Array<{ id: string; text: string }>;
        }>;
      };
      review?: { summary: string };
      error?: string;
    };
  }>;
  runs: Run[];
  checks: Check[];
  judgments: Judgment[];
  decisions: Decision[];
  trackerLinks: TrackerLink[];
  findings: Finding[];
};
/** A problem one task found in another task's work (docs/decisions/0028). */
export type Finding = {
  id: string;
  taskId: string | null;
  cycle: number;
  severity: 'blocker' | 'major' | 'minor';
  file: string;
  line: number | null;
  title: string;
  detail: string;
  ownerTaskId: string | null;
  status: 'open' | 'routed' | 'fixed' | 'unrouted';
  createdAt: string;
};
export type FactoryEvent = {
  id: number;
  projectId: string;
  workItemId: string | null;
  taskId: string | null;
  runId: string | null;
  type: string;
  data: Record<string, unknown>;
  createdAt: string;
  key?: string | null;
};
export type Metrics = {
  activeItems: number;
  stages: number;
  agents: Record<'claude_code' | 'codex', { running: number; slots: number; version: string | null }>;
  awaiting: { total: number; approvals: number; decisions: number };
  spendToday: number;
  /** Null: unlimited (docs/decisions/0064). */
  dailyCap: number | null;
  firstPass: { accepted: number; total: number; pct: number | null };
  jev: { today: number; fallbacks: number; p50Ms: number | null };
  intakePaused: boolean;
  roles: Array<{
    id: string;
    settled: number;
    firstPassPct: number | null;
    avgCycles: number;
    costUsd: number;
  }>;
};
export type Attention = {
  kind: 'work_item' | 'outbox' | 'harness';
  harness?: 'claude_code' | 'codex';
  workItemId?: string;
  projectId: string;
  key?: string;
  title?: string;
  state?: WorkState;
  reason: string | null;
  op?: string;
  outboxId?: string;
  since: string;
};
export type RoleSpec = {
  id: string;
  name: string;
  group: 'control' | 'worker';
  description: string;
  harness: 'claude_code' | 'codex';
  model: string | null;
  prompt_file: string;
  workspace: 'worktree' | 'readonly_checkout' | 'container';
  permissions: { claude: { permission_mode: string }; codex: { sandbox: string } };
  /** ask: calls a person approves first (docs/decisions/0080); absent in older role versions. */
  tools: { allow: string[]; deny: string[]; ask?: string[] };
  skills: string[];
  mcp_servers: string[];
  /** max_cost_usd is a historical cost reference; null means unspecified (ADR 0108). */
  budget: { max_minutes: number; max_cost_usd: number | null };
  output_schema: string;
};
export type RoleVersion = {
  roleId: string;
  version: number;
  spec: RoleSpec;
  prompt: string;
  note: string;
  createdBy: string;
  published: boolean;
  createdAt: string;
  settled?: number;
  firstPassPct?: number | null;
};
export type Role = {
  id: string;
  currentVersion: number;
  current: RoleVersion;
  draft: RoleVersion | null;
  versions: number;
};
export type Skill = { name: string; description: string; source: 'library' | 'harness' };
export type McpServer = { name: string; description: string; command: string };
export type Harness = {
  kind: 'claude_code' | 'codex';
  version: string | null;
  pinned: string | null;
  slots: number | null;
  running: number;
  available: boolean;
};
export type CatalogEntry = {
  id: string;
  version: number;
  model: string;
  questions: Array<{ name: string; type: string }>;
  last7Days: number;
  overrides: number;
};

export const HARNESS_NAME = { claude_code: 'Claude Code', codex: 'Codex' } as const;

export const useProjects = () =>
  useQuery({ queryKey: ['projects'], queryFn: () => api<Project[]>('GET', '/api/projects') });
export const useHealth = () =>
  useQuery({
    queryKey: ['health'],
    queryFn: () => api<{ ok: boolean; harnesses: Record<string, string> }>('GET', '/health'),
  });
export type BoardItem = Pick<
  WorkItem,
  'id' | 'provider' | 'externalKey' | 'title' | 'kind' | 'createdAt' | 'spentUsd' | 'board'
>;
export const useBoard = (projectId: string | undefined, connected: boolean) =>
  useQuery({
    queryKey: ['work-items', projectId, 'board'],
    refetchInterval: connected ? 120_000 : 30_000,
    queryFn: () => api<BoardItem[]>('GET', `/api/projects/${projectId}/work-items?view=board`),
    enabled: !!projectId,
  });
export const HISTORY_PAGE_SIZE = 50;
type HistoryItem = Pick<
  WorkItem,
  'id' | 'externalKey' | 'title' | 'kind' | 'state' | 'spentUsd' | 'updatedAt'
>;
export const useHistoryPage = (projectId: string | undefined, offset: number, search: string) =>
  useQuery({
    queryKey: ['work-items', projectId, 'history', offset, search],
    queryFn: () =>
      api<{ items: HistoryItem[]; hasMore: boolean }>(
        'GET',
        `/api/projects/${projectId}/work-items?view=history&limit=${HISTORY_PAGE_SIZE}&offset=${offset}&q=${encodeURIComponent(search)}`,
      ),
    enabled: !!projectId,
  });
export const useWorkItem = (id: string) =>
  useQuery({
    queryKey: ['work-item', id],
    queryFn: () => api<WorkItemDetail>('GET', `/api/work-items/${id}`),
  });
export const useMetrics = (projectId: string | undefined, connected: boolean) =>
  useQuery({
    queryKey: ['metrics', projectId],
    refetchInterval: connected ? 120_000 : 30_000,
    queryFn: () => api<Metrics>('GET', `/api/metrics?project=${projectId}`),
    enabled: !!projectId,
  });
export const useAttention = () =>
  useQuery({ queryKey: ['attention'], queryFn: () => api<Attention[]>('GET', '/api/attention') });
/** A tool call a role was refused, waiting for a person to allow or dismiss it (docs/decisions/0037). */
export type ToolRequest = {
  role: string;
  roleName: string;
  rule: string;
  tool: string;
  detail: string;
  count: number;
  lastAt: string;
  itemKey: string | null;
  taskKey: string | null;
  blockedBy: string[];
  /** The role already allows the rule: the refusal came from outside the factory (docs/decisions/0038). */
  allowedByRole: boolean;
  /** Deny and ask rules in Claude Code's own settings files on the factory's computer that match the call. */
  elsewhere: Array<{ file: string; kind: 'deny' | 'ask'; rule: string }>;
};
/** Docs/decisions/0080: a tool call held for a person's approval. */
export type ToolApproval = {
  id: string;
  workItemId: string;
  itemKey: string;
  itemTitle: string;
  taskKey: string;
  role: string;
  tool: string;
  call: string;
  ref: string;
  rule: string | null;
  createdAt: string;
};
export const useToolApprovals = (projectId: string | undefined) =>
  useQuery({
    queryKey: ['tool-approvals', projectId],
    queryFn: () => api<ToolApproval[]>('GET', `/api/tool-approvals?project=${projectId}`),
    enabled: !!projectId,
  });
export const useToolRequests = (projectId: string | undefined) =>
  useQuery({
    queryKey: ['tool-requests', projectId],
    queryFn: () => api<ToolRequest[]>('GET', `/api/tool-requests?project=${projectId}`),
    enabled: !!projectId,
  });
export const useEvents = (projectId: string | undefined, workItem?: string, limit = 20) =>
  useQuery({
    queryKey: ['events', projectId, workItem ?? null, limit],
    queryFn: () =>
      api<FactoryEvent[]>(
        'GET',
        `/api/events?limit=${limit}${projectId ? `&project=${projectId}` : ''}${workItem ? `&work_item=${workItem}` : ''}`,
      ),
  });
export const useRoles = () =>
  useQuery({ queryKey: ['roles'], queryFn: () => api<Role[]>('GET', '/api/roles') });
export const useRoleVersions = (id: string) =>
  useQuery({
    queryKey: ['role-versions', id],
    queryFn: () => api<RoleVersion[]>('GET', `/api/roles/${id}/versions`),
  });
export const useSkills = (harness: RoleSpec['harness']) =>
  useQuery({
    queryKey: ['skills', harness],
    queryFn: () => api<Skill[]>('GET', `/api/skills?harness=${harness}`),
  });
export const useMcp = () =>
  useQuery({ queryKey: ['mcp'], queryFn: () => api<McpServer[]>('GET', '/api/mcp-servers') });
export const useHarnesses = (projectId: string | undefined) =>
  useQuery({
    queryKey: ['harnesses', projectId],
    queryFn: () => api<Harness[]>('GET', `/api/harnesses${projectId ? `?project=${projectId}` : ''}`),
  });
export const useCatalog = (projectId: string | undefined) =>
  useQuery({
    queryKey: ['catalog', projectId],
    queryFn: () =>
      api<CatalogEntry[]>('GET', `/api/judgments/catalog${projectId ? `?project=${projectId}` : ''}`),
  });

/** One message of a work item's conversation, on whichever channels it travelled (docs/decisions/0058). */
export type ConversationEntry =
  | {
      id: string;
      from: 'factory';
      text: string;
      at: string;
      deliveries: Array<{ channel: string; status: string; note: string | null }>;
    }
  | {
      id: string;
      from: 'person';
      channel: string;
      author: string;
      text: string;
      at: string;
      note: string | null;
    };

/** Docs/decisions/0084: how loud the factory was over the last days. */
export type NoiseReport = {
  days: number;
  items: number;
  messages: { total: number; perItem: number | null; comments: number; issues: number; chat: number };
  asks: { total: number; answered: number; pct: number | null };
  reminders: { sent: number; answered: number };
  proactive: Array<{
    feature: 'follow_ups' | 'main_health';
    on: boolean;
    quiet: boolean;
    wanted: number;
    unwanted: number;
    open: number;
  }>;
};

export const useNoise = (projectId: string | undefined) =>
  useQuery({
    queryKey: ['noise', projectId],
    queryFn: () => api<NoiseReport>('GET', `/api/projects/${projectId}/noise`),
    enabled: !!projectId,
  });

/** Docs/decisions/0048, 0082: a project preference, active or retired. */
export type Preference = {
  id: string;
  number: number;
  title: string;
  decision: string;
  author: string;
  active: boolean;
  retiredBy: string | null;
  retiredReason: string | null;
  createdAt: string;
  retiredAt: string | null;
};

export const usePreferences = (projectId: string | undefined) =>
  useQuery({
    queryKey: ['preferences', projectId],
    queryFn: () => api<Preference[]>('GET', `/api/projects/${projectId}/preferences`),
    enabled: !!projectId,
  });

// Under the work item's key, so every live event about the item refreshes it.
export const useConversation = (workItemId: string) =>
  useQuery({
    queryKey: ['work-item', workItemId, 'conversation'],
    queryFn: () => api<ConversationEntry[]>('GET', `/api/work-items/${workItemId}/conversation`),
  });

/** Docs/decisions/0060: the project's conversation that names no work item (Ask the factory). */
export const useProjectConversation = (projectId: string | undefined) =>
  useQuery({
    queryKey: ['project', projectId, 'conversation'],
    queryFn: () => api<ConversationEntry[]>('GET', `/api/projects/${projectId}/conversation`),
    enabled: !!projectId,
  });

/** Asks the factory about the project, or for new work, as the console's operator. */
export const ask = (projectId: string, text: string, messageId: string) =>
  api<{ result: 'asked' | 'duplicate' }>('POST', `/api/projects/${projectId}/messages`, { text, messageId });

/** Answers the factory, or sends `/factory` commands, on a work item as the console's operator. */
export const reply = (workItemId: string, text: string, messageId: string) =>
  api<{ result: 'comment' | 'commands' | 'duplicate' }>('POST', `/api/work-items/${workItemId}/messages`, {
    text,
    messageId,
  });

/** Opens an issue on the project's tracker; `requestId` makes a retry open one issue. */
export const openIssue = (projectId: string, input: { title: string; body: string; requestId: string }) =>
  api<{ requestId: string; provider: 'github' | 'linear'; duplicate: boolean }>(
    'POST',
    `/api/projects/${projectId}/issues`,
    input,
  );

/** Where a new issue goes: GitHub when the project has it, else Linear (as the factory's own issues do). */
export function issueTarget(
  project: Project | null | undefined,
): { provider: 'github' | 'linear'; name: string } | null {
  if (!project) return null;
  const b = project.config.bindings ?? {};
  const provider = b.github ? 'github' : b.linear ? 'linear' : null;
  if (!provider || !project.bindings.some((x) => x.provider === provider)) return null;
  return provider === 'github'
    ? { provider, name: `${b.github.owner}/${b.github.repo}` }
    : { provider, name: `team ${b.linear.team_key}` };
}

export const command = (workItemId: string, cmd: string, args: string[] = []) =>
  api<{ id: string; accepted: boolean }>('POST', `/api/work-items/${workItemId}/commands`, {
    command: cmd,
    args,
  });

export function money(n: number | string | null | undefined): string {
  return `$${Number(n ?? 0).toFixed(2)}`;
}

export function since(iso: string | null | undefined, to: number = Date.now()): string {
  if (!iso) return '';
  const s = Math.max(0, Math.round((to - Date.parse(iso)) / 1000));
  if (s < 60) return s < 10 ? 'Just now' : `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d`;
}

export function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// docs/decisions/0016: environment checks and recent log lines.
export type EnvCheck = {
  id: string;
  label: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
  fix: string | null;
};
export type SystemInfo = {
  version: string;
  node: string;
  home: string;
  configDir: string;
  database: string;
  publicUrl: string | null;
  logs: { level: string; format: string; file: string | null };
  harnesses: Record<string, string>;
  channels: { feishu: boolean };
  checks: EnvCheck[];
};
export type LogRecord = {
  seq: number;
  time: string;
  level: number;
  levelName: string;
  msg: string;
  [field: string]: unknown;
};

export const useSystem = () =>
  useQuery({ queryKey: ['system'], queryFn: () => api<SystemInfo>('GET', '/api/system') });

/** The sign-in link `factory start` prints is `/#token=…`: exchange it for a session and drop it from the URL. */
export async function signInFromLink(): Promise<void> {
  const m = /^#token=([^&]+)/.exec(window.location.hash);
  if (!m) return;
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
  try {
    await api('POST', '/api/session', { token: decodeURIComponent(m[1]!) });
  } catch {
    // A wrong or old link: the sign-in form shows next.
  }
}
