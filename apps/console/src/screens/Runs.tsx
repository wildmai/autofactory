// Runs (`/runs`): every work item in the project, newest activity first.
import { Link } from '@tanstack/react-router';
import { Search } from 'lucide-react';
import { useState } from 'react';
import { money, since, useWorkItems } from '../api';
import { useProject } from '../components/Layout';
import { NewIssue } from '../components/NewIssue';
import { KindPill, StateTag } from '../components/ui';

export function Runs() {
  const { project } = useProject();
  const items = useWorkItems(project?.id);
  const [search, setSearch] = useState('');
  const rows = (items.data ?? []).filter((item) =>
    `${item.externalKey} ${item.title} ${item.state}`.toLowerCase().includes(search.toLowerCase()),
  );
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
        <span className="small muted">
          {rows.length} work {rows.length === 1 ? 'item' : 'items'}
        </span>
      </div>
      <div className="table-wrap">
        <table>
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
                <td>{money(i.spentUsd)}</td>
                <td>{since(i.updatedAt)}</td>
              </tr>
            ))}
            {!items.isLoading && rows.length === 0 && (
              <tr>
                <td colSpan={6} className="muted">
                  {search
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
