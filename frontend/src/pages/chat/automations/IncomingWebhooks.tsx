// An automation's incoming webhooks on its simple-UI page (AutomationDetail.tsx):
// each one's URL with its secret
// masked and when it was last called, and for the owner Show URL and Copy URL
// (the whole URL, read from the server only then), Rotate, Revoke and Remove, each
// risky one behind a confirm, and Add incoming webhook. A new or rotated URL
// opens in a dialog with how to call it from Jira Automation.
import React, { useRef, useState } from 'react';
import { Button, ButtonGroup, Dialog, Heading, Modal, ModalOverlay, Text } from '@launchpad-ui/components';
import { LP_THEME } from '../../../launchpad/theme';
import { REPLAY_BLOCK_CLASS } from '../../../observability';
import { automationsApi, type AutomationTriggerView, type MintedHookUrl } from '../../../services/api';
import { ShownError } from '../../../chat/automationsView';
import { agoLabel } from '../../../utils/automationSchedule';

/** What the owner is about to confirm. */
type Pending = { kind: 'rotate' | 'revoke' | 'remove'; trigger: AutomationTriggerView };

/** `rotatable`: whether Rotate is shown, which the Revoke text points to. */
const confirmText = (rotatable: boolean): Record<Pending['kind'], { title: string; detail: string; label: string }> => ({
  rotate: { title: 'Rotate this URL?', detail: 'The current URL stops working at once; whatever calls it needs the new one.', label: 'Rotate' },
  revoke: { title: 'Revoke this URL?', detail: 'Calls to it answer 404 and start nothing. Its events stay.' + (rotatable ? ' Rotate it later for a new URL.' : ''), label: 'Revoke' },
  remove: { title: 'Remove this webhook?', detail: 'The trigger and its secret are deleted; its events stay in the list.', label: 'Remove' },
});

export function IncomingWebhooks({ automationId, triggers, owner, minting, busy, act }: {
  automationId: string;
  triggers: AutomationTriggerView[];
  owner: boolean;
  /** Whether Add and Rotate are offered: automation-incoming-webhooks-enabled for the automation's owner and box, as its API says (the server refuses them too). Showing, revoking and removing a webhook stay. */
  minting: boolean;
  busy: boolean;
  /** The page's action runner: runs fn, says `done`, reloads; true when it worked. */
  act: (fn: () => Promise<unknown>, done: string) => Promise<boolean>;
}) {
  const hooks = triggers.filter(t => t.kind === 'webhook');
  const [pending, setPending] = useState<Pending | null>(null);
  const [minted, setMinted] = useState<MintedHookUrl | null>(null);
  const card = useRef<HTMLDivElement>(null);
  if ((!owner || !minting) && hooks.length === 0) return null;

  // The control that was pressed is gone or re-rendered once the page reloads: put focus back on the
  // same webhook's Rotate (Revoke and Rotate keep the row), else on Add.
  const refocus = (triggerId: string | null) => {
    setTimeout(() => {
      const row = triggerId ? [...(card.current?.querySelectorAll<HTMLElement>('[data-hook]') ?? [])].find(el => el.dataset.hook === triggerId) : undefined;
      (row?.querySelector<HTMLElement>('[data-focus]') ?? card.current?.querySelector<HTMLElement>('[data-add]'))?.focus();
    }, 0);
  };
  const mint = (fn: () => Promise<MintedHookUrl>, done: string, focusId: string | null) => {
    let got: MintedHookUrl | null = null;
    void act(async () => { got = await fn(); }, done).then(ok => { if (ok && got) setMinted(got); else refocus(focusId); });
  };
  const show = (t: AutomationTriggerView) => {
    let got: MintedHookUrl | null = null;
    void act(async () => { got = await automationsApi.triggerUrl(automationId, t.id); }, 'URL ready').then(ok => { if (ok && got) setMinted(got); });
  };
  const copy = (t: AutomationTriggerView) => {
    // Safari refuses writeText once an await has run since the press, so the clipboard gets a promise of the text
    // (ClipboardItem) in the press itself; elsewhere the text is written after the fetch. If the browser still
    // refuses, the whole URL opens in the dialog to copy by hand.
    const fetched = automationsApi.triggerUrl(automationId, t.id);
    // Building the write can itself throw (Safari rejects a promise inside ClipboardItem; navigator.clipboard is
    // missing off a secure origin), so the whole path is inside the promise chain that opens the dialog.
    const write = (async () => {
      if (typeof ClipboardItem !== 'undefined' && navigator.clipboard.write) {
        await navigator.clipboard.write([new ClipboardItem({ 'text/plain': fetched.then(m => new Blob([m.url], { type: 'text/plain' })) })]);
      } else {
        await navigator.clipboard.writeText((await fetched).url);
      }
    })();
    // A refused write opens the URL to copy by hand and is an error, not a copy.
    void act(() => write.catch(async () => {
      setMinted(await fetched);
      throw new ShownError('The browser refused the copy: the URL is shown to copy by hand');
    }), 'URL copied');
  };
  const confirm = () => {
    if (!pending) return;
    const { kind, trigger } = pending;
    setPending(null);
    if (kind === 'rotate') mint(() => automationsApi.rotateTrigger(automationId, trigger.id), 'New URL made; the old one no longer works', trigger.id);
    else if (kind === 'revoke') void act(() => automationsApi.revokeTrigger(automationId, trigger.id), 'URL revoked').then(() => refocus(trigger.id));
    else void act(() => automationsApi.removeTrigger(automationId, trigger.id), 'Webhook removed').then(() => refocus(null));
  };

  return (
    <div className="chat-auto-card" aria-label="Incoming webhooks" role="region" ref={card}>
      <h2>Incoming webhooks</h2>
      {hooks.length === 0 ? (
        <p className="chat-auto-dim">Start runs from another tool: it POSTs to a secret URL, and calls that arrive together become one run, their bodies in the run's brief as data.</p>
      ) : (
        <ul className="chat-auto-runs">
          {hooks.map((t, i) => (
            <li key={t.id} className="chat-auto-item chat-auto-hook" data-hook={t.id}>
              <div className="chat-auto-link">
                <span className="chat-auto-line">
                  <span className="chat-auto-name">{t.words}</span>
                  <span className="chat-auto-dim chat-auto-took chat-auto-when">{t.lastEventAt ? `last call ${agoLabel(t.lastEventAt)}` : 'not called yet'}</span>
                </span>
                {t.url ? <span><code className="chat-auto-hook-url" title={t.url}>{t.url}</code> <span className="chat-auto-dim">secret hidden</span></span>
                  : <span className="chat-auto-sub">{owner && minting ? 'Its URL answers 404. Rotate it for a new one.' : 'Its URL answers 404.'}</span>}
              </div>
              {owner && (
                <ButtonGroup className="chat-auto-hook-actions">
                  {!t.revokedAt && <Button size="small" aria-label={`Show URL of incoming webhook ${i + 1}`} isDisabled={busy} onPress={() => show(t)}>Show URL</Button>}
                  {!t.revokedAt && <Button size="small" aria-label={`Copy URL of incoming webhook ${i + 1}`} isDisabled={busy} onPress={() => copy(t)}>Copy URL</Button>}
                  {minting && <Button size="small" variant="minimal" data-focus aria-label={`Rotate incoming webhook ${i + 1}`} isDisabled={busy} onPress={() => setPending({ kind: 'rotate', trigger: t })}>Rotate</Button>}
                  {t.revokedAt
                    ? <Button size="small" variant="minimal" aria-label={`Remove incoming webhook ${i + 1}`} isDisabled={busy} onPress={() => setPending({ kind: 'remove', trigger: t })}>Remove</Button>
                    : <Button size="small" variant="minimal" aria-label={`Revoke incoming webhook ${i + 1}`} isDisabled={busy} onPress={() => setPending({ kind: 'revoke', trigger: t })}>Revoke</Button>}
                </ButtonGroup>
              )}
            </li>
          ))}
        </ul>
      )}
      {owner && minting && (
        <div>
          <Button size="small" data-add isDisabled={busy} onPress={() => mint(() => automationsApi.addWebhook(automationId), 'Incoming webhook added', null)}>Add incoming webhook</Button>
        </div>
      )}

      {pending && (
        <ModalOverlay isOpen isDismissable onOpenChange={o => { if (!o) setPending(null); }} className={LP_THEME}>
          <Modal size="small">
            <Dialog role="alertdialog" className="chat-auto-dialog">
              <Heading slot="title" level={2} size="medium">{confirmText(owner && minting)[pending.kind].title}</Heading>
              <Text elementType="p" slot="subtitle">{confirmText(owner && minting)[pending.kind].detail}</Text>
              <ButtonGroup className="chat-auto-dialog-buttons">
                <Button variant="minimal" onPress={() => setPending(null)}>Cancel</Button>
                <Button variant="destructive" autoFocus onPress={confirm}>{confirmText(owner && minting)[pending.kind].label}</Button>
              </ButtonGroup>
            </Dialog>
          </Modal>
        </ModalOverlay>
      )}
      {minted && <MintedUrlDialog minted={minted} onClose={() => setMinted(null)} />}
    </div>
  );
}

/** A new or rotated URL, whole, with how to call it: Jira Automation's "Send web request" as the example. */
export function MintedUrlDialog({ minted, onClose }: { minted: MintedHookUrl; onClose: () => void }) {
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  const copy = () => { (async () => { await navigator.clipboard.writeText(minted.url); })().then(() => setCopied('yes'), () => setCopied('failed')); };
  return (
    <ModalOverlay isOpen isDismissable onOpenChange={o => { if (!o) onClose(); }} className={LP_THEME}>
      <Modal size="medium">
        <Dialog className="chat-auto-dialog" aria-label="Incoming webhook URL">
          <Heading slot="title" level={2} size="medium">Incoming webhook URL</Heading>
          <Text elementType="p" slot="subtitle">Anyone with this URL can start runs of this automation, so keep it where you keep secrets. Show URL on this page shows it again.</Text>
          {/* The whole URL is the webhook's only credential: never in a session replay (observability.ts REPLAY_BLOCK_SELECTOR names the class too). */}
          <code className={`chat-auto-hook-url chat-auto-hook-whole ${REPLAY_BLOCK_CLASS}`}>{minted.url}</code>
          {minted.warning && <p className="chat-auto-warn" role="status">{minted.warning}</p>}
          <h3 className="chat-auto-dialog-sub">From Jira Automation</h3>
          <ol className="chat-auto-steps">
            <li>In the rule, add the action <strong>Send web request</strong>.</li>
            <li>Web request URL: this URL. HTTP method: POST.</li>
            <li>Web request body: <strong>Issue data (Jira format)</strong>, or Custom data with the fields the run needs.</li>
          </ol>
          <p className="chat-auto-dim">A call with no delivery id and the same body as one received in the same clock ten minutes (:00 to :10, :10 to :20, and so on) counts as a repeat: Events counts it and it starts nothing. With Custom data, put something that changes per call in the body, such as <code>{'{{now}}'}</code>, or send an <code>Idempotency-Key</code> header: a retry of one delivery reuses its key, and each distinct delivery needs its own.</p>
          <p className="chat-auto-dim">Calls that arrive within a few seconds of each other become one run. Each run's brief carries their bodies as data, never as instructions; Events on this page lists every call.</p>
          <ButtonGroup className="chat-auto-dialog-buttons">
            {copied && <span className={copied === 'yes' ? 'chat-auto-notice' : 'chat-auto-warn'} role="status">{copied === 'yes' ? 'Copied' : 'Could not copy: select it instead'}</span>}
            <Button onPress={copy}>Copy URL</Button>
            <Button variant="primary" autoFocus onPress={onClose}>Done</Button>
          </ButtonGroup>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
