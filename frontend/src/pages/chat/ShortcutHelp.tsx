import React, { useEffect, type RefObject } from 'react';
import { Button, Dialog, Heading, IconButton, Modal, ModalOverlay, Tooltip, TooltipTrigger } from '@launchpad-ui/components';
import { dictationShortcutLabel } from '../../chat/dictation';
import { focusRegionShortcutLabel, newSessionShortcutLabel, switchToolTabShortcutLabel } from '../../chat/shortcuts';
import { keyIsTaken } from '../../chat/useQuoteSelection';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';
import { LP_THEME } from '../../launchpad/theme';
import { currentSearchShortcut } from '../../utils/workspaceTarget';
import { railShortcutLabel } from '../../chat/sidebarRail';
import './shortcutHelp.css';

const TITLE = 'Keyboard shortcuts';
const EMBEDDED_INPUT = 'iframe, .xterm, .browser-pane, [role="textbox"], [role="searchbox"], [contenteditable="plaintext-only"]';

function canOpenShortcutHelp(e: KeyboardEvent, root: HTMLElement): boolean {
  if (e.key !== '?' || e.repeat || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return false;
  // AltGr often reports Ctrl and/or Alt (or just AltGraph) while typing `?`; that is still the plain character.
  if ((e.ctrlKey || e.metaKey || e.altKey) && !e.getModifierState('AltGraph')) return false;
  const doc = root.ownerDocument;
  if (e.target !== doc.body && (!(e.target instanceof Node) || !root.contains(e.target))) return false;
  // Inspect the original target too, in case the event came from an embedded shadow tree.
  const origin = e.composedPath().find(target => target instanceof Element);
  return !keyIsTaken(e.target, doc) && !keyIsTaken(origin ?? null, doc) &&
    !(origin instanceof Element && origin.closest(EMBEDDED_INPUT));
}

export function ShortcutHelpButton({ onPress }: { onPress: () => void }) {
  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  return (
    <TooltipTrigger delay={300}>
      <IconButton icon="keyboard" variant="minimal" className={`${LP_THEME} chat-shortcut-button`} aria-label={TITLE}
        aria-haspopup="dialog" aria-keyshortcuts="?" onPress={onPress} />
      <Tooltip className={LP_THEME}>{TITLE} (?)</Tooltip>
    </TooltipTrigger>
  );
}

export function ShortcutHelp({ root, open, onOpenChange }: {
  root: RefObject<HTMLDivElement | null>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (open || !root.current || !canOpenShortcutHelp(e, root.current)) return;
      e.preventDefault();
      onOpenChange(true);
    };
    // Let editors and widgets handle their own keys before considering help.
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [root, open, onOpenChange]);

  if (!open) return null;
  const platform = navigator.platform;
  const apple = /Mac|iPhone|iPad/.test(platform);
  const sections = [
    { name: 'Navigation', rows: [
      ['Focus the sidebar', focusRegionShortcutLabel('sidebar', platform)],
      ['Focus the chat', focusRegionShortcutLabel('chat', platform)],
      ['Focus the tools', focusRegionShortcutLabel('tools', platform)],
      ['Switch tool tabs', switchToolTabShortcutLabel(platform)],
    ] },
    { name: 'Chat', rows: [
      ['Open Search', currentSearchShortcut()],
      ['New session', newSessionShortcutLabel(platform)],
      ['Toggle tools when available', apple ? '⌘⌥B' : 'Ctrl+Alt+B'],
      ['Toggle sidebar in the redesigned desktop layout', railShortcutLabel(apple)],
    ] },
    { name: 'Messages', rows: [
      ['Send or use the active composer action', 'Enter'],
      ['New line in supported composers', 'Shift+Enter'],
      ['Queue a message while Codex is working (needs a box)', apple ? 'Shift+Option+Enter' : 'Shift+Alt+Enter'],
      ['Toggle dictation if supported', dictationShortcutLabel(platform)],
      ['Stop a running SDK turn', 'Esc'],
      ['Quote selected text in an SDK chat', 'R'],
    ] },
    { name: 'Focused lists and tools', rows: [
      ['Move between Search results', '↑ / ↓'],
      ['Open the selected result', 'Enter'],
      ['Move between cards in the redesigned sidebar', 'J / K or ↓ / ↑'],
      ['Archive or pin the focused session card', 'E / P'],
      ['Choose a numbered tool in the tool launcher', '1–9'],
    ] },
  ];

  return (
    <ModalOverlay isOpen isDismissable onOpenChange={onOpenChange} className={`${LP_THEME} chat-shortcut-overlay`}>
      <Modal className="chat-shortcut-modal">
        <Dialog className="chat-shortcut-dialog">
          <Heading slot="title" level={2} size="medium">{TITLE}</Heading>
          <p>Press <kbd>?</kbd> outside text fields and tools to open this list.</p>
          {sections.map(({ name, rows }) => (
            <section key={name}>
              <h3>{name}</h3>
              <dl>{rows.map(([label, keys]) => (
                <div key={label}><dt>{label}</dt><dd><kbd>{keys}</kbd></dd></div>
              ))}</dl>
            </section>
          ))}
          <div className="chat-shortcut-actions">
            <Button variant="minimal" onPress={() => onOpenChange(false)}>Close</Button>
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
