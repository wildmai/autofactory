// Setup (`/setup`, and the first screen when there are no projects; docs/decisions/0016): environment checks,
// tracker and repository, project basics, then create, bind and watch verification. Everything else is in Settings.
import { Link } from '@tanstack/react-router';
import { type ReactElement, type ReactNode, cloneElement, useId, useState } from 'react';
import { type Config, type EnvCheck, type Project, api, queryClient, useProjects, useSystem } from '../api';
import { useProject } from '../components/Layout';
import { BindingCard } from './Settings';

type Provider = 'github' | 'linear';
type Draft = {
  provider: Provider;
  repo: string;
  projectNumber: string;
  teamKey: string;
  repoUrl: string;
  token: string;
  name: string;
  slug: string;
  slugTouched: boolean;
  branch: string;
  label: string;
  checks: { build: string; test: string; lint: string; typecheck: string };
  dailyUsd: number;
  perItemUsd: number;
};

const STEPS = ['Environment', 'Tracker', 'Project', 'Connect'] as const;
const REPO = /^[\w.-]+\/[\w.-]+$/;

export const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

/** The settings document POST /api/projects takes; section 16 defaults fill the rest. */
export function draftConfig(d: Draft): Config {
  const checks = Object.fromEntries(Object.entries(d.checks).map(([k, v]) => [k, v.trim() || null]));
  const bindings =
    d.provider === 'github'
      ? {
          github: {
            owner: d.repo.split('/')[0],
            repo: d.repo.split('/')[1],
            ...(d.projectNumber ? { project_number: Number(d.projectNumber) } : {}),
          },
        }
      : {
          linear: { team_key: d.teamKey.trim() },
          status_source: 'linear',
          internal: 'linear',
          ...(d.repoUrl.trim() ? { repo_url: d.repoUrl.trim() } : {}),
        };
  return {
    project: { slug: d.slug, name: d.name.trim() || d.slug, default_branch: d.branch.trim() || 'main' },
    bindings,
    triggers: { label: d.label.trim() || 'factory' },
    checks,
    budgets: { daily_usd: d.dailyUsd, per_work_item_usd: d.perItemUsd },
  };
}

function CheckList({ checks }: { checks: EnvCheck[] }) {
  return (
    <ul
      className="stack"
      style={{ margin: 0, padding: 0, listStyle: 'none', gap: 10 }}
      data-testid="env-checks"
    >
      {checks.map((c) => (
        <li key={c.id} className="row" style={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}>
          <span
            className={`tag ${c.status === 'ok' ? 'tone-ok' : c.status === 'warn' ? 'tone-warn' : 'tone-fail'}`}
            style={{ minWidth: 72, justifyContent: 'center', textAlign: 'center' }}
          >
            {c.status === 'ok' ? 'Pass' : c.status === 'warn' ? 'Optional' : 'Missing'}
          </span>
          <span className="stack" style={{ gap: 2 }}>
            <span className="strong">{c.label}</span>
            <span className="s13 ink-2">{c.detail}</span>
            {c.status !== 'ok' && c.fix && <span className="small muted">{c.fix}</span>}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** A labelled control with an optional hint; the hint is the control's description, not part of its name. */
function Field({ text, hint, children }: { text: string; hint?: ReactNode; children: ReactElement }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{text}</label>
      {cloneElement(children as ReactElement<{ id?: string; 'aria-describedby'?: string }>, {
        id,
        'aria-describedby': hint ? `${id}-hint` : undefined,
      })}
      {hint && (
        <span id={`${id}-hint`} className="small muted">
          {hint}
        </span>
      )}
    </div>
  );
}

export function Setup() {
  const system = useSystem();
  const projects = useProjects();
  const [first] = useState(() => (projects.data?.length ?? 0) === 0);
  const { setProjectId } = useProject();
  const [step, setStep] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<Project | null>(null);
  const [d, setD] = useState<Draft>({
    provider: 'github',
    repo: '',
    projectNumber: '',
    teamKey: '',
    repoUrl: '',
    token: '',
    name: '',
    slug: '',
    slugTouched: false,
    branch: 'main',
    label: 'factory',
    checks: { build: '', test: '', lint: '', typecheck: '' },
    dailyUsd: 150,
    perItemUsd: 40,
  });
  const set = (patch: Partial<Draft>) => setD((x) => ({ ...x, ...patch }));
  const setTarget = (patch: Partial<Draft>) =>
    setD((x) => {
      const next = { ...x, ...patch };
      const base = next.provider === 'github' ? (next.repo.split('/')[1] ?? '') : next.teamKey;
      if (!x.slugTouched) next.slug = slugify(base);
      if (!x.name || x.name === (x.provider === 'github' ? x.repo.split('/')[1] : x.teamKey))
        next.name = base;
      return next;
    });

  const checks = system.data?.checks ?? [];
  const failing = checks.filter((c) => c.status === 'fail');
  const trackerOk =
    !!d.token && (d.provider === 'github' ? REPO.test(d.repo.trim()) : d.teamKey.trim().length > 0);
  const slugOk = /^[a-z0-9][a-z0-9-]*$/.test(d.slug);
  const live = created ? projects.data?.find((p) => p.id === created.id) : undefined;
  const binding = live?.bindings[0];

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      let project = created;
      if (!project) {
        project = await api<Project>('POST', '/api/projects', { config: draftConfig(d) });
        setCreated(project);
        setProjectId(project.id);
      }
      const body =
        d.provider === 'github'
          ? { token: d.token, owner: d.repo.split('/')[0], repo: d.repo.split('/')[1] }
          : { token: d.token, team_key: d.teamKey.trim() };
      await api('POST', `/api/projects/${project.id}/bindings/${d.provider}`, body);
      set({ token: '' });
      await queryClient.invalidateQueries({ queryKey: ['projects'] });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const target = d.provider === 'github' ? d.repo : `Linear team ${d.teamKey}`;
  return (
    <div className="stack-20" style={{ maxWidth: 760, margin: '0 auto', width: '100%' }}>
      <div className="stack">
        <h1>{first ? 'Set up the factory' : 'New project'}</h1>
        <p className="muted">
          Connect a repository and its tracker. Issues with the trigger label become work items; the factory
          plans them, runs agents and opens a pull request for your review.
        </p>
      </div>

      <ol className="steps" aria-label="Setup steps">
        {STEPS.map((s, i) => (
          <li key={s} aria-current={i === step ? 'step' : undefined} className={i < step ? 'done' : ''}>
            <span className="n">{i + 1}</span>
            {s}
          </li>
        ))}
      </ol>

      {step === 0 && (
        <section className="card" aria-labelledby="env-h" style={{ gap: 16 }}>
          <div className="spread" style={{ alignItems: 'center' }}>
            <h2 id="env-h">This machine</h2>
            <button
              type="button"
              className="btn"
              onClick={async () => {
                await api('GET', '/api/system?refresh=1').then((s) =>
                  queryClient.setQueryData(['system'], s),
                );
              }}
            >
              Check again
            </button>
          </div>
          {system.isLoading ? <p className="muted">Checking…</p> : <CheckList checks={checks} />}
          {failing.length > 0 && (
            <p className="s13 tone-warn" style={{ margin: 0 }}>
              Install what is missing before work starts. You can finish setup now and fix it later.
            </p>
          )}
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn primary" onClick={() => setStep(1)}>
              Continue
            </button>
          </div>
        </section>
      )}

      {step === 1 && (
        <form
          className="card"
          aria-labelledby="tracker-h"
          style={{ gap: 16 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (trackerOk) setStep(2);
          }}
        >
          <h2 id="tracker-h">Tracker and repository</h2>
          {/* biome-ignore lint/a11y/useSemanticElements: a segmented control, styled as one group of buttons */}
          <div className="segmented" role="group" aria-label="Tracker" style={{ alignSelf: 'flex-start' }}>
            {(['github', 'linear'] as const).map((p) => (
              <button
                key={p}
                type="button"
                aria-pressed={d.provider === p}
                onClick={() => setTarget({ provider: p })}
              >
                {p === 'github' ? 'GitHub' : 'Linear'}
              </button>
            ))}
          </div>
          {d.provider === 'github' ? (
            <div className="setup-row">
              <Field text="Repository" hint="Issues come from here; branches and pull requests go here.">
                <input
                  className="input mono"
                  placeholder="owner/repo"
                  value={d.repo}
                  onChange={(e) => setTarget({ repo: e.target.value.trim() })}
                  aria-invalid={d.repo !== '' && !REPO.test(d.repo)}
                />
              </Field>
              <Field text="GitHub Project number (optional)" hint="Mirror status to a Projects board.">
                <input
                  className="input"
                  inputMode="numeric"
                  value={d.projectNumber}
                  onChange={(e) => set({ projectNumber: e.target.value.replace(/\D/g, '') })}
                />
              </Field>
            </div>
          ) : (
            <div className="setup-row">
              <Field text="Team key" hint="For example ENG; issues come from this team.">
                <input
                  className="input mono"
                  value={d.teamKey}
                  onChange={(e) => setTarget({ teamKey: e.target.value.trim().toUpperCase() })}
                />
              </Field>
              <Field
                text="Git clone URL"
                hint="The code the agents change. Bind GitHub later for pull requests."
              >
                <input
                  className="input mono"
                  placeholder="https://github.com/owner/repo.git"
                  value={d.repoUrl}
                  onChange={(e) => set({ repoUrl: e.target.value })}
                />
              </Field>
            </div>
          )}
          <Field
            text={d.provider === 'github' ? 'Token' : 'Linear API key'}
            hint={
              d.provider === 'github' ? (
                <>
                  A fine-grained token with Issues, Pull requests and Contents (read and write) on this
                  repository, or paste the output of <span className="mono">gh auth token</span>. Stored
                  encrypted.
                </>
              ) : (
                'Linear settings → API → Personal API keys. Stored encrypted.'
              )
            }
          >
            <input
              className="input"
              type="password"
              autoComplete="off"
              value={d.token}
              onChange={(e) => set({ token: e.target.value.trim() })}
            />
          </Field>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <button type="button" className="btn" onClick={() => setStep(0)}>
              Back
            </button>
            <button type="submit" className="btn primary" disabled={!trackerOk}>
              Continue
            </button>
          </div>
        </form>
      )}

      {step === 2 && (
        <form
          className="card"
          aria-labelledby="project-h"
          style={{ gap: 16 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (slugOk) setStep(3);
          }}
        >
          <h2 id="project-h">Project</h2>
          <div className="setup-row">
            <Field text="Name">
              <input className="input" value={d.name} onChange={(e) => set({ name: e.target.value })} />
            </Field>
            <Field
              text="Short name"
              hint="Lowercase letters, digits and dashes; used in branch and folder names."
            >
              <input
                className="input mono"
                value={d.slug}
                aria-invalid={!slugOk}
                onChange={(e) => set({ slug: e.target.value, slugTouched: true })}
              />
            </Field>
          </div>
          <div className="setup-row">
            <Field text="Default branch">
              <input
                className="input mono"
                value={d.branch}
                onChange={(e) => set({ branch: e.target.value })}
              />
            </Field>
            <Field text="Trigger label" hint="Add this label to an issue to hand it to the factory.">
              <input
                className="input mono"
                value={d.label}
                onChange={(e) => set({ label: e.target.value })}
              />
            </Field>
          </div>
          <div className="stack" style={{ gap: 8 }}>
            <span className="strong">Checks</span>
            <span className="s13 ink-2">
              Commands run in the worktree after every agent run. Leave one empty to skip it.
            </span>
            <div className="setup-row">
              {(['test', 'build', 'lint', 'typecheck'] as const).map((k) => (
                <Field key={k} text={k[0]!.toUpperCase() + k.slice(1)}>
                  <input
                    className="input mono"
                    placeholder={k === 'test' ? 'npm test' : ''}
                    value={d.checks[k]}
                    onChange={(e) => set({ checks: { ...d.checks, [k]: e.target.value } })}
                  />
                </Field>
              ))}
            </div>
          </div>
          <div className="setup-row">
            <Field text="Daily cost reference (USD)">
              <input
                className="input"
                type="number"
                min={0}
                value={d.dailyUsd}
                onChange={(e) => set({ dailyUsd: Number(e.target.value) })}
              />
            </Field>
            <Field text="Per work item (USD)">
              <input
                className="input"
                type="number"
                min={0}
                value={d.perItemUsd}
                onChange={(e) => set({ perItemUsd: Number(e.target.value) })}
              />
            </Field>
          </div>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <button type="button" className="btn" onClick={() => setStep(1)}>
              Back
            </button>
            <button type="submit" className="btn primary" disabled={!slugOk}>
              Continue
            </button>
          </div>
        </form>
      )}

      {step === 3 && (
        <section className="card" aria-labelledby="connect-h" style={{ gap: 16 }}>
          <h2 id="connect-h">Connect</h2>
          <dl className="facts">
            {[
              ['Tracker', d.provider === 'github' ? 'GitHub' : 'Linear'],
              ['Watching', target],
              ['Trigger label', d.label || 'factory'],
              ['Checks', Object.values(d.checks).filter(Boolean).join(' · ') || 'none'],
              ['Budget', `$${d.dailyUsd}/day · $${d.perItemUsd}/item`],
            ].map(([k, v]) => (
              <div key={k} className="fact">
                <dt className="small muted">{k}</dt>
                <dd className="mono s13" style={{ margin: 0 }}>
                  {v}
                </dd>
              </div>
            ))}
          </dl>
          {binding ? (
            <>
              <BindingCard b={binding} />
              {binding.status === 'verified' ? (
                <p className="s13" style={{ margin: 0 }}>
                  Ready. Add the <span className="mono">{d.label || 'factory'}</span> label to an issue in{' '}
                  <span className="mono">{target}</span> and watch it on the Monitor.
                </p>
              ) : binding.status === 'pending' ? (
                <p className="s13 muted" style={{ margin: 0 }}>
                  Checking access with live calls…
                </p>
              ) : (
                <p className="s13" style={{ margin: 0 }}>
                  Fix what failed, then re-verify here or in Settings. A new token can be entered in Settings.
                </p>
              )}
              <div className="row" style={{ justifyContent: 'flex-end' }}>
                <Link to="/settings" className="btn">
                  Settings
                </Link>
                <Link to="/" className="btn primary">
                  Go to Monitor
                </Link>
              </div>
            </>
          ) : (
            <>
              {error && (
                <p className="fail s13" role="alert" style={{ margin: 0 }}>
                  {error}
                </p>
              )}
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => setStep(created ? 1 : 2)}
                >
                  Back
                </button>
                <button
                  type="button"
                  className="btn primary"
                  disabled={busy || !d.token}
                  onClick={create}
                  data-testid="setup-create"
                >
                  {busy ? 'Connecting…' : created ? 'Retry connecting' : 'Create project and connect'}
                </button>
              </div>
              {created && !d.token && (
                <p className="s13 muted" style={{ margin: 0 }}>
                  The project exists. Go back to enter the token again, or connect it in Settings.
                </p>
              )}
            </>
          )}
        </section>
      )}
    </div>
  );
}
