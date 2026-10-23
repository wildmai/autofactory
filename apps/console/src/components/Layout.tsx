import { Link, Outlet } from '@tanstack/react-router';
import { createContext, useContext, useEffect, useState } from 'react';
import { ApiError, type Project, useHealth, useProjects } from '../api';
import { useStream } from '../stream';
import { SignIn } from './SignIn';
import { Toaster } from './Toast';

type ProjectCtx = { project: Project | undefined; projects: Project[]; setProjectId: (id: string) => void };
const Ctx = createContext<ProjectCtx>({ project: undefined, projects: [], setProjectId: () => {} });
export const useProject = () => useContext(Ctx);

const STORE = 'factory.project';

function Logo() {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="1" y="1" width="22" height="22" rx="6" fill="#14171C" />
      <path
        d="M7 16V8.5l5 3.2 5-3.2V16"
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="1.8"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function Layout() {
  const projects = useProjects();
  const health = useHealth();
  const [selected, setSelected] = useState<string | null>(() => {
    try {
      return localStorage.getItem(STORE);
    } catch {
      return null;
    }
  });
  const list = projects.data ?? [];
  const project = list.find((p) => p.id === selected) ?? list[0];
  const connected = useStream(project?.id);
  useEffect(() => {
    if (project) document.title = `Factory · ${project.name}`;
  }, [project]);

  if (projects.error instanceof ApiError && projects.error.status === 401) return <SignIn />;
  const setProjectId = (id: string) => {
    setSelected(id);
    try {
      localStorage.setItem(STORE, id);
    } catch {
      // Private mode: the choice lasts for this page only.
    }
  };
  const healthy = health.data?.ok === true;
  return (
    <Ctx.Provider value={{ project, projects: list, setProjectId }}>
      <header className="header">
        <div className="header-inner">
          <Link to="/" className="brand">
            <Logo />
            Factory
          </Link>
          <nav aria-label="Primary" className="nav">
            <Link to="/" activeOptions={{ exact: true }} activeProps={{ 'aria-current': 'page' }}>
              Monitor
            </Link>
            <Link to="/runs" activeProps={{ 'aria-current': 'page' }}>
              Runs
            </Link>
            <Link to="/agents" activeProps={{ 'aria-current': 'page' }}>
              Agents
            </Link>
            <Link to="/settings" activeProps={{ 'aria-current': 'page' }}>
              Settings
            </Link>
          </nav>
          <div className="header-right">
            {list.length > 0 && (
              <label className="row s13 muted">
                Project
                <select
                  className="select"
                  value={project?.id ?? ''}
                  onChange={(e) => setProjectId(e.target.value)}
                  aria-label="Project"
                >
                  {list.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.slug}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <span
              className={`health ${healthy ? 'ok' : 'down'}`}
              title={connected ? 'Live updates on' : 'Live updates reconnecting'}
            >
              <span className="dot" aria-hidden="true" />
              {healthy ? 'Orchestrator healthy' : 'Orchestrator unreachable'}
            </span>
          </div>
        </div>
      </header>
      <main className="main">
        {projects.isLoading ? (
          <p className="muted">Loading…</p>
        ) : list.length === 0 ? (
          <div className="card">
            <h2>No project yet</h2>
            <p className="ink-2">
              Create one with POST /api/projects, then bind GitHub or Linear in Settings.
            </p>
          </div>
        ) : (
          <Outlet />
        )}
      </main>
      <Toaster />
    </Ctx.Provider>
  );
}
