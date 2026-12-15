// What a box pane's typed launch runs in a checkout no pull request made: the
// body of launchCommandFor's checkoutGuarded `termag_launch`, called bare (its
// "$@" empty). For tests that pin a pane's launch and are not about the
// checkout guard; agentRuntime.checkoutGuard.test.ts pins the guarded line.

const GUARDED = /\{ termag_launch\(\) \{ \[ -z "\$\{TERMAG_PANE_NOTICE-\}" \] \|\| printf '%s\\n' "\$TERMAG_PANE_NOTICE"; (.*?); \}; case "\$\(git config --local --get .*? esac; \}/g;

/**
 * `line` with each guarded launch in it replaced by the launch an unmarked checkout runs. The guard's "$@" is the
 * last one in the body: a Fireworks launch's own `claude()` function, defined earlier in it, has its own.
 */
export function unguardedLaunch(line: string): string {
  return line.replace(GUARDED, (_whole, body: string) => {
    const at = body.lastIndexOf(' "$@"');
    return at < 0 ? body : body.slice(0, at) + body.slice(at + ' "$@"'.length);
  });
}

/** A recorded agent RPC with its typed keys unguarded, for a test's sendForProject fake. */
export function unguardedSend<T extends { type: string; payload: Record<string, unknown> }>(sent: T): T {
  if (sent.type !== 'tmux-send-keys' || typeof sent.payload.keys !== 'string') return sent;
  return { ...sent, payload: { ...sent.payload, keys: unguardedLaunch(sent.payload.keys) } };
}
