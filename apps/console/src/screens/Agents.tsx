// Agent roles (`/agents/:roleId?`): runtime, prompt, skills, tool rules, MCP servers, budget, schema and version
// history. Edits become a draft version; publish makes it current; running tasks keep the version they started with.
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';
import {
  type FactoryEvent,
  HARNESS_NAME,
  type Role,
  type RoleSpec,
  type RoleVersion,
  api,
  clock,
  queryClient,
  useMcp,
  useRoleVersions,
  useRoles,
  useSkills,
} from '../api';
import { useProject } from '../components/Layout';
import { act } from '../components/Toast';
import { CostField } from '../components/ui';

// Docs/decisions/0080: ask rules sit between allow and deny.
const RULE_KINDS = ['allow', 'ask', 'deny'] as const;
const RULE_LABEL = { allow: 'Allow', ask: 'Ask a person', deny: 'Deny' } as const;
const RULE_TONE = { allow: 'tone-ok', ask: 'tone-warn', deny: 'tone-fail' } as const;
const CONTROL_WRITE_RULE = /^\s*(Write|Edit|MultiEdit|NotebookEdit)\s*(?:\(|$)/;

type Draft = { spec: RoleSpec; prompt: string; note: string };
const SCHEMAS = ['work_report', 'review', 'plan', 'decision', 'triage'];
const PERMISSIONS = {
  claude_code: ['acceptEdits', 'plan', 'default', 'bypassPermissions'],
  codex: ['workspace-write', 'read-only', 'danger-full-access'],
};
/** Docs/decisions/0062: every permission check off, on both CLIs, so a harness switch keeps it. */
const OPEN = { claude: { permission_mode: 'bypassPermissions' }, codex: { sandbox: 'danger-full-access' } };
/** Docs/decisions/0064: the shipped per-task quota of every role. */
const DEFAULT_ROLE_USD = 20;
const DEFAULTS = { claude: { permission_mode: 'acceptEdits' }, codex: { sandbox: 'workspace-write' } };

/** A worker that runs with no permission checks on its harness (control roles are always read-only). */
export function isUnrestricted(spec: RoleSpec): boolean {
  if (spec.group === 'control') return false;
  return spec.harness === 'codex'
    ? spec.permissions.codex.sandbox === OPEN.codex.sandbox
    : spec.permissions.claude.permission_mode === OPEN.claude.permission_mode;
}

function RoleButton({ r, selected, onPick }: { r: Role; selected: boolean; onPick: () => void }) {
  const spec = (r.draft ?? r.current).spec;
  const { harness, model } = spec;
  return (
    <button
      type="button"
      className="role-item"
      aria-pressed={selected}
      onClick={onPick}
      data-testid={`role-${r.id}`}
    >
      <span className="spread" style={{ width: '100%' }}>
        <span className="strong">{r.current.spec.name}</span>
        <span className="key">{r.draft ? `draft v${r.draft.version}` : `v${r.currentVersion}`}</span>
      </span>
      <span className="spread small ink-2" style={{ width: '100%', alignItems: 'center' }}>
        <span>
          {HARNESS_NAME[harness]}
          {model ? ` · ${model}` : ''}
        </span>
        {isUnrestricted(spec) && <span className="tag tone-warn">Unrestricted</span>}
      </span>
    </button>
  );
}

/** Line diff of two prompts (removed lines first, then added), enough to review a version change. */
function diffLines(a: string, b: string): Array<{ sign: '+' | '-' | ' '; text: string }> {
  const left = a.split('\n');
  const right = b.split('\n');
  const inRight = new Set(right);
  const inLeft = new Set(left);
  return [
    ...left.map((t) => ({ sign: inRight.has(t) ? (' ' as const) : ('-' as const), text: t })),
    ...right.filter((t) => !inLeft.has(t)).map((t) => ({ sign: '+' as const, text: t })),
  ];
}

function TestRuns({ roleId }: { roleId: string }) {
  const runs = useQuery({
    queryKey: ['test-runs', roleId],
    queryFn: () => api<FactoryEvent[]>('GET', `/api/roles/${roleId}/test-runs`),
  });
  if (!runs.data?.length) return null;
  return (
    <div className="card" style={{ gap: 6 }}>
      <h3 style={{ fontSize: 15, marginBottom: 4 }}>Test runs</h3>
      {runs.data.map((e) => {
        const d = e.data as {
          version: number;
          status: string;
          error: string | null;
          cost_usd: number;
          output: { summary?: string } | null;
        };
        return (
          <div key={e.id} className="row s13 divider" data-testid="test-run">
            <span className="mono strong" style={{ width: 40 }}>
              v{d.version}
            </span>
            <span className={`tag ${d.status === 'succeeded' ? 'tone-ok' : 'tone-fail'}`}>{d.status}</span>
            <span style={{ flex: '1 1 260px' }}>{d.output?.summary ?? d.error ?? ''}</span>
            <span className="small ink-2">
              {clock(e.createdAt)} · ${Number(d.cost_usd ?? 0).toFixed(2)}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function Editor({ role }: { role: Role }) {
  const { project } = useProject();
  const skills = useSkills();
  const mcp = useMcp();
  const versions = useRoleVersions(role.id);
  const base: RoleVersion = role.draft ?? role.current;
  const initial = useMemo<Draft>(
    () => ({ spec: base.spec, prompt: base.prompt, note: role.draft?.note ?? '' }),
    [base, role.draft],
  );
  const [d, setD] = useState<Draft>(initial);
  const [rule, setRule] = useState('');
  const [diffOf, setDiffOf] = useState<number | null>(null);
  useEffect(() => setD(initial), [initial]);

  const dirty = JSON.stringify(d) !== JSON.stringify(initial);
  const set = (patch: Partial<RoleSpec>) => setD((x) => ({ ...x, spec: { ...x.spec, ...patch } }));
  const toggle = (list: string[], v: string) =>
    list.includes(v) ? list.filter((x) => x !== v) : [...list, v];
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ['roles'] }),
      queryClient.invalidateQueries({ queryKey: ['role-versions', role.id] }),
    ]);
  const save = async (): Promise<RoleVersion> => {
    const v = await api<RoleVersion>('POST', `/api/roles/${role.id}/versions`, d);
    await refresh();
    return v;
  };
  const nextVersion = role.draft?.version ?? (versions.data?.[0]?.version ?? role.currentVersion) + 1;
  const harness = d.spec.harness;
  const defaultModel: string | null = project?.config?.harnesses?.[harness]?.model ?? null;
  const control = d.spec.group === 'control';
  const configurableSupervisor = role.id === 'supervisor' && harness === 'claude_code';
  const fixedReadOnly = control && !configurableSupervisor;
  const nativePlan =
    configurableSupervisor &&
    (d.spec.workspace === 'readonly_checkout' ||
      !['default', 'acceptEdits'].includes(d.spec.permissions.claude.permission_mode));
  const permission =
    harness === 'claude_code'
      ? fixedReadOnly
        ? 'plan'
        : d.spec.permissions.claude.permission_mode
      : fixedReadOnly
        ? 'read-only'
        : d.spec.permissions.codex.sandbox;
  const open = isUnrestricted(d.spec);
  // Turning it off goes back to what the role had before, or to the defaults if it was saved unrestricted.
  const [before, setBefore] = useState<RoleSpec['permissions']>(
    isUnrestricted(initial.spec) ? DEFAULTS : initial.spec.permissions,
  );
  const unrestrict = () => {
    setBefore(d.spec.permissions);
    set({ permissions: OPEN });
  };
  const restrict = () => set({ permissions: before });

  return (
    <section aria-labelledby="role-h" className="wide stack-16">
      <div
        className="card"
        style={{
          flexDirection: 'row',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
        }}
      >
        <div className="stack" style={{ gap: 6, flex: '1 1 320px', minWidth: 0 }}>
          <div className="row" style={{ gap: 10 }}>
            <h2 id="role-h" style={{ fontSize: 20 }}>
              {d.spec.name}
            </h2>
            <span
              className={`tag ${dirty ? 'tone-warn' : role.draft ? 'tone-run' : 'tone-ok'}`}
              data-testid="role-status"
            >
              {dirty
                ? 'Unsaved changes'
                : role.draft
                  ? `Draft v${role.draft.version}`
                  : `Published v${role.currentVersion}`}
            </span>
          </div>
          <p className="ink-2">{d.spec.description}</p>
        </div>
        <div className="row">
          <button
            type="button"
            className="btn"
            disabled={!dirty && !role.draft}
            onClick={async () => {
              // Unsaved edits only: back to what is stored. A stored draft is deleted, and the refetch moves the
              // editor to the published version (the effect on `initial`); `initial` here is still the draft's.
              if (!role.draft) return setD(initial);
              await act('Draft discarded', () =>
                api('DELETE', `/api/roles/${role.id}/versions/${role.draft!.version}`),
              );
              await refresh();
            }}
          >
            Discard
          </button>
          <button type="button" className="btn" disabled={!dirty} onClick={() => act('Draft saved', save)}>
            Save draft
          </button>
          <button
            type="button"
            className="btn"
            disabled={!project}
            onClick={() =>
              act('Test run started on the sample task', async () => {
                const v = dirty ? (await save()).version : (role.draft?.version ?? role.currentVersion);
                await api('POST', `/api/roles/${role.id}/versions/${v}/test-run`, { projectId: project!.id });
              })
            }
          >
            Test on sample task
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={!dirty && !role.draft}
            onClick={() =>
              act(`Published v${nextVersion}`, async () => {
                const v = dirty ? (await save()).version : role.draft!.version;
                await api('POST', `/api/roles/${role.id}/versions/${v}/publish`);
                await refresh();
              })
            }
          >
            Publish v{nextVersion}
          </button>
        </div>
      </div>

      <div className="card" style={{ gap: 14 }}>
        <div className="spread" style={{ alignItems: 'center' }}>
          <h3 style={{ fontSize: 15 }}>Runtime</h3>
          {!open && (
            <button
              type="button"
              className="btn small"
              disabled={control}
              title={
                control
                  ? 'Unrestricted mode is reserved for worker roles'
                  : 'Turn every permission check off, for testing'
              }
              onClick={unrestrict}
              data-testid="unrestrict"
            >
              Allow everything
            </button>
          )}
        </div>
        {open && (
          <div className="card inner unrestricted" data-testid="unrestricted">
            <div className="spread" style={{ alignItems: 'center' }}>
              <span className="s13 bold">Unrestricted: every permission check is off</span>
              <button type="button" className="btn small" onClick={restrict} data-testid="restrict">
                Turn off
              </button>
            </div>
            <span className="s13">
              Claude Code runs with <span className="mono">--permission-mode bypassPermissions</span> (what{' '}
              <span className="mono">--dangerously-skip-permissions</span> sets) and Codex with{' '}
              <span className="mono">--sandbox danger-full-access</span>: the agent may run any command, write
              anywhere its user can and use the network. The tool rules below are kept but not applied. Meant
              for testing; save and publish to use it.
            </span>
          </div>
        )}
        <div className="row-16">
          <fieldset className="field" style={{ margin: 0, padding: 0, border: 0, flexBasis: 260 }}>
            <legend className="s13 strong" style={{ marginBottom: 6 }}>
              Harness
            </legend>
            <div className="row">
              {(['claude_code', 'codex'] as const).map((h) => (
                <label key={h} className="radio">
                  <input
                    type="radio"
                    name="harness"
                    checked={harness === h}
                    // A model id belongs to one CLI: switching harness goes back to its default.
                    onChange={() => set({ harness: h, model: null })}
                  />
                  {h === 'codex' ? 'Codex CLI' : 'Claude Code'}
                </label>
              ))}
            </div>
            <span className="small muted" style={{ fontWeight: 400 }}>
              {harness === 'claude_code'
                ? 'Runs claude -p with --append-system-prompt, --allowedTools, --mcp-config and --json-schema.'
                : 'Runs codex exec with a role preamble, --sandbox, --output-schema and -o.'}
            </span>
          </fieldset>
          <label className="field">
            Permissions
            <select
              className="select"
              value={permission}
              disabled={fixedReadOnly}
              onChange={(e) =>
                set({
                  permissions:
                    harness === 'claude_code'
                      ? { ...d.spec.permissions, claude: { permission_mode: e.target.value } }
                      : { ...d.spec.permissions, codex: { sandbox: e.target.value } },
                })
              }
            >
              {PERMISSIONS[harness].map((p) => (
                <option key={p} disabled={control && p === 'bypassPermissions'}>
                  {p}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Workspace
            <select
              className="select"
              value={fixedReadOnly ? 'readonly_checkout' : d.spec.workspace}
              disabled={fixedReadOnly}
              onChange={(e) => set({ workspace: e.target.value as RoleSpec['workspace'] })}
            >
              <option value="worktree">Git worktree</option>
              <option value="readonly_checkout">Read-only checkout</option>
              <option value="container">Container</option>
            </select>
          </label>
          <label className="field" style={{ flex: '1 1 220px' }}>
            Model
            <input
              className="input mono"
              data-testid="role-model"
              placeholder={defaultModel ? `${defaultModel} (harness default)` : 'CLI default'}
              value={d.spec.model ?? ''}
              onChange={(e) => set({ model: e.target.value.trim() || null })}
            />
            <span className="small muted" style={{ fontWeight: 400 }}>
              {harness === 'claude_code' ? 'Passed as claude --model' : 'Passed as codex --model'}. Empty uses
              the harness default in Settings.
            </span>
          </label>
        </div>
        {configurableSupervisor ? (
          <p className="small muted">
            {nativePlan
              ? 'Effective mode: Plan. Claude can write its own plan file unless a deny rule blocks it.'
              : 'Supervisor file tools use the published rules in an isolated worktree. Assign deliverable changes to a worker.'}
          </p>
        ) : (
          fixedReadOnly && (
            <p className="small muted">
              Control runs use read-only access. Assign repository edits to a worker with the appropriate
              paths.
            </p>
          )
        )}
      </div>

      <div className="card" style={{ gap: 10 }}>
        <div className="spread">
          <label htmlFor="prompt-editor" style={{ fontSize: 15, fontWeight: 600 }}>
            System prompt
          </label>
          <span className="small muted">
            {harness === 'claude_code'
              ? 'Passed with --append-system-prompt'
              : 'Sent as a preamble to codex exec'}{' '}
            · {d.prompt.split('\n').length} lines
          </span>
        </div>
        <textarea
          id="prompt-editor"
          className="textarea"
          rows={9}
          spellCheck={false}
          value={d.prompt}
          onChange={(e) => setD((x) => ({ ...x, prompt: e.target.value }))}
        />
        <span className="small muted">
          The orchestrator adds the task briefing, acceptance criteria and any check feedback after this
          prompt. Edits here never reach a task that is already running.
        </span>
        <label className="field">
          Change note
          <input
            className="input"
            placeholder="What this version changes"
            value={d.note}
            onChange={(e) => setD((x) => ({ ...x, note: e.target.value }))}
          />
        </label>
      </div>

      <div className="card" style={{ gap: 10 }}>
        <h3 style={{ fontSize: 15 }}>Skills</h3>
        <div>
          {(skills.data ?? []).map((s) => (
            <div key={s.name} className="check">
              <input
                type="checkbox"
                id={`skill-${s.name}`}
                checked={d.spec.skills.includes(s.name)}
                onChange={() => set({ skills: toggle(d.spec.skills, s.name) })}
              />
              <label htmlFor={`skill-${s.name}`}>
                <span className="mono s13 strong">{s.name}</span>
                <span className="s13 ink-2">{s.description}</span>
              </label>
              <span className="tag tone-idle">{s.source === 'project' ? 'Project' : 'Library'}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="card">
        <div className="spread">
          <h3 style={{ fontSize: 15 }}>Tool rules</h3>
          {open && <span className="tag tone-warn">Not applied while unrestricted</span>}
        </div>
        {RULE_KINDS.map((k) => (
          <div key={k} className="stack" style={{ gap: 6 }}>
            <span className="s13 strong">{RULE_LABEL[k]}</span>
            {k === 'ask' && (
              <span className="s13 muted">
                A matching call waits for a person to allow or decline it; the run then goes on in the same
                session. Claude Code only.
              </span>
            )}
            <div className="row" style={{ gap: 6 }}>
              {(d.spec.tools[k] ?? []).length === 0 && <span className="s13 muted">None</span>}
              {(d.spec.tools[k] ?? []).map((t) => (
                <button
                  key={t}
                  type="button"
                  className={`chip ${RULE_TONE[k]}`}
                  style={{ border: 0, cursor: 'pointer' }}
                  title="Remove"
                  onClick={() =>
                    set({ tools: { ...d.spec.tools, [k]: (d.spec.tools[k] ?? []).filter((x) => x !== t) } })
                  }
                >
                  {t}
                  {fixedReadOnly && k !== 'deny' && CONTROL_WRITE_RULE.test(t)
                    ? ' (inactive in control runs)'
                    : ''}{' '}
                  ×
                </button>
              ))}
            </div>
          </div>
        ))}
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <label className="field" style={{ flexBasis: 280 }}>
            Add a rule
            <input
              className="input mono"
              placeholder="e.g. Bash(npm run e2e:*)"
              value={rule}
              onChange={(e) => setRule(e.target.value)}
            />
          </label>
          {RULE_KINDS.map((k) => (
            <button
              key={k}
              type="button"
              className="btn"
              disabled={!rule.trim() || (fixedReadOnly && k !== 'deny' && CONTROL_WRITE_RULE.test(rule))}
              onClick={() => {
                set({
                  tools: { ...d.spec.tools, [k]: [...new Set([...(d.spec.tools[k] ?? []), rule.trim()])] },
                });
                setRule('');
              }}
            >
              Add to {k}
            </button>
          ))}
        </div>
      </div>

      <div className="card" style={{ gap: 6 }}>
        <h3 style={{ fontSize: 15, marginBottom: 4 }}>MCP servers</h3>
        {(mcp.data ?? []).map((m) => (
          <div key={m.name} className="check" style={{ alignItems: 'center' }}>
            <input
              type="checkbox"
              id={`mcp-${m.name}`}
              checked={d.spec.mcp_servers.includes(m.name)}
              onChange={() => set({ mcp_servers: toggle(d.spec.mcp_servers, m.name) })}
              style={{ marginTop: 0 }}
            />
            <label
              htmlFor={`mcp-${m.name}`}
              style={{ flexDirection: 'row', flexWrap: 'wrap', gap: '4px 12px' }}
            >
              <span className="mono s13 strong">{m.name}</span>
              <span className="s13 ink-2">{m.description}</span>
            </label>
          </div>
        ))}
      </div>

      <div className="card">
        <h3 style={{ fontSize: 15 }}>Budget and output</h3>
        <span className="small muted">
          Cost references are for statistics only. Work continues until accepted, stopped by the user, or
          blocked by a concrete issue requiring a decision. Invocation timeouts preserve work for recovery.
        </span>
        <div className="row-16">
          <CostField
            text="Cost reference per task (USD)"
            value={d.spec.budget.max_cost_usd}
            fallback={DEFAULT_ROLE_USD}
            step={1}
            testId="role-cost"
            hint={
              d.spec.group === 'control'
                ? 'Everything this agent spends on one issue.'
                : 'Everything this agent spends on one task, across all its runs.'
            }
            onChange={(v) => set({ budget: { ...d.spec.budget, max_cost_usd: v } })}
          />
          <label className="field" style={{ flexBasis: 150 }}>
            Max minutes per run
            <input
              className="input"
              type="number"
              min={1}
              step={1}
              value={d.spec.budget.max_minutes}
              onChange={(e) => set({ budget: { ...d.spec.budget, max_minutes: Number(e.target.value) } })}
              aria-label="Max minutes per run"
            />
          </label>
          <label className="field" style={{ flexBasis: 200 }}>
            Output schema
            <select
              className="select"
              value={d.spec.output_schema}
              onChange={(e) => set({ output_schema: e.target.value })}
            >
              {SCHEMAS.map((s) => (
                <option key={s} value={s}>
                  {s}.json
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      <TestRuns roleId={role.id} />

      <div className="card" style={{ gap: 6 }}>
        <h3 style={{ fontSize: 15, marginBottom: 4 }}>Version history</h3>
        {(versions.data ?? []).map((v) => (
          <div key={v.version} className="stack-8 divider">
            <div className="row" style={{ gap: '8px 16px' }} data-testid={`version-${v.version}`}>
              <span className="mono s13 strong" style={{ width: 40 }}>
                v{v.version}
              </span>
              <span className="s13" style={{ flex: '1 1 260px' }}>
                {v.note || '—'}
                {!v.published && (
                  <span className="tag tone-warn" style={{ marginLeft: 8 }}>
                    draft
                  </span>
                )}
                {v.version === role.currentVersion && (
                  <span className="tag tone-ok" style={{ marginLeft: 8 }}>
                    current
                  </span>
                )}
              </span>
              <span className="small ink-2" style={{ width: 60 }}>
                {new Date(v.createdAt).toLocaleDateString([], { month: 'short', day: 'numeric' })}
              </span>
              <span className="small ink-2" style={{ width: 110 }}>
                {v.firstPassPct == null ? 'No tasks yet' : `First-pass ${Math.round(v.firstPassPct * 100)}%`}
              </span>
              <button
                type="button"
                className="btn small"
                onClick={() => setDiffOf(diffOf === v.version ? null : v.version)}
              >
                Diff
              </button>
            </div>
            {diffOf === v.version && (
              <div className="log" style={{ minHeight: 0 }}>
                {diffLines(v.prompt, d.prompt).map((l, i) => (
                  <div
                    key={`${i}-${l.text}`}
                    className={`line ${l.sign === '+' ? 'result' : l.sign === '-' ? 'error' : ''}`}
                  >
                    {l.sign} {l.text}
                  </div>
                ))}
                {JSON.stringify(v.spec) !== JSON.stringify(d.spec) && (
                  <div className="line tool"> settings differ too (runtime, tools, budget)</div>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

export function Agents({ roleId }: { roleId: string | null }) {
  const roles = useRoles();
  const navigate = useNavigate();
  const list = roles.data ?? [];
  const selected = list.find((r) => r.id === roleId) ?? list.find((r) => r.id === 'backend') ?? list[0];
  return (
    <>
      <div className="page-head">
        <div className="stack" style={{ maxWidth: 760 }}>
          <h1>Agent roles</h1>
          <p className="muted">
            Prompts, skills, tools and budgets for every role the supervisor can call. Every publish is a new
            version; running tasks keep the version they started with.
          </p>
        </div>
        <div className="row">
          <button
            type="button"
            className="btn"
            onClick={() => act('Registry written to config/', () => api('GET', '/api/roles/export'))}
          >
            Export to config/
          </button>
        </div>
      </div>
      <div className="columns">
        <nav aria-label="Roles" className="stack-8" style={{ flex: '1 1 280px' }}>
          {(['control', 'worker'] as const).map((g) => (
            <div key={g} className="stack-8">
              <span className="small bold ink-2" style={{ padding: '0 4px' }}>
                {g === 'control' ? 'Control' : 'Workers'}
              </span>
              {list
                .filter((r) => r.current.spec.group === g)
                .map((r) => (
                  <RoleButton
                    key={r.id}
                    r={r}
                    selected={r.id === selected?.id}
                    onPick={() => navigate({ to: '/agents/$roleId', params: { roleId: r.id } })}
                  />
                ))}
            </div>
          ))}
        </nav>
        {selected ? (
          <Editor key={selected.id} role={selected} />
        ) : roles.isLoading ? (
          <p className="muted">Loading…</p>
        ) : null}
      </div>
    </>
  );
}
