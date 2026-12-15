const escapeHtml = (value: string) => value.replace(/[&<>"']/gu, (character) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!,
);

// Match backend/src/services/cliAuth.ts and the desktop app's loginPage.ts.
// Inline the production mark so the callback loads no assets.
const icon = `<svg viewBox="0 0 1024 1024" aria-hidden="true">
  <defs><linearGradient id="tile" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#161b22"/><stop offset="1" stop-color="#0d1117"/>
  </linearGradient></defs>
  <rect x="16" y="16" width="992" height="992" rx="224" fill="url(#tile)"/>
  <rect x="24" y="24" width="976" height="976" rx="216" fill="none" stroke="#30363d" stroke-width="16"/>
  <g transform="translate(80 73.25) scale(27)">
    <path d="M8 10.5 L14 16 L8 21.5" fill="none" stroke="#58a6ff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M16.5 22 H24" fill="none" stroke="#3fb950" stroke-width="3" stroke-linecap="round"/>
  </g>
</svg>`;

export function loginPage(input: {
  title: string;
  message: string;
  tone?: 'success' | 'error' | 'neutral';
  email?: string;
}): string {
  const tone = input.tone ?? 'error';
  const glyph = tone === 'success' ? '<path d="m8 12 3 3 5-6"/>'
    : tone === 'neutral' ? '<path d="M8 12h8"/>' : '<path d="M15 9l-6 6M9 9l6 6"/>';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(input.title)} · termag</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    min-height: 100svh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    background: #0f0f10;
    color: #ededed;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, Helvetica, Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .card {
    width: 100%;
    max-width: 440px;
    padding: 40px clamp(20px, 5vw, 36px) 32px;
    background: #18181a;
    border: 1px solid #2a2a2e;
    border-radius: 16px;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.45);
    text-align: center;
  }
  .brand {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    margin-bottom: 28px;
    color: #a1a1aa;
    font-size: 0.9375rem;
    font-weight: 600;
    letter-spacing: 0.02em;
  }
  .brand svg { width: 32px; height: 32px; }
  .status { display: block; width: 44px; height: 44px; margin: 0 auto 18px; }
  .success .status { color: #4ade80; }
  .error .status { color: #f87171; }
  .neutral .status { color: #a1a1aa; }
  h1 { margin: 0 0 10px; font-size: 1.375rem; font-weight: 600; line-height: 1.3; }
  .detail { margin: 0; color: #a1a1aa; font-size: 0.9375rem; line-height: 1.55; overflow-wrap: anywhere; }
  .detail strong { color: #ededed; font-weight: 500; }
  .footer { margin: 28px 0 0; color: #94949e; font-size: 0.8125rem; line-height: 1.5; }
</style>
</head>
<body>
<main class="card ${tone}">
  <div class="brand">${icon}termag</div>
  <svg class="status" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/>${glyph}</svg>
  <h1>${escapeHtml(input.title)}</h1>
  <p class="detail">${escapeHtml(input.message)}${input.email ? ` <strong>${escapeHtml(input.email)}</strong>` : ''}</p>
  <p class="footer">You can close this tab and return to your terminal.</p>
</main>
</body>
</html>`;
}
