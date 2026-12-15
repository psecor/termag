// The model control in the simple UI's composers: New chat's bar, and an
// open session's, where a change applies from the next message on. The picker
// shows Codex, Claude, Fireworks, Vercel AI Gateway and Self-hosted in order, and, where the
// chat takes one, an Effort slider
// (chat/EffortSlider.tsx): one pill, "Opus 5.5 · High", for both.
//
// The models are LaunchPad's ListBox, a section per maker. The pill and the
// menu around it are still termag's own: the menu holds the listbox and the
// slider, and opens on whichever side of the pill has room (modelMenuPlacement),
// which the composers' tests and layout lean on; moving them to LaunchPad's
// Popover is its own change.
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Group, Header, IconButton, Input, ListBox, ListBoxItem, ListBoxSection, SearchField } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { LP_THEME } from '../launchpad/theme';
import { ensureLaunchPadSprite } from '../launchpad/sprite';
import { matchesModel } from '../providers/modelSearch';
import { useVercelModelControls, VercelModelControls } from '../providers/VercelModelControls';
import { VercelModelRow } from '../providers/VercelModelRow';
import { sortVercelModels } from '../providers/vercelModelSort';
import { revalidateBackendChoices } from '../providers/useBackendChoices';
import { chatEffortFor, chatEffortLabel, chatModelEffortLevels, chatModelLabel, chatModelOptions, chatModelTakesEffort, type ChatEffortId, type ChatModelId, type ChatModelOption } from './composer';
import { EffortSlider } from './EffortSlider';

const CLAUDE_ONLY = chatModelOptions([]);

/** The pill's words: the model, and the effort unless it is Default (or not offered). */
export function modelPickerParts(model: ChatModelId | null, options: ChatModelOption[], effort: ChatEffortId | null): { name: string; effort: string | null } {
  if (!model) return { name: '…', effort: null };
  // An effort the model doesn't take (GPT-5.5's Max) runs at Default, so the pill says none.
  const runs = effort ? chatEffortFor(model, effort, options) : null;
  return { name: chatModelLabel(model, options), effort: runs && runs !== 'default' && chatModelTakesEffort(model) ? chatEffortLabel(runs) : null };
}

/** The menu's sections in display order, with empty sections omitted. */
export function modelSections(options: ChatModelOption[]): { id: string; heading: string | null; items: ChatModelOption[] }[] {
  const groups = [
    { id: 'codex', heading: options.some(o => o.codex && !o.vercel && o.imageInput === false) ? 'Bedrock · Codex' : 'GPT · Codex', items: options.filter(o => o.codex && !o.vercel) },
    { id: 'claude', heading: null, items: options.filter(o => !o.fireworks && !o.vercel && !o.codex && !o.selfhost) },
    { id: 'fireworks', heading: 'Fireworks', items: options.filter(o => o.fireworks) },
    { id: 'vercel', heading: 'Vercel AI Gateway', items: options.filter(o => o.vercel) },
    { id: 'pi', heading: 'Self-hosted · Pi', items: options.filter(o => o.selfhost) },
  ];
  return groups.filter(g => g.items.length > 0);
}

/** The same words as one string. */
export function modelPickerLabel(model: ChatModelId | null, options: ChatModelOption[], effort: ChatEffortId | null): string {
  const { name, effort: shown } = modelPickerParts(model, options, effort);
  return shown ? `${name} · ${shown}` : name;
}

/** Room above and below the pill, in px, less the menu's gap and a margin from the window's edge. */
export interface MenuRoom { above: number; below: number }

/**
 * Where the menu opens: above the pill, as before, wherever it fits there;
 * else on the side with more room. Its height is capped to that side's room,
 * and the menu scrolls inside it, so it never runs off the window (New
 * session's composer sits mid-page, with a menu taller than the room above).
 */
export function modelMenuPlacement(room: MenuRoom, menuHeight: number): { below: boolean; maxHeight: number } {
  const below = menuHeight > room.above && room.below > room.above;
  return { below, maxHeight: Math.max(0, Math.floor(below ? room.below : room.above)) };
}

const MENU_GAP = 6 + 8;

/**
 * What the menu says of a switch between model contexts in an open chat (agent/chat-runner.js engineSwitchNotice):
 * shown where the menu offers the other engine's models, else null.
 */
export function engineSwitchNote(options: ChatModelOption[]): string | null {
  // A text-only Codex model (imageInput: false) runs in its own context, like another engine: name it from the menu's
  // own option rather than hardcoding a model id here (useChatModelOptions hides it the same way).
  const textOnly = options.find(o => o.codex && o.imageInput === false);
  const switches = [
    'Switching between Claude and Codex',
    ...(textOnly ? [`switching to or from ${textOnly.label}`] : []),
    ...(options.some(o => o.vercel) ? ['changing a Vercel AI Gateway model'] : []),
  ];
  if (switches.length > 1) return `${switches.join(' or ')} starts a new context with a short digest of this chat.`;
  return options.some(o => o.codex) ? 'Switching between Claude and Codex starts a new context: the new model gets a short digest of this chat, not all of it.' : null;
}

export function ModelPicker({ model, options = CLAUDE_ONLY, onChange, open, onOpenChange, disabled, effort = null, onEffortChange, switchNote = false, vercelBox }: {
  model: ChatModelId | null;
  options?: ChatModelOption[];
  onChange: (id: ChatModelId) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled?: boolean;
  /** The effort, where the chat takes one; null hides the Effort section. */
  effort?: ChatEffortId | null;
  onEffortChange?: (id: ChatEffortId) => void;
  /** An open chat's menu, where a model pick changes the chat's context: it says what that means (engineSwitchNote). */
  switchNote?: boolean;
  vercelBox?: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const sortPopoverRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const searchable = options.some(option => option.vercel);
  const controls = useVercelModelControls(open && searchable, vercelBox);
  const hasUnavailable = options.some(option => option.vercelDetails?.unavailableReason);
  /** Closed from inside the menu (Escape, a pick): focus goes back to the pill, not to the page. */
  const closeToTrigger = () => {
    onOpenChange(false);
    triggerRef.current?.focus();
  };
  useEffect(() => {
    if (!open) {
      setQuery('');
      return;
    }
    void ensureLaunchPadSprite();
    // Only a picker that offers Vercel has a catalog that moves between opens, so everyone else keeps the one fetch.
    if (searchable) revalidateBackendChoices();
    function onPointer(e: PointerEvent) {
      const target = e.target as Node;
      if (!rootRef.current?.contains(target) && !sortPopoverRef.current?.contains(target)) onOpenChange(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !e.defaultPrevented && !sortPopoverRef.current) onOpenChange(false);
    }
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onOpenChange, searchable]);
  useLayoutEffect(() => {
    if (open && searchable) searchRef.current?.focus();
  }, [open, searchable]);

  // Fireworks' models run at their own effort, so the section goes with them.
  const showEffort = effort != null && onEffortChange != null && chatModelTakesEffort(model);
  const showEffortControls = showEffort && !query.trim();

  const label = modelPickerParts(model, options, showEffort ? effort : null);
  const sections = modelSections(options.filter(option => (
    (!controls.hideUnavailable || !option.vercelDetails?.unavailableReason) && matchesModel(query, option.label, option.id)
  )));
  const vercelSection = sections.find(section => section.id === 'vercel');
  if (vercelSection) {
    vercelSection.items = sortVercelModels(vercelSection.items, controls.sort, controls.metrics, item => item.vercelDetails);
  }

  const menuRef = useRef<HTMLDivElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<{ below: boolean; maxHeight: number; left: number } | null>(null);
  useLayoutEffect(() => {
    if (!open) { setPlacement(null); return; }
    const measure = () => {
      const pill = rootRef.current?.getBoundingClientRect();
      const menu = menuRef.current;
      if (!pill || !menu) return;
      const results = resultsRef.current;
      const hidden = results ? results.scrollHeight - results.clientHeight : 0;
      setPlacement({
        ...modelMenuPlacement({ above: pill.top - MENU_GAP, below: window.innerHeight - pill.bottom - MENU_GAP }, menu.scrollHeight + hidden),
        left: searchable ? Math.max(12 - pill.left, Math.min(0, window.innerWidth - 12 - pill.left - menu.offsetWidth)) : 0,
      });
    };
    measure();
    let frame = 0;
    const afterResize = () => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(measure);
    };
    window.addEventListener('resize', afterResize);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('resize', afterResize);
    };
  }, [open, showEffortControls, options.length, searchable]);

  // The list fades only toward more to scroll (chat.css .chat-model-results[data-more-*]).
  useLayoutEffect(() => {
    const list = resultsRef.current;
    if (!open || !list) return;
    const update = () => {
      list.toggleAttribute('data-more-above', list.scrollTop > 1);
      list.toggleAttribute('data-more-below', list.scrollHeight - list.clientHeight - list.scrollTop > 1);
    };
    update();
    list.addEventListener('scroll', update, { passive: true });
    const watch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    watch?.observe(list);
    return () => { list.removeEventListener('scroll', update); watch?.disconnect(); };
  }, [open, query, options.length, placement]);

  return (
    <div className="chat-compose-model" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="chat-compose-model-btn"
        aria-expanded={open}
        aria-haspopup="listbox"
        disabled={disabled}
        onClick={() => { if (!disabled) onOpenChange(!open); }}
      >
        {/* The effort in a span of its own: the narrowest composer leaves it to the menu (chat.css). */}
        <span className="chat-compose-pill-label">{label.name}{label.effort && <span className="chat-model-effort"> · {label.effort}</span>}</span>
        <span className="chat-compose-caret" aria-hidden="true" />
      </button>
      {open && (
        <div
          className={`chat-compose-model-menu chat-model-pinned${searchable ? ` ${LP_THEME} chat-compose-model-searchable` : ''}`}
          ref={menuRef}
          data-below={placement?.below ? '' : undefined}
          style={placement ? { maxHeight: `min(70vh, 560px, ${placement.maxHeight}px)`, left: placement.left } : undefined}
          onKeyDownCapture={e => {
            if (e.key === 'Escape' && !sortPopoverRef.current) { e.preventDefault(); e.stopPropagation(); closeToTrigger(); }
          }}
        >
          {searchable && (
            <div className="chat-model-toolbar">
              <SearchField aria-label="Search models" className="chat-model-search" value={query} onChange={setQuery}>
                <Group className="chat-model-search-group">
                  <Icon name="search" size="medium" aria-hidden="true" />
                  <Input ref={searchRef} placeholder="Search by model or provider" onKeyDown={e => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      resultsRef.current?.querySelector<HTMLElement>('[role="option"][tabindex]:not([aria-disabled="true"])')?.focus();
                    } else if (e.key === 'Enter') {
                      e.preventDefault();
                      const match = sections.length === 1 && sections[0].items.length === 1 ? sections[0].items[0] : null;
                      if (query.trim() && match && !match.vercelDetails?.unavailableReason) {
                        onChange(match.id);
                        closeToTrigger();
                      }
                    }
                  }} />
                  <IconButton icon="cancel" size="small" variant="minimal" aria-label="Clear model search" />
                </Group>
              </SearchField>
              <VercelModelControls controls={controls} hasUnavailable={hasUnavailable} sortPopoverRef={sortPopoverRef} />
            </div>
          )}
          {showEffort && !searchable && <div className="chat-compose-option-heading" role="presentation">Model</div>}
          <div className="chat-model-results" ref={resultsRef}>
            <ListBox
              aria-label="Model"
              className={`chat-compose-listbox ${LP_THEME}`}
              selectionMode="single"
              escapeKeyBehavior="none"
              selectedKeys={model != null ? [model] : []}
              autoFocus={!searchable && model != null ? 'first' : undefined}
              renderEmptyState={() => <span className="model-search-empty">No models match your search.</span>}
            >
              {sections.map(section => (
                <ListBoxSection key={section.id} id={section.id} className="chat-compose-section">
                  {section.heading && <Header className="chat-compose-option-group">{section.heading}</Header>}
                  {section.items.map(item => {
                    const id = item.id.slice('codex:'.length);
                    return (
                      <ListBoxItem
                        key={item.id}
                        id={item.id}
                        textValue={item.label}
                        className={`chat-compose-option${item.vercel ? ' vercel-model-option' : ''}`}
                        isDisabled={!!item.vercelDetails?.unavailableReason}
                        onPress={item.vercelDetails?.unavailableReason ? undefined : () => { onChange(item.id); closeToTrigger(); }}
                      >
                        {item.vercel ? (
                          <VercelModelRow id={id} label={item.label} context={item.context}
                            details={item.vercelDetails} performance={controls.metrics[id]} />
                        ) : item.kind === 'auto' ? (
                          <span className="chat-model-auto-row">
                            <span>{item.label}</span>
                            {item.description && <span className="chat-model-auto-description">{item.description}</span>}
                          </span>
                        ) : item.imageInput === false ? (
                          // A model the flag marks as taking no images (fireworks-models imageInput: false): the
                          // composer hides attach and paste on it, so the menu says why.
                          <span className="chat-model-auto-row">
                            <span>{item.label}</span>
                            <span className="chat-model-auto-description">No images</span>
                          </span>
                        ) : item.label}
                      </ListBoxItem>
                    );
                  })}
                </ListBoxSection>
              ))}
            </ListBox>
          </div>
          {/* The slider moves the effort in place; the menu stays open until a model is picked or it is dismissed. */}
          {showEffortControls && <EffortSlider effort={chatEffortFor(model, effort, options)} onChange={onEffortChange} levels={chatModelEffortLevels(model, options)} />}
          {switchNote && engineSwitchNote(options) && <div className="chat-compose-switch-note">{engineSwitchNote(options)}</div>}
        </div>
      )}
    </div>
  );
}
