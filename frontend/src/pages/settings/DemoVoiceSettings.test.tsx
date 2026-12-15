// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DemoVoiceSettings, READING_OPENING, VOICE_READINGS } from './DemoVoiceSettings';

const { api, encode } = vi.hoisted(() => ({
  api: { languages: vi.fn(), temperature: vi.fn(), saveTemperature: vi.fn(), status: vi.fn(), prepare: vi.fn(), save: vi.fn(), discard: vi.fn(), remove: vi.fn(), preview: vi.fn() },
  encode: vi.fn(),
}));
vi.mock('../../services/api', () => ({ demoVoiceApi: api }));
vi.mock('./demoVoiceWav', async importOriginal => ({
  ...await importOriginal<typeof import('./demoVoiceWav')>(),
  decodeVoiceRecording: () => Promise.resolve(new Blob(['recording'], { type: 'audio/wav' })),
  voiceWavBase64: encode,
}));

class TestRecorder {
  state = 'inactive';
  onstop?: () => void;
  start() { this.state = 'recording'; }
  stop() { this.state = 'inactive'; queueMicrotask(() => this.onstop?.()); }
}

let el: HTMLDivElement;
let root: Root;
const stopTrack = vi.fn();
const getUserMedia = vi.fn();
const createURL = vi.fn();
const revokeURL = vi.fn();
const stream = { getTracks: () => [{ stop: stopTrack }] };
const render = () => act(async () => root.render(<DemoVoiceSettings />));
const button = (label: string, parent: ParentNode = el) => {
  const match = [...parent.querySelectorAll('button')].find(node => node.textContent === label);
  expect(match, label).toBeTruthy();
  return match!;
};
const click = (node: HTMLElement) => act(async () => node.click());
const take = async () => {
  await click(button('Start recording'));
  await click(button('Stop recording'));
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('MediaRecorder', TestRecorder);
  vi.stubGlobal('OfflineAudioContext', class {});
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: createURL, revokeObjectURL: revokeURL }));
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  api.temperature.mockResolvedValue(0.75);
  api.languages.mockResolvedValue({ en: 'English', es: 'Spanish', fr: 'French', ja: 'Japanese' });
  api.status.mockResolvedValue({ status: 'not_enrolled', technicalReadings: true });
  api.prepare.mockResolvedValue({ id: 'sample-id', audio: new Blob(['generated'], { type: 'audio/wav' }) });
  api.save.mockResolvedValue(undefined);
  api.discard.mockResolvedValue(undefined);
  api.preview.mockImplementation(async (_signal, _update, resume) => resume ? undefined : new Blob(['synthesized'], { type: 'audio/wav' }));
  getUserMedia.mockResolvedValue(stream);
  encode.mockResolvedValue('voice-wav-base64');
  createURL.mockReturnValue('blob:voice-test');
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});

afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'mediaDevices');
  vi.unstubAllGlobals();
});

async function keepReading() {
  await take();
  await click(button('Keep reading'));
}

async function keepOpening() {
  await take();
  await click(button('Keep opening sentence'));
}

it('guides six readings, requires consent, and saves the sample that was generated', async () => {
  await render();
  await click(button('Set up my voice'));
  expect(el.textContent).toContain(READING_OPENING);
  await keepOpening();
  expect(el.textContent).toContain('0 of 6 readings kept');
  expect(el.textContent).toContain(VOICE_READINGS[0]);
  await keepReading();
  expect(el.textContent).toContain(VOICE_READINGS[1]);
  expect(el.textContent).not.toContain('Generate sample');
  for (let index = 1; index < VOICE_READINGS.length; index++) {
    expect(el.textContent).toContain(`Reading ${index + 1} of ${VOICE_READINGS.length}`);
    expect(el.textContent).toContain(VOICE_READINGS[index]);
    await keepReading();
  }
  expect(el.textContent).toContain('6 of 6 readings kept');
  expect(el.textContent).toContain('All six readings help model your voice.');
  expect(button('Generate sample').disabled).toBe(true);
  await click(el.querySelector('input[type="checkbox"]')!);
  await click(button('Generate sample'));
  expect(api.prepare).toHaveBeenCalledWith(VOICE_READINGS.map((transcript, index) => ({
    audioWavBase64: 'voice-wav-base64', transcript,
    ...(index === 0 ? { opening: { audioWavBase64: 'voice-wav-base64', transcript: READING_OPENING } } : {}),
  })), expect.any(AbortSignal), expect.any(Function));
  expect(el.querySelector('audio[aria-label="Generated voice sample"]')).toBeTruthy();
  expect(api.save).not.toHaveBeenCalled();
  await click(button('Save voice'));
  expect(api.save).toHaveBeenCalledWith('sample-id', expect.any(AbortSignal));
  expect(el.textContent).toContain('Your demo voice is ready');
  expect(stopTrack).toHaveBeenCalledTimes(VOICE_READINGS.length + 1);
});

it('invalidates the generated sample on a retake and leaves the existing voice after cancel', async () => {
  api.status.mockResolvedValue({ status: 'ready', technicalReadings: true });
  await render();
  await click(button('Replace voice'));
  await keepOpening();
  for (const _ of VOICE_READINGS) await keepReading();
  await click(el.querySelector('input[type="checkbox"]')!);
  await click(button('Generate sample'));
  await click(button('Retake reading 5'));
  expect(api.discard).toHaveBeenCalledWith('sample-id');
  expect(el.textContent).toContain(VOICE_READINGS[4]);
  expect(el.textContent).not.toContain('Save voice');
  await keepReading();
  await click(button('Cancel'));
  expect(api.save).not.toHaveBeenCalled();
  expect(el.textContent).toContain('Your demo voice is ready');
  expect(button('Replace voice')).toBeTruthy();
  await click(button('Replace voice'));
  expect(el.textContent).toContain(READING_OPENING);
  expect(el.querySelector('audio')).toBeNull();
});

it('handles permission denial and lets the user retry and cancel a partial enrollment', async () => {
  getUserMedia.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
  await render();
  await click(button('Set up my voice'));
  await click(button('Start recording'));
  expect(el.querySelector('[role="alert"]')?.textContent).toContain('Microphone access was denied');
  await click(button('Retry microphone'));
  await click(button('Stop recording'));
  expect(el.querySelector('audio[aria-label="Local playback of your recording"]')).toBeTruthy();
  await click(button('Keep opening sentence'));
  await click(button('Cancel'));
  expect(api.prepare).not.toHaveBeenCalled();
  expect(el.textContent).toContain('No voice profile enrolled');
});

it('keeps all readings after an expired sample so the user can regenerate', async () => {
  api.save.mockRejectedValueOnce({ response: { data: { code: 'sample_expired', error: 'Sample expired.' } } });
  await render();
  await click(button('Set up my voice'));
  await keepOpening();
  for (const _ of VOICE_READINGS) await keepReading();
  await click(el.querySelector('input[type="checkbox"]')!);
  await click(button('Generate sample'));
  await click(button('Save voice'));
  expect(el.querySelector('[role="alert"]')?.textContent).toBe('Sample expired.');
  await click(button('Generate sample'));
  expect(api.prepare).toHaveBeenCalledTimes(2);
});

it('can retry an incomplete synthesized preview without editing or replacing the recording', async () => {
  api.status.mockResolvedValue({ status: 'ready', technicalReadings: true });
  const error = 'The voice model could not finish this sample. Your enrollment is still saved. Contact support with reference ab1234cd5678.';
  const data = new Blob([JSON.stringify({ error, code: 'preview_incomplete' })], { type: 'application/json' });
  Object.defineProperty(data, 'text', { value: async () => JSON.stringify({ error, code: 'preview_incomplete' }) });
  await render();
  api.preview.mockRejectedValueOnce({ response: { data } });
  await click(button('Hear saved voice'));
  expect(el.querySelector('[role="alert"]')?.textContent).toBe(error);
  expect(el.querySelector('audio')).toBeNull();
  await click(button('Hear saved voice'));
  expect(el.querySelector('[role="alert"]')).toBeNull();
  expect(el.querySelector('audio')).toBeTruthy();
  expect(api.save).not.toHaveBeenCalled();
});

it('removes the deletion affordance when a stale Settings page receives a revoked response', async () => {
  api.status.mockResolvedValue({ status: 'ready', technicalReadings: true });
  api.remove.mockRejectedValue({ response: { data: { code: 'demo_voice_disabled', error: 'Demo voice access was revoked.' } } });
  await render();
  await click(button('Delete voice'));
  const confirm = document.querySelector('[role="alertdialog"]');
  expect(confirm).not.toBeNull();
  await click(button('Delete voice', confirm!));
  expect(api.remove).toHaveBeenCalledOnce();
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(api.status).toHaveBeenCalledOnce();
  expect(el.querySelector('[role="alert"]')?.textContent).toContain('Demo voice access was revoked.');
  expect(el.querySelector('button')).toBeNull();
  expect(el.textContent).not.toMatch(/Delete (saved demo )?voice/i);
});

it('stops the microphone if permission arrives after navigation', async () => {
  let resolve!: (value: typeof stream) => void;
  getUserMedia.mockReturnValue(new Promise(r => { resolve = r; }));
  await render();
  await click(button('Set up my voice'));
  await click(button('Start recording'));
  expect(el.textContent).toContain('Waiting for microphone permission');
  await act(async () => root.render(null));
  await act(async () => resolve(stream));
  expect(stopTrack).toHaveBeenCalledOnce();
  expect(api.status.mock.calls[0][0].aborted).toBe(true);
});

it('stops an active microphone when leaving Settings', async () => {
  await render();
  await click(button('Set up my voice'));
  await click(button('Start recording'));
  expect(stopTrack).not.toHaveBeenCalled();
  await act(async () => root.render(null));
  expect(stopTrack).toHaveBeenCalledOnce();
  expect(encode).not.toHaveBeenCalled();
});

it('announces observed phases when reopening Settings and keeps elapsed seconds outside the live region', async () => {
  api.status.mockResolvedValue({ status: 'ready', technicalReadings: true });
  let report!: (value: { phase: 'generating' | 'retrying'; elapsedSeconds: number }) => void;
  let finish!: (wav: Blob) => void;
  api.preview.mockImplementationOnce((_signal, update, resume) => {
    expect(resume).toBe(true);
    report = update;
    return new Promise(resolve => { finish = resolve; });
  });
  await render();
  await act(async () => report({ phase: 'generating', elapsedSeconds: 14 }));
  expect(api.status).not.toHaveBeenCalled();
  expect(el.querySelector('[role="status"]')?.textContent).toBe('Generating speech…');
  expect(el.textContent).toContain('14s elapsed');
  await act(async () => report({ phase: 'retrying', elapsedSeconds: 25 }));
  expect(el.querySelector('[role="status"]')?.textContent).toBe('Retrying the voice sample…');
  await act(async () => finish(new Blob(['fixture'], { type: 'audio/wav' })));
  expect(el.querySelector('audio')?.getAttribute('aria-label')).toContain('Synthesized preview');
  expect(el.textContent).not.toContain('elapsed');
});

it('keeps temperature and technical recordings available after failed preview recovery', async () => {
  api.preview.mockRejectedValueOnce(new Error('Preview interrupted'));
  await render();
  expect(el.querySelector('[role="alert"]')?.textContent).toBe('Could not recover the synthesized preview.');
  expect(el.querySelector('output')?.textContent).toBe('0.75');
  expect(button('Set up my voice').disabled).toBe(false);
  await click(button('Set up my voice'));
  expect(el.textContent).toContain(READING_OPENING);
});

it('disables new recordings when recovery from a failed delete finds an older runtime', async () => {
  api.status.mockResolvedValueOnce({ status: 'ready', technicalReadings: true })
    .mockResolvedValueOnce({ status: 'ready' });
  api.remove.mockRejectedValueOnce(new Error('Delete response lost'));
  await render();
  expect(button('Replace voice').disabled).toBe(false);
  await click(button('Delete voice'));
  await click(button('Delete voice', document.querySelector('[role="alertdialog"]')!));
  expect(api.status).toHaveBeenCalledTimes(2);
  expect(el.textContent).toContain('New recordings are temporarily unavailable.');
  expect(button('Replace voice').disabled).toBe(true);
});

it('clears stale Settings controls when access is revoked during preview recovery', async () => {
  api.status.mockResolvedValue({ status: 'ready', technicalReadings: true });
  api.preview.mockRejectedValueOnce({
    response: { data: { code: 'demo_voice_disabled', error: 'Demo voice is unavailable for this account.' } },
  });
  await render();
  expect(el.querySelector('[role="alert"]')?.textContent).toBe('Demo voice is unavailable for this account.');
  expect(api.status).not.toHaveBeenCalled();
  expect(el.querySelector('audio')).toBeNull();
  expect(el.textContent).not.toContain('Hear saved voice');
  expect(el.querySelector('[role="alertdialog"]')).toBeNull();
  expect([...el.querySelectorAll('button')].some(node => /delete/i.test(node.textContent ?? ''))).toBe(false);
  expect(api.remove).not.toHaveBeenCalled();
});

it('shows a retryable message when profile status is busy', async () => {
  api.status.mockResolvedValueOnce({ status: 'busy' });
  await render();
  expect(el.querySelector('[role="status"]')?.textContent).toContain('Try again shortly.');
  expect(button('Check again').disabled).toBe(false);
});

it('can cancel while preparing without applying a result that arrives afterward', async () => {
  api.status.mockResolvedValue({ status: 'ready', technicalReadings: true });
  let finish!: (value: { id: string; audio: Blob }) => void;
  api.prepare.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await render();
  await click(button('Replace voice'));
  await keepOpening();
  for (const _ of VOICE_READINGS) await keepReading();
  await click(el.querySelector('input[type="checkbox"]')!);
  await click(button('Generate sample'));
  await click(button('Cancel'));
  expect(api.prepare.mock.calls[0][1].aborted).toBe(true);
  await act(async () => finish({ id: 'aborted', audio: new Blob(['late']) }));
  expect(el.querySelector('audio')).toBeNull();
  expect(api.save).not.toHaveBeenCalled();
  expect(el.textContent).toContain('Your demo voice is ready');
});

it('keeps the active profile available while an older runtime cannot accept technical readings', async () => {
  api.status.mockResolvedValue({ status: 'ready' });
  await render();
  expect(button('Replace voice').disabled).toBe(true);
  expect(button('Hear saved voice').disabled).toBe(false);
  expect(button('Delete voice').disabled).toBe(false);
  api.status.mockResolvedValue({ status: 'ready', technicalReadings: true });
  await click(button('Check again'));
  expect(button('Replace voice').disabled).toBe(false);
});


it('labels the temperature, saves the account value and reloads it without replacing the voice', async () => {
  api.status.mockResolvedValue({ status: 'ready', technicalReadings: true });
  api.saveTemperature.mockImplementation(async value => { api.temperature.mockResolvedValue(value); });
  await render();
  await click(button('Hear saved voice'));
  const slider = el.querySelector<HTMLInputElement>('input[type="range"]')!;
  expect(slider.labels?.[0].textContent).toBe('Temperature');
  expect(slider.value).toBe('0.75');
  expect(slider.step).toBe('0.05');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider, '1.1');
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(el.querySelector('output')?.textContent).toBe('1.10');
  await click(button('Save temperature'));
  expect(api.saveTemperature).toHaveBeenCalledWith(1.1, expect.any(AbortSignal));
  expect(el.querySelector('audio')).toBeNull();
  expect(button('Hear saved voice')).toBeTruthy();
  expect(api.save).not.toHaveBeenCalled();
  await act(async () => root.render(null));
  await render();
  expect(el.querySelector('output')?.textContent).toBe('1.10');
  expect(api.prepare).not.toHaveBeenCalled();
});

it('names the selected enrollment in the deletion confirmation and scopes the request', async () => {
  api.status.mockResolvedValue({ status: 'ready', technicalReadings: true });
  await render();
  await click(button('Delete voice'));
  const legacy = document.querySelector('[role="alertdialog"]')!;
  expect(legacy.textContent).toContain('legacy (language unspecified)');
  expect(legacy.textContent).toContain('all of its saved styles');
  await click(button('Cancel', legacy));
  api.status.mockResolvedValue({ status: 'ready', technicalReadings: true, readings: VOICE_READINGS.map(text => ({ title: 'Lectura', opening: 'Inicio.', text })) });
  const language = el.querySelector('select')!;
  await act(async () => {
    language.value = 'es';
    language.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await click(button('Delete voice'));
  const confirm = document.querySelector('[role="alertdialog"]')!;
  expect(confirm.textContent).toContain('Delete your Spanish demo voice?');
  await click(button('Delete voice', confirm));
  expect(api.remove).toHaveBeenCalledWith(expect.any(AbortSignal), 'es');
});

it('keeps recording available after deleting the legacy voice', async () => {
  api.status.mockResolvedValue({ status: 'ready', technicalReadings: true });
  await render();
  expect(button('Replace voice').disabled).toBe(false);
  await click(button('Delete voice'));
  await click(button('Delete voice', document.querySelector('[role="alertdialog"]')!));
  expect(api.remove).toHaveBeenCalledOnce();
  expect(el.textContent).toContain('No voice profile enrolled.');
  expect(button('Set up my voice').disabled).toBe(false);
  expect(el.textContent).not.toContain('New recordings are temporarily unavailable.');
});


it('shows a saved source for Japanese preview without offering to delete the fallback', async () => {
  await render();
  api.status.mockResolvedValue({ status: 'not_enrolled', source: 'es', technicalReadings: true,
    readings: VOICE_READINGS.map(text => ({ title: '読み上げ', opening: '開始。', text })) });
  const select = el.querySelector('select')!;
  await act(async () => {
    select.value = 'ja';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(el.textContent).toContain('Uses your Spanish saved voice for Japanese output.');
  expect(el.textContent).toContain('Record a Japanese voice');
  expect(el.textContent).not.toContain('Delete voice');
  await click(button('Hear saved voice'));
  expect(api.preview).toHaveBeenCalledWith(expect.any(AbortSignal), expect.any(Function), false, 'ja');
});
