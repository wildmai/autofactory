import { Link, Outlet, useNavigate, useRouterState } from '@tanstack/react-router';
import { Activity, Bot, History, Settings2, SquareTerminal } from 'lucide-react';
import { createContext, useContext, useEffect, useState } from 'react';
import { ApiError, type Project, useHealth, useProjects } from '../api';
import { useStream } from '../stream';
import { SignIn } from './SignIn';
import { Toaster } from './Toast';
import { ToolApprovals } from './ToolApprovals';
import { ToolRequests } from './ToolRequests';

type ProjectCtx = {
  connected: boolean;
  project: Project | undefined;
  projects: Project[];
  setProjectId: (id: string) => void;
};
const Ctx = createContext<ProjectCtx>({
  connected: false,
  project: undefined,
  projects: [],
  setProjectId: () => {},
});
export const useProject = () => useContext(Ctx);

const STORE = 'factory.project';
const NEW = '__new__';
const SETUP_PATHS = ['/setup', '/logs'];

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

/** The live-updates line: a stream exists only for a project, so without one there is nothing to reconnect to. */
export function liveText(projectId: string | undefined, connected: boolean): string {
  if (!projectId) return 'Live updates start once a project is added';
  return connected ? 'Updates in real time' : 'Reconnecting to live updates…';
}

function liveTitle(projectId: string | undefined, connected: boolean): string {
  if (!projectId) return 'No project yet';
  return connected ? 'Live updates on' : 'Live updates reconnecting';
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
  const navigate = useNavigate();
  const path = useRouterState({ select: (s) => s.location.pathname });
  // No project yet: the setup wizard is the first screen.
  const empty = projects.isSuccess && list.length === 0;
  useEffect(() => {
    if (empty && !SETUP_PATHS.includes(path)) void navigate({ to: '/setup' });
  }, [empty, path, navigate]);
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
    <Ctx.Provider value={{ connected, project, projects: list, setProjectId }}>
      <header className="header">
        <div className="header-inner">
          <Link to="/" className="brand">
            <Logo />
            Factory
          </Link>
          <span className="workspace-label">Workspace</span>
          {list.length > 0 && (
            <select
              className="select project-select"
              value={project?.id ?? ''}
              onChange={(e) => {
                if (e.target.value === NEW) void navigate({ to: '/setup' });
                else setProjectId(e.target.value);
              }}
              aria-label="Project"
            >
              {list.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
              <option value={NEW}>New project…</option>
            </select>
          )}
          <nav aria-label="Primary" className="nav">
            <Link to="/" activeOptions={{ exact: true }} activeProps={{ 'aria-current': 'page' }}>
              <Activity size={18} aria-hidden="true" />
              Monitor
            </Link>
            <Link to="/runs" activeProps={{ 'aria-current': 'page' }}>
              <History size={18} aria-hidden="true" />
              Runs
            </Link>
            <Link to="/agents" activeProps={{ 'aria-current': 'page' }}>
              <Bot size={18} aria-hidden="true" />
              Agents
            </Link>
            <Link to="/settings" activeProps={{ 'aria-current': 'page' }}>
              <Settings2 size={18} aria-hidden="true" />
              Settings
            </Link>
            <Link to="/logs" activeProps={{ 'aria-current': 'page' }}>
              <SquareTerminal size={18} aria-hidden="true" />
              Logs
            </Link>
          </nav>
          <div className="header-right">
            <span className={`health ${healthy ? 'ok' : 'down'}`} title={liveTitle(project?.id, connected)}>
              <span className="dot" aria-hidden="true" />
              {healthy ? 'Factory is online' : 'Factory is offline'}
            </span>
            <span className="small muted">{liveText(project?.id, connected)}</span>
          </div>
        </div>
      </header>
      <main className="main">
        {projects.isLoading ? (
          <p className="muted">Loading…</p>
        ) : list.length === 0 && !SETUP_PATHS.includes(path) ? (
          <p className="muted">Loading…</p>
        ) : (
          <>
            <ToolApprovals projectId={project?.id} />
            <ToolRequests projectId={project?.id} />
            <Outlet />
          </>
        )}
      </main>
      <Toaster />
    </Ctx.Provider>
  );
}
