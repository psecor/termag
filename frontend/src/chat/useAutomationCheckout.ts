import { useEffect, useState } from 'react';
import { projectsApi } from '../services/api';
import type { Project } from '../types';
import { isRunName } from '../utils/workstreamChoices';

/** Load a run's managed checkout through a deep link without listing it in navigation. */
export function useAutomationCheckout(projectId: string | null, workstream: string, listed?: Project): Project | undefined {
  const [checkout, setCheckout] = useState<Project | null>(null);
  useEffect(() => {
    if (listed || !projectId || !isRunName(workstream)) return;
    let current = true;
    void projectsApi.automationCheckout(projectId).then(project => {
      if (current) setCheckout(project);
    }).catch(() => {});
    return () => { current = false; };
  }, [listed, projectId, workstream]);
  return listed ?? (checkout?.id === projectId ? checkout : undefined);
}
