// @vitest-environment jsdom
// The card for what a Codex turn asks the person (request_user_input, agent/chat-questions.js): the agent's options
// and a free-text answer, Send and Skip for the session's owner, and how it was settled.
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuestionItem } from '../../chat/sdkChat';

const api = vi.hoisted(() => ({ answerQuestion: vi.fn() }));
vi.mock('../../services/api', () => ({ chatApi: { answerQuestion: api.answerQuestion } }));

import { QuestionCard, questionAnswers, questionOutcome } from './QuestionCard';
import { ChatOwnerContext } from './ApprovalCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  api.answerQuestion.mockReset();
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const COLOR = { id: 'color', header: 'Color', question: 'Which color should the button be?', options: [{ label: 'Blue (Recommended)', description: 'Matches the theme' }, { label: 'Green', description: 'Stands out' }], secret: false };
const NAME = { id: 'name', header: 'Name', question: 'What should it say?', options: [], secret: false };
const item = (over: Partial<QuestionItem> = {}): QuestionItem => ({
  kind: 'question', key: 'question:3:q1', id: 'q1', turnId: 'mwjgbhly-o7lz', engine: 'codex', questions: [COLOR], state: 'waiting', ...over,
});
const show = (it: QuestionItem, owner = true) => act(() => root.render(
  <ChatOwnerContext.Provider value={owner}><QuestionCard item={it} projectId="p1" workstream="main" /></ChatOwnerContext.Provider>,
));
const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent === name) as HTMLButtonElement | undefined;
const press = async (name: string) => { await act(async () => { button(name)!.click(); }); };
const radio = (label: string) => [...host.querySelectorAll('label')].find(l => l.textContent?.startsWith(label))!.querySelector('input') as HTMLInputElement;
const type = async (input: HTMLInputElement, text: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

describe('QuestionCard', () => {
  it("shows the question and its options, the recommended one picked, and sends the owner's pick by turn and question", async () => {
    api.answerQuestion.mockResolvedValue({ answered: true });
    show(item());
    expect(host.querySelector('.sdk-question-head')!.textContent).toBe('Codex asks you');
    expect(host.querySelector('.sdk-question-header')!.textContent).toBe('Color');
    expect(host.querySelector('.sdk-question-q')!.textContent).toBe('Which color should the button be?');
    expect([...host.querySelectorAll('.sdk-question-label')].map(l => l.textContent)).toEqual(['Blue (Recommended)', 'Green', 'Something else']);
    expect(radio('Blue').checked).toBe(true);
    await act(async () => { radio('Green').click(); });
    await press('Send answer');
    expect(api.answerQuestion).toHaveBeenCalledWith('p1', 'main', 'mwjgbhly-o7lz', 'q1', { color: ['Green'] });
    expect(button('Send answer')!.disabled).toBe(true);
    expect(button('Skip')!.disabled).toBe(true);
    expect(host.querySelector('.sdk-question-note')!.textContent).toBe('Sent. Waiting for it to go on…');
  });

  it('takes a free-text answer, for a question with no options or in place of them', async () => {
    api.answerQuestion.mockResolvedValue({ answered: true });
    show(item({ questions: [COLOR, NAME] }));
    // Nothing typed for the free-text question yet: nothing to send.
    expect(button('Send answer')!.disabled).toBe(true);
    const inputs = () => [...host.querySelectorAll('input[type="text"]')] as HTMLInputElement[];
    await type(inputs()[0], 'Save changes');
    await act(async () => { radio('Something else').click(); });
    await type(inputs().find(i => i.placeholder === 'Something else…')!, 'Purple');
    await press('Send answer');
    expect(api.answerQuestion).toHaveBeenCalledWith('p1', 'main', 'mwjgbhly-o7lz', 'q1', { color: ['Purple'], name: ['Save changes'] });
  });

  it("sends a skip as null, and says why when the box couldn't take the answer", async () => {
    api.answerQuestion.mockRejectedValueOnce({ response: { data: { error: 'Nothing is waiting for that answer any more.' } } });
    show(item());
    await press('Skip');
    expect(api.answerQuestion).toHaveBeenCalledWith('p1', 'main', 'mwjgbhly-o7lz', 'q1', null);
    expect(host.querySelector('[role="alert"]')!.textContent).toBe('Nothing is waiting for that answer any more.');
    expect(button('Skip')!.disabled, 'a failed answer can be tried again').toBe(false);
  });

  it('a secret question takes its answer in a password field', () => {
    show(item({ questions: [{ ...NAME, secret: true }] }));
    expect(host.querySelector('input[type="password"]')).not.toBeNull();
  });

  it("offers no buttons to someone the session is shared with, and says how a settled question went", () => {
    show(item(), false);
    expect(button('Send answer')).toBeUndefined();
    expect(host.querySelector('.sdk-question-note')!.textContent).toBe("Waiting for the session's owner to answer.");
    show(item({ state: 'answered', by: 'person', answers: { color: ['Green'] } }));
    expect(button('Send answer')).toBeUndefined();
    expect(host.querySelector('.sdk-question-answer')!.textContent).toBe('Green');
    expect(host.querySelector('.sdk-question-outcome')!.textContent).toBe('Answered by you');
    expect(questionOutcome({ state: 'answered', by: 'superseded' })).toBe('You sent a message instead, so it went on with that');
    expect(questionOutcome({ state: 'answered', by: 'timeout' })).toBe('No answer within 15 minutes, so it went on without one');
    expect(questionOutcome({ state: 'answered', by: 'stopped' })).toBe('The turn was stopped before you answered');
    expect(questionOutcome({ state: 'waiting' })).toBeNull();
  });

  it('questionAnswers: the first option unless another is picked, free text when asked for, nothing blank', () => {
    expect(questionAnswers([COLOR], {}, {})).toEqual({ color: ['Blue (Recommended)'] });
    expect(questionAnswers([NAME], {}, { name: '  ' })).toEqual({});
  });

  it("questionAnswers: a secret answer keeps its spaces; trim only says whether it's blank", () => {
    const secret = { ...NAME, secret: true };
    expect(questionAnswers([secret], {}, { name: '  hunter2 ' })).toEqual({ name: ['  hunter2 '] });
    expect(questionAnswers([secret], {}, { name: '   ' })).toEqual({});
  });

  it('questionAnswers: an id that names an Object member answers from the person, never the prototype', () => {
    // Codex picks the ids; 'constructor' is a string like any other, and picked['constructor'] is Object itself.
    const odd = { ...NAME, id: 'constructor' };
    expect(questionAnswers([odd], {}, {})).toEqual({});
    expect(questionAnswers([odd], {}, { constructor: 'a name' })).toEqual({ constructor: ['a name'] });
    const proto = { ...NAME, id: '__proto__' };
    const withProto = { ['__proto__']: 'a name' } as Record<string, string>;
    expect(questionAnswers([proto], {}, withProto)).toEqual({ ['__proto__']: ['a name'] });
    expect(Object.getPrototypeOf(questionAnswers([proto], {}, withProto))).toBe(null);
  });

  it('keeps Send off, and says so on the field, while an answer is over the backend limit', async () => {
    show(item({ questions: [NAME] }));
    await type(host.querySelector('input[type="text"]') as HTMLInputElement, 'x'.repeat(4001));
    expect(button('Send answer')!.disabled).toBe(true);
    expect(button('Skip')!.disabled, 'Skip still answers the question').toBe(false);
    expect(host.querySelector('.sdk-question-limit')!.textContent).toContain('4000 characters');
    await type(host.querySelector('input[type="text"]') as HTMLInputElement, 'x'.repeat(4000));
    expect(host.querySelector('.sdk-question-limit')).toBeNull();
    expect(button('Send answer')!.disabled).toBe(false);
  });
});
