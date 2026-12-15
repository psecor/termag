import React from 'react';
import { Button, ButtonGroup, Dialog, Heading, Modal, ModalOverlay, Text } from '@launchpad-ui/components';
import { LP_THEME } from '../../../launchpad/theme';

/** A LaunchPad confirm for the redesigned Settings page: a question, what follows, Cancel and the action. */
export function ConfirmModal({ title, detail, confirmLabel, destructive, onConfirm, onCancel }: {
  title: React.ReactNode;
  detail?: React.ReactNode;
  confirmLabel: string;
  destructive?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <ModalOverlay isOpen isDismissable onOpenChange={o => { if (!o) onCancel(); }} className={LP_THEME}>
      <Modal size="small" className="sr-confirm">
        <Dialog role="alertdialog" className="sr-confirm-dialog">
          <Heading slot="title" level={2} size="medium">{title}</Heading>
          {detail && <Text elementType="p" slot="subtitle">{detail}</Text>}
          <ButtonGroup className="sr-confirm-buttons">
            <Button variant="minimal" onPress={onCancel}>Cancel</Button>
            <Button variant={destructive ? 'destructive' : 'primary'} autoFocus onPress={onConfirm}>{confirmLabel}</Button>
          </ButtonGroup>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
