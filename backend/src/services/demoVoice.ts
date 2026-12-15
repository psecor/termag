import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Agent } from 'undici';
import { context } from '@opentelemetry/api';
import { suppressTracing } from '@opentelemetry/core';
import { readVoiceProgress, SYNTHESIS_BODY_TIMEOUT_MS, SYNTHESIS_QUIET_MS, VoiceStalledError, VOICE_HEARTBEAT_HEADER, VOICE_PROGRESS_MEDIA, type VoicePhase } from './demoVoiceProgress';

/** The longest a heartbeating synthesis stream may be quiet. */
const SYNTHESIS_IDLE_MS = 20_000;

export type VoiceLanguage = string;
export type VoiceSource = VoiceLanguage | 'legacy';
export function isVoiceLanguage(value: unknown): value is VoiceLanguage {
  return typeof value === 'string' && /^([a-z]{2,3}|qwen-[a-z0-9-]{1,80})$/.test(value) && value !== 'auto';
}

export const voiceProfileKey = (id: string, language?: VoiceLanguage) => language ? `${id}:${language}` : id;

export const MAX_VOICE_TEXT = 512; // UTF-8 bytes per narration scene
const MAX_TRANSCRIPT_BYTES = 1024;
export const VOICE_STYLES = [
  'opening', 'walkthrough', 'explain', 'highlight', 'technical', 'wrapup',
  'calm', 'casual', 'upbeat', 'curious', 'serious', 'story',
] as const;
type VoiceStyle = typeof VOICE_STYLES[number];
export function isVoiceStyle(value: unknown): value is VoiceStyle {
  return VOICE_STYLES.some(style => style === value);
}
const MAX_RECORDING = 36 * 48000 * 2 + 4096;
const MAX_BASE64 = Math.ceil(MAX_RECORDING / 3) * 4;
export const VOICE_ENROLLMENT_BODY_LIMIT = MAX_BASE64 + 16000;
const MINUTE_TAKE_SECONDS = 24;
const MINUTE_TAKES = 6;
const LEGACY_TAKE_SECONDS = 14;
const TECHNICAL_RATE = 24_000;
const TECHNICAL_TAKE_SECONDS = 150;
const OPENING_SECONDS = 17;
const guidedTakeBase64Limit = (seconds: number, rate = 48_000) => Math.ceil((seconds * rate * 2 + 4096) / 3) * 4;
export const GUIDED_VOICE_BODY_LIMIT = guidedTakeBase64Limit(TECHNICAL_TAKE_SECONDS, TECHNICAL_RATE) * MINUTE_TAKES
  + guidedTakeBase64Limit(OPENING_SECONDS, TECHNICAL_RATE) + 16_384;
type GuidedRecording = { audioWavBase64: string; transcript: string };
type GuidedTake = GuidedRecording & { opening?: GuidedRecording };

function guidedRecording(value: unknown, maxSeconds: number, technical: boolean, minSeconds = 3): GuidedRecording | null {
  if (!value || typeof value !== 'object') return null;
  const { audioWavBase64, transcript: text } = value as Record<string, unknown>;
  const transcript = voiceText(text, technical ? 2048 : 256);
  const rate = technical ? TECHNICAL_RATE : undefined;
  if (!transcript || typeof audioWavBase64 !== 'string' || audioWavBase64.length > guidedTakeBase64Limit(maxSeconds, rate)) return null;
  const wav = Buffer.from(audioWavBase64, 'base64');
  if (!pcmRecording(wav, maxSeconds, rate, minSeconds) || wav.toString('base64') !== audioWavBase64) return null;
  return { audioWavBase64, transcript };
}

export function guidedVoiceTakes(body: unknown): GuidedTake[] | null {
  if (!body || typeof body !== 'object') return null;
  const { takes, consent } = body as Record<string, unknown>;
  if (consent !== true || !Array.isArray(takes) || (takes.length !== 2 && takes.length !== MINUTE_TAKES)) return null;
  const technical = takes[0]?.opening !== undefined;
  if (technical && takes.length !== MINUTE_TAKES) return null;
  const maxSeconds = technical ? TECHNICAL_TAKE_SECONDS : takes.length === 2 ? LEGACY_TAKE_SECONDS : MINUTE_TAKE_SECONDS;
  const recordings: GuidedTake[] = [];
  for (const [index, take] of takes.entries()) {
    const recording = guidedRecording(take, maxSeconds, technical);
    if (!recording || (index > 0 && take.opening !== undefined)) return null;
    if (technical && index === 0) {
      const opening = guidedRecording(take.opening, OPENING_SECONDS, true, 2);
      if (!opening) return null;
      recordings.push({ ...recording, opening });
    } else recordings.push(recording);
  }
  return recordings;
}

export const MAX_VOICE_OUTPUT = 8 * 1024 * 1024;
// Allow queued deletion to reach the writer after cancellation or a bounded mutation.
const PROFILE_REMOVAL_TIMEOUT_MS = 280_000;
export const VOICE_PREVIEW_TEXT = 'This is your voice in a Termag demo.';

type ProfileStatus = 'ready' | 'not_enrolled';
export class VoiceError extends Error {
  constructor(readonly code: 'not_enrolled' | 'unavailable' | 'busy' | 'timed_out' | 'scene_too_long' | 'preview_incomplete' | 'profile_change_unconfirmed' | 'sample_expired' | 'invalid_take' | 'sample_incomplete' | 'readings_changed' | 'unsupported_language' | 'source_changed', reference?: string) {
    super({
      source_changed: 'Your saved voice changed. Start a new narration or preview.',
      unsupported_language: 'This output language is unsupported. Check the language list in Settings → Demo voice.',
      readings_changed: 'The enrollment readings changed. Reload Settings to record the current readings.',
      sample_incomplete: 'The voice model could not finish an audible sample. Retry or retake a reading.',
      sample_expired: 'This voice sample expired. Generate a new sample before saving.',
      invalid_take: 'Each reading needs a complete, audible recording. Check your microphone and try again.',
      not_enrolled: reference ? `Enroll your ${reference} demo voice in Termag Settings first.` : 'Enroll your demo voice in Termag Settings first.',
      unavailable: 'Demo voice is unavailable.',
      profile_change_unconfirmed: 'Termag could not confirm the voice profile change. Reload Settings to check its current status.',
      busy: 'Demo voice is busy. Try again shortly.',
      timed_out: 'The demo voice runtime stopped responding. Try again shortly.',
      preview_incomplete: `The voice model could not finish this sample. Your enrollment is still saved.${reference ? ` Contact support with reference ${reference}.` : ''}`,
      scene_too_long: 'The scene exceeded the narration limit. Split it into shorter scenes.',
    }[code]);
  }
}

export function voiceText(value: unknown, limit = MAX_VOICE_TEXT): string | null {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > limit ||
      /[\u0000-\u0008\u000b-\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]|\p{Cs}/u.test(value)) return null;
  return value;
}

// RIFF chunks can occur in either order. Use sample data length for duration,
// and bound both the number of chunks and the bytes outside the sample data.
function pcmRecording(wav: Buffer, maxSeconds: number, requiredRate?: number, minSeconds = 3): boolean {
  if (wav.length < 44 || wav.toString('latin1', 0, 4) !== 'RIFF' ||
      wav.readUInt32LE(4) !== wav.length - 8 || wav.toString('latin1', 8, 12) !== 'WAVE') return false;
  let rate = 0;
  let data = 0;
  let offset = 12;
  for (let chunks = 0; offset + 8 <= wav.length && chunks < 64; chunks++) {
    const type = wav.toString('latin1', offset, offset + 4);
    const length = wav.readUInt32LE(offset + 4);
    const body = offset + 8;
    offset = body + length + (length % 2);
    if (offset > wav.length) return false;
    if (type === 'fmt ') {
      if (rate || length < 16 || wav.readUInt16LE(body) !== 1 || wav.readUInt16LE(body + 2) !== 1 ||
          wav.readUInt16LE(body + 12) !== 2 || wav.readUInt16LE(body + 14) !== 16) return false;
      rate = wav.readUInt32LE(body + 4);
      if (rate < 16000 || rate > 48000 || wav.readUInt32LE(body + 8) !== rate * 2) return false;
    }
    if (type === 'data') {
      if (data || !length || length % 2) return false;
      data = length;
    }
  }
  return offset === wav.length && wav.length - data <= 4096 && rate > 0
    && (requiredRate === undefined || requiredRate === rate) && data >= rate * 2 * minSeconds && data <= rate * 2 * maxSeconds;
}

export function voiceEnrollment(body: unknown): { audioWavBase64: string; transcript: string; style?: VoiceStyle } | null {
  if (!body || typeof body !== 'object') return null;
  const { audioWavBase64, transcript, consent, style } = body as Record<string, unknown>;
  const text = voiceText(transcript, MAX_TRANSCRIPT_BYTES);
  if ((style !== undefined && !isVoiceStyle(style)) || consent !== true || text === null || typeof audioWavBase64 !== 'string' ||
      audioWavBase64.length > MAX_BASE64 || audioWavBase64.length % 4) return null;
  const wav = Buffer.from(audioWavBase64, 'base64');
  if (wav.length > MAX_RECORDING || wav.toString('base64') !== audioWavBase64 || !pcmRecording(wav, style ? 36 : 30)) return null;
  return { audioWavBase64, transcript: text, ...(style ? { style } : {}) };
}

/**
 * The body of a response, at most `limit` bytes. With `quietMs`, a body that sends nothing for that long is
 * cancelled and reported as timed_out.
 */
async function readBounded(response: Response, limit: number, quietMs?: number): Promise<Buffer> {
  if (!response.body || Number(response.headers.get('content-length')) > limit) throw new VoiceError('unavailable');
  const reader = response.body.getReader();
  let length = 0;
  const chunks: Uint8Array[] = [];
  let quiet = false;
  try {
    for (;;) {
      const timer = quietMs ? setTimeout(() => { quiet = true; void reader.cancel().catch(() => {}); }, quietMs) : undefined;
      timer?.unref?.();
      const chunk = await reader.read().finally(() => clearTimeout(timer));
      if (quiet) throw new VoiceError('timed_out');
      if (chunk.done) return Buffer.concat(chunks, length);
      length += chunk.value.byteLength;
      if (length > limit) throw new VoiceError('unavailable');
      chunks.push(chunk.value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

async function collection(response: Response, mutation = false) {
  if (response.status === 404) throw new VoiceError('not_enrolled');
  if (!response.ok) throw new VoiceError('unavailable');
  const data = JSON.parse((await readBounded(response, 1024)).toString('utf8'));
  if (typeof data?.quick !== 'boolean' || !Array.isArray(data.styles) || data.styles.length > VOICE_STYLES.length ||
      !data.styles.every(isVoiceStyle) || (data.active !== null && data.active !== 'quick' && data.active !== 'guided' && !isVoiceStyle(data.active))) {
    throw new VoiceError('unavailable');
  }
  return { quick: data.quick as boolean, styles: data.styles as VoiceStyle[], active: data.active as VoiceStyle | 'quick' | 'guided' | null,
    ...(mutation && data.previewUnchanged === true ? { previewUnchanged: true } : {}),
  };
}

export const DEFAULT_VOICE_TEMPERATURE = 0.75;

export function isVoiceTemperature(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0.6 && value <= 1.3
    && Math.abs(value * 20 - Math.round(value * 20)) < 1e-9;
}

type VoiceTemperatureStore = {
  read: (userId: string) => Promise<{ temperature: number | null; revision: number } | null>;
  write: (userId: string, temperature: number) => Promise<void>;
};

export function createDemoVoice(env: NodeJS.ProcessEnv, request = fetch, localRun = '/run/termag-demo-voice', temperatures?: VoiceTemperatureStore) {
  async function getTemperatureSnapshot(userId: string) {
    const settings = await temperatures?.read(userId);
    return {
      temperature: isVoiceTemperature(settings?.temperature) ? settings.temperature : DEFAULT_VOICE_TEMPERATURE,
      revision: settings?.revision ?? 0,
    };
  }

  const configuredToken = env.TERMAG_DEMO_VOICE_TOKEN?.trim();
  let configuredBase: URL | undefined;
  try {
    const url = new URL(env.TERMAG_DEMO_VOICE_URL ?? '');
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) configuredBase = url;
  } catch { /* deployment has no valid standalone runtime URL */ }
  // Existing explicit standalone configurations survive an orchestrator AMI upgrade.
  const local = env.TERMAG_DEMO_VOICE_LOCAL === '1' && !(configuredBase && configuredToken);
  const base = local ? new URL('http://localhost') : configuredBase;
  const writer = local ? new Agent({ connect: { socketPath: `${localRun}/sockets/writer.sock` }, pipelining: 0 }) : undefined;
  const reader = local ? new Agent({ connect: { socketPath: `${localRun}/sockets/status.sock` }, pipelining: 0 }) : undefined;
  const configuredTimeout = Number(env.TERMAG_DEMO_VOICE_TIMEOUT_MS);
  const enrollmentTimeout = Number.isInteger(configuredTimeout) && configuredTimeout >= 1000 && configuredTimeout <= 240_000
    ? configuredTimeout : 55_000;
  const synthesisCalls = new Map<string, AbortController>();
  const synthesisDispatcher = new Agent({
    ...(local ? { connect: { socketPath: `${localRun}/sockets/writer.sock` } } : {}),
    pipelining: 0,
  }).compose(dispatch => (options, handler) => dispatch({
    ...options, headersTimeout: 30_000, bodyTimeout: SYNTHESIS_BODY_TIMEOUT_MS,
  }, handler));
  const active = new Map<string, Promise<void>>();
  const statusReads = new Map<string, Promise<void>>();
  const deleting = new Map<string, Promise<void>>();

  async function call<T>(id: string, method: string, path: string, body: unknown, handle: (response: Response) => Promise<T>, synthesis?: { signal?: AbortSignal }, language?: VoiceLanguage): Promise<T> {
    const userId = path === '/languages' ? `languages:${id}` : voiceProfileKey(id, language);
    if (!base || (!local && !configuredToken)) throw new VoiceError('unavailable');
    const deletingProfile = method === 'DELETE' && path === '';
    const readsStatus = method === 'GET' && (path === '' || path === '/languages');
    const slots = readsStatus ? statusReads : active;
    const dispatcher = synthesis ? synthesisDispatcher : readsStatus ? reader : writer;
    if (active.has(userId) || statusReads.has(userId) || slots.size >= 4 || (!deletingProfile && deleting.has(userId))) throw new VoiceError('busy');
    let release!: () => void;
    slots.set(userId, new Promise<void>(resolve => { release = resolve; }));
    const hash = createHash('sha256').update(id).digest('hex');
    const profile = language ? `${language}-${hash}` : hash;
    let timeout = enrollmentTimeout;
    if (method === 'GET' || method === 'DELETE' || method === 'PATCH') timeout = 8000;
    if (deletingProfile) timeout = PROFILE_REMOVAL_TIMEOUT_MS;
    const preparing = method === 'PUT' && path.startsWith('/guided/');
    const mutation = !preparing && (method === 'PUT' || method === 'DELETE' || method === 'PATCH');
    const controller = synthesis ? new AbortController() : undefined;
    if (controller) synthesisCalls.set(userId, controller);
    const signal = controller
      ? AbortSignal.any([controller.signal, ...(synthesis?.signal ? [synthesis.signal] : [])])
      : AbortSignal.timeout(timeout);
    // This timer covers connection, upload and queueing before the first headers.
    const waiting = controller && setTimeout(() => controller.abort(), 30_000).unref();
    const deadline = mutation ? String(Date.now() + timeout - 250) : undefined;
    try {
      const token = local ? (await readFile(`${localRun}/token`, { encoding: 'utf8', signal })).trim() : configuredToken;
      if (!token) throw new VoiceError('unavailable');
      const url = `${base.href.replace(/\/$/, '')}/v1/profiles/${profile}${path}`;
      // The profile hash is a stable identifier on a private URL. Keep this
      // request out of HTTP client telemetry and trace propagation.
      const options = {
        dispatcher,
        method, redirect: 'error', signal,
        headers: { Authorization: `Bearer ${token}`, ...(deadline ? { 'X-Termag-Voice-Mutation-Deadline': deadline } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(synthesis ? { Accept: VOICE_PROGRESS_MEDIA, [VOICE_HEARTBEAT_HEADER]: '1' } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      } as const;
      const response = await context.with(suppressTracing(context.active()), () => request(url, options));
      clearTimeout(waiting);
      try {
        signal.throwIfAborted();
        if (mutation && response.status === 408 && response.headers.get('x-termag-voice-mutation-expired') === '1') {
          throw new VoiceError('timed_out');
        }
        if (mutation && (response.status === 408 || response.status >= 500)) throw new VoiceError('profile_change_unconfirmed');
        const result = await handle(response).catch(err => {
          if (mutation && response.ok) throw new VoiceError('profile_change_unconfirmed');
          throw err;
        });
        signal.throwIfAborted();
        // A queued full-profile deletion supersedes results from the call ahead of it.
        if (!deletingProfile && deleting.has(userId)) throw new VoiceError('busy');
        return result;
      }
      finally { if (!response.bodyUsed) void response.body?.cancel().catch(() => {}); }
    } catch (err) {
      // Never surface upstream bodies, URLs, tokens or scripts in the API or logs.
      if (err instanceof VoiceError) throw err;
      if (mutation) throw new VoiceError('profile_change_unconfirmed');
      if (signal.aborted) throw new VoiceError('timed_out');
      throw new VoiceError('unavailable');
    } finally {
      clearTimeout(waiting);
      if (controller) synthesisCalls.delete(userId);
      // Transfer the existing slot to a waiting deletion so unrelated work
      // cannot take it as this request finishes.
      if (!deleting.has(userId) || deletingProfile) slots.delete(userId);
      release();
    }
  }

  async function status(response: Response): Promise<ProfileStatus> {
    if (response.status === 404) return 'not_enrolled';
    if (!response.ok) throw new VoiceError('unavailable');
    const data = JSON.parse((await readBounded(response, 24_000)).toString('utf8'));
    if (data?.status === 'ready' || data?.status === 'not_enrolled') return data.status;
    throw new VoiceError('unavailable');
  }

  async function synthesize(id: string, path: string, text: string | GuidedTake[], update: (phase: VoicePhase) => void = () => {}, signal?: AbortSignal, snapshot?: number, language?: VoiceLanguage, source?: VoiceSource) {
    const temperature = snapshot ?? (await getTemperatureSnapshot(id)).temperature;
    const guided = Array.isArray(text);
    return call(id, guided ? 'PUT' : 'POST', path, guided ? { takes: text, temperature } : { text, temperature, source }, async response => {
      if (response.status === 404) throw new VoiceError('not_enrolled');
      if (!guided && response.status === 400 && language) throw new VoiceError('unsupported_language');
      if (guided && response.status === 409) throw new VoiceError('readings_changed');
      if (guided && response.status === 400) throw new VoiceError('invalid_take');
      const media = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      const streamed = response.status === 200 && media === VOICE_PROGRESS_MEDIA
        ? await readVoiceProgress(response, MAX_VOICE_OUTPUT, update, SYNTHESIS_IDLE_MS, SYNTHESIS_QUIET_MS).catch(err => { throw err instanceof VoiceStalledError ? new VoiceError('timed_out') : err; }) : undefined;
      const result = streamed?.status ?? response.status;
      if (result === 409) throw new VoiceError('source_changed');
      if (result === 408) throw new VoiceError('timed_out');
      if (result === 422) {
        if (path === '/speech') throw new VoiceError('scene_too_long');
        if (guided) throw new VoiceError('sample_incomplete');
        const trace = streamed?.trace ?? response.headers.get('x-termag-voice-trace') ?? '';
        throw new VoiceError('preview_incomplete', /^[0-9a-f]{12}$/.test(trace) ? trace : undefined);
      }
      if (result === 429) throw new VoiceError('busy');
      if (result !== 200 || (!streamed && media !== 'audio/wav')) throw new VoiceError('unavailable');
      const wav = streamed?.wav ?? await readBounded(response, MAX_VOICE_OUTPUT, SYNTHESIS_QUIET_MS);
      if (wav.length < 44 || wav.toString('latin1', 0, 4) !== 'RIFF' || wav.readUInt32LE(4) !== wav.length - 8 || wav.toString('latin1', 8, 12) !== 'WAVE') throw new VoiceError('unavailable');
      return wav;
    }, { signal }, language);
  }

  async function remove(id: string, language?: VoiceLanguage): Promise<void> {
    const userId = voiceProfileKey(id, language);
    const existing = deleting.get(userId);
    if (existing) return existing;
    const operation = (async () => {
      const inFlight = active.get(userId) ?? statusReads.get(userId);
      if (inFlight) {
        synthesisCalls.get(userId)?.abort();
        await inFlight;
        active.delete(userId);
        statusReads.delete(userId);
      }
      await call(id, 'DELETE', '', undefined, async response => {
        if (language && response.status === 400) throw new VoiceError('unsupported_language');
        if (response.status !== 204 && response.status !== 404) throw new VoiceError('unavailable');
      }, undefined, language);
    })();
    deleting.set(userId, operation);
    try { await operation; }
    finally { deleting.delete(userId); }
  }

  return {
    available: Boolean(base && (local || configuredToken)),
    styles: (id: string) => call(id, 'GET', '/styles', undefined, collection),
    selectStyle: (id: string, style: VoiceStyle | 'quick') => call(id, 'PATCH', '/styles', { style }, collection),
    removeStyle: (id: string, style: VoiceStyle) => call(id, 'DELETE', `/styles/${style}`, undefined, response => collection(response, true)),
    styleAudio: (id: string, style: VoiceStyle) => call(id, 'GET', `/styles/${style}`, undefined, async response => {
      if (response.status === 404) throw new VoiceError('not_enrolled');
      if (!response.ok || response.headers.get('content-type') !== 'audio/wav') throw new VoiceError('unavailable');
      return readBounded(response, MAX_RECORDING);
    }),
    getTemperatureSnapshot,
    setTemperature: async (id: string, temperature: number) => {
      if (!temperatures || !isVoiceTemperature(temperature)) throw new VoiceError('unavailable');
      await temperatures.write(id, temperature);
    },
    isRemoving: (id: string, language?: VoiceLanguage) => deleting.has(voiceProfileKey(id, language)),
    status: (id: string, language?: VoiceLanguage) => call(id, 'GET', '', undefined, status, undefined, language),
    languages: (id: string) => call(id, 'GET', '/languages', undefined, async response => {
      if (!response.ok) throw new VoiceError('unavailable');
      const data: unknown = JSON.parse((await readBounded(response, 4096)).toString('utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data) || !Object.entries(data).every(([code, name]) => isVoiceLanguage(code) && typeof name === 'string')) {
        throw new VoiceError('unavailable');
      }
      return data as Record<string, string>;
    }),
    enrollmentStatus: (id: string, language?: VoiceLanguage) => call(id, 'GET', '', undefined, async response => {
      if (language) {
        if (response.status === 400) throw new VoiceError('unsupported_language');
        if (!response.ok) throw new VoiceError('unavailable');
        const data = JSON.parse((await readBounded(response, 24_000)).toString('utf8'));
        if ((data.status !== 'ready' && data.status !== 'not_enrolled') || data.language !== language ||
            (data.source !== null && data.source !== 'legacy' && !isVoiceLanguage(data.source)) ||
            (data.readings !== null && (!Array.isArray(data.readings) || data.readings.length !== 6))) {
          throw new VoiceError('unavailable');
        }
        return { status: data.status as ProfileStatus, source: data.source as VoiceSource | null,
          ...(data.readings ? { technicalReadings: true, readings: data.readings } : {}) };
      }
      return {
        status: await status(response),
        ...(response.headers.get('x-termag-voice-readings') === 'technical-v1' ? { technicalReadings: true } : {}),
      };
    }, undefined, language),
    enroll: (id: string, { style, ...enrollment }: NonNullable<ReturnType<typeof voiceEnrollment>>) => {
      if (style) return call(id, 'PUT', `/styles/${style}`, enrollment, response => collection(response, true));
      return call(id, 'PUT', '', enrollment, async response => {
        if (await status(response) !== 'ready') throw new VoiceError('unavailable');
      });
    },
    prepareVoice: (id: string, draft: string, takes: GuidedTake[], update: (phase: VoicePhase) => void, signal?: AbortSignal, temperature?: number, language?: VoiceLanguage) =>
      synthesize(id, `/guided/${draft}`, takes, update, signal, temperature, language),
    saveVoice: (id: string, draft: string, language?: VoiceLanguage) => call(id, 'PATCH', `/guided/${draft}`, undefined, async response => {
      if (response.status === 404) throw new VoiceError('sample_expired');
      if (await status(response) !== 'ready') throw new VoiceError('unavailable');
    }, undefined, language),
    discardVoice: (id: string, draft: string, language?: VoiceLanguage) => call(id, 'DELETE', `/guided/${draft}`, undefined, async response => {
      if (response.status !== 204) throw new VoiceError('unavailable');
    }, undefined, language),
    remove,
    speech: (id: string, text: string, update?: (phase: VoicePhase) => void, signal?: AbortSignal, language?: VoiceLanguage, source?: VoiceSource) => synthesize(id, '/speech', text, update, signal, undefined, language, source),
    preview: (id: string, update?: (phase: VoicePhase) => void, signal?: AbortSignal, temperature?: number, language?: VoiceLanguage) => synthesize(id, '/preview', VOICE_PREVIEW_TEXT, update, signal, temperature, language),
  };
}
export type DemoVoice = ReturnType<typeof createDemoVoice>;
