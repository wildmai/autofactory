// Settings (`/settings`): bindings with live verification, project management sync, the Feishu channel
// (docs/decisions/0054), harnesses, Jev thresholds and policies. Edits change a local copy of the project's settings document; Save writes it with PUT.
import { useEffect, useMemo, useState } from 'react';
import {
  type Binding,
  type Config,
  HARNESS_NAME,
  api,
  clock,
  queryClient,
  useCatalog,
  useHarnesses,
  useSystem,
} from '../api';
import { useProject } from '../components/Layout';
import { Preferences } from '../components/Preferences';
import { act } from '../components/Toast';
import { CostField, label } from '../components/ui';

const SECTIONS = [
  ['bindings', 'Project and bindings'],
  ['pm-sync', 'Project management sync'],
  ['feishu', 'Feishu'],
  ['people', 'People'],
  ['harnesses', 'Harnesses'],
  ['sandbox', 'Sandbox'],
  ['jev', 'Jev judgments'],
  ['policies', 'Policies and budgets'],
] as const;

const MAPPED_STATES = [
  'triaging',
  'needs_info',
  'planning',
  'in_progress',
  'accepting',
  'awaiting_approval',
  'escalated',
  'done',
] as const;

const SYNC_RULES = [
  [
    'subissues_for_tasks',
    'Create a sub-issue for every planned task',
    'Each task links to its parent issue and carries labels for role, harness and cycle. Replans close obsolete sub-issues with a note.',
  ],
  [
    'mirror_status',
    'Mirror PDCA phase to board status',
    'Uses the status mapping above for the parent issue and every sub-issue.',
  ],
  [
    'plan_comment',
    'Keep the plan on the issue',
    'One comment with the plan as a checklist, edited in place as tasks move. Edits notify nobody.',
  ],
  [
    'phase_comments',
    'Also post each phase as a comment',
    'Check results with Jev scores and the Act decision, one comment per task, cycle and phase. Notifies everyone watching.',
  ],
  [
    'schedules_to_milestones',
    'Map plan schedules to milestones and cycles',
    'Estimated dates become GitHub milestones and Linear cycle assignments.',
  ],
  [
    'scheduled_jobs_as_issues',
    'Open an issue for every scheduled job before it runs',
    'Nightly dependency checks, weekly retros and Jev calibration runs are tracked like any other work.',
  ],
  [
    'internal_work_as_issues',
    'Track factory-internal work as issues',
    'Prompt and skill change proposals and incidents, labeled factory:internal.',
  ],
  [
    'comment_commands',
    'Accept commands in comments',
    'approve, replan, pause and stop, prefixed with /factory, only from people with write access.',
  ],
] as const;

const LABELS = [
  'factory',
  'factory:task',
  'factory:role/<role>',
  'factory:harness/<harness>',
  'factory:cycle/<n>',
  'factory:kind/<kind>',
  'factory:needs-info',
  'factory:blocked',
  'factory:internal',
  'factory:scheduled',
];

const WORK_KINDS = ['feature', 'bug', 'refactor', 'docs', 'ops', 'idea', 'question'] as const;
const SIZES = ['XS', 'S', 'M', 'L', 'XL'] as const;

/** The id patterns of the config schema (packages/registry/src/config.ts, channels.feishu). */
const CHAT_ID = /^oc_[A-Za-z0-9]+$/;
const OPEN_ID = /^ou_[A-Za-z0-9]+$/;

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
/** Returns a copy of `obj` with the value at `path` replaced. */
function setIn(obj: Config, path: string[], value: unknown): Config {
  const next = clone(obj);
  let at = next;
  for (const k of path.slice(0, -1)) {
    at[k] ??= {};
    at = at[k];
  }
  at[path[path.length - 1]!] = value;
  return next;
}

function bindingTarget(b: Binding): string {
  const r = b.externalRef as { owner?: string; repo?: string; teamKey?: string };
  return b.provider === 'github' ? `${r.owner}/${r.repo}` : `Team: ${r.teamKey}`;
}

export function BindingCard({ b }: { b: Binding }) {
  const status =
    b.status === 'verified'
      ? ['tone-ok', `Verified${b.verifiedAt ? ` ${clock(b.verifiedAt)}` : ''}`]
      : b.status === 'pending'
        ? ['tone-run', 'Verifying…']
        : ['tone-fail', label(b.status)];
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['projects'] });
  return (
    <div className="card inner" style={{ flex: '1 1 320px' }} data-testid={`binding-${b.provider}`}>
      <div className="spread" style={{ alignItems: 'center' }}>
        <span className="strong">{b.provider === 'github' ? 'GitHub' : 'Linear'}</span>
        <span className={`tag ${status[0]}`}>{status[1]}</span>
      </div>
      <span className="mono s13">{bindingTarget(b)}</span>
      <details className="technical-detail" open={b.status !== 'verified'}>
        <summary>Connection checks</summary>
        <ul className="stack s13 ink-2" style={{ margin: 0, padding: 0, listStyle: 'none', gap: 6 }}>
          {(b.verification ?? []).map((v) => (
            <li key={v.check}>
              <span className={v.ok ? '' : v.warning ? 'tone-warn' : 'tone-fail'}>
                {v.ok ? 'Pass' : v.warning ? 'Warning' : 'Fail'}
              </span>{' '}
              · {v.detail}
              {!v.ok && v.fix && <span className="small muted"> Fix: {v.fix}</span>}
            </li>
          ))}
        </ul>
      </details>
      <div className="row">
        <button
          type="button"
          className="btn"
          onClick={() =>
            act('Verification started', async () => {
              await api('POST', `/api/bindings/${b.id}/verify`);
              await refresh();
            })
          }
        >
          Re-verify
        </button>
        <button
          type="button"
          className="btn danger"
          onClick={() => {
            if (
              !window.confirm(
                `Disconnect ${b.provider}? Webhooks stop and nothing more is written to the tracker.`,
              )
            )
              return;
            void act('Disconnected', async () => {
              await api('DELETE', `/api/bindings/${b.id}`);
              await refresh();
            });
          }}
        >
          Disconnect
        </button>
      </div>
    </div>
  );
}

function BindForm({ projectId, config, bound }: { projectId: string; config: Config; bound: string[] }) {
  const providers = (['github', 'linear'] as const).filter((p) => !bound.includes(p));
  const [provider, setProvider] = useState<'github' | 'linear'>(providers[0] ?? 'github');
  const [token, setToken] = useState('');
  const [target, setTarget] = useState('');
  if (!providers.length) return null;
  const gh = config.bindings?.github;
  const placeholder =
    provider === 'github'
      ? gh
        ? `${gh.owner}/${gh.repo}`
        : 'owner/repo'
      : (config.bindings?.linear?.team_key ?? 'Team key, e.g. STO');
  const submit = () =>
    act('Binding saved; verifying', async () => {
      const t = target.trim();
      const body =
        provider === 'github'
          ? { token, ...(t ? { owner: t.split('/')[0], repo: t.split('/')[1] } : {}) }
          : { token, ...(t ? { team_key: t } : {}) };
      await api('POST', `/api/projects/${projectId}/bindings/${provider}`, body);
      setToken('');
      setTarget('');
      await queryClient.invalidateQueries({ queryKey: ['projects'] });
    });
  return (
    <form
      className="card inner"
      style={{ flex: '1 1 320px' }}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <span className="strong">Connect a tracker</span>
      <div className="row">
        {providers.map((p) => (
          <label key={p} className="radio">
            <input
              type="radio"
              name="bind-provider"
              checked={provider === p}
              onChange={() => setProvider(p)}
            />
            {p === 'github' ? 'GitHub' : 'Linear'}
          </label>
        ))}
      </div>
      <label className="field">
        {provider === 'github' ? 'Repository' : 'Team'}
        <input
          className="input mono"
          placeholder={placeholder}
          value={target}
          onChange={(e) => setTarget(e.target.value)}
        />
      </label>
      <label className="field">
        {provider === 'github' ? 'Token (GitHub App or fine-grained PAT)' : 'API key or OAuth token'}
        <input
          className="input"
          type="password"
          autoComplete="off"
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
      </label>
      <span className="small muted">
        Stored encrypted by the orchestrator; checked with live calls before it is used.
      </span>
      <div className="row">
        <button type="submit" className="btn primary" disabled={!token}>
          Connect and verify
        </button>
      </div>
    </form>
  );
}

function Toggle({
  id,
  checked,
  onChange,
  title,
  desc,
  disabled,
}: {
  id: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  title: string;
  desc?: string;
  disabled?: boolean;
}) {
  return (
    <div className="check">
      <input
        type="checkbox"
        id={id}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <label htmlFor={id}>
        <span className="strong" style={{ fontWeight: 500 }}>
          {title}
        </span>
        {desc && <span className="s13 ink-2">{desc}</span>}
      </label>
    </div>
  );
}

function NumberField({
  text,
  value,
  onChange,
  min = 0,
  max,
  step = 1,
}: {
  text: string;
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  step?: number;
}) {
  return (
    <label className="field" style={{ flex: '1 1 180px' }}>
      {text}
      <input
        className="input"
        type="number"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => {
          const next = Number(e.target.value);
          onChange(max === undefined ? next : Math.min(next, max));
        }}
      />
    </label>
  );
}

type Person = { name: string; github?: string; linear?: string; feishu?: string };

/** Docs/decisions/0060: one person, every channel. Names only; who may command is decided elsewhere. */
function PeopleSection({ c, set }: { c: Config; set: (path: string, value: unknown) => void }) {
  const people: Person[] = c.people ?? [];
  const setPeople = (next: Person[]) => set('people', next);
  const edit = (i: number, key: keyof Person, value: string) =>
    setPeople(
      people.map((p, j) => {
        if (j !== i) return p;
        const { [key]: _, ...rest } = p;
        return (value || key === 'name' ? { ...rest, [key]: value } : rest) as Person;
      }),
    );
  const fields: Array<[keyof Person, string, string]> = [
    ['name', 'Name', 'Alice'],
    ['github', 'GitHub login', 'alice'],
    ['linear', 'Linear name', 'Alice Wong'],
    ['feishu', 'Feishu open id', 'ou_…'],
  ];
  return (
    <section id="people" aria-labelledby="pp-h" className="card" style={{ gap: 14 }}>
      <h2 id="pp-h">People</h2>
      <p className="ink-2">
        Link each person's accounts, so the factory knows Alice on GitHub and Alice in Feishu are one person:
        the conversation, the agents' briefings and the factory's answers use one name. This grants nothing:
        write access and the Feishu list above still decide who may act.
      </p>
      {people.map((p, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rows hold only controlled inputs, and names may repeat while typed
        <div key={i} className="row" style={{ alignItems: 'flex-start' }} data-testid="person">
          {fields.map(([key, text, hint]) => (
            <label key={key} className="field" style={{ flex: '1 1 150px' }}>
              {text}
              <input
                className={`input${key === 'feishu' ? ' mono' : ''}`}
                placeholder={hint}
                value={p[key] ?? ''}
                onChange={(e) => edit(i, key, key === 'name' ? e.target.value : e.target.value.trim())}
              />
              {key === 'name' && !p.name.trim() && <span className="small tone-fail">A name is needed.</span>}
              {key === 'feishu' && p.feishu && !OPEN_ID.test(p.feishu) && (
                <span className="small tone-fail">Starts with ou_, letters and digits only.</span>
              )}
            </label>
          ))}
          <button
            type="button"
            className="btn small"
            style={{ alignSelf: 'flex-end' }}
            aria-label={`Remove ${p.name || 'person'}`}
            onClick={() => setPeople(people.filter((_, j) => j !== i))}
          >
            Remove
          </button>
        </div>
      ))}
      <div className="row">
        <button type="button" className="btn" onClick={() => setPeople([...people, { name: '' }])}>
          Add person
        </button>
      </div>
    </section>
  );
}

type FeishuPerson = { id: string; name?: string };

/** Docs/decisions/0054: the project's Feishu group, who may act there, and what is forwarded. */
function FeishuSection({ c, set }: { c: Config; set: (path: string, value: unknown) => void }) {
  const system = useSystem();
  const f = c.channels?.feishu ?? {};
  const enabled = f.enabled ?? false;
  const chatId: string = f.chat_id ?? '';
  const botId: string = f.bot_open_id ?? '';
  const allowed: FeishuPerson[] = f.allowed ?? [];
  const hasBot = system.data?.channels?.feishu;
  const setAllowed = (next: FeishuPerson[]) => set('channels.feishu.allowed', next);
  const badChat = chatId !== '' && !CHAT_ID.test(chatId);
  const badBot = botId !== '' && !OPEN_ID.test(botId);
  return (
    <section id="feishu" aria-labelledby="fs-h" className="card" style={{ gap: 14 }}>
      <div className="spread" style={{ alignItems: 'center' }}>
        <h2 id="fs-h">Feishu</h2>
        {system.data && (
          <span className={`tag ${hasBot ? 'tone-ok' : 'tone-warn'}`} data-testid="feishu-bot">
            {hasBot ? 'Bot connected' : 'No bot on this factory'}
          </span>
        )}
      </div>
      <p className="ink-2">
        What the factory asks or reports on an issue also goes to a Feishu group, one thread per work item.
        Replies there from the people below answer, approve and run /factory commands as on the issue, and are
        mirrored onto it.
      </p>
      {system.data && !hasBot && (
        <div className="card inner tone-warn" style={{ gap: 4 }}>
          <span className="s13">
            Set FACTORY_FEISHU_CLI in factory.env to the bot's lark-cli wrapper and restart the factory. Until
            then nothing is sent or received. Setup steps: docs/decisions/0054-feishu-channel.md.
          </span>
        </div>
      )}
      <Toggle
        id="fs-enabled"
        checked={enabled}
        onChange={(v) => set('channels.feishu.enabled', v)}
        title="Use Feishu for this project"
      />
      <div className="row-16">
        <label className="field" style={{ flex: '1 1 240px' }}>
          Group chat id
          <input
            className="input mono"
            data-testid="feishu-chat"
            placeholder="oc_…"
            value={chatId}
            onChange={(e) => set('channels.feishu.chat_id', e.target.value.trim())}
          />
          {badChat && <span className="small tone-fail">Starts with oc_, letters and digits only.</span>}
          {enabled && !chatId && <span className="small tone-warn">Needed to post anything.</span>}
        </label>
        <label className="field" style={{ flex: '1 1 240px' }}>
          Bot open id (optional)
          <input
            className="input mono"
            placeholder="ou_…"
            value={botId}
            onChange={(e) => set('channels.feishu.bot_open_id', e.target.value.trim())}
          />
          {badBot && <span className="small tone-fail">Starts with ou_, letters and digits only.</span>}
          <span className="small muted" style={{ fontWeight: 400 }}>
            When set, only a mention of this bot counts as a request.
          </span>
        </label>
      </div>
      <span className="small muted">
        To find the ids, mention the bot once in the group: the log line “feishu message” shows its chat and
        sender.
      </span>

      <div className="stack-8 divider">
        <span className="strong">People who may act in Feishu</span>
        <span className="s13 ink-2">
          They play the part of write access on the tracker: answers, approvals, commands and requests from
          anyone else are recorded and ignored.
        </span>
        {allowed.map((p, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: rows hold only controlled inputs, and ids may repeat while typed
          <div key={i} className="row" style={{ alignItems: 'flex-start' }} data-testid="feishu-person">
            <label className="field" style={{ flex: '1 1 220px' }}>
              Open id
              <input
                className="input mono"
                placeholder="ou_…"
                value={p.id}
                onChange={(e) =>
                  setAllowed(allowed.map((x, j) => (j === i ? { ...x, id: e.target.value.trim() } : x)))
                }
              />
              {!OPEN_ID.test(p.id) && (
                <span className="small tone-fail">Starts with ou_, letters and digits only.</span>
              )}
            </label>
            <label className="field" style={{ flex: '1 1 180px' }}>
              Name
              <input
                className="input"
                value={p.name ?? ''}
                onChange={(e) =>
                  setAllowed(
                    allowed.map((x, j) => {
                      if (j !== i) return x;
                      const { name: _, ...rest } = x;
                      return e.target.value ? { ...rest, name: e.target.value } : rest;
                    }),
                  )
                }
              />
            </label>
            <button
              type="button"
              className="btn small"
              style={{ alignSelf: 'flex-end' }}
              aria-label={`Remove ${p.name || p.id || 'person'}`}
              onClick={() => setAllowed(allowed.filter((_, j) => j !== i))}
            >
              Remove
            </button>
          </div>
        ))}
        {enabled && !allowed.length && (
          <span className="small tone-warn">Nobody is listed, so every reply in Feishu is ignored.</span>
        )}
        <div className="row">
          <button type="button" className="btn" onClick={() => setAllowed([...allowed, { id: '' }])}>
            Add person
          </button>
        </div>
      </div>

      <div className="stack-8 divider">
        <Toggle
          id="fs-intake"
          checked={f.intake ?? true}
          onChange={(v) => set('channels.feishu.intake', v)}
          title="A message to the bot can open an issue"
          desc="The factory answers a mention in the group or a direct message from a listed person in that message's thread. When it asks for new work, it becomes an issue the factory picks up. Off, the factory only answers."
        />
        <fieldset style={{ margin: 0, padding: 0, border: 0 }}>
          <legend className="s13 strong" style={{ marginBottom: 8 }}>
            What goes to the group
          </legend>
          <div className="row">
            {(
              [
                ['attention', 'What needs a person, and how items end'],
                ['all', 'That, and every plan'],
              ] as const
            ).map(([v, text]) => (
              <label key={v} className="radio">
                <input
                  type="radio"
                  name="feishu-forward"
                  checked={(f.forward ?? 'attention') === v}
                  onChange={() => set('channels.feishu.forward', v)}
                />
                {text}
              </label>
            ))}
          </div>
        </fieldset>
        <span className="small muted">
          Progress such as picked up, triage, labels and phase comments stays on the issue.
        </span>
      </div>
    </section>
  );
}

export function Settings() {
  const { project } = useProject();
  const harnesses = useHarnesses(project?.id);
  const catalog = useCatalog(project?.id);
  // Keyed on the config's content: a refetch for anything else (a binding turning verified, live events) must not
  // throw away unsaved edits.
  const savedJson = project ? JSON.stringify(project.config) : null;
  const saved = useMemo(() => (savedJson ? (JSON.parse(savedJson) as Config) : null), [savedJson]);
  const [c, setC] = useState<Config | null>(saved);
  const [section, setSection] = useState(() => window.location.hash.slice(1) || 'bindings');
  useEffect(() => {
    const change = () => setSection(window.location.hash.slice(1) || 'bindings');
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);
  useEffect(() => setC(saved), [saved]);
  if (!project || !c || !saved) return <p className="muted">Loading…</p>;

  const dirty = JSON.stringify(c) !== JSON.stringify(saved);
  const set = (path: string, value: unknown) => setC((x) => setIn(x!, path.split('.'), value));
  const auto = Math.round((c.jev?.thresholds?.auto ?? 0.8) * 100);
  const sup = Math.round((c.jev?.thresholds?.supervisor ?? 0.5) * 100);
  const fmt = (n: number) => (n / 100).toFixed(2);
  const bothBound = project.bindings.length > 1;

  const save = () =>
    act('Settings saved; new runs use them', async () => {
      await api('PUT', `/api/projects/${project.id}/settings`, c);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['projects'] }),
        queryClient.invalidateQueries({ queryKey: ['metrics'] }),
        queryClient.invalidateQueries({ queryKey: ['harnesses'] }),
      ]);
    });

  return (
    <>
      <div className="page-head">
        <div className="stack">
          <h1>Settings</h1>
          <p className="muted">Make Factory work the way your team does.</p>
        </div>
        <div className="row">
          {dirty && <span className="tag tone-warn">Unsaved changes</span>}
          <button type="button" className="btn" disabled={!dirty} onClick={() => setC(saved)}>
            Discard
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={!dirty}
            onClick={save}
            data-testid="settings-save"
          >
            Save changes
          </button>
        </div>
      </div>

      <div className="columns settings-layout">
        <nav aria-label="Settings sections" className="section-nav">
          {SECTIONS.map(([id, text]) => (
            <a
              key={id}
              href={`#${id}`}
              aria-current={section === id ? 'page' : undefined}
              onClick={() => setSection(id)}
            >
              {text}
            </a>
          ))}
        </nav>

        <div
          className="wide stack-20 settings-content"
          data-section={SECTIONS.some(([id]) => id === section) ? section : 'bindings'}
        >
          <section id="bindings" aria-labelledby="bind-h" className="card" style={{ gap: 16 }}>
            <h2 id="bind-h">Project and bindings</h2>
            <label className="field" style={{ maxWidth: 360 }}>
              Project name
              <input
                className="input"
                value={c.project.name}
                onChange={(e) => set('project.name', e.target.value)}
              />
            </label>
            <div className="row-16">
              {project.bindings.map((b) => (
                <BindingCard key={b.id} b={b} />
              ))}
              <details className="card inner connect-tracker">
                <summary>Connect another tracker</summary>
                <BindForm projectId={project.id} config={c} bound={project.bindings.map((b) => b.provider)} />
              </details>
            </div>

            <details className="technical-detail">
              <summary>Status mapping</summary>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Factory state</th>
                      <th scope="col">GitHub project status</th>
                      <th scope="col">Linear state</th>
                    </tr>
                  </thead>
                  <tbody>
                    {MAPPED_STATES.map((s) => (
                      <tr key={s}>
                        <td>{label(s)}</td>
                        {(['github', 'linear'] as const).map((p) => (
                          <td key={p} style={{ padding: '4px 12px' }}>
                            <input
                              className="input"
                              style={{ minHeight: 36, width: '100%' }}
                              aria-label={`${p} status for ${s}`}
                              placeholder="Not mirrored"
                              value={c.status_mapping?.[p]?.[s] ?? ''}
                              onChange={(e) => {
                                const next = { ...(c.status_mapping?.[p] ?? {}) };
                                if (e.target.value) next[s] = e.target.value;
                                else delete next[s];
                                set(`status_mapping.${p}`, next);
                              }}
                            />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <fieldset style={{ margin: 0, padding: 0, border: 0 }} disabled={!bothBound}>
                <legend className="strong" style={{ marginBottom: 8 }}>
                  Source of truth for status when both are bound
                </legend>
                <div className="row">
                  {(['github', 'linear'] as const).map((p) => (
                    <label key={p} className="radio">
                      <input
                        type="radio"
                        name="truth"
                        checked={c.bindings?.status_source === p}
                        onChange={() => set('bindings.status_source', p)}
                      />
                      {p === 'github' ? 'GitHub (Linear mirrors)' : 'Linear (GitHub mirrors)'}
                    </label>
                  ))}
                </div>
              </fieldset>
            </details>
          </section>

          <section id="pm-sync" aria-labelledby="pm-h" className="card" style={{ gap: 14 }}>
            <div className="stack">
              <h2 id="pm-h">Project management sync</h2>
              <p className="ink-2">
                Everything the factory plans, schedules or does for itself appears in the tracker, so people
                manage it where they already work.
              </p>
            </div>
            <div>
              {SYNC_RULES.map(([k, title, desc]) => (
                <Toggle
                  key={k}
                  id={`sync-${k}`}
                  checked={c.sync?.[k] ?? true}
                  onChange={(v) => set(`sync.${k}`, v)}
                  title={title}
                  desc={desc}
                />
              ))}
            </div>
            <div className="stack-8 divider">
              <span className="strong">Labels the factory manages</span>
              <div className="row" style={{ gap: 6 }}>
                {LABELS.map((l) => (
                  <span key={l} className="chip">
                    {l}
                  </span>
                ))}
              </div>
            </div>
            <div className="card inner tone-run" style={{ gap: 4 }}>
              <span className="s13 bold">Conflict rule</span>
              <span className="s13">
                People own title, description, assignee and priority. The factory owns status, task structure
                and factory labels. A conflicting edit to a factory-owned field is reverted with a comment
                explaining why.
              </span>
            </div>
          </section>

          <FeishuSection c={c} set={set} />

          <PeopleSection c={c} set={set} />

          <section id="harnesses" aria-labelledby="h-h" className="card" style={{ gap: 14 }}>
            <div className="spread" style={{ alignItems: 'center' }}>
              <h2 id="h-h">Harnesses</h2>
              <button
                type="button"
                className="btn"
                onClick={() =>
                  act('Harness versions re-read', () =>
                    queryClient.invalidateQueries({ queryKey: ['harnesses'] }),
                  )
                }
              >
                Run health check
              </button>
            </div>
            <div className="row-16">
              {(['claude_code', 'codex'] as const).map((h) => {
                const live = harnesses.data?.find((x) => x.kind === h);
                return (
                  <div
                    key={h}
                    className="card inner"
                    style={{ flex: '1 1 320px', gap: 12 }}
                    data-testid={`harness-${h}`}
                  >
                    <div className="spread" style={{ alignItems: 'center' }}>
                      <span className="strong">{h === 'codex' ? 'Codex CLI' : HARNESS_NAME[h]}</span>
                      <span className={`tag ${live?.available ? 'tone-ok' : 'tone-fail'}`}>
                        {live?.available ? `Installed ${live.version}` : 'Not installed'}
                      </span>
                    </div>
                    <label className="field">
                      Pinned version
                      <input
                        className="input mono"
                        placeholder="Set a version to pin"
                        value={c.harnesses?.[h]?.pinned_version ?? ''}
                        onChange={(e) => set(`harnesses.${h}.pinned_version`, e.target.value || null)}
                      />
                    </label>
                    <label className="field">
                      Default model
                      <input
                        className="input mono"
                        data-testid={`harness-model-${h}`}
                        placeholder="CLI default"
                        value={c.harnesses?.[h]?.model ?? ''}
                        onChange={(e) => set(`harnesses.${h}.model`, e.target.value.trim() || null)}
                      />
                      <span className="small muted" style={{ fontWeight: 400 }}>
                        For every agent on this harness whose role names no model (Agents).
                      </span>
                    </label>
                    <NumberField
                      text="Concurrent slots"
                      value={
                        h === 'claude_code'
                          ? Math.min(c.harnesses?.[h]?.slots ?? 10, 10)
                          : (c.harnesses?.[h]?.slots ?? 4)
                      }
                      max={h === 'claude_code' ? 10 : undefined}
                      onChange={(v) => set(`harnesses.${h}.slots`, v)}
                    />
                    {live?.pinned && live.version && live.pinned !== live.version && (
                      <span className="small tone-warn">
                        Installed {live.version} differs from the pinned {live.pinned}; new runs on this
                        harness are refused.
                      </span>
                    )}
                    <span className="small muted">{live ? `${live.running} running now` : ''}</span>
                  </div>
                );
              })}
            </div>
            <Toggle
              id="allow-unpinned"
              checked={c.harnesses?.allow_unpinned ?? false}
              onChange={(v) => set('harnesses.allow_unpinned', v)}
              title="Allow runs when the installed version is not the pinned one"
            />
            <span className="small muted">
              Both CLIs use the login and settings already on this host (~/.claude/settings.json,
              ~/.codex/config.toml); no model API key is needed.
            </span>
            <label className="field">
              Host variables agents also see
              <input
                key={(c.harnesses?.env_passthrough ?? []).join(',')}
                className="input mono"
                placeholder="e.g. GITHUB_TOKEN, NPM_TOKEN"
                defaultValue={(c.harnesses?.env_passthrough ?? []).join(', ')}
                onBlur={(e) =>
                  set(
                    'harnesses.env_passthrough',
                    e.target.value
                      .split(/[\s,]+/)
                      .map((n) => n.trim())
                      .filter(Boolean),
                  )
                }
              />
            </label>
            <span className="small muted">
              Agents already get the process basics and model-provider settings. They never get a GitHub
              login: their gh reads go through the factory, which uses yours. Names listed here are added for
              every agent run; FACTORY_*, JEV_*, DATABASE_URL and GH_TOKEN never are.
            </span>
          </section>

          <section id="sandbox" aria-labelledby="sb-h" className="card" style={{ gap: 14 }}>
            <h2 id="sb-h">Sandbox</h2>
            <fieldset style={{ margin: 0, padding: 0, border: 0 }}>
              <legend className="s13 strong" style={{ marginBottom: 8 }}>
                Where worker agents run
              </legend>
              <div className="row">
                {(
                  [
                    ['local', 'Local git worktree'],
                    ['docker', 'Docker container'],
                  ] as const
                ).map(([mode, text]) => (
                  <label key={mode} className="radio">
                    <input
                      type="radio"
                      name="sandbox-mode"
                      checked={(c.sandbox?.mode ?? 'local') === mode}
                      onChange={() => set('sandbox.mode', mode)}
                    />
                    {text}
                  </label>
                ))}
              </div>
            </fieldset>
            <span className="s13 ink-2">
              {(c.sandbox?.mode ?? 'local') === 'local'
                ? 'Each task gets its own git worktree on this host. The CLIs run as you, with your login and settings.'
                : 'Each run starts the runner image with the worktree mounted, a read-only root filesystem and copies of your Claude and Codex config and login. Build the image with `pnpm runner:build`.'}
            </span>
            {c.sandbox?.mode === 'docker' && (
              <div className="row-16">
                <label className="field" style={{ flex: '1 1 240px' }}>
                  Runner image
                  <input
                    className="input mono"
                    placeholder="factory-runner:local"
                    value={c.sandbox?.image ?? ''}
                    onChange={(e) => set('sandbox.image', e.target.value || null)}
                  />
                </label>
                <label className="field" style={{ flex: '1 1 200px' }}>
                  Network
                  <input
                    className="input mono"
                    value={c.sandbox?.network ?? 'bridge'}
                    onChange={(e) => set('sandbox.network', e.target.value)}
                  />
                </label>
                <label className="field" style={{ flex: '1 1 240px' }}>
                  Egress proxy
                  <input
                    className="input mono"
                    placeholder="http://egress:3128"
                    value={c.sandbox?.proxy ?? ''}
                    onChange={(e) => set('sandbox.proxy', e.target.value || null)}
                  />
                </label>
              </div>
            )}
          </section>

          <section id="jev" aria-labelledby="jev-h" className="card" style={{ gap: 16 }}>
            <h2 id="jev-h">Jev judgments</h2>
            <div className="row-16">
              <label className="field" style={{ flex: '1 1 240px' }}>
                Model
                <input
                  className="input mono"
                  value={c.jev?.model ?? ''}
                  onChange={(e) => set('jev.model', e.target.value)}
                />
              </label>
              <div className="stack" style={{ flex: '1 1 320px', gap: 6 }}>
                <span className="s13 strong">API key</span>
                <span className="s13 ink-2">
                  Held by the orchestrator only (JEV_API_KEY at boot). Never passed to agent containers.
                </span>
              </div>
            </div>

            <div className="stack-12 divider">
              <span className="strong">Routing thresholds</span>
              <div className="row-16" style={{ gap: 20 }}>
                <label className="field" style={{ flex: '1 1 260px' }}>
                  <span className="spread">
                    <span>Route automatically at or above</span>
                    <span className="mono" data-testid="auto-value">
                      {fmt(auto)}
                    </span>
                  </span>
                  <input
                    type="range"
                    min={55}
                    max={99}
                    value={auto}
                    data-testid="threshold-auto"
                    onChange={(e) =>
                      set('jev.thresholds', {
                        auto: Math.max(Number(e.target.value), sup + 5) / 100,
                        supervisor: sup / 100,
                      })
                    }
                  />
                </label>
                <label className="field" style={{ flex: '1 1 260px' }}>
                  <span className="spread">
                    <span>Supervisor reviews at or above</span>
                    <span className="mono">{fmt(sup)}</span>
                  </span>
                  <input
                    type="range"
                    min={10}
                    max={90}
                    value={sup}
                    data-testid="threshold-supervisor"
                    onChange={(e) =>
                      set('jev.thresholds', {
                        auto: auto / 100,
                        supervisor: Math.min(Number(e.target.value), auto - 5) / 100,
                      })
                    }
                  />
                </label>
              </div>
              <div aria-hidden="true" className="bands">
                <div style={{ width: `${sup}%`, background: '#fff3dc', color: '#7a4a00' }}>Ask a human</div>
                <div style={{ width: `${auto - sup}%`, background: '#eaf0ff', color: '#1f3fa8' }}>
                  Supervisor
                </div>
                <div style={{ width: `${100 - auto}%`, background: '#e6f4ec', color: '#1e6b3f' }}>Auto</div>
              </div>
              <span className="s13 ink-2">
                At or above {fmt(auto)} the orchestrator routes on its own. From {fmt(sup)} to {fmt(auto)} the
                supervisor agent decides. Below {fmt(sup)} the item waits for you.
              </span>
              <Toggle
                id="jev-fallback"
                checked={c.jev?.fallback_to_supervisor ?? true}
                onChange={(v) => set('jev.fallback_to_supervisor', v)}
                title="Fall back to the supervisor agent if Jev is unavailable"
                desc="Same questions, answered with a JSON schema. Marked as a fallback in the ledger."
              />
            </div>

            <div className="stack-8 divider">
              <span className="strong">Judgment catalog</span>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Checkpoint</th>
                      <th scope="col">Questions</th>
                      <th scope="col">Last 7 days</th>
                      <th scope="col">Human overrides</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(catalog.data ?? []).map((e) => (
                      <tr key={e.id}>
                        <td className="mono">{e.id}</td>
                        <td>
                          {e.questions.length} · {e.questions.map((q) => q.name).join(', ')}
                        </td>
                        <td>{e.last7Days}</td>
                        <td>{e.last7Days ? `${Math.round((e.overrides / e.last7Days) * 100)}%` : '–'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          <section id="policies" aria-labelledby="pol-h" className="card" style={{ gap: 16 }}>
            <h2 id="pol-h">Policies and budgets</h2>
            <div className="stack-8">
              <span className="strong">Triggers</span>
              <label className="field" style={{ maxWidth: 360 }}>
                Trigger label
                <input
                  className="input mono"
                  value={c.triggers?.label ?? 'factory'}
                  onChange={(e) => set('triggers.label', e.target.value)}
                />
              </label>
              <Toggle
                id="t-write"
                checked={c.triggers?.require_write_access ?? true}
                onChange={(v) => set('triggers.require_write_access', v)}
                title="Only act on issues from people with write access"
              />
              <Toggle
                id="t-bots"
                checked={c.triggers?.ignore_bots ?? true}
                onChange={(v) => set('triggers.ignore_bots', v)}
                title="Ignore issues opened by bots"
              />
              <Toggle
                id="t-assign"
                checked={c.triggers?.allow_bot_assignment ?? true}
                onChange={(v) => set('triggers.allow_bot_assignment', v)}
                title="Also start when the factory bot is assigned"
              />
              <Toggle
                id="t-paused"
                checked={c.policies?.intake_paused ?? false}
                onChange={(v) => set('policies.intake_paused', v)}
                title="Pause intake"
                desc="New issues are stored but not picked up until intake resumes."
              />
            </div>

            <div className="stack-8 divider">
              <span className="strong">Parallel work</span>
              <span className="small muted">
                No count limits the PDCA loop: a task reworks until it is accepted, the user stops it, or a
                concrete blocker requires a decision.
              </span>
              <div className="row-16">
                <NumberField
                  text="Max parallel tasks per issue"
                  min={1}
                  value={c.policies?.max_parallel_tasks ?? 3}
                  onChange={(v) => set('policies.max_parallel_tasks', v)}
                />
              </div>
            </div>

            <div className="stack-8 divider">
              <span className="strong">Deploys and merges</span>
              <Toggle
                id="p-preview"
                checked={c.policies?.preview_deploy ?? true}
                onChange={(v) => set('policies.preview_deploy', v)}
                title="Deploy to preview automatically after review passes"
              />
              <Toggle
                id="p-merge"
                checked={c.policies?.merge_on_approve ?? false}
                onChange={(v) => set('policies.merge_on_approve', v)}
                title="Merge the pull request when a person approves"
              />
              <Toggle
                id="p-prod"
                checked
                disabled
                onChange={() => {}}
                title="Production deploys need human approval (locked)"
              />
            </div>

            <div className="stack-8 divider">
              <span className="strong">Learning and watching</span>
              <Toggle
                id="p-learn"
                checked={c.policies?.learn_preferences ?? true}
                onChange={(v) => set('policies.learn_preferences', v)}
                title="Remember what people decide for later work"
                desc="A reply or replan note from someone with write access may become a project preference (P-n) that every later plan and briefing follows. /factory forget P-n retires one; a weekly review merges duplicates (Preferences, below)."
              />
              <Toggle
                id="p-watch"
                checked={c.policies?.watch_default_branch ?? false}
                onChange={(v) => set('policies.watch_default_branch', v)}
                title="Watch the default branch"
                desc="Runs the required checks on each new head and, when one fails, opens a bug issue for the factory with the failing output."
              />
              <Toggle
                id="p-watch-prs"
                checked={c.policies?.watch_pull_requests ?? true}
                onChange={(v) => set('policies.watch_pull_requests', v)}
                title="Watch the factory's pull requests"
                desc="Failing CI on a pull request awaiting review is replanned, once per new commit, with evidence-based progress checks. A branch behind or conflicting with the default branch is brought up to date and pushed when the required checks pass; a conflict is reported."
              />
              <Toggle
                id="p-follow-ups"
                checked={c.policies?.propose_follow_ups ?? false}
                onChange={(v) => set('policies.propose_follow_ups', v)}
                title="Propose follow-ups"
                desc="When work reaches review, the follow-ups the agents reported become one issue labelled factory:proposed. Nothing starts until someone adds the trigger label."
              />
              <div className="row">
                <NumberField
                  text="Remind after (hours, 0 = never)"
                  value={c.policies?.reminders?.after_hours ?? 24}
                  onChange={(v) => set('policies.reminders.after_hours', v)}
                />
                <NumberField
                  text="Reminders at most"
                  value={c.policies?.reminders?.max ?? 2}
                  onChange={(v) => set('policies.reminders.max', v)}
                />
              </div>
              <Toggle
                id="p-proceed"
                checked={c.policies?.reminders?.proceed_without_answer ?? true}
                onChange={(v) => set('policies.reminders.proceed_without_answer', v)}
                title="Go ahead when questions stay unanswered"
                desc="After the last reminder, the factory plans with best practice and states what it assumed. Approval and escalations always wait for a person."
              />
            </div>

            <div className="stack-8 divider">
              <span className="strong">Earned autonomy</span>
              <span className="s13 ink-2">
                Small, unflagged work of a listed kind merges without a person once people approved the last
                pull requests of that kind unchanged. The reason is posted on the issue.
              </span>
              <fieldset style={{ margin: 0, padding: 0, border: 0 }}>
                <legend className="s13 strong" style={{ marginBottom: 8 }}>
                  Kinds that may earn it
                </legend>
                <div className="row">
                  {WORK_KINDS.map((k) => {
                    const kinds: string[] = c.policies?.autonomy?.kinds ?? [];
                    return (
                      <label key={k} className="radio">
                        <input
                          type="checkbox"
                          data-testid={`autonomy-${k}`}
                          checked={kinds.includes(k)}
                          onChange={(e) =>
                            set(
                              'policies.autonomy.kinds',
                              WORK_KINDS.filter((x) => (x === k ? e.target.checked : kinds.includes(x))),
                            )
                          }
                        />
                        {label(k)}
                      </label>
                    );
                  })}
                </div>
              </fieldset>
              <div className="row-16">
                <label className="field" style={{ flex: '1 1 180px' }}>
                  Largest size
                  <select
                    className="select"
                    value={c.policies?.autonomy?.max_size ?? 'S'}
                    onChange={(e) => set('policies.autonomy.max_size', e.target.value)}
                  >
                    {SIZES.map((z) => (
                      <option key={z}>{z}</option>
                    ))}
                  </select>
                </label>
                <NumberField
                  text="Approved pull requests needed"
                  min={1}
                  value={c.policies?.autonomy?.earn_after ?? 3}
                  onChange={(v) => set('policies.autonomy.earn_after', v)}
                />
              </div>
              {(c.policies?.autonomy?.kinds ?? []).length > 0 && c.policies?.checker === false && (
                <span className="small tone-warn">
                  The checker is off for this project, so nothing merges on earned autonomy.
                </span>
              )}
            </div>

            <div className="stack-8 divider">
              <span className="strong">Budgets</span>
              <span className="small muted">
                Cost references are for statistics only. Work continues regardless of these values or missing
                prices.
              </span>
              <div className="row-16">
                <CostField
                  text="Daily cost reference (USD)"
                  value={c.budgets?.daily_usd === undefined ? 150 : c.budgets.daily_usd}
                  fallback={150}
                  testId="budget-daily"
                  hint="Every issue in the project, per day."
                  onChange={(v) => set('budgets.daily_usd', v)}
                />
                <CostField
                  text="Per-issue cost reference (USD)"
                  value={c.budgets?.per_work_item_usd === undefined ? 40 : c.budgets.per_work_item_usd}
                  fallback={40}
                  testId="budget-item"
                  hint="Every agent on one issue. /factory budget changes it for one issue."
                  onChange={(v) => set('budgets.per_work_item_usd', v)}
                />
                <NumberField
                  text="Task wall clock (minutes)"
                  min={1}
                  value={c.budgets?.task_wall_clock_minutes ?? 30}
                  onChange={(v) => set('budgets.task_wall_clock_minutes', v)}
                />
              </div>
            </div>

            <div className="stack-8 divider">
              <span className="strong">Notifications</span>
              <Toggle
                id="n-esc"
                checked={c.notifications?.email_on_escalation ?? true}
                onChange={(v) => set('notifications.email_on_escalation', v)}
                title="Email me when a run escalates"
              />
              <Toggle
                id="n-appr"
                checked={c.notifications?.notify_on_approval_waiting ?? true}
                onChange={(v) => set('notifications.notify_on_approval_waiting', v)}
                title="Notify me when an approval is waiting"
              />
            </div>
          </section>
        </div>
      </div>
      <div hidden={section !== 'policies'}>
        <Preferences projectId={project.id} />
      </div>
    </>
  );
}
