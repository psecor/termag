// Typing in a session's composer counts as activity for Flow speed
// (hooks/useFlowSample.ts): ChatApp spreads these props on its <main>.
//
// In the bubble phase, never onInputCapture. The first keystroke after a
// pause flips the typing boost on, which re-renders all of ChatApp. Called in
// the capture phase, React commits that render before the composer's own
// onChange has run, so it writes the composer's old text back into the
// textarea; React then sees no change and the character is gone (the first
// key after alt-tabbing back, or after any pause of 1.5 s). In the bubble
// phase the boost and the composer's onChange land in one render.
import type React from 'react';

export const COMPOSER_INPUT = '.chat-composer .chat-input';

export function composerActivityProps(onActivity: () => void): Pick<React.HTMLAttributes<HTMLElement>, 'onInput'> {
  return {
    onInput: e => {
      if (e.target instanceof HTMLTextAreaElement && e.target.matches(COMPOSER_INPUT)) onActivity();
    },
  };
}
