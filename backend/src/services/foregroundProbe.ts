import { ALL_PROCESS_NAMES } from '../providers/registry';

export function classifyForeground(cmd: string | null | undefined): 'running' | 'busy' | 'not-running' {
  const raw = cmd?.trim() ?? '';
  if (!raw) return 'not-running';
  const base = (raw.split('/').pop() ?? raw).toLowerCase();
  if (base === 'git' || base.startsWith('git-')) return 'busy';
  const lower = raw.toLowerCase();
  const looksLikeAgent = ALL_PROCESS_NAMES.some(name => lower.includes(name))
    || ['node', 'python'].some(name => lower.includes(name));
  return looksLikeAgent ? 'running' : 'not-running';
}

/**
 * The shells a pane's login shell can be named by — the same list the bridge's
 * start waits on (agent/codex-pane.js SHELLS) and chatRunner's IDLE_SHELLS
 * keeps. classifyForeground files every other foreground job under
 * `not-running` together with an idle shell, and only a shell (or a pane whose
 * shell has not named itself yet) is one an agent launch may type into or
 * interrupt: anything else is someone's job.
 */
const SHELL_PANE_NAMES = new Set(['zsh', 'bash', 'sh', 'dash', 'fish', 'ksh', 'tcsh', 'csh']);

export function foregroundIsShell(cmd: string | null | undefined): boolean {
  // A login shell's argv[0] carries a leading dash and tmux reports the command
  // as `-zsh`/`-bash` — the parsing follows chatRunner's foregroundBase, which
  // already strips it (Bugbot on #2593). An empty or missing command is a pane
  // whose shell has not named itself yet (a just-created one), not a job.
  const base = ((cmd?.trim().split(/\s+/)[0] ?? '').split('/').pop() ?? '').replace(/^-+/, '').toLowerCase();
  return base === '' || SHELL_PANE_NAMES.has(base);
}
