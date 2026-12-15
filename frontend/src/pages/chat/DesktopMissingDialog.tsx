// "termag desktop didn't open": what to do when a termag desktop link
// finds no app: where to get it, the first-run sign-in, and Try again.
// Raised by openDesktopLink (chat/desktopLinks.ts); mounted once in ChatApp.
import React, { useEffect, useSyncExternalStore } from 'react';
import { Button, ButtonGroup, Dialog, Heading, Link, Modal, ModalOverlay } from '@launchpad-ui/components';
import { DESKTOP_RELEASES_URL, desktopMissingStore, openDesktopLink } from '../../chat/desktopLinks';
import { LP_THEME } from '../../launchpad/theme';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';

export function DesktopMissingDialog() {
  const href = useSyncExternalStore(desktopMissingStore.subscribe, desktopMissingStore.get);
  useEffect(() => { if (href) void ensureLaunchPadSprite(); }, [href]);
  if (!href) return null;
  const retry = () => { desktopMissingStore.dismiss(); openDesktopLink(href); };
  return (
    <ModalOverlay isOpen isDismissable onOpenChange={open => { if (!open) desktopMissingStore.dismiss(); }} className={LP_THEME}>
      <Modal size="small" className="chat-resize-modal">
        <Dialog className="chat-resize-dialog" aria-label="termag desktop didn't open">
          <Heading slot="title" level={2} size="medium">termag desktop didn't open</Heading>
          <p>It may not be installed on this computer.</p>
          <ol className="chat-desktop-steps">
            <li>Download the latest build from <Link href={DESKTOP_RELEASES_URL} target="_blank" rel="noreferrer">termag desktop's releases</Link> and install it.</li>
            <li>Open it once and sign in to termag when it asks.</li>
            <li>Come back here and choose Try again.</li>
          </ol>
          <ButtonGroup>
            <Button variant="primary" onPress={retry}>Try again</Button>
            <Button onPress={desktopMissingStore.dismiss}>Close</Button>
          </ButtonGroup>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
