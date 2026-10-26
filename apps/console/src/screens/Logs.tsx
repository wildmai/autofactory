// Logs (`/logs`; docs/decisions/0016): the orchestrator's recent log lines, filtered by level and text, following
// new lines live over /api/logs/stream.
import { useEffect, useRef, useState } from 'react';
import { type LogRecord, api, useSystem } from '../api';

const LEVELS = ['debug', 'info', 'warn', 'error'] as const;
const KEEP = 2000;
const HIDDEN = new Set(['seq', 'time', 'level', 'levelName', 'msg', 'service', 'pid', 'hostname']);
const TONE: Record<string, string> = {
  warn: 'tone-warn',
  error: 'tone-fail',
  fatal: 'tone-fail',
  debug: 'tone-idle',
};

function fields(r: LogRecord): string {
  return Object.entries(r)
    .filter(([k]) => !HIDDEN.has(k))
    .map(([k, v]) => {
      if (k === 'err' && v && typeof v === 'object')
        return `err=${(v as { message?: string }).message ?? ''}`;
      return `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`;
    })
    .join(' ');
}

export function Logs() {
  const system = useSystem();
  const [level, setLevel] = useState<string>('info');
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [follow, setFollow] = useState(true);
  const [records, setRecords] = useState<LogRecord[]>([]);
  const [open, setOpen] = useState<number | null>(null);
  const [live, setLive] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  // Debounce the text filter.
  useEffect(() => {
    const t = setTimeout(() => setQuery(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);

  useEffect(() => {
    const params = `level=${level}${query ? `&q=${encodeURIComponent(query)}` : ''}`;
    let closed = false;
    let source: EventSource | null = null;
    void api<LogRecord[]>('GET', `/api/logs?${params}&limit=500`).then((initial) => {
      if (closed) return;
      setRecords(initial);
      // Resume after the last line fetched, so nothing logged in between is lost.
      const after = initial.at(-1)?.seq ?? 0;
      source = new EventSource(`/api/logs/stream?${params}&after=${after}`, { withCredentials: true });
      source.addEventListener('log', (m) => {
        const r = JSON.parse((m as MessageEvent<string>).data) as LogRecord;
        setRecords((old) => (old.length >= KEEP ? [...old.slice(-KEEP + 1), r] : [...old, r]));
      });
      source.onopen = () => setLive(true);
      source.onerror = () => setLive(false);
    });
    return () => {
      closed = true;
      source?.close();
      setLive(false);
    };
  }, [level, query]);

  useEffect(() => {
    if (follow && box.current && records.length) box.current.scrollTop = box.current.scrollHeight;
  }, [records, follow]);

  const download = () => {
    const blob = new Blob([records.map((r) => JSON.stringify(r)).join('\n')], {
      type: 'application/x-ndjson',
    });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `factory-logs-${new Date().toISOString().slice(0, 19).replace(/:/g, '')}.jsonl`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const file = system.data?.logs.file;
  return (
    <>
      <div className="page-head">
        <div className="stack">
          <h1>Logs</h1>
          <p className="muted">
            The orchestrator's last {KEEP.toLocaleString()} lines, newest at the bottom.
            {file && (
              <>
                {' '}
                Also in{' '}
                <span className="mono" style={{ overflowWrap: 'anywhere' }}>
                  {file}
                </span>{' '}
                (<span className="mono">factory logs -f</span>).
              </>
            )}
          </p>
        </div>
        <span className={`tag ${live ? 'tone-ok' : 'tone-idle'}`}>{live ? 'Live' : 'Connecting…'}</span>
      </div>

      <div className="card" style={{ gap: 12 }}>
        <div className="row" style={{ flexWrap: 'wrap', gap: 12 }}>
          {/* biome-ignore lint/a11y/useSemanticElements: a segmented control, styled as one group of buttons */}
          <div className="segmented" role="group" aria-label="Minimum level">
            {LEVELS.map((l) => (
              <button key={l} type="button" aria-pressed={level === l} onClick={() => setLevel(l)}>
                {l[0]!.toUpperCase() + l.slice(1)}
              </button>
            ))}
          </div>
          <input
            className="input"
            style={{ flex: '1 1 220px' }}
            type="search"
            placeholder="Filter: text, job, work item id…"
            aria-label="Filter logs"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <label className="row s13" style={{ gap: 6 }}>
            <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
            Follow
          </label>
          <button type="button" className="btn" onClick={() => setRecords([])}>
            Clear view
          </button>
          <button type="button" className="btn" onClick={download} disabled={!records.length}>
            Download
          </button>
        </div>

        <div
          className="log logs-view"
          ref={box}
          role="log"
          aria-live="off"
          data-testid="log-lines"
          onScroll={(e) => {
            const el = e.currentTarget;
            const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
            if (follow !== atBottom) setFollow(atBottom);
          }}
        >
          {records.length === 0 ? (
            <span className="t">No lines{query ? ' match this filter' : ' yet'}.</span>
          ) : (
            records.map((r) => (
              <button
                key={r.seq}
                type="button"
                className="line log-line"
                aria-expanded={open === r.seq}
                onClick={() => setOpen(open === r.seq ? null : r.seq)}
              >
                <span className="t">{new Date(r.time).toLocaleTimeString([], { hour12: false })}</span>
                <span className={`lvl ${TONE[r.levelName] ?? ''}`}>{r.levelName.toUpperCase()}</span>
                <span className="msg">
                  {r.msg}
                  {open === r.seq ? (
                    <pre className="detail">{JSON.stringify(r, null, 2)}</pre>
                  ) : (
                    <span className="t"> {fields(r)}</span>
                  )}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </>
  );
}
