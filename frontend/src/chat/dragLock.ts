// While a resize handle is dragged, nothing under the pointer may be selected and the cursor stays the
// resize cursor, even over text that would show an I-beam. Both handles (the sidebar's, the side panel's)
// share this: `lockDrag` on pointerdown, the function it returns on pointerup, pointercancel and
// lostpointercapture. The CSS is `html[data-resizing]` in pages/chat/chat.css.
const ATTR = 'data-resizing';

/** Starts a drag: clears any selection and blocks a new one. Returns the release; calling it twice is fine. */
export function lockDrag(): () => void {
  if (typeof document === 'undefined') return () => {};
  const root = document.documentElement;
  root.setAttribute(ATTR, '');
  window.getSelection()?.removeAllRanges();
  let released = false;
  // A release outside the window or a cancelled drag normally arrives as pointerup, pointercancel or
  // lostpointercapture on the handle; losing window focus mid-drag (alt-tab) can skip all of them.
  const release = () => {
    if (released) return;
    released = true;
    window.removeEventListener('blur', release);
    root.removeAttribute(ATTR);
  };
  window.addEventListener('blur', release);
  return release;
}
