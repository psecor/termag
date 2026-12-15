import { SUSPENDED_MESSAGE } from '../services/ownerAccess';

/** The page a suspended person sees in place of termag (routes/auth.ts, albSessionBridge). No script, no external resource: the CSP stays strict. */
export const SUSPENDED_PAGE_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${SUSPENDED_MESSAGE}</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: system-ui, sans-serif; background: #f6f6f7; color: #1f1f23; }
  main { max-width: 28rem; padding: 2rem; text-align: center; }
  h1 { font-size: 1.4rem; margin: 0 0 .75rem; }
  p { margin: 0; line-height: 1.5; color: #55555c; }
  @media (prefers-color-scheme: dark) { body { background: #17171a; color: #ececef; } p { color: #a0a0a8; } }
</style></head>
<body><main role="main">
<h1>${SUSPENDED_MESSAGE}</h1>
<p>You can't use termag right now. Your boxes and projects are kept. If you think this is a mistake, ask a termag admin.</p>
</main></body></html>
`;

/** Whether the request is a page navigation, which gets the page; anything else gets JSON. */
export function wantsHtml(accept: string | undefined): boolean {
  return (accept ?? '').toLowerCase().includes('text/html');
}
