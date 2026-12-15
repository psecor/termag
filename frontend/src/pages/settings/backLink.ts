/** Settings returns home unless opened explicitly from Lab. */
export function settingsBackLink(search: string): { to: string; label: string } {
  return new URLSearchParams(search).get('from') === 'labs'
    ? { to: '/labs', label: '← workspace' }
    : { to: '/', label: '← sessions' };
}

export function settingsHref(pathname: string, hash = ''): string {
  const fromLab = pathname === '/labs' || pathname.startsWith('/labs/');
  return `/settings${fromLab ? '?from=labs' : ''}${hash}`;
}
