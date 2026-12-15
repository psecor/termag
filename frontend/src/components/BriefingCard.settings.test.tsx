// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { BriefingCard } from './BriefingCard';

vi.mock('../services/api', () => ({
  briefingsApi: { latest: async () => ({ latest: null, pending: null }) },
}));

for (const path of ['/labs', '/dashboard', '/m']) {
  it(`preserves the Settings origin and briefing fragment from ${path}`, async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<MemoryRouter initialEntries={[path]}><BriefingCard variant="compact" /></MemoryRouter>);
      });
      const link = [...host.querySelectorAll('a')].find(a => a.textContent === 'schedule one');
      expect(link?.getAttribute('href')).toBe(path === '/labs' ? '/settings?from=labs#briefing' : '/settings#briefing');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
}
