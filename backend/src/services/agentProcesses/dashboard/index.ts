/**
 * Dashboards' data at view time (data.ts), as the backend runs it: the
 * processes service's checks (processes.ts `dashboardAccess`) and the
 * configured engine (OPERATON_URL). The route is
 * GET /api/agent-processes/dashboard-data (routes/agentProcesses.ts).
 */
import { getEngine } from '../engine';
import { agentProcessesService } from '../processesPrisma';
import { createDashboardData, type DashboardData } from './data';
import { createSourceReader } from './source';

export { createDashboardData, readDeclaration, type DashboardData } from './data';

let reader: ReturnType<typeof createSourceReader> | null = null;

/** The one instance: its cache is what several viewers of the same process share. */
export const agentProcessDashboards: DashboardData = createDashboardData({
  access: agentProcessesService.dashboardAccess,
  read: (p, now) => {
    const engine = getEngine();
    if (!engine) return Promise.reject(new Error('no engine'));
    reader ??= createSourceReader({ engine });
    return reader(p, now);
  },
});
