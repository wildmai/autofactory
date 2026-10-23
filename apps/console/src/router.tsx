import { createRootRoute, createRoute, createRouter } from '@tanstack/react-router';
import { Layout } from './components/Layout';
import { Agents } from './screens/Agents';
import { Monitor } from './screens/Monitor';
import { RunDetail } from './screens/RunDetail';
import { Runs } from './screens/Runs';
import { Settings } from './screens/Settings';

// Section 13: Monitor `/`, Run detail `/runs/:workItemId`, Agent roles `/agents/:roleId?`, Settings `/settings`.
const root = createRootRoute({ component: Layout });
const monitor = createRoute({ getParentRoute: () => root, path: '/', component: Monitor });
const runs = createRoute({ getParentRoute: () => root, path: '/runs', component: Runs });
const run = createRoute({
  getParentRoute: () => root,
  path: '/runs/$workItemId',
  component: function RunRoute() {
    const { workItemId } = run.useParams();
    return <RunDetail workItemId={workItemId} />;
  },
});
const agents = createRoute({
  getParentRoute: () => root,
  path: '/agents',
  component: () => <Agents roleId={null} />,
});
const agent = createRoute({
  getParentRoute: () => root,
  path: '/agents/$roleId',
  component: function AgentRoute() {
    const { roleId } = agent.useParams();
    return <Agents roleId={roleId} />;
  },
});
const settings = createRoute({ getParentRoute: () => root, path: '/settings', component: Settings });

export const router = createRouter({
  routeTree: root.addChildren([monitor, runs, run, agents, agent, settings]),
  defaultPreload: 'intent',
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
