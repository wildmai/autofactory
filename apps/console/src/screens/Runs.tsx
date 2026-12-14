// Runs (`/runs`): every work item in the project, newest activity first.
import { Link } from '@tanstack/react-router';
import { Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { HISTORY_PAGE_SIZE, money, since, useHistoryPage } from '../api';
import { useProject } from '../components/Layout';
import { NewIssue } from '../components/NewIssue';
import { KindPill, StateTag } from '../components/ui';

export function Runs() {
  const { project } = useProject();
  return <History key={project?.id} projectId={project?.id} />;
}

function History({ projectId }: { projectId: string | undefined }) {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  useEffect(() => {
    const timer = setTimeout(() => {
      setQuery(search);
      setOffset(0);
    }, 250);
    return () => clearTimeout(timer);
  }, [search]);
  const items = useHistoryPage(projectId, offset, query);
  const rows = items.data?.items ?? [];
  return (
    <>
      <div className="page-head">
        <div className="stack">
          <h1>Runs</h1>
          <p className="muted">Every piece of work, in one place.</p>
        </div>
        <NewIssue />
      </div>
      <div className="spread list-toolbar">
        <label className="search-field">
          <Search size={16} aria-hidden="true" />
          <input
            className="input"
            aria-label="Search work"
            placeholder="Search by title or issue…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <div className="row">
          {(offset > 0 || items.data?.hasMore) && (
            <button
              type="button"
              className="btn"
              disabled={!offset}
              onClick={() => setOffset(offset - HISTORY_PAGE_SIZE)}
            >
              Previous
            </button>
          )}
          <span className="small muted" aria-live="polite">
            {items.isLoading
              ? 'Loading…'
              : offset || items.data?.hasMore
                ? `Page ${offset / HISTORY_PAGE_SIZE + 1}`
                : `${rows.length} work ${rows.length === 1 ? 'item' : 'items'}`}
          </span>
          {(offset > 0 || items.data?.hasMore) && (
            <button
              type="button"
              className="btn"
              disabled={!items.data?.hasMore}
              onClick={() => setOffset(offset + HISTORY_PAGE_SIZE)}
            >
              Next
            </button>
          )}
        </div>
      </div>
      <div className="table-wrap">
        <table className="run-history">
          <thead>
            <tr>
              <th scope="col">Item</th>
              <th scope="col">Title</th>
              <th scope="col">Kind</th>
              <th scope="col">State</th>
              <th scope="col">Spend</th>
              <th scope="col">Updated</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((i) => (
              <tr key={i.id}>
                <td className="mono">
                  <Link to="/runs/$workItemId" params={{ workItemId: i.id }}>
                    {i.externalKey}
                  </Link>
                </td>
                <td>
                  <Link className="work-title" to="/runs/$workItemId" params={{ workItemId: i.id }}>
                    {i.title}
                  </Link>
                </td>
                <td>
                  <KindPill kind={i.kind} />
                </td>
                <td>
                  <StateTag state={i.state} />
                </td>
                <td className="run-spend">{money(i.spentUsd)}</td>
                <td className="run-updated">{since(i.updatedAt)}</td>
              </tr>
            ))}
            {!items.isLoading && rows.length === 0 && (
              <tr>
                <td colSpan={6} className="muted">
                  {items.isError
                    ? 'Could not load runs.'
                    : offset
                      ? 'No more runs.'
                      : query
                        ? 'No work matches your search.'
                        : 'Your first idea starts here. Create an issue to get going.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}
