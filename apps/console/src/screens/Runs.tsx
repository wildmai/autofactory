// Runs (`/runs`): every work item in the project, newest activity first.
import { Link } from '@tanstack/react-router';
import { money, since, useWorkItems } from '../api';
import { useProject } from '../components/Layout';
import { KindPill, label } from '../components/ui';

export function Runs() {
  const { project } = useProject();
  const items = useWorkItems(project?.id);
  return (
    <>
      <div className="page-head">
        <div className="stack">
          <h1>Runs</h1>
          <p className="muted">Work items in {project?.slug}, most recently active first.</p>
        </div>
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
            {(items.data ?? []).map((i) => (
              <tr key={i.id}>
                <td className="mono">
                  <Link to="/runs/$workItemId" params={{ workItemId: i.id }}>
                    {i.externalKey}
                  </Link>
                </td>
                <td>{i.title}</td>
                <td>
                  <KindPill kind={i.kind} />
                </td>
                <td>{label(i.state)}</td>
                <td>{money(i.spentUsd)}</td>
                <td>{since(i.updatedAt)}</td>
              </tr>
            ))}
            {items.data?.length === 0 && (
              <tr>
                <td colSpan={6} className="muted">
                  No work items yet. Label an issue with the trigger label to start one.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}
