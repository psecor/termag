// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));

import { HeldMessages } from './HeldMessages';
import type { HeldMessage } from '../../chat/heldMessages';

const msg = (id: string, text: string, extra: Partial<HeldMessage> = {}): HeldMessage => ({ id, text, images: [], files: [], boxFiles: [], ...extra });

let root: Root;
let el: HTMLDivElement;
const onEdit = vi.fn();
const onDelete = vi.fn();
const onCancelEdit = vi.fn();
const onSendNow = vi.fn();
const render = (held: HeldMessage[], o: { running?: boolean; editing?: string | null; confirming?: string | null; canEdit?: boolean } = {}) => {
  const { running = true, editing = null, confirming = null, canEdit = true } = o;
  return act(() => root.render(
    <MemoryRouter><HeldMessages held={held} running={running} editing={editing} confirming={confirming} canEdit={canEdit}
      onEdit={onEdit} onDelete={onDelete} onCancelEdit={onCancelEdit} onSendNow={onSendNow} /></MemoryRouter>,
  ));
};
const button = (name: string) => [...el.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent) === name) as HTMLButtonElement;

beforeEach(() => {
  onEdit.mockReset();
  onDelete.mockReset();
  onCancelEdit.mockReset();
  onSendNow.mockReset();
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); });

describe('HeldMessages', () => {
  it('shows nothing when nothing is held', () => {
    render([]);
    expect(el.textContent).toBe('');
  });

  it('lists each held message in order, with an edit and a delete button named for it', () => {
    render([msg('a', 'do X instead'), msg('b', 'and also Y')]);
    expect(el.querySelector('section')?.getAttribute('aria-label')).toBe('Queued messages');
    expect(el.textContent).toContain('2 messages queued · sent when this turn ends');
    expect([...el.querySelectorAll('.chat-held-text')].map(n => n.textContent)).toEqual(['do X instead', 'and also Y']);
    act(() => { button('Edit queued message 2: and also Y').click(); });
    expect(onEdit).toHaveBeenCalledWith('b');
    act(() => { button('Delete queued message 1: do X instead').click(); });
    expect(onDelete).toHaveBeenCalledWith('a');
  });

  it('sends them now, and links to the setting', () => {
    render([msg('a', 'one'), msg('b', 'two')]);
    act(() => { button('Send all now').click(); });
    expect(onSendNow).toHaveBeenCalledTimes(1);
    const link = el.querySelector('a');
    expect(link?.getAttribute('href')).toBe('/settings?from=chat#chat-send');
  });

  it('says what a reload did not keep, and when nothing runs', () => {
    render([msg('a', 'one', { lost: 1 })], { running: false });
    expect(el.textContent).toContain('1 message queued · not sent yet');
    expect(el.textContent).toContain('its attachment was not kept');
    expect(button('Send now')).toBeTruthy();
  });

  it('while a row is edited, the queue says it is paused, Send now gives way to Cancel edit, and the row buttons wait', () => {
    render([msg('a', 'one'), msg('b', 'two')], { editing: 'a' });
    expect(el.textContent).toContain('2 messages queued · paused while you edit one');
    expect(button('Cancel edit')).toBeTruthy();
    expect(button('Send all now')).toBeUndefined();
    expect(button('Edit queued message 1: one').disabled).toBe(true);
    expect(button('Delete queued message 2: two').disabled).toBe(true);
    expect(el.querySelector('.chat-held-row')?.getAttribute('data-editing')).toBe('true');
    act(() => { button('Cancel edit').click(); });
    expect(onCancelEdit).toHaveBeenCalledTimes(1);
  });

  it('while a delete is confirmed, the queue says it is paused and neither button shows', () => {
    render([msg('a', 'one')], { confirming: 'a' });
    expect(el.textContent).toContain('1 message queued · paused while you delete one');
    expect(button('Send now')).toBeUndefined();
    expect(button('Edit queued message 1: one').disabled).toBe(true);
    expect(button('Delete queued message 1: one').disabled).toBe(true);
  });

  it('offers no edit where the composer cannot send, but still the delete', () => {
    render([msg('a', 'one')], { canEdit: false });
    expect(button('Edit queued message 1: one').disabled).toBe(true);
    expect(button('Delete queued message 1: one').disabled).toBe(false);
  });
});
