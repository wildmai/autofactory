import { type FormEvent, useId, useRef, useState } from 'react';
import { HARNESS_NAME, type McpServer, type RoleSpec, type Skill, api, queryClient } from '../api';
import { toast } from '../components/Toast';

type Resource = Skill | McpServer;
type Kind = 'skills' | 'mcp';
type Harness = RoleSpec['harness'];
const TITLES = { skills: 'Skills', mcp: 'MCP servers' } as const;
const API = { skills: '/api/skills', mcp: '/api/mcp-servers' } as const;
const SKILL_DIR = { claude_code: '~/.claude/skills', codex: '~/.codex/skills' } as const;

function encodeFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

function ResourceManager({ kind, harness, items }: { kind: Kind; harness: Harness; items: Resource[] }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const [mode, setMode] = useState<'list' | 'new' | 'import'>('list');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const title = TITLES[kind];
  const skill = kind === 'skills';
  const openMode = (next: typeof mode) => {
    setError('');
    setMode(next);
  };
  const run = async (message: string, action: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await action();
      await queryClient.invalidateQueries({ queryKey: [kind] });
      toast(message);
      setMode('list');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const field = (key: string) => String(fields.get(key) ?? '');
    const importing = mode === 'import';
    const label = skill ? 'Skill' : importing ? 'MCP servers' : 'MCP server';
    void run(`${label} ${importing ? 'imported' : 'added'}`, async () => {
      if (skill && importing) {
        const upload = form.elements.namedItem('folder') as HTMLInputElement;
        const files = Array.from(upload.files ?? []);
        const root = files[0]?.webkitRelativePath.split('/')[0] ?? '';
        if (!files.some((file) => file.webkitRelativePath === `${root}/SKILL.md`)) {
          throw new Error('Choose a folder with SKILL.md at its root');
        }
        const contents = files.filter(
          (file) => !file.webkitRelativePath.split('/').slice(1).includes('.git'),
        );
        const encoded = await Promise.all(
          contents.map(async (file) => ({
            path: file.webkitRelativePath.slice(root.length + 1),
            content: await encodeFile(file),
            encoding: 'base64',
          })),
        );
        await api('POST', API.skills, { name: field('name').trim() || root, files: encoded });
      } else if (skill) {
        await api('POST', API.skills, {
          name: field('name').trim(),
          files: [{ path: 'SKILL.md', content: field('markdown') }],
        });
      } else if (importing) {
        const file = fields.get('jsonFile');
        const content = file instanceof File && file.size ? await file.text() : field('json');
        const json = JSON.parse(content.replace(/^\uFEFF/, ''));
        const name = field('name').trim() || (file instanceof File ? file.name.replace(/\.json$/i, '') : '');
        await api('POST', API.mcp, json?.command && !json.name ? { ...json, name } : json);
      } else {
        await api('POST', API.mcp, {
          name: field('name').trim(),
          command: field('command').trim(),
          description: field('description').trim(),
          args: JSON.parse(field('args') || '[]'),
          env: JSON.parse(field('env') || '{}'),
        });
      }
    });
  };

  return (
    <>
      <button type="button" className="btn small" onClick={() => dialog.current?.showModal()}>
        Manage {skill ? 'skills' : title}
      </button>
      <dialog
        ref={dialog}
        className="dialog"
        aria-labelledby={heading}
        onClose={() => openMode('list')}
        onCancel={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        {mode === 'list' ? (
          <div className="resource-manager">
            <div className="spread row">
              <h2 id={heading}>{title}</h2>
              <div className="row">
                <button type="button" className="btn" disabled={busy} onClick={() => openMode('import')}>
                  Import
                </button>
                <button type="button" className="btn primary" disabled={busy} onClick={() => openMode('new')}>
                  {skill ? 'New skill' : 'New MCP server'}
                </button>
              </div>
            </div>
            {skill && (
              <p className="s13 muted">
                {HARNESS_NAME[harness]} looks in <code>{SKILL_DIR[harness]}</code> by default. Import a copy
                to share it across harnesses.
              </p>
            )}
            {error && (
              <p className="s13 tone-fail" role="alert">
                {error}
              </p>
            )}
            <div className="resource-list">
              {items.map((item) => (
                <div className="resource-entry divider" key={item.name}>
                  <div className="stack" style={{ gap: 3, minWidth: 0 }}>
                    <span className="mono s13 strong">{item.name}</span>
                    {(item.description || ('command' in item && item.command)) && (
                      <span className="s13 ink-2">
                        {item.description || ('command' in item && item.command)}
                      </span>
                    )}
                  </div>
                  {'source' in item && item.source === 'harness' ? (
                    <button
                      type="button"
                      className="btn small"
                      disabled={busy}
                      aria-label={`Import ${item.name}`}
                      onClick={() =>
                        run('Skill imported', () => api('POST', API.skills, { name: item.name, harness }))
                      }
                    >
                      Import copy
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn small danger"
                      disabled={busy}
                      aria-label={`Delete ${item.name}`}
                      onClick={() =>
                        window.confirm(`Delete ${item.name} from the Factory library?`) &&
                        run(`${item.name} deleted`, () =>
                          api('DELETE', `${API[kind]}/${encodeURIComponent(item.name)}`),
                        )
                      }
                    >
                      Delete
                    </button>
                  )}
                </div>
              ))}
              {!items.length && <p className="s13 muted">No {title.toLowerCase()} available.</p>}
            </div>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="btn" disabled={busy} onClick={() => dialog.current?.close()}>
                Close
              </button>
            </div>
          </div>
        ) : (
          <form key={mode} className="resource-form" onSubmit={submit}>
            <h2 id={heading}>
              {mode === 'import'
                ? `Import ${skill ? 'skill folder' : title}`
                : `New ${skill ? 'skill' : 'MCP server'}`}
            </h2>
            {error && (
              <p className="s13 tone-fail" role="alert">
                {error}
              </p>
            )}
            <label className="field">
              {mode === 'import' ? (skill ? 'Name override' : 'Name for an unnamed server') : 'Name'}
              <input
                className="input mono"
                name="name"
                required={mode === 'new'}
                maxLength={80}
                pattern="[a-zA-Z0-9][a-zA-Z0-9_\x2D]*"
                placeholder={mode === 'import' ? 'Use the original name' : 'e.g. project-docs'}
              />
            </label>
            {skill && mode === 'import' && (
              <label className="field">
                Skill folder{' '}
                <input
                  name="folder"
                  type="file"
                  ref={(input) => {
                    if (input) input.setAttribute('webkitdirectory', '');
                  }}
                  required
                />
              </label>
            )}
            {skill && mode === 'new' && (
              <label className="field">
                SKILL.md
                <textarea
                  className="textarea mono"
                  name="markdown"
                  rows={10}
                  required
                  placeholder={
                    '---\nname: project-docs\ndescription: How to write project documentation\n---\n'
                  }
                />
              </label>
            )}
            {!skill && mode === 'import' && (
              <>
                <label className="field">
                  MCP configuration file <input name="jsonFile" type="file" accept=".json,application/json" />
                </label>
                <label className="field">
                  Or paste MCP JSON
                  <textarea
                    className="textarea mono"
                    name="json"
                    rows={7}
                    placeholder={
                      '{ "mcpServers": { "project-docs": { "command": "node", "args": ["server.js"] } } }'
                    }
                  />
                </label>
              </>
            )}
            {!skill && mode === 'new' && (
              <>
                <label className="field">
                  Command <input className="input mono" name="command" required placeholder="node" />
                </label>
                <label className="field">
                  Arguments (JSON array)
                  <input className="input mono" name="args" placeholder={'["server.js"]'} />
                </label>
                <label className="field">
                  Environment (JSON object)
                  <textarea
                    className="textarea mono"
                    name="env"
                    rows={3}
                    placeholder={'{ "TOKEN": "secret:docs-token" }'}
                  />
                </label>
                <label className="field">
                  Description <input className="input" name="description" />
                </label>
              </>
            )}
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="btn" disabled={busy} onClick={() => openMode('list')}>
                Back
              </button>
              <button type="submit" className="btn primary" disabled={busy}>
                {mode === 'import' ? 'Import' : 'Add'}
              </button>
            </div>
          </form>
        )}
      </dialog>
    </>
  );
}

export function AgentResources({
  kind,
  harness,
  items,
  loading,
  error,
  selected,
  onToggle,
}: {
  kind: Kind;
  harness: Harness;
  items: Resource[];
  loading: boolean;
  error: Error | null;
  selected: string[];
  onToggle: (name: string) => void;
}) {
  const heading = useId();
  const [filter, setFilter] = useState('');
  const missing =
    loading || error ? [] : selected.filter((name) => !items.some((item) => item.name === name));
  const visible = items.filter((item) =>
    `${item.name} ${item.description}`.toLowerCase().includes(filter.toLowerCase()),
  );
  return (
    <section className="card" aria-labelledby={heading}>
      <div className="spread row">
        <h3 id={heading} style={{ fontSize: 15 }}>
          {TITLES[kind]}
        </h3>
        <ResourceManager kind={kind} harness={harness} items={items} />
      </div>
      {kind === 'skills' && <p className="s13 muted">{HARNESS_NAME[harness]} and Factory library skills</p>}
      {loading && <p className="s13 muted">Loading…</p>}
      {error && (
        <p className="s13 tone-fail" role="alert">
          {error.message}
        </p>
      )}
      {(items.length > 8 || filter) && (
        <input
          className="input"
          type="search"
          aria-label={`Filter ${TITLES[kind].toLowerCase()}`}
          placeholder={`Filter ${TITLES[kind].toLowerCase()}`}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
      )}
      <div className="resource-list">
        {missing.map((name) => (
          <label className="check" key={name}>
            <input type="checkbox" checked onChange={() => onToggle(name)} />
            <span className="mono s13 strong">{name}</span>
            <span className="tag tone-warn">Unavailable</span>
          </label>
        ))}
        {visible.map((item) => (
          <label className="check" key={item.name}>
            <input
              type="checkbox"
              checked={selected.includes(item.name)}
              onChange={() => onToggle(item.name)}
            />
            <span className="stack" style={{ gap: 2, minWidth: 0, flex: 1 }}>
              <span className="mono s13 strong">{item.name}</span>
              {item.description && <span className="s13 ink-2">{item.description}</span>}
            </span>
            {'source' in item && (
              <span className="tag tone-idle">
                {item.source === 'harness' ? HARNESS_NAME[harness] : 'Library'}
              </span>
            )}
          </label>
        ))}
        {!loading && !error && !visible.length && (
          <p className="s13 muted">
            {items.length ? 'No matches.' : `No ${TITLES[kind].toLowerCase()} available.`}
          </p>
        )}
      </div>
    </section>
  );
}
