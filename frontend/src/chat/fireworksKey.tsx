// A send refused for the owner's Fireworks key: none stored while one
// is required, or one Fireworks rejected or that expired. The orchestrator
// refuses the turn before it starts (backend services/fireworksKeyRefusal.ts,
// code `fireworks-key`), with the gateway's own words (fireworksAuthz.ts
// ADD_KEY_MESSAGE, REJECTED_KEY_MESSAGE, expiredKeyMessage), which all say to
// add the key in termag Settings. Wherever that refusal shows (the composer's
// note, a queued first message, a held message), it links there.
//
// It is read from the text, not the code, because the queued and held
// messages keep only the text. Keep the match in step with those messages.
import { Link } from 'react-router-dom';

/** Settings' Credentials, where the Fireworks key is added: the classic page's section and the redesign's Linked accounts. */
export const FIREWORKS_KEY_SETTINGS_HREF = '/settings?from=chat#credentials';

/** Whether a refusal's text is the Fireworks key's: it names the key and says to add one in Settings. */
export function namesFireworksKey(text: string | null | undefined): boolean {
  return !!text && /Fireworks API key/.test(text) && /termag Settings/.test(text);
}

/**
 * A link to Settings, in a new tab, after a Fireworks key refusal's text; nothing for any other. A react-router link, as the chat's
 * other notes have (HeldMessages, ChatNotifyHint), so it keeps the app's basename; LaunchPad's Link would need a
 * RouterProvider here for that.
 */
export function FireworksKeyLink({ text }: { text: string | null | undefined }) {
  if (!namesFireworksKey(text)) return null;
  // A tab of its own: the chat keeps its draft (text and attachments, which live only while it is mounted) for Retry.
  return <> <Link to={FIREWORKS_KEY_SETTINGS_HREF} target="_blank" rel="noopener noreferrer" className="chat-fireworks-key-link">Open Settings</Link></>;
}
