// Terminal-safe text, shared by the commands. On canonical it lives in the company-app
// commands' contract module (webapp/contract.ts), which this tree leaves out.

/** Strip ANSI escapes and control characters, and cap the length. */
export function printable(text: string, max = 400): string {
  const clean = text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\t/g, ' ')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '?');
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}
