import { SYNTHESIS_QUIET_MS } from '../services/demoVoiceProgress';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express, { type RequestHandler } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDemoVoice, type DemoVoice, guidedVoiceTakes, VOICE_PREVIEW_TEXT } from '../services/demoVoice';
import { demoVoiceTurn } from '../services/demoVoiceTurn';
import { demoVoiceNarrationRouters, demoVoiceSettingsRouter } from './demoVoice';

function recording(seconds = 3, rate = 16000, channels = 1): Buffer {
  const dataSize = seconds * rate * 2 * channels;
  const wav = Buffer.alloc(44 + dataSize);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2 * channels, 28);
  wav.writeUInt16LE(2 * channels, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataSize, 40);
  return wav;
}

const close: Array<() => void> = [];
afterEach(() => { close.splice(0).forEach(fn => fn()); vi.useRealTimers(); });
const sha = (id: string) => createHash('sha256').update(id).digest('hex');
const signedIn = (id: string) => ({ Cookie: `fixture=${id}`, 'Sec-Fetch-Site': 'same-origin' });
const voicePath = '/termag/api/me/demo-voice';
const requests = '/termag/api/cli/v1/demo-voice/requests';
const collect = '/termag/api/cli/v1/demo-voice/collect';
const cancel = '/termag/api/cli/v1/demo-voice/cancel';

async function fixture(enabled = true, timeout = 55_000, preview?: DemoVoice['preview'], privateBox?: (userId: string, boxId: string) => Promise<boolean>) {
  const profiles = new Set<string>();
  const denied = new Set<string>();
  const drafts = new Map<string, string>();
  const eligibilityUnavailable = new Set<string>();
  const access = vi.fn(async (id: string) => !denied.has(id));
  const styleProfiles = new Set<string>();
  const temperatures = new Map<string, { temperature: number; revision: number }>();
  const calls: Array<{ id: string; method: string; body: Record<string, unknown> | undefined; speech: boolean }> = [];
  const runtime = vi.fn<typeof fetch>(async (url, options) => {
    expect(new Headers(options?.headers).get('authorization')).toBe('Bearer fixture-credential');
    expect(options?.redirect).toBe('error');
    const savedStyle = /\/v1\/profiles\/([a-f0-9]{64})\/styles\/walkthrough$/.exec(String(url));
    if (savedStyle && options?.method === 'GET' && styleProfiles.has(savedStyle[1])) {
      return new Response(new Uint8Array(recording()), { headers: { 'Content-Type': 'audio/wav' } });
    }
    const guided = /\/v1\/profiles\/((?:(?:qwen-[a-z0-9-]+|[a-z]{2,3})-)?[a-f0-9]{64})\/guided\/([A-Za-z0-9_-]{32})$/.exec(String(url));
    if (guided) {
      const [, id, draft] = guided;
      if (options?.method === 'PUT') {
        drafts.set(id, draft);
        return new Response(new Uint8Array(recording()), { headers: { 'Content-Type': 'audio/wav' } });
      }
      if (drafts.get(id) !== draft) return new Response(null, { status: 404 });
      drafts.delete(id);
      if (options?.method === 'DELETE') return new Response(null, { status: 204 });
      profiles.add(id);
      return Response.json({ status: 'ready' });
    }
    if (String(url).endsWith('/languages')) return Response.json({ es: 'Spanish', fr: 'French', ja: 'Japanese', ru: 'Russian' });
    const [, id, speech] = /\/v1\/profiles\/((?:(?:qwen-[a-z0-9-]+|[a-z]{2,3})-)?[a-f0-9]{64})(\/(?:speech|preview))?$/.exec(String(url))!;
    const body = typeof options?.body === 'string' ? JSON.parse(options.body) : undefined;
    const method = options!.method!;
    calls.push({ id, method, body, speech: Boolean(speech) });
    const language = /^(qwen-[a-z0-9-]+|[a-z]{2,3})-[a-f0-9]{64}$/.exec(id)?.[1];
    if (language && !['es', 'fr', 'ja', 'ru'].includes(language) && !language.startsWith('qwen-')) return Response.json({}, { status: 400 });
    const account = id.split('-').at(-1)!;
    const candidates = language ? [id, account, ...[...profiles].sort().filter(profile => profile.endsWith(`-${account}`))] : [id];
    const reference = candidates.find(candidate => profiles.has(candidate));
    const source = reference ? (reference.length > 64 ? reference.slice(0, -65) : 'legacy') : null;
    if (speech) {
      if (!reference) return new Response('fixture error must not leak', { status: 404 });
      return new Response(new Uint8Array(recording()), { headers: { 'Content-Type': 'audio/wav' } });
    }
    if (method === 'DELETE') { profiles.delete(id); return new Response(null, { status: 204 }); }
    if (method === 'PUT') profiles.add(id);
    return Response.json({ status: profiles.has(id) ? 'ready' : 'not_enrolled', language,
      ...(language ? { source, readings: Array.from({ length: 6 }, () => ({ title: 'Reading', opening: 'Opening', text: 'Text' })) } : {}),
    });
  });
  const voice = createDemoVoice(enabled ? { TERMAG_DEMO_VOICE_URL: 'http://runtime.test', TERMAG_DEMO_VOICE_TOKEN: 'fixture-credential', TERMAG_DEMO_VOICE_TIMEOUT_MS: String(timeout) } : {}, runtime, undefined, {
    read: async id => temperatures.get(id) ?? null,
    write: async (id, temperature) => {
      const previous = temperatures.get(id);
      if (temperature !== (previous?.temperature ?? 0.75)) {
        temperatures.set(id, { temperature, revision: (previous?.revision ?? 0) + 1 });
      }
    },
  });
  const app = express();
  // Production's global JSON middleware parses the small style selection body.
  app.patch(`${voicePath}/styles`, express.json());
  app.put(`${voicePath}/temperature`, express.json());
  app.put([`${voicePath}/guided/jobs/:id`, `${voicePath}/profiles/:language/guided/jobs/:id`], express.json());
  // Stand-ins for the cookie session and the production CLI bearer middleware.
  app.use((req, _res, next) => {
    const id = req.get('cookie')?.split('=')[1];
    if (id) req.user = { id, googleEmail: `${id}@example.test` } as Express.User;
    next();
  });
  const session: RequestHandler = (req, res, next) => {
    if (req.user) next();
    else res.status(401).json({ error: 'Sign in' });
  };
  const bearer: RequestHandler = (req, res, next) => {
    const match = /^Bearer (owner-box|owner-device|owner-box-device|other-device)$/.exec(req.get('authorization') ?? '');
    if (!match) { res.status(401).json({ error: 'Sign in', code: 'auth_required' }); return; }
    res.locals.cliAuth = {
      user: { id: match[1].startsWith('owner') ? 'owner' : 'other' },
      credential: match[1] === 'owner-box' ? { kind: 'box', boxId: 'box', tokenId: 'box-token' } : { kind: 'device', sessionId: match[1], issuedOnBoxId: match[1] === 'owner-box-device' ? 'box' : null },
    };
    next();
  };
  const server = app.listen(0, '127.0.0.1');
  close.push(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const narration = demoVoiceNarrationRouters({ voice, bearer, session, basePath: '/termag', frontendUrl: origin, origins: [origin], enabled: access, privateBox });
  const eligibility = async (id: string) => eligibilityUnavailable.has(id) ? null : access(id);
  app.use(voicePath, demoVoiceSettingsRouter(preview ? { ...voice, preview } : voice, session, [origin], eligibility, narration.invalidate));
  app.use('/termag/api/cli/v1/demo-voice', express.json(), narration.api);
  app.use('/termag/auth/demo-voice', narration.approval);

  function call(path: string, method = 'GET', headers?: Record<string, string>, body?: unknown) {
    return fetch(origin + path, {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  function approve(url: string, id = 'owner', site = 'same-origin', decision = 'approve') {
    return fetch(url, { method: 'POST', headers: { ...signedIn(id), 'Sec-Fetch-Site': site }, body: new URLSearchParams({ decision }) });
  }
  return { origin, call, calls, approve, profiles, styleProfiles, runtime, denied, access, eligibilityUnavailable, voice, narration };
}

it('retains an explicit standalone runtime when the orchestrator enables the local default', async () => {
  const request = vi.fn<typeof fetch>(async (url, options) => {
    expect(String(url)).toMatch(/^https:\/\/standalone\.test\/v1\/profiles\/[0-9a-f]{64}$/);
    expect(new Headers(options?.headers).get('authorization')).toBe('Bearer fixture-credential');
    expect(options).toHaveProperty('dispatcher', undefined);
    return Response.json({ status: 'ready' });
  });
  const voice = createDemoVoice({ TERMAG_DEMO_VOICE_LOCAL: '1', TERMAG_DEMO_VOICE_URL: 'https://standalone.test',
    TERMAG_DEMO_VOICE_TOKEN: 'fixture-credential' }, request);
  await expect(voice.status('owner')).resolves.toBe('ready');
  expect(request).toHaveBeenCalledOnce();
});

const enrollment = (wav = recording()) => ({ audioWavBase64: wav.toString('base64'), transcript: 'A fixture transcript.', consent: true });
const box = { Authorization: 'Bearer owner-box' };
const ownerContext = () => demoVoiceTurn.issue('owner', { userId: 'owner', instanceId: 'box' });
const ownerDevice = { Authorization: 'Bearer owner-device' };
const other = { Authorization: 'Bearer other-device' };

it('lets the staging caller cancel with its own claim after losing the approval response', async () => {
  const { call } = await fixture();
  const claim = 'B'.repeat(32);
  expect((await call(requests, 'POST', box, { context: ownerContext(), text: 'First scene.', stagingClaim: 'invalid' })).status).toBe(400);
  const lost = await call(requests, 'POST', box, { context: ownerContext(), text: 'First scene.', stagingClaim: claim });
  expect(lost.status).toBe(202);
  await lost.arrayBuffer(); // Model a relay that received the response and lost it before passing it to the CLI.
  expect((await call(requests, 'POST', other, { text: 'Another account.', stagingClaim: claim })).status).toBe(429);
  expect((await call(cancel, 'POST', ownerDevice, { claim })).status).toBe(204);
  expect((await call(requests, 'POST', box, { context: ownerContext(), text: 'Second scene.' })).status).toBe(429);
  expect((await call(cancel, 'POST', box, { claim })).status).toBe(204);
  expect((await call(requests, 'POST', box, { context: ownerContext(), text: 'Second scene.' })).status).toBe(202);
});

it('keeps guided samples private and separate from saved-voice preview, and requires consent to save', async () => {
  const { call, denied, runtime } = await fixture();
  const owner = signedIn('owner');
  const other = signedIn('other');
  const guided = `${voicePath}/guided/jobs`;
  const previews = `${voicePath}/preview/jobs`;
  const take = recording().toString('base64');
  await call(voicePath, 'PUT', owner, enrollment());
  await call(`${voicePath}/temperature`, 'PUT', owner, { temperature: 1.05 });
  const active = await (await call(previews, 'POST', owner)).json();
  await vi.waitFor(async () => expect((await call(`${previews}/${active.id}`, 'GET', owner)).status).toBe(200));
  const body = { takes: ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'].map(transcript => ({ audioWavBase64: take, transcript })), consent: true };
  expect((await call(guided, 'POST', { ...owner, 'Sec-Fetch-Site': 'cross-site' }, body)).status).toBe(403);
  expect((await call(guided, 'POST', owner, { ...body, consent: false })).status).toBe(400);
  const pending = await call(guided, 'POST', owner, body);
  expect(pending.status).toBe(202);
  const { id } = await pending.json();
  const guidedCall = runtime.mock.calls.find(([url, options]) => String(url).endsWith(`/guided/${id}`) && options?.method === 'PUT');
  expect(JSON.parse(String(guidedCall?.[1]?.body))).toMatchObject({ temperature: 1.05 });
  expect(await (await call(voicePath, 'GET', owner)).json()).toEqual({ status: 'ready' });
  expect(await (await call(previews, 'GET', owner)).json()).toEqual(active);
  expect((await call(`${guided}/${id}`, 'GET', other)).status).toBe(404);
  expect((await call(`${guided}/${id}`, 'PUT', other, { consent: true })).status).toBe(404);
  expect((await call(`${guided}/${id}`, 'PUT', owner, { consent: false })).status).toBe(400);
  expect((await call(`${guided}/${id}`, 'GET', owner)).headers.get('cache-control')).toBe('no-store');
  expect((await call(`${guided}/${id}`, 'DELETE', owner)).status).toBe(204);
  expect((await call(`${guided}/${id}`, 'PUT', owner, { consent: true })).status).toBe(404);
  const next = await call(guided, 'POST', owner, body);
  expect(next.status).toBe(202);
  const nextId = (await next.json()).id;
  await vi.waitFor(async () => expect((await call(`${guided}/${nextId}`, 'GET', owner)).status).toBe(200));
  denied.add('owner');
  expect((await call(`${guided}/${nextId}`, 'PUT', owner, { consent: true })).status).toBe(403);
  expect((await call(voicePath, 'DELETE', owner)).status).toBe(403);
  denied.delete('owner');
  expect((await call(`${guided}/${nextId}`, 'PUT', owner, { consent: true })).status).toBe(200);
  expect(await (await call(voicePath, 'GET', owner)).json()).toEqual({ status: 'ready' });
  expect((await call(`${guided}/${nextId}`, 'GET', owner)).status).toBe(404);
  expect((await call(`${previews}/${active.id}`, 'GET', owner)).status).toBe(404);
});

it('accepts six long recordings with one paired opening and validates their individual PCM bounds', () => {
  const opening = { audioWavBase64: recording(2.5, 24_000).toString('base64'), transcript: 'The complete opening sentence.' };
  const audioWavBase64 = recording(150, 24_000).toString('base64');
  const transcript = 'Technical passage '.repeat(40).trim();
  const take = { audioWavBase64, transcript };
  const takes = [{ ...take, opening }, take, take, take, take, take];
  expect(guidedVoiceTakes({ takes, consent: true })).toEqual(takes);
  expect(guidedVoiceTakes({ takes: [take, ...takes.slice(1)], consent: true })).toBeNull();
  expect(guidedVoiceTakes({ takes: [...takes.slice(0, 5), { ...take, opening }], consent: true })).toBeNull();
  const short = { audioWavBase64: recording(3, 24_000).toString('base64'), transcript };
  for (const [seconds, rate] of [[151, 24_000], [3, 48_000], [2.5, 24_000]]) {
    const bad = { audioWavBase64: recording(seconds, rate).toString('base64'), transcript };
    expect(guidedVoiceTakes({ takes: [{ ...short, opening }, short, short, short, short, bad], consent: true })).toBeNull();
  }
  expect(guidedVoiceTakes({ takes: [{ ...short, opening: { ...opening, audioWavBase64: recording(18, 24_000).toString('base64') } }, short, short, short, short, short], consent: true })).toBeNull();
});

it('advertises technical readings only after the runtime confirms support', async () => {
  const { call, runtime } = await fixture();
  runtime.mockResolvedValueOnce(Response.json({ status: 'not_enrolled' }, { headers: { 'X-Termag-Voice-Readings': 'technical-v1' } }));
  expect(await (await call(voicePath, 'GET', signedIn('owner'))).json()).toEqual({ status: 'not_enrolled', technicalReadings: true });
  expect(await (await call(voicePath, 'GET', signedIn('owner'))).json()).toEqual({ status: 'not_enrolled' });
});

it('holds each guided upload slot through asynchronous preparation and releases it on success or failure', async () => {
  const { origin, call, runtime } = await fixture();
  const guided = `${voicePath}/guided/jobs`;
  const audioWavBase64 = recording(3, 24_000).toString('base64');
  const opening = { audioWavBase64, transcript: 'The complete opening sentence.' };
  const takes = Array.from({ length: 6 }, (_, index) => ({
    audioWavBase64, transcript: `Technical reading ${index + 1}.`, ...(index === 0 ? { opening } : {}),
  }));
  const body = { takes, consent: true };
  const submit = (id: string, payload = body) => call(guided, 'POST', signedIn(id), payload);
  const settle: Array<(response: Response) => void> = [];
  runtime.mockImplementation(() => new Promise(resolve => { settle.push(resolve); }));
  const wav = () => new Response(new Uint8Array(recording()), { headers: { 'Content-Type': 'audio/wav' } });
  const invalid = { ...body, consent: false };

  async function start(id: string) {
    const response = await submit(id);
    expect(response.status).toBe(202);
    return (await response.json()).id as string;
  }
  async function waitForJob(user: string, id: string, status: number) {
    await vi.waitFor(async () => expect((await call(`${guided}/${id}`, 'GET', signedIn(user))).status).toBe(status));
  }

  try {
    const malformed = await fetch(origin + guided, {
      method: 'POST', headers: { ...signedIn('malformed'), 'Content-Type': 'application/json' }, body: '{',
    });
    expect(malformed.status).toBe(400);
    expect((await submit('invalid', invalid)).status).toBe(400);
    const success = await start('success');
    expect((await submit('success')).status).toBe(429); // Existing job rejects without retaining this upload.
    const failure = await start('failure');
    await start('pending-one');
    await start('pending-two');
    expect(settle).toHaveLength(4);
    // An invalid body distinguishes ingress rejection from the runtime's own capacity check.
    expect((await submit('overflow', invalid)).status).toBe(429);

    settle[0](wav());
    await waitForJob('success', success, 200);
    expect((await submit('invalid-after-success', invalid)).status).toBe(400);
    await start('after-success');
    expect((await submit('full-again', invalid)).status).toBe(429);

    settle[1](new Response(null, { status: 503 }));
    await waitForJob('failure', failure, 503);
    await start('after-failure');
    expect(settle).toHaveLength(6);
    expect((await submit('still-bounded', invalid)).status).toBe(429);
  } finally {
    for (const complete of settle) complete(wav());
  }
});

it.each(['cancel', 'abandon'])('releases a guided upload slot after %s', async action => {
  const { call, runtime } = await fixture();
  const guided = `${voicePath}/guided/jobs`;
  const audioWavBase64 = recording().toString('base64');
  const body = { consent: true, takes: ['first', 'second'].map(transcript => ({ audioWavBase64, transcript })) };
  const start = (id: string) => call(guided, 'POST', signedIn(id), body);
  runtime.mockImplementation(async (_url, options) => {
    if (options?.method === 'DELETE') return new Response(null, { status: 204 });
    const signal = options!.signal!;
    return new Response(new ReadableStream({ start(controller) {
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    } }), { headers: { 'Content-Type': 'application/x-ndjson' } });
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const first = await start('first');
  expect(first.status).toBe(202);
  const { id } = await first.json();
  const job = `${guided}/${id}`;
  await vi.advanceTimersByTimeAsync(1000);
  for (const user of ['second', 'third', 'fourth']) expect((await start(user)).status).toBe(202);
  expect((await start('replacement')).status).toBe(429);
  if (action === 'cancel') expect((await call(job, 'DELETE', signedIn('first'))).status).toBe(204);
  else await vi.advanceTimersByTimeAsync(89_001);
  expect(runtime.mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect((await call(job, 'GET', signedIn('first'))).status).toBe(404);
  expect((await start('replacement')).status).toBe(202);
  expect((await start('overflow')).status).toBe(429);
  await vi.advanceTimersByTimeAsync(90_001);
});

it('reports a transport timeout returned by a legacy guided runtime', async () => {
  const { call, runtime } = await fixture();
  const owner = signedIn('owner');
  const guided = `${voicePath}/guided/jobs`;
  const audioWavBase64 = recording().toString('base64');
  runtime.mockResolvedValueOnce(new Response('{"phase":"rendering"}\n{"status":408,"trace":null}\n', {
    headers: { 'Content-Type': 'application/x-ndjson' },
  }));
  const prepared = await call(guided, 'POST', owner, {
    takes: ['first', 'second'].map(transcript => ({ audioWavBase64, transcript })), consent: true,
  });
  expect(prepared.status).toBe(202);
  const { id } = await prepared.json();
  await vi.waitFor(async () => {
    const result = await call(`${guided}/${id}`, 'GET', owner);
    expect(result.status).toBe(504);
    expect(await result.json()).toMatchObject({ code: 'timed_out' });
  });
});

describe('demo voice Settings', () => {
  it('stores a validated temperature for the authenticated voice owner', async () => {
    const { call, denied } = await fixture();
    const path = `${voicePath}/temperature`;
    const owner = signedIn('owner');
    const other = signedIn('other');
    expect((await call(path)).status).toBe(401);
    expect((await call(path, 'PUT', { ...owner, 'Sec-Fetch-Site': 'cross-site' }, { temperature: 1 })).status).toBe(403);
    expect(await (await call(path, 'GET', owner)).json()).toEqual({ temperature: 0.75 });
    for (const temperature of [null, '0.75', true, 0.55, 0.77, 1.35]) {
      expect((await call(path, 'PUT', owner, { temperature })).status).toBe(400);
    }
    expect((await call(path, 'PUT', owner, { temperature: 1.3, userId: 'other' })).status).toBe(200);
    expect(await (await call(path, 'GET', owner)).json()).toEqual({ temperature: 1.3 });
    expect(await (await call(path, 'GET', other)).json()).toEqual({ temperature: 0.75 });
    denied.add('owner');
    expect((await call(path, 'PUT', owner, { temperature: 0.6 })).status).toBe(403);
  });

  it('expires completed saved previews and guided drafts across a temperature round trip', async () => {
    const { call, runtime } = await fixture();
    const owner = signedIn('owner');
    const other = signedIn('other');
    const path = `${voicePath}/temperature`;
    const previews = `${voicePath}/preview/jobs`;
    const guided = `${voicePath}/guided/jobs`;
    await call(voicePath, 'PUT', owner, enrollment());
    await call(voicePath, 'PUT', other, enrollment());
    const saved = await (await call(previews, 'POST', owner)).json();
    const otherSaved = await (await call(previews, 'POST', other)).json();
    const take = recording().toString('base64');
    const takes = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth']
      .map(transcript => ({ audioWavBase64: take, transcript }));
    const draft = await (await call(guided, 'POST', owner, { takes, consent: true })).json();
    const savedTicket = `${previews}/${saved.id}`;
    const draftTicket = `${guided}/${draft.id}`;
    await vi.waitFor(async () => {
      expect((await call(savedTicket, 'GET', owner)).status).toBe(200);
      expect((await call(draftTicket, 'GET', owner)).status).toBe(200);
      expect((await call(`${previews}/${otherSaved.id}`, 'GET', other)).status).toBe(200);
    });
    expect((await call(path, 'PUT', owner, { temperature: 0.75 })).status).toBe(200);
    expect(await (await call(previews, 'GET', owner)).json()).toEqual(saved);
    expect((await call(draftTicket, 'GET', owner)).status).toBe(200);
    for (const temperature of [0.6, 0.75]) {
      expect((await call(path, 'PUT', owner, { temperature })).status).toBe(200);
      expect(await (await call(previews, 'GET', owner)).json()).toEqual({ id: null });
      expect((await call(savedTicket, 'GET', owner)).status).toBe(404);
      expect((await call(draftTicket, 'GET', owner)).status).toBe(404);
      expect((await call(draftTicket, 'PUT', owner, { consent: true })).status).toBe(404);
    }
    expect(await (await call(previews, 'GET', other)).json()).toEqual(otherSaved);
    const fresh = await (await call(previews, 'POST', owner)).json();
    expect(fresh.id).not.toBe(saved.id);
    await vi.waitFor(async () => expect((await call(`${previews}/${fresh.id}`, 'GET', owner)).status).toBe(200));
    expect(JSON.parse(String(runtime.mock.calls.at(-1)?.[1]?.body))).toMatchObject({ temperature: 0.75 });
  });

  it('keeps the running preview snapshot and rejects replay after the setting changes', async () => {
    const { call, runtime } = await fixture();
    const owner = signedIn('owner');
    const path = `${voicePath}/temperature`;
    const jobs = `${voicePath}/preview/jobs`;
    const audio = () => new Response(new Uint8Array(recording()), { headers: { 'Content-Type': 'audio/wav' } });
    let finish!: (response: Response) => void;
    runtime.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = await (await call(jobs, 'POST', owner)).json();
    const [, options] = runtime.mock.calls[0];
    expect(JSON.parse(String(options?.body))).toEqual({ text: VOICE_PREVIEW_TEXT, temperature: 0.75 });
    expect((await call(path, 'PUT', owner, { temperature: 1.1 })).status).toBe(200);
    expect(options?.signal?.aborted).toBe(false);
    expect(await (await call(jobs, 'GET', owner)).json()).toEqual({ id: null });
    expect((await call(`${jobs}/${first.id}`, 'GET', owner)).status).toBe(404);
    finish(audio());
    runtime.mockResolvedValueOnce(audio());
    const next = await (await call(jobs, 'POST', owner)).json();
    expect(next.id).not.toBe(first.id);
    await vi.waitFor(async () => expect((await call(`${jobs}/${next.id}`, 'GET', owner)).status).toBe(200));
    expect(JSON.parse(String(runtime.mock.calls[1][1]?.body))).toEqual({ text: VOICE_PREVIEW_TEXT, temperature: 1.1 });
  });

  it('cancels a legacy WAV body that stalls, and reports it as timed out', async () => {
    const { runtime, voice } = await fixture();
    let cancelled = false;
    runtime.mockResolvedValueOnce(new Response(new ReadableStream({ start() {}, cancel() { cancelled = true; } }), { headers: { 'Content-Type': 'audio/wav' } }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const result = voice.speech('owner', 'Stalled narration.').then(() => 'done', (err: { code?: string }) => err.code);
    await vi.advanceTimersByTimeAsync(SYNTHESIS_QUIET_MS + 1_000);
    expect(await result).toBe('timed_out');
    expect(cancelled).toBe(true);
  });

  it('serves eligible profile status while every synthesis slot is occupied', async () => {
    const { call, denied, runtime, voice } = await fixture();
    let finish!: () => void;
    const synthesis = new Promise<void>(resolve => { finish = resolve; });
    runtime.mockImplementation(async (_url, options) => {
      if (options?.method === 'GET') return Response.json({ status: 'ready' });
      await synthesis;
      return new Response(new Uint8Array(recording()), { headers: { 'Content-Type': 'audio/wav' } });
    });
    const narrations = ['a', 'b', 'c', 'd'].map(id => voice.speech(id, 'Fixture narration.'));
    try {
      await vi.waitFor(() => expect(runtime).toHaveBeenCalledTimes(4));
      expect(await (await call(voicePath, 'GET', signedIn('a'))).json()).toEqual({ status: 'busy' });
      const result = await call(voicePath, 'GET', signedIn('other'));
      expect(await result.json()).toEqual({ status: 'ready' });
      denied.add('other');
      expect((await call(voicePath, 'GET', signedIn('other'))).status).toBe(403);
      expect(runtime).toHaveBeenCalledTimes(5);
    } finally {
      finish();
      await Promise.all(narrations);
    }
  });

  it('gates bookmarked enrollment routes for anonymous and flag-off users with saved profiles', async () => {
    const { call, profiles, styleProfiles, runtime, access, denied } = await fixture();
    const headers = signedIn('owner');
    // A runtime-only Quick profile predates the style collection.
    profiles.add(sha('owner'));
    expect(await (await call(voicePath, 'GET', headers)).json()).toEqual({ status: 'ready' });
    styleProfiles.add(sha('owner'));
    denied.add('owner');
    runtime.mockClear();
    access.mockClear();

    const routes = [
      { method: 'GET', path: `${voicePath}/styles/walkthrough` },
      { method: 'GET', path: voicePath },
      { method: 'PUT', path: voicePath, body: enrollment() },
      { method: 'PUT', path: voicePath, body: { ...enrollment(), style: 'walkthrough' } },
      { method: 'GET', path: `${voicePath}/styles` },
      { method: 'PATCH', path: `${voicePath}/styles`, body: { style: 'walkthrough' } },
      { method: 'DELETE', path: `${voicePath}/styles/walkthrough` },
      { method: 'POST', path: `${voicePath}/preview` },
      { method: 'DELETE', path: voicePath },
    ];
    for (const { method, path, body } of routes) {
      const blocked = await call(path, method, headers, body);
      expect(blocked.status, `${method} ${path} for a flag-off user`).toBe(403);
      expect(blocked.headers.get('cache-control')).toBe('no-store');
      expect(await blocked.json()).toMatchObject({ code: 'demo_voice_disabled' });
      const anonymous = await call(path, method, undefined, body);
      expect(anonymous.status, `${method} ${path} without a session`).toBe(401);
      expect(anonymous.headers.get('cache-control')).toBe('no-store');
    }
    expect(runtime).not.toHaveBeenCalled();
    expect(profiles.has(sha('owner'))).toBe(true);
    expect(styleProfiles.has(sha('owner'))).toBe(true);
    expect(access.mock.calls).toEqual(routes.map(() => ['owner']));
    expect(await (await call(voicePath, 'GET', signedIn('other'))).json()).toEqual({ status: 'not_enrolled' });
    denied.delete('owner');
    expect(await (await call(voicePath, 'GET', headers)).json()).toEqual({ status: 'ready' });
    const saved = await call(`${voicePath}/styles/walkthrough`, 'GET', headers);
    expect(saved.status).toBe(200);
    expect(Buffer.from(await saved.arrayBuffer())).toEqual(recording());
  });

  it('bounds style takes and uses the account-scoped runtime collection', async () => {
    const { call, runtime } = await fixture();
    const wav = recording(34, 48000);
    const take = { ...enrollment(wav), style: 'walkthrough', profile: 'other' };
    const headers = signedIn('style-speaker');
    expect((await call(voicePath, 'PUT', headers, enrollment(wav))).status).toBe(400);
    expect((await call(voicePath, 'PUT', headers, { ...take, style: '../story' })).status).toBe(400);
    const collection = { quick: false, active: 'walkthrough', styles: ['walkthrough'] };
    runtime.mockResolvedValueOnce(Response.json({ status: 'ready', ...collection }));
    const savedStyle = await call(voicePath, 'PUT', headers, take);
    expect(savedStyle.status).toBe(200);
    expect(await savedStyle.json()).toEqual(collection);
    const [runtimeUrl, options] = runtime.mock.calls[0];
    expect(String(runtimeUrl)).toBe(`http://runtime.test/v1/profiles/${sha('style-speaker')}/styles/walkthrough`);
    expect(JSON.parse(String(options?.body))).toEqual({ audioWavBase64: take.audioWavBase64, transcript: take.transcript });
    expect((await call(`${voicePath}/styles/walkthrough`, 'GET')).status).toBe(401);
    expect((await call(`${voicePath}/styles/walkthrough`, 'DELETE', { ...headers, 'Sec-Fetch-Site': 'same-site' })).status).toBe(403);
    runtime.mockResolvedValueOnce(new Response(new Uint8Array(wav), { headers: { 'Content-Type': 'audio/wav' } }));
    const saved = await call(`${voicePath}/styles/walkthrough`, 'GET', headers);
    expect(saved.status).toBe(200);
    expect(saved.headers.get('cache-control')).toBe('no-store');
    expect(Buffer.from(await saved.arrayBuffer()).equals(wav)).toBe(true);
    expect(runtime.mock.calls[1][0]).toBe(runtimeUrl);
  });

  it('deletes an eligible account’s own saved style', async () => {
    const { call, runtime } = await fixture();
    const collection = { status: 'ready', quick: true, active: 'quick', styles: [] };
    runtime.mockResolvedValueOnce(Response.json(collection));
    const removed = await call(`${voicePath}/styles/walkthrough`, 'DELETE', signedIn('owner'));
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ quick: true, active: 'quick', styles: [] });
    expect(runtime).toHaveBeenCalledExactlyOnceWith(
      `http://runtime.test/v1/profiles/${sha('owner')}/styles/walkthrough`,
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it.each(['PUT', 'DELETE'])('keeps preview but invalidates narration after %s of an inactive style', async method => {
    const { call, approve, profiles, runtime } = await fixture();
    profiles.add(sha('owner'));
    const owner = signedIn('owner');
    const jobs = `${voicePath}/preview/jobs`;
    const { id } = await (await call(jobs, 'POST', owner)).json();
    const { approvalUrl } = await (await call(requests, 'POST', box, { context: ownerContext(), text: 'Pending scene' })).json();
    runtime.mockResolvedValueOnce(Response.json({ quick: true, active: 'quick', styles: [], previewUnchanged: true }));
    const result = method === 'PUT'
      ? await call(voicePath, method, owner, { ...enrollment(), style: 'walkthrough' })
      : await call(`${voicePath}/styles/walkthrough`, method, owner);
    expect(result.status).toBe(200);
    expect((await result.json()).previewUnchanged).toBe(true);
    expect((await call(`${jobs}/${id}`, 'GET', owner)).status).toBe(200);
    expect((await approve(approvalUrl)).status).toBe(404);
  });

  it('withholds private style audio when access is revoked during the runtime read', async () => {
    const { call, denied, runtime } = await fixture();
    runtime.mockImplementationOnce(async () => {
      denied.add('owner');
      return new Response(new Uint8Array(recording()), { headers: { 'Content-Type': 'audio/wav' } });
    });
    const result = await call(`${voicePath}/styles/walkthrough`, 'GET', signedIn('owner'));
    expect(result.status).toBe(403);
    expect(result.headers.get('cache-control')).toBe('no-store');
    expect(await result.json()).toMatchObject({ code: 'demo_voice_disabled' });
  });

  it('uses the browser account, validates consent and WAV, and deletes idempotently', async () => {
    const { call, calls } = await fixture();
    expect((await call(voicePath, 'GET', box)).status).toBe(401);
    expect(await (await call(voicePath, 'GET', signedIn('owner'))).json()).toEqual({ status: 'not_enrolled' });
    expect((await call(voicePath, 'PUT', { ...signedIn('owner'), 'Sec-Fetch-Site': 'same-site' }, enrollment())).status).toBe(403);
    expect((await call(voicePath, 'PUT', signedIn('owner'), { ...enrollment(), consent: false })).status).toBe(400);
    expect((await call(voicePath, 'PUT', signedIn('owner'), enrollment(recording(2)))).status).toBe(400);
    expect((await call(voicePath, 'PUT', signedIn('owner'), enrollment(recording(3, 16000, 2)))).status).toBe(400);
    // A separate fixture account leaves enough rate-limit budget for a full-size valid upload and preview.
    const valid = enrollment(recording(30, 48000));
    const uploaded = await call(voicePath, 'PUT', signedIn('speaker'), { ...valid, userId: 'other', url: 'http://example.test' });
    expect(await uploaded.json()).toEqual({ status: 'ready' });
    expect(uploaded.headers.get('cache-control')).toBe('no-store');
    expect(calls.at(-1)).toEqual({ id: sha('speaker'), method: 'PUT', body: { audioWavBase64: valid.audioWavBase64, transcript: valid.transcript }, speech: false });
    expect(await (await call(voicePath, 'GET', signedIn('other'))).json()).toEqual({ status: 'not_enrolled' });
    const preview = await call(`${voicePath}/preview`, 'POST', signedIn('speaker'), { text: 'ignore me', userId: 'other' });
    expect(preview.headers.get('content-type')).toBe('audio/wav');
    expect(Buffer.from(await preview.arrayBuffer())).toEqual(recording());
    expect(calls.at(-1)).toEqual({ id: sha('speaker'), method: 'POST', body: { text: VOICE_PREVIEW_TEXT, temperature: 0.75 }, speech: true });
    expect((await call(voicePath, 'DELETE', signedIn('speaker'))).status).toBe(204);
    expect((await call(voicePath, 'DELETE', signedIn('speaker'))).status).toBe(204);
    expect(await (await call(voicePath, 'GET', signedIn('speaker'))).json()).toEqual({ status: 'not_enrolled' });
  });

  it('times out awaiting runtime headers and releases the account for another attempt', async () => {
    const { call, runtime } = await fixture();
    await call(voicePath, 'PUT', signedIn('owner'), enrollment());
    let waiting!: () => void;
    const requested = new Promise<void>(resolve => { waiting = resolve; });
    runtime.mockImplementationOnce(async (_url, options) => new Promise((_, reject) => {
      const signal = options!.signal!;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      waiting();
    }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const response = call(`${voicePath}/preview`, 'POST', signedIn('owner'));
    await requested;
    await vi.advanceTimersByTimeAsync(30_000);
    const timedOut = await response;
    expect(timedOut.status).toBe(504);
    expect(await timedOut.json()).toMatchObject({ code: 'timed_out' });
    const retry = await call(`${voicePath}/preview`, 'POST', signedIn('owner'));
    expect(retry.headers.get('content-type')).toBe('audio/wav');
  });

  it('reports observed preview phases and lets only its account resume the WAV', async () => {
    const { call, runtime, denied, profiles } = await fixture();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const emit = (event: object) => stream.enqueue(new TextEncoder().encode(JSON.stringify(event) + '\n'));
    const jobs = `${voicePath}/preview/jobs`;
    denied.add('owner');
    expect((await call(jobs, 'POST', signedIn('owner'))).status).toBe(403);
    expect(runtime).not.toHaveBeenCalled();
    denied.delete('owner');
    expect((await call(voicePath, 'PUT', signedIn('owner'), enrollment())).status).toBe(200);
    expect(profiles.size).toBe(1);
    const savedProfiles = [...profiles];
    runtime.mockClear();
    runtime.mockImplementationOnce(async (_url, options) => {
      expect(new Headers(options?.headers).get('accept')).toBe('application/x-ndjson');
      return new Response(new ReadableStream({ start(controller) { stream = controller; } }), {
        headers: { 'Content-Type': 'application/x-ndjson' },
      });
    });
    expect((await call(jobs, 'POST', { ...signedIn('owner'), 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
    const start = await call(jobs, 'POST', signedIn('owner'));
    expect(start.status).toBe(202);
    const { id } = await start.json();
    const path = `${jobs}/${id}`;
    const poll = () => call(path, 'GET', signedIn('owner'));
    expect(await (await poll()).json()).toEqual({ phase: 'waiting', elapsedSeconds: expect.any(Number) });
    expect(await (await call(jobs, 'POST', signedIn('owner'))).json()).toEqual({ id });
    expect(await (await call(jobs, 'GET', signedIn('owner'))).json()).toEqual({ id });
    expect(await (await call(jobs, 'GET', signedIn('other'))).json()).toEqual({ id: null });
    expect((await call(path, 'GET', signedIn('other'))).status).toBe(404);
    expect((await call(path)).status).toBe(401);
    for (const phase of ['preparing', 'generating', 'rendering', 'retrying', 'rendering']) {
      emit({ phase });
      expect(await (await poll()).json()).toEqual({ phase, elapsedSeconds: expect.any(Number) });
    }
    emit({ audio: recording().toString('base64') });
    stream.close();
    const result = await poll();
    expect(result.status).toBe(200);
    expect(Buffer.from(await result.arrayBuffer())).toEqual(recording());
    denied.add('owner');
    const deletion = await call(voicePath, 'DELETE', signedIn('owner'));
    expect(deletion.status).toBe(403);
    expect((await deletion.json()).code).toBe('demo_voice_disabled');
    expect([...profiles]).toEqual(savedProfiles);
    denied.delete('owner');
    denied.add('other');
    expect((await call(path, 'GET', signedIn('other'))).status).toBe(403);
    denied.delete('other');
    const resumed = await poll();
    expect(resumed.status).toBe(200);
    expect(Buffer.from(await resumed.arrayBuffer())).toEqual(recording());
    expect((await call(path, 'GET', signedIn('other'))).status).toBe(404);
    denied.add('owner');
    const blocked = await poll();
    expect(blocked.status).toBe(403);
    expect((await blocked.json()).code).toBe('demo_voice_disabled');
    expect(blocked.headers.get('content-type')).not.toBe('audio/wav');
    expect((await call(jobs, 'GET', signedIn('owner'))).status).toBe(403);
    denied.delete('owner');
    expect((await poll()).status).toBe(404);
    expect(runtime).toHaveBeenCalledTimes(1);
  });

  it.each(['preview', 'guided'])('keeps a polled %s job for 13 minutes and returns the WAV', async kind => {
    const { call, runtime } = await fixture();
    const jobs = `${voicePath}/${kind}/jobs`;
    const owner = signedIn('owner');
    const audioWavBase64 = recording().toString('base64');
    const body = kind === 'guided' ? {
      consent: true, takes: Array.from({ length: 6 }, (_, index) => ({
        audioWavBase64: recording(3, 24_000).toString('base64'), transcript: `Technical reading ${index + 1}.`,
        ...(index === 0 ? { opening: { audioWavBase64: recording(2, 24_000).toString('base64'), transcript: 'Exact opening.' } } : {}),
      })),
    } : undefined;
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const emit = (event: object) => stream.enqueue(new TextEncoder().encode(JSON.stringify(event) + '\n'));
    runtime.mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) { stream = controller; } }), {
      headers: { 'Content-Type': 'application/x-ndjson' },
    }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { id } = await (await call(jobs, 'POST', owner, body)).json();
    const options = runtime.mock.calls[0][1];
    expect(new Headers(options?.headers).has('X-Termag-Voice-Mutation-Deadline')).toBe(false);
    emit({ phase: 'generating' });
    for (let seconds = 5; seconds <= 780; seconds += 5) {
      await vi.advanceTimersByTimeAsync(5000);
      emit({ heartbeat: true });
      if (seconds % 60 === 0) expect((await call(`${jobs}/${id}`, 'GET', owner)).status).toBe(202);
    }
    expect(options?.signal?.aborted).toBe(false);
    emit({ audio: audioWavBase64 });
    const result = await call(`${jobs}/${id}`, 'GET', owner);
    expect(result.status).toBe(200);
    expect(Buffer.from(await result.arrayBuffer())).toEqual(recording());
  });

  it('cleans up a Settings job whose collector disappears', async () => {
    const { call, runtime } = await fixture();
    const jobs = `${voicePath}/preview/jobs`;
    const owner = signedIn('owner');
    runtime.mockImplementationOnce(async (_url, options) => {
      const signal = options!.signal!;
      return new Response(new ReadableStream({ start(controller) {
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      } }), { headers: { 'Content-Type': 'application/x-ndjson' } });
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { id } = await (await call(jobs, 'POST', owner)).json();
    expect((await call(`${jobs}/${id}`, 'GET', owner)).status).toBe(202);
    await vi.advanceTimersByTimeAsync(90_001);
    expect(runtime.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect((await call(`${jobs}/${id}`, 'GET', owner)).status).toBe(404);
  });

  it('discards a preview completed after access is revoked without removing the profile', async () => {
    const { call, runtime, denied, profiles } = await fixture();
    const owner = signedIn('owner');
    const jobs = `${voicePath}/preview/jobs`;
    expect((await call(voicePath, 'PUT', owner, enrollment())).status).toBe(200);
    let complete!: (response: Response) => void;
    runtime.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const start = await call(jobs, 'POST', owner);
    expect(start.status).toBe(202);
    const { id } = await start.json();
    const access = vi.spyOn(denied, 'has');
    denied.add('owner');
    complete(new Response(new Uint8Array(recording()), { headers: { 'Content-Type': 'audio/wav' } }));
    await vi.waitFor(() => expect(access).toHaveBeenCalledWith('owner'));
    expect(profiles.size).toBe(1);
    denied.delete('owner');
    expect((await call(`${jobs}/${id}`, 'GET', owner)).status).toBe(404);
    expect(await (await call(jobs, 'GET', owner)).json()).toEqual({ id: null });
  });

  it('retains a bounded preview across unavailable eligibility checks without exposing audio', async () => {
    const { call, runtime, eligibilityUnavailable, denied } = await fixture();
    const owner = signedIn('owner');
    const jobs = `${voicePath}/preview/jobs`;
    let complete!: (response: Response) => void;
    runtime.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const { id } = await (await call(jobs, 'POST', owner)).json();
    const result = `${jobs}/${id}`;
    const evaluated = vi.spyOn(eligibilityUnavailable, 'has');
    eligibilityUnavailable.add('owner');
    complete(new Response(new Uint8Array(recording()), { headers: { 'Content-Type': 'audio/wav' } }));
    await vi.waitFor(() => expect(evaluated).toHaveBeenCalledWith('owner'));
    for (const path of [jobs, result]) {
      const blocked = await call(path, 'GET', owner);
      expect(blocked.status).toBe(503);
      expect(blocked.headers.get('cache-control')).toBe('no-store');
      expect(await blocked.json()).toMatchObject({ code: 'demo_voice_access_unavailable' });
    }
    expect((await call(jobs, 'POST', owner)).status).toBe(503);
    expect((await call(result, 'GET', signedIn('other'))).status).toBe(404);
    eligibilityUnavailable.delete('owner');
    const resumed = await call(result, 'GET', owner);
    expect(resumed.status).toBe(200);
    expect(Buffer.from(await resumed.arrayBuffer())).toEqual(recording());
    expect(runtime).toHaveBeenCalledTimes(1);
    denied.add('owner');
    expect((await call(result, 'GET', owner)).status).toBe(403);
    denied.delete('owner');
    expect((await call(result, 'GET', owner)).status).toBe(404);
  });

  it('lets a backgrounded tab resume completed audio and expires it on a fixed deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { call, runtime } = await fixture();
      const jobs = `${voicePath}/preview/jobs`;
      runtime.mockResolvedValueOnce(new Response(new Uint8Array(recording()), {
        headers: { 'Content-Type': 'audio/wav' },
      }));
      const owner = signedIn('owner');
      const { id } = await (await call(jobs, 'POST', owner)).json();
      // No status requests are sent while the tab is suspended.
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(await (await call(jobs, 'GET', owner)).json()).toEqual({ id });
      expect((await call(`${jobs}/${id}`, 'GET', signedIn('other'))).status).toBe(404);
      const result = await call(`${jobs}/${id}`, 'GET', owner);
      expect(result.status).toBe(200);
      expect(Buffer.from(await result.arrayBuffer())).toEqual(recording());
      expect(runtime).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(8 * 60_000);
      expect(await (await call(jobs, 'GET', owner)).json()).toEqual({ id: null });
      expect((await call(`${jobs}/${id}`, 'GET', owner)).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });

  it('revokes retained preview audio as soon as profile deletion starts', async () => {
    const { call, runtime } = await fixture();
    const owner = signedIn('owner');
    const jobs = `${voicePath}/preview/jobs`;
    runtime.mockResolvedValueOnce(new Response(new Uint8Array(recording()), {
      headers: { 'Content-Type': 'audio/wav' },
    }));
    const { id } = await (await call(jobs, 'POST', owner)).json();
    const path = `${jobs}/${id}`;
    await expect.poll(async () => (await call(path, 'GET', owner)).status).toBe(200);
    let completeDeletion!: (response: Response) => void;
    runtime.mockImplementationOnce(() => new Promise(resolve => { completeDeletion = resolve; }));
    const removing = call(voicePath, 'DELETE', owner);
    try {
      await expect.poll(async () => (await call(path, 'GET', owner)).status).toBe(404);
      expect(await (await call(jobs, 'GET', owner)).json()).toEqual({ id: null });
    } finally {
      completeDeletion(new Response(null, { status: 500 }));
    }
    expect((await removing).status).toBe(504);
    expect((await call(path, 'GET', owner)).status).toBe(404);
  });

  it('keeps the preview job cap and makes room by dropping a completed job', async () => {
    let finish!: (audio: Buffer) => void;
    let finishRest!: (audio: Buffer) => void;
    const completed = new Promise<Buffer>(resolve => { finish = resolve; });
    const remaining = new Promise<Buffer>(resolve => { finishRest = resolve; });
    // Isolate the router's cap from the voice service's separate concurrency limit.
    const preview = vi.fn<DemoVoice['preview']>().mockReturnValueOnce(completed).mockReturnValue(remaining);
    const { call } = await fixture(true, 55_000, preview);
    const jobs = `${voicePath}/preview/jobs`;
    const start = (account: number) => call(jobs, 'POST', signedIn(`account-${account}`));
    try {
      for (let account = 0; account < 32; account++) expect((await start(account)).status).toBe(202);
      expect((await start(32)).status).toBe(429);
      finish(recording());
      const { id } = await (await call(jobs, 'GET', signedIn('account-0'))).json();
      expect((await call(`${jobs}/${id}`, 'GET', signedIn('account-0'))).status).toBe(200);
      expect((await start(32)).status).toBe(202);
      expect((await call(`${jobs}/${id}`, 'GET', signedIn('account-0'))).status).toBe(404);
      expect((await start(33)).status).toBe(429);
      expect(preview).toHaveBeenCalledTimes(33);
    } finally {
      finish(recording());
      finishRest(recording());
    }
  });

  it.each(['PUT', 'DELETE'])('expires only the account’s completed preview after %s', async method => {
    const { call, runtime } = await fixture();
    const jobs = `${voicePath}/preview/jobs`;
    async function completedPreview(headers: ReturnType<typeof signedIn>) {
      runtime.mockResolvedValueOnce(new Response(new Uint8Array(recording()), { headers: { 'Content-Type': 'audio/wav' } }));
      const { id } = await (await call(jobs, 'POST', headers)).json();
      const path = `${jobs}/${id}`;
      expect((await call(path, 'GET', headers)).status).toBe(200);
      return path;
    }
    const owner = signedIn('owner');
    const another = signedIn('another');
    const ownerPreview = await completedPreview(owner);
    const anotherPreview = await completedPreview(another);
    const mutation = await call(voicePath, method, owner, method === 'PUT' ? enrollment() : undefined);
    expect(mutation.status).toBe(method === 'PUT' ? 200 : 204);
    expect((await call(ownerPreview, 'GET', owner)).status).toBe(404);
    expect(await (await call(jobs, 'GET', owner)).json()).toEqual({ id: null });
    expect((await call(anotherPreview, 'GET', another)).status).toBe(200);
  });

  it('preserves a streamed preview failure and allows a fresh job', async () => {
    const { call, runtime } = await fixture();
    const jobs = `${voicePath}/preview/jobs`;
    runtime.mockResolvedValueOnce(new Response('{"phase":"generating"}\n{"status":422,"trace":"ab1234cd5678"}\n', {
      headers: { 'Content-Type': 'application/x-ndjson' },
    }));
    const start = () => call(jobs, 'POST', signedIn('owner')).then(response => response.json());
    const first = await start();
    const failed = await call(`${jobs}/${first.id}`, 'GET', signedIn('owner'));
    expect(failed.status).toBe(422);
    expect(await failed.json()).toMatchObject({ code: 'preview_incomplete', error: expect.stringContaining('ab1234cd5678') });
    expect((await start()).id).not.toBe(first.id);
    expect((await call(`${jobs}/${first.id}`, 'GET', signedIn('owner'))).status).toBe(404);
  });

  it('reports an incomplete fixed preview without narration scene instructions', async () => {
    const { call, runtime } = await fixture();
    runtime.mockResolvedValueOnce(new Response('private runtime detail', { status: 422, headers: { 'X-Termag-Voice-Trace': 'ab1234cd5678' } }));
    const response = await call(`${voicePath}/preview`, 'POST', signedIn('owner'));
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ code: 'preview_incomplete', error: 'The voice model could not finish this sample. Your enrollment is still saved. Contact support with reference ab1234cd5678.' });
    expect(String(runtime.mock.calls[0][0])).toMatch(/\/preview$/);
  });

  it('degrades without configuration and conceals upstream payloads', async () => {
    const disabled = await fixture(false);
    expect(await (await disabled.call(voicePath, 'GET', signedIn('owner'))).json()).toEqual({ status: 'unavailable' });
    expect((await disabled.call(requests, 'POST', box, { context: ownerContext(), text: 'Test' })).status).toBe(503);
    expect(disabled.runtime).not.toHaveBeenCalled();
    const enabled = await fixture();
    enabled.runtime.mockResolvedValueOnce(new Response('private upstream details', { status: 500 }));
    const preview = await enabled.call(`${voicePath}/preview`, 'POST', signedIn('owner'));
    expect(preview.status).toBe(503);
    expect(await preview.json()).toEqual({ error: 'Demo voice is unavailable.', code: 'unavailable' });
  });
});

describe('demo voice narration', () => {
  it('keeps an approved request collectible past the original approval deadline', async () => {
    const { call, approve, runtime } = await fixture();
    await call(voicePath, 'PUT', signedIn('owner'), enrollment());
    const schedule = globalThis.setTimeout;
    const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) =>
      schedule(callback, delay === 300_000 ? 250 : delay, ...args));
    try {
      runtime.mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 300));
        return new Response(new Uint8Array(recording()), { headers: { 'Content-Type': 'audio/wav' } });
      });
      const staged = await call(requests, 'POST', ownerDevice, { text: 'A fixed scene.' });
      const { approvalUrl, claim } = await staged.json();
      expect((await approve(approvalUrl)).status).toBe(200);
      const pending = await call(collect, 'POST', ownerDevice, { claim });
      expect(pending.status).toBe(202);
      expect(pending.headers.get('x-termag-voice-phase')).toBe('waiting');
      expect((await call(collect, 'POST', other, { claim })).headers.has('x-termag-voice-phase')).toBe(false);
      await new Promise(resolve => setTimeout(resolve, 350));
      const result = await call(collect, 'POST', ownerDevice, { claim });
      expect(result.status).toBe(200);
      expect(Buffer.from(await result.arrayBuffer())).toEqual(recording());
    } finally { timers.mockRestore(); }
  });

  it('withholds narration progress when the requesting actor loses flag access', async () => {
    const { call, approve, runtime, denied } = await fixture();
    let finish!: (response: Response) => void;
    runtime.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { approvalUrl, claim } = await (await call(requests, 'POST', ownerDevice, { text: 'A fixture scene.' })).json();
    expect((await approve(approvalUrl)).status).toBe(200);
    try {
      const pending = await call(collect, 'POST', ownerDevice, { claim });
      expect(pending.status).toBe(202);
      expect(pending.headers.get('x-termag-voice-phase')).toBe('waiting');
      denied.add('owner');
      const blocked = await call(collect, 'POST', ownerDevice, { claim });
      expect(blocked.status).toBe(403);
      expect(blocked.headers.has('x-termag-voice-phase')).toBe(false);
    } finally {
      finish(new Response(new Uint8Array(recording()), { headers: { 'Content-Type': 'audio/wav' } }));
    }
  });

  it('rejects scenes over the runtime UTF-8 byte limit before creating an approval', async () => {
    const { call, calls } = await fixture();
    expect((await call(requests, 'POST', box, { context: ownerContext(), text: 'é'.repeat(257) })).status).toBe(400);
    expect((await call(requests, 'POST', box, { context: ownerContext(), text: 'é'.repeat(256) })).status).toBe(202);
    expect(calls).toHaveLength(0);
  });

  it('never grants synthesis to a shared box or a different browser account', async () => {
    const { call, calls, approve, profiles } = await fixture();
    profiles.add(sha('owner'));
    const text = '<script>the exact script</script>';
    expect((await call(requests, 'POST', {}, { text })).status).toBe(401);
    const request = await call(requests, 'POST', box, { context: ownerContext(), text, userId: 'other', receipt: true });
    expect(request.status).toBe(202);
    const { approvalUrl, claim } = await request.json();
    expect((await fetch(approvalUrl)).status).toBe(401);
    expect((await fetch(approvalUrl, { headers: signedIn('other') })).status).toBe(404);
    expect((await fetch(approvalUrl, { headers: box })).status).toBe(401);
    expect((await approve(approvalUrl, 'other')).status).toBe(404);
    expect((await approve(approvalUrl, 'owner', 'cross-site')).status).toBe(403);
    expect((await call(collect, 'POST', box, { claim })).status).toBe(202);
    expect(calls).toEqual([]);

    const page = await fetch(approvalUrl, { headers: signedIn('owner') });
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(await page.text()).toContain('&lt;script&gt;the exact script&lt;/script&gt;');
    expect((await approve(approvalUrl)).status).toBe(200);
    expect((await approve(approvalUrl)).status).toBe(404);
    expect(calls).toEqual([{ speech: true, id: sha('owner'), method: 'POST', body: { text, temperature: 0.75 } }]);
    expect((await call(collect, 'POST', other, { claim })).status).toBe(404);
    expect((await call(collect, 'POST', ownerDevice, { claim })).status).toBe(404);
    expect((await call(collect, 'POST', box, { claim: 'wrong' })).status).toBe(404);
    const audio = await call(collect, 'POST', box, { claim });
    expect(audio.status).toBe(200);
    expect(Buffer.from(await audio.arrayBuffer())).toEqual(recording());
    // Collect again if the terminal did not receive or persist the first WAV.
    expect((await call(collect, 'POST', other, { claim, received: true })).status).toBe(404);
    const retry = await call(collect, 'POST', box, { claim });
    expect(Buffer.from(await retry.arrayBuffer())).toEqual(recording());
    expect(calls).toHaveLength(1);
    expect((await call(collect, 'POST', box, { claim, received: true })).status).toBe(204);
    expect((await call(collect, 'POST', box, { claim })).status).toBe(404);
    expect((await call(requests, 'POST', box, { context: ownerContext(), text: 'The next scene' })).status).toBe(202);
  });

  it('accepts a late approval, lets synthesis cross the approval deadline, and expires the ready audio separately', async () => {
    const { call, approve, runtime } = await fixture();
    const start = Date.now();
    vi.setSystemTime(start);
    let finish!: (response: Response) => void;
    runtime.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { approvalUrl, claim } = await (await call(requests, 'POST', box, { context: ownerContext(), text: 'Late scene', receipt: true })).json();
    vi.setSystemTime(start + 299_999);
    expect((await approve(approvalUrl)).status).toBe(200);
    vi.setSystemTime(start + 330_000);
    expect((await call(collect, 'POST', box, { claim })).status).toBe(202);
    expect((await call(collect, 'POST', box, { claim, received: true })).status).toBe(409);
    finish(new Response(new Uint8Array(recording()), { headers: { 'Content-Type': 'audio/wav' } }));
    const audio = await call(collect, 'POST', box, { claim });
    expect(audio.status).toBe(200);
    expect(Buffer.from(await audio.arrayBuffer())).toEqual(recording());
    vi.setSystemTime(start + 391_000);
    expect((await call(collect, 'POST', box, { claim })).status).toBe(404);
  });

  it('rejects an expired approval even if the cleanup timer has not run', async () => {
    const { call, approve, runtime } = await fixture();
    const start = Date.now();
    vi.setSystemTime(start);
    const { approvalUrl, claim } = await (await call(requests, 'POST', box, { context: ownerContext(), text: 'Expired scene' })).json();
    vi.setSystemTime(start + 300_000);
    expect((await approve(approvalUrl)).status).toBe(404);
    expect((await call(collect, 'POST', box, { claim })).status).toBe(404);
    expect(runtime).not.toHaveBeenCalled();
    expect((await call(requests, 'POST', box, { context: ownerContext(), text: 'New scene' })).status).toBe(202);
  });

  it('collects a valid WAV after 13 minutes of live synthesis', async () => {
    const { call, approve, runtime } = await fixture();
    const start = Date.now();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const emit = (event: object) => stream.enqueue(new TextEncoder().encode(JSON.stringify(event) + '\n'));
    runtime.mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) { stream = controller; } }), {
      headers: { 'Content-Type': 'application/x-ndjson' },
    }));
    vi.setSystemTime(start);
    const { approvalUrl, claim } = await (await call(requests, 'POST', box, {
      context: ownerContext(), text: 'Slow scene', receipt: true,
    })).json();
    expect((await approve(approvalUrl)).status).toBe(200);
    emit({ phase: 'generating' });
    for (let seconds = 5; seconds <= 780; seconds += 5) {
      vi.setSystemTime(start + seconds * 1000);
      emit({ heartbeat: true });
      if (seconds % 60 === 0) expect((await call(collect, 'POST', box, { claim })).status).toBe(202);
    }
    const options = runtime.mock.calls[0][1];
    expect(options?.signal?.aborted).toBe(false);
    emit({ audio: recording().toString('base64') });
    const result = await call(collect, 'POST', box, { claim });
    expect(result.status).toBe(200);
    expect(Buffer.from(await result.arrayBuffer())).toEqual(recording());
    expect((await call(collect, 'POST', box, { claim, received: true })).status).toBe(204);
    expect((await call(collect, 'POST', box, { claim })).status).toBe(404);
  });

  it('aborts abandoned narration and admits a replacement', async () => {
    const { call, approve, runtime } = await fixture();
    const start = Date.now();
    runtime.mockImplementationOnce(async (_url, options) => new Promise((_, reject) => {
      const signal = options!.signal!;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    vi.setSystemTime(start);
    const { approvalUrl, claim } = await (await call(requests, 'POST', box, { context: ownerContext(), text: 'Abandoned scene' })).json();
    expect((await approve(approvalUrl)).status).toBe(200);
    vi.setSystemTime(start + 90_001);
    expect((await call(collect, 'POST', box, { claim })).status).toBe(404);
    expect(runtime.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect((await call(requests, 'POST', box, { context: ownerContext(), text: 'Replacement scene' })).status).toBe(202);
  });

  it('uses the authenticated sharee from turn context and still requires that sharee to approve', async () => {
    const { call, calls, approve, profiles } = await fixture();
    const context = demoVoiceTurn.issue('other', { userId: 'owner', instanceId: 'box' });
    profiles.add(sha('other'));
    await call(`${voicePath}/temperature`, 'PUT', signedIn('other'), { temperature: 1.15 });
    expect((await call(requests, 'POST', box, { text: 'Test', context: 'forged' })).status).toBe(403);
    const wrongHost = demoVoiceTurn.issue('owner', { userId: 'owner', instanceId: 'different-box' });
    expect((await call(requests, 'POST', box, { text: 'Test', context: wrongHost })).status).toBe(403);
    const request = await call(requests, 'POST', box, { text: 'Shared scene', context, userId: 'owner' });
    expect(request.status).toBe(202);
    const { approvalUrl, claim } = await request.json();
    expect((await approve(approvalUrl, 'owner')).status).toBe(404);
    expect((await call(collect, 'POST', box, { claim })).status).toBe(202);
    expect(calls).toEqual([]);
    expect((await approve(approvalUrl, 'other')).status).toBe(200);
    expect((await call(collect, 'POST', other, { claim })).status).toBe(404);
    expect((await call(collect, 'POST', box, { claim })).status).toBe(200);
    expect(calls).toEqual([{ method: 'POST', id: sha('other'), body: { text: 'Shared scene', temperature: 1.15 }, speech: true }]);
  });

  it('returns an explainable unenrolled error and invalidates approved audio on deletion', async () => {
    const { call, approve, profiles } = await fixture();
    const start = async () => (await call(requests, 'POST', box, { context: ownerContext(), text: 'Test script' })).json();
    const unenrolled = await start();
    await approve(unenrolled.approvalUrl);
    const failed = await call(collect, 'POST', box, { claim: unenrolled.claim });
    expect(failed.status).toBe(404);
    expect((await failed.json()).code).toBe('not_enrolled');
    profiles.add(sha('owner'));
    const approved = await start();
    await approve(approved.approvalUrl);
    expect((await call(voicePath, 'DELETE', signedIn('owner'))).status).toBe(204);
    expect((await call(collect, 'POST', box, { claim: approved.claim })).status).toBe(404);
  });

  it('revokes an in-flight narration immediately and deletes the profile after synthesis releases its slot', async () => {
    const { call, approve, profiles, runtime } = await fixture();
    profiles.add(sha('owner'));
    let finish!: (response: Response) => void;
    runtime.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { approvalUrl, claim } = await (await call(requests, 'POST', box, { context: ownerContext(), text: 'In-flight scene' })).json();
    expect((await approve(approvalUrl)).status).toBe(200);
    const removing = call(voicePath, 'DELETE', signedIn('owner'));
    try {
      await expect.poll(async () => (await call(collect, 'POST', box, { claim })).status).toBe(404);
      expect((await call(requests, 'POST', box, { context: ownerContext(), text: 'While deleting' })).status).toBe(429);
      expect((await call(`${voicePath}/preview`, 'POST', signedIn('owner'))).status).toBe(429);
      expect(profiles.has(sha('owner'))).toBe(true);
      expect(runtime).toHaveBeenCalledTimes(1);
    } finally {
      finish(new Response(new Uint8Array(recording()), { headers: { 'Content-Type': 'audio/wav' } }));
    }
    expect((await removing).status).toBe(204);
    expect(profiles.has(sha('owner'))).toBe(false);
    expect((await call(collect, 'POST', box, { claim })).status).toBe(404);
  });

  it('keeps a claim revoked when the runtime cannot confirm deletion', async () => {
    const { call, approve, profiles, runtime } = await fixture();
    profiles.add(sha('owner'));
    const { approvalUrl, claim } = await (await call(requests, 'POST', box, { context: ownerContext(), text: 'Ready scene', receipt: true })).json();
    expect((await approve(approvalUrl)).status).toBe(200);
    expect((await call(collect, 'POST', box, { claim })).status).toBe(200);
    runtime.mockResolvedValueOnce(new Response(null, { status: 500 }));
    const unconfirmed = await call(voicePath, 'DELETE', signedIn('owner'));
    expect(unconfirmed.status).toBe(504);
    expect((await unconfirmed.json()).code).toBe('profile_change_unconfirmed');
    expect(profiles.has(sha('owner'))).toBe(true);
    expect((await call(collect, 'POST', box, { claim })).status).toBe(404);
    expect((await call(voicePath, 'DELETE', signedIn('owner'))).status).toBe(204);
  });

  it('reports an overlapping enrollment as superseded by deletion', async () => {
    const { call, profiles, runtime } = await fixture();
    const { claim } = await (await call(requests, 'POST', box, { context: ownerContext(), text: 'Pending scene' })).json();
    let finish!: (response: Response) => void;
    runtime.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const enrolling = call(voicePath, 'PUT', signedIn('owner'), enrollment());
    await expect.poll(() => Boolean(finish)).toBe(true);
    const removing = call(voicePath, 'DELETE', signedIn('owner'));
    try {
      await expect.poll(async () => (await call(collect, 'POST', box, { claim })).status).toBe(404);
      profiles.add(sha('owner'));
    } finally {
      finish(Response.json({ status: 'ready' }));
    }
    expect((await enrolling).status).toBe(429);
    expect((await removing).status).toBe(204);
    expect(profiles.has(sha('owner'))).toBe(false);
  });

  it('cancels synthesis before sending deletion to the writer', async () => {
    const { call, approve, profiles, runtime } = await fixture(true, 1000);
    const owner = signedIn('owner');
    profiles.add(sha('owner'));
    runtime.mockImplementationOnce(async (_url, options) => new Promise((_, reject) => {
      const signal = options!.signal!;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    })).mockImplementationOnce(async (_url, options) => {
      // The writer may still be unwinding the cancelled request.
      const deadline = Number(new Headers(options?.headers).get('x-termag-voice-mutation-deadline'));
      if (deadline <= Date.now() + 9000) {
        return new Response(null, { status: 408, headers: { 'X-Termag-Voice-Mutation-Expired': '1' } });
      }
      profiles.delete(sha('owner'));
      return new Response(null, { status: 204 });
    });
    const { approvalUrl, claim } = await (await call(requests, 'POST', box, { context: ownerContext(), text: 'Slow scene' })).json();
    expect((await approve(approvalUrl)).status).toBe(200);
    expect((await call(voicePath, 'DELETE', owner)).status).toBe(204);
    expect(profiles.has(sha('owner'))).toBe(false);
    expect((await call(collect, 'POST', box, { claim })).status).toBe(404);
  });
});


it('cancels only a matching CLI claim and releases the actor for a fresh request', async () => {
  const { call, approve } = await fixture();
  const stage = await call(requests, 'POST', box, { context: ownerContext(), text: 'Fixture scene' });
  const { claim, approvalUrl } = await stage.json();
  expect((await call(cancel, 'POST', ownerDevice, { claim })).status).toBe(204);
  expect((await call(requests, 'POST', box, { context: ownerContext(), text: 'Another scene' })).status).toBe(429);
  expect((await call(cancel, 'POST', box, { claim })).status).toBe(204);
  expect((await call(cancel, 'POST', box, { claim })).status).toBe(204);
  expect((await approve(approvalUrl)).status).toBe(404);
  expect((await call(collect, 'POST', box, { claim })).status).toBe(404);
  expect((await call(requests, 'POST', box, { context: ownerContext(), text: 'Another scene' })).status).toBe(202);
});

it('sends mutation deadlines and distinguishes a rejected mutation from a lost response', async () => {
  const { runtime, call } = await fixture();
  const owner = signedIn('owner');
  const jobs = `${voicePath}/preview/jobs`;
  runtime.mockResolvedValueOnce(new Response(new Uint8Array(recording()), { headers: { 'Content-Type': 'audio/wav' } }));
  const { id } = await (await call(jobs, 'POST', owner)).json();
  expect((await call(`${jobs}/${id}`, 'GET', owner)).status).toBe(200);
  runtime.mockImplementationOnce(async (_url, options) => {
    const deadline = Number(new Headers(options?.headers).get('x-termag-voice-mutation-deadline'));
    expect(deadline).toBeGreaterThan(Date.now());
    expect(deadline).toBeLessThanOrEqual(Date.now() + 280_000);
    return new Response(null, { status: 408, headers: { 'X-Termag-Voice-Mutation-Expired': '1' } });
  });
  const rejected = await call(voicePath, 'DELETE', signedIn('owner'));
  expect(rejected.status).toBe(504);
  expect((await rejected.json()).error).toContain('was not saved');
  expect((await call(`${jobs}/${id}`, 'GET', owner)).status).toBe(404);
  runtime.mockResolvedValueOnce(new Response(new Uint8Array(recording()), { headers: { 'Content-Type': 'audio/wav' } }));
  const { id: freshId } = await (await call(jobs, 'POST', owner)).json();
  expect((await call(`${jobs}/${freshId}`, 'GET', owner)).status).toBe(200);
  runtime.mockRejectedValueOnce(new Error('connection lost'));
  const unknown = await call(voicePath, 'DELETE', owner);
  expect(unknown.status).toBe(504);
  expect((await unknown.json()).code).toBe('profile_change_unconfirmed');
  expect((await call(`${jobs}/${freshId}`, 'GET', owner)).status).toBe(404);
});

it.each([
  ['PATCH', '/styles', { style: 'story' }, 'expired', 'timed_out', 200],
  ['PATCH', '/styles', { style: 'story' }, 'lost', 'profile_change_unconfirmed', 404],
  ['PATCH', '/styles', { style: 'story' }, 'upstream', 'profile_change_unconfirmed', 404],
  ['PATCH', '/styles', { style: 'story' }, 'malformed', 'profile_change_unconfirmed', 404],
  ['PATCH', '/styles', { style: 'story' }, 'saved', undefined, 404],
  ['DELETE', '/styles/walkthrough', undefined, 'lost', 'profile_change_unconfirmed', 404],
] as const)('fences %s %s and preserves approval only on confirmed expiry (%j %s)', async (
  method, suffix, body, outcome, code, approvalStatus,
) => {
  const { runtime, call, approve, profiles } = await fixture();
  profiles.add(sha('owner'));
  const { approvalUrl } = await (await call(requests, 'POST', box, { context: ownerContext(), text: 'Pending scene' })).json();
  const jobs = `${voicePath}/preview/jobs`;
  const owner = signedIn('owner');
  const other = signedIn('other');
  profiles.add(sha('other'));
  const { id } = await (await call(jobs, 'POST', owner)).json();
  const { id: otherId } = await (await call(jobs, 'POST', other)).json();
  expect((await call(`${jobs}/${id}`, 'GET', owner)).status).toBe(200);
  runtime.mockImplementationOnce(async (url, options) => {
    expect(String(url)).toBe(`http://runtime.test/v1/profiles/${sha('owner')}${suffix}`);
    const deadline = Number(new Headers(options?.headers).get('x-termag-voice-mutation-deadline'));
    expect(deadline).toBeGreaterThan(Date.now());
    expect(deadline).toBeLessThan(Date.now() + 8000);
    if (outcome === 'lost') throw new Error('connection lost');
    if (outcome === 'upstream') return new Response(null, { status: 502 });
    if (outcome === 'malformed') return Response.json({ active: 'story' });
    if (outcome === 'expired') return new Response(null, { status: 408, headers: { 'X-Termag-Voice-Mutation-Expired': '1' } });
    return Response.json({ quick: true, styles: ['story'], active: 'story' });
  });
  const result = await call(voicePath + suffix, method, signedIn('owner'), body);
  expect(result.status).toBe(code ? 504 : 200);
  expect((await result.json()).code).toBe(code);
  expect((await approve(approvalUrl)).status).toBe(approvalStatus);
  expect((await call(`${jobs}/${id}`, 'GET', owner)).status).toBe(approvalStatus);
  expect((await call(`${jobs}/${otherId}`, 'GET', other)).status).toBe(200);
});


it('keeps old CLI collection single-use so its next scene can start immediately', async () => {
  const { call, approve, profiles } = await fixture();
  profiles.add(sha('owner'));
  const { claim, approvalUrl } = await (await call(requests, 'POST', box, { context: ownerContext(), text: 'Legacy collector' })).json();
  expect((await approve(approvalUrl)).status).toBe(200);
  expect((await call(collect, 'POST', box, { claim })).status).toBe(200);
  expect((await call(collect, 'POST', box, { claim })).status).toBe(404);
  expect((await call(requests, 'POST', box, { context: ownerContext(), text: 'Next legacy scene' })).status).toBe(202);
});


it('blocks replacement approval while cancelled synthesis is still running, then discards its WAV', async () => {
  const { call, approve, runtime } = await fixture();
  const { claim, approvalUrl } = await (await call(requests, 'POST', box, { context: ownerContext(), text: 'Cancelled after approval', receipt: true })).json();
  let finish!: (response: Response) => void;
  runtime.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  expect((await approve(approvalUrl)).status).toBe(200);
  expect((await call(cancel, 'POST', box, { claim })).status).toBe(204);
  expect(runtime.mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect((await call(collect, 'POST', box, { claim })).status).toBe(404);
  expect((await call(requests, 'POST', box, { context: ownerContext(), text: 'Replacement scene' })).status).toBe(429);
  finish(new Response(new Uint8Array(recording()), { headers: { 'Content-Type': 'audio/wav' } }));
  await vi.waitFor(async () => {
    expect((await call(requests, 'POST', box, { context: ownerContext(), text: 'Replacement scene' })).status).toBe(202);
  });
  expect((await call(collect, 'POST', box, { claim })).status).toBe(404);
});

it('requires the bound actor for box preflight and denies access to already-enrolled profiles after revocation', async () => {
  const { call, approve, denied, calls, profiles } = await fixture();
  const path = '/termag/api/cli/v1/demo-voice/eligibility';
  expect(await (await call(path, 'POST', box, { userId: 'owner' })).json()).toEqual({ eligible: false });
  expect((await call(requests, 'POST', box, { text: 'A scene.' })).status).toBe(403);
  const context = demoVoiceTurn.issue('other', { userId: 'owner', instanceId: 'box' });
  denied.add('owner');
  expect(await (await call(path, 'POST', box, { context })).json()).toEqual({ eligible: true });
  expect((await call(voicePath, 'PUT', signedIn('other'), enrollment())).status).toBe(200);
  const { approvalUrl, claim } = await (await call(requests, 'POST', box, { context, text: 'A scene.', receipt: true })).json();
  expect((await approve(approvalUrl, 'other')).status).toBe(200);
  await vi.waitFor(async () => expect((await call(collect, 'POST', box, { claim })).status).toBe(200));
  denied.add('other');
  expect((await call(collect, 'POST', box, { claim })).status).toBe(403);
  const before = calls.length;
  expect((await call(voicePath, 'GET', signedIn('other'))).status).toBe(403);
  expect((await call(`${voicePath}/preview`, 'POST', signedIn('other'))).status).toBe(403);
  expect((await call(voicePath, 'PUT', signedIn('other'), enrollment())).status).toBe(403);
  const blockedDelete = await call(voicePath, 'DELETE', signedIn('other'));
  expect(blockedDelete.status).toBe(403);
  expect(await blockedDelete.json()).toMatchObject({ code: 'demo_voice_disabled' });
  expect(calls).toHaveLength(before);
  expect(profiles.has(sha('other'))).toBe(true);
  denied.delete('other');
  expect(await (await call(voicePath, 'GET', signedIn('other'))).json()).toEqual({ status: 'ready' });
  expect((await call(voicePath, 'DELETE', signedIn('other'))).status).toBe(204);
  expect(profiles.has(sha('other'))).toBe(false);
});

it('withholds an in-flight Settings WAV and refuses an unapproved script after revocation', async () => {
  const { call, approve, denied, runtime } = await fixture();
  let finish!: (response: Response) => void;
  let started!: () => void;
  const requested = new Promise<void>(resolve => { started = resolve; });
  runtime.mockImplementationOnce(() => {
    started();
    return new Promise<Response>(resolve => { finish = resolve; });
  });
  const { approvalUrl, claim } = await (await call(requests, 'POST', ownerDevice, { text: 'A fixed scene.' })).json();
  const preview = call(`${voicePath}/preview`, 'POST', signedIn('owner'));
  await requested;
  denied.add('owner');
  expect((await fetch(approvalUrl, { headers: signedIn('owner') })).status).toBe(403);
  expect((await approve(approvalUrl)).status).toBe(403);
  finish(new Response(new Uint8Array(recording()), { headers: { 'Content-Type': 'audio/wav' } }));
  expect((await preview).status).toBe(403);
  expect((await call(cancel, 'POST', ownerDevice, { claim })).status).toBe(204);
  expect((await call(collect, 'POST', ownerDevice, { claim })).status).toBe(404);
});

describe('direct device narration', () => {
  const owner = { Authorization: 'Bearer owner-device' };
  const other = { Authorization: 'Bearer other-device' };
  const payload = { direct: true, receipt: true, stagingClaim: 'S'.repeat(32), text: 'A disposable scene.' };

  it('advertises direct eligibility only for a negotiated, enrolled device actor', async () => {
    const f = await fixture();
    const path = '/termag/api/cli/v1/demo-voice/eligibility';
    f.profiles.add(sha('owner'));
    expect(await (await f.call(path, 'POST', owner, {})).json()).toEqual({ eligible: true });
    expect(await (await f.call(path, 'POST', owner, { direct: true })).json()).toEqual({ eligible: true, direct: true });
    expect(await (await f.call(path, 'POST', other, { direct: true, userId: 'owner' })).json()).toEqual({ eligible: true });
    expect(await (await f.call(path, 'POST', box, { direct: true, context: ownerContext() })).json()).toEqual({ eligible: true });
    expect((await f.call(path, 'POST', {}, { direct: true })).status).toBe(401);
    f.denied.add('owner');
    expect(await (await f.call(path, 'POST', owner, { direct: true })).json()).toEqual({ eligible: false });
  });

  it('reads the existing account enrollment, deduplicates starts, and protects the WAV', async () => {
    const f = await fixture();
    f.profiles.add(sha('owner'));
    await f.call(`${voicePath}/temperature`, 'PUT', signedIn('owner'), { temperature: 1.25 });
    const start = () => f.call(requests, 'POST', owner, { ...payload, userId: 'other', temperature: 0.6 });
    for (const response of await Promise.all([start(), start()])) {
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ claim: payload.stagingClaim, direct: true });
    }
    const claim = { claim: payload.stagingClaim };
    expect((await f.call(collect, 'POST', other, claim)).status).toBe(404);
    await f.call(cancel, 'POST', other, claim);
    const response = await f.call(collect, 'POST', owner, claim);
    expect(response.headers.get('Content-Type')).toBe('audio/wav');
    expect(Buffer.from(await response.arrayBuffer()).subarray(0, 4).toString()).toBe('RIFF');
    expect((await f.call(collect, 'POST', owner, { ...claim, received: true })).status).toBe(204);
    expect((await start()).status).toBe(404);
    expect(f.calls.filter(call => call.speech)).toMatchObject([{ id: sha('owner'), body: { temperature: 1.25 } }]);
  });

  it('denies unauthenticated, disabled, and box callers before synthesis', async () => {
    const f = await fixture();
    f.profiles.add(sha('owner'));
    f.denied.add('other');
    const context = demoVoiceTurn.issue('owner', { userId: 'owner', instanceId: 'box' });
    expect((await f.call(requests, 'POST', undefined, payload)).status).toBe(401);
    expect((await f.call(requests, 'POST', other, { ...payload, userId: 'owner' })).status).toBe(403);
    for (const selector of [undefined, context]) {
      expect((await f.call(requests, 'POST', { Authorization: 'Bearer owner-box' }, { ...payload, context: selector })).status).toBe(403);
    }
    expect(f.calls).toEqual([]);
  });

  it('makes cancellation final for the staging claim', async () => {
    const f = await fixture();
    f.profiles.add(sha('owner'));
    expect((await f.call(requests, 'POST', owner, payload)).status).toBe(202);
    const claim = { claim: payload.stagingClaim };
    expect((await f.call(cancel, 'POST', owner, claim)).status).toBe(204);
    expect((await f.call(collect, 'POST', owner, claim)).status).toBe(404);
    expect((await f.call(requests, 'POST', owner, payload)).status).toBe(404);
    expect(f.calls.filter(call => call.speech)).toHaveLength(1);
  });
});


describe('private managed box narration', () => {
  const box = { Authorization: 'Bearer owner-box' };
  const requests = '/termag/api/cli/v1/demo-voice/requests';
  const eligibility = '/termag/api/cli/v1/demo-voice/eligibility';
  const collect = '/termag/api/cli/v1/demo-voice/collect';
  const cancel = '/termag/api/cli/v1/demo-voice/cancel';
  const claim = 'p'.repeat(32);
  const host = { userId: 'owner', instanceId: 'box' };
  const input = { direct: true, text: 'Private managed box demo.', stagingClaim: claim, receipt: true };

  it('uses only the box owner, including an owner chat context, and denies stale or foreign context', async () => {
    const f = await fixture(true, undefined, undefined, async (user, id) => user === 'owner' && id === 'box');
    const ownerContext = demoVoiceTurn.issue('owner', host);
    const guestContext = demoVoiceTurn.issue('other', host);
    const eligible = (context?: string) => f.call(eligibility, 'POST', box, { direct: true, context }).then(res => res.json());
    expect(await eligible()).toEqual({ eligible: false });
    f.profiles.add(sha('owner'));
    expect(await eligible()).toEqual({ eligible: true, direct: true });
    expect(await eligible(ownerContext)).toEqual({ eligible: true, direct: true });
    expect(await eligible(guestContext)).toEqual({ eligible: true });
    for (const context of [guestContext, 'invalid', 'demo_voice_disabled_for_this_job']) {
      expect((await f.call(requests, 'POST', box, { ...input, context })).status).toBe(403);
    }
    await f.call(`${voicePath}/temperature`, 'PUT', signedIn('owner'), { temperature: 1.25 });
    const start = () => f.call(requests, 'POST', box, { ...input, userId: 'other', temperature: 0.6 });
    expect(await (await start()).json()).toEqual({ claim, direct: true });
    expect((await start()).status).toBe(202);
    const wav = await f.call(collect, 'POST', box, { claim });
    expect(wav.status).toBe(200);
    expect(Buffer.from(await wav.arrayBuffer()).subarray(0, 4).toString()).toBe('RIFF');
    expect((await f.call(collect, 'POST', box, { claim, received: true })).status).toBe(204);
    expect(f.calls.filter(call => call.speech)).toMatchObject([{ id: sha('owner'), body: { temperature: 1.25 } }]);
  });

  it('does not let a device sign-in made on a box skip the browser approval', async () => {
    const f = await fixture(true, undefined, undefined, async () => true);
    f.profiles.add(sha('owner'));
    const onBox = { Authorization: 'Bearer owner-box-device' };
    expect(await f.call(eligibility, 'POST', onBox, { direct: true }).then(res => res.json())).toEqual({ eligible: true });
    const res = await f.call(requests, 'POST', onBox, input);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('device_required');
    expect(f.calls.filter(call => call.speech)).toEqual([]);
    // A sign-in made on the person's own device still can.
    const own = { Authorization: 'Bearer owner-device' };
    expect(await f.call(eligibility, 'POST', own, { direct: true }).then(res => res.json())).toEqual({ eligible: true, direct: true });
  });

  it('does not start if the box becomes shared during the enrollment lookup', async () => {
    const privateBox = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockResolvedValue(false);
    const f = await fixture(true, undefined, undefined, privateBox);
    f.profiles.add(sha('owner'));
    expect((await f.call(requests, 'POST', box, input)).status).toBe(403);
    expect(privateBox).toHaveBeenCalledTimes(2);
    expect(f.calls.filter(call => call.speech)).toEqual([]);
  });

  it.each(['privacy', 'flag', 'enrollment'] as const)('rechecks %s before exposing a ready WAV', async change => {
    let privateHost = true;
    const f = await fixture(true, undefined, undefined, async () => privateHost);
    f.profiles.add(sha('owner'));
    expect((await f.call(requests, 'POST', box, input)).status).toBe(202);
    expect((await f.call(collect, 'POST', box, { claim })).status).toBe(200);
    if (change === 'privacy') privateHost = false;
    if (change === 'flag') f.denied.add('owner');
    if (change === 'enrollment') f.profiles.clear();
    expect((await f.call(collect, 'POST', box, { claim })).status).toBe(403);
    expect((await f.call(cancel, 'POST', box, { claim })).status).toBe(204);
    expect((await f.call(collect, 'POST', box, { claim })).status).toBe(404);
    expect(f.calls.filter(call => call.speech)).toHaveLength(1);
  });

  it('drops a ready WAV when its claim is revoked during the final flag check', async () => {
    const f = await fixture(true, undefined, undefined, async () => true);
    f.profiles.add(sha('owner'));
    expect((await f.call(requests, 'POST', box, input)).status).toBe(202);
    await new Promise(resolve => setTimeout(resolve, 20));
    // The first flag check passes; the final one is where a profile deletion revokes the claim.
    f.access.mockImplementationOnce(async () => true).mockImplementationOnce(async id => { f.narration.invalidate(id); return true; });
    const res = await f.call(collect, 'POST', box, { claim });
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).not.toContain('audio');
    expect((await f.call(collect, 'POST', box, { claim })).status).toBe(404);
  });

  it('rechecks the flag after its privacy lookup before delivering a ready WAV', async () => {
    let onBox = () => {};
    const f = await fixture(true, undefined, undefined, async () => { onBox(); return true; });
    f.profiles.add(sha('owner'));
    expect((await f.call(requests, 'POST', box, input)).status).toBe(202);
    // Let the fire-and-forget synthesis and its post-synthesis recheck settle first.
    await new Promise(resolve => setTimeout(resolve, 20));
    // Revoke the flag from inside a /collect privacy lookup; a flag checked before
    // that await would otherwise let the already-synthesized WAV through.
    onBox = () => f.denied.add('owner');
    expect((await f.call(collect, 'POST', box, { claim })).status).toBe(403);
    expect(f.calls.filter(call => call.speech)).toHaveLength(1);
  });
});


it('keeps language slots, preview jobs and direct claims separate from legacy deletion', async () => {
  const { call, profiles, calls } = await fixture();
  const session = signedIn('owner');
  const device = { Authorization: 'Bearer owner-device' };
  const spanish = `es-${sha('owner')}`;
  const french = `fr-${sha('owner')}`;
  const legacy = sha('owner');
  for (const id of [legacy, spanish, french]) profiles.add(id);
  expect((await call(`${voicePath}/profiles/es`, 'GET', session)).status).toBe(200);
  expect((await call(`${voicePath}/profiles/xyz`, 'DELETE', session)).status).toBe(400);
  const preview = await call(`${voicePath}/profiles/es/preview/jobs`, 'POST', session);
  const { id } = await preview.json();
  expect(id).toBeTruthy();
  expect((await call(`${voicePath}/profiles/fr/preview/jobs/${id}`, 'GET', session)).status).toBe(404);
  expect((await call(voicePath, 'DELETE', session)).status).toBe(204);
  expect(profiles).toEqual(new Set([spanish, french]));
  await expect((await call(`${voicePath}/profiles/es/preview/jobs`, 'GET', session)).json()).resolves.toEqual({ id: null });
  const eligibility = requests.replace('/requests', '/eligibility');
  await expect((await call(eligibility, 'POST', device, { language: 'ja', direct: true })).json())
    .resolves.toEqual({ eligible: true, direct: true, language: 'ja', source: 'es' });
  expect((await call(eligibility, 'POST', device, { language: 'xyz', direct: true })).status).toBe(400);
  const payload = { language: 'fr', direct: true, stagingClaim: 'A'.repeat(32), text: 'Bonjour' };
  expect((await call(requests, 'POST', device, payload)).status).toBe(202);
  expect((await call(requests, 'POST', device, payload)).status).toBe(202);
  expect((await call(requests, 'POST', device, { ...payload, language: 'es' })).status).toBe(409);
  expect((await call(requests, 'POST', device, { ...payload, stagingClaim: 'B'.repeat(32), language: 'ru' })).status).toBe(202);
  expect((await call(`${voicePath}/profiles/es`, 'DELETE', session)).status).toBe(204);
  expect(profiles).toEqual(new Set([french]));
  expect(calls.some(call => call.id === french && call.speech)).toBe(true);
});


it('binds a guided save ticket and an approval to the selected language', async () => {
  const { call, approve, calls } = await fixture();
  const session = signedIn('owner');
  const french = `${voicePath}/profiles/fr`;
  const spanish = `${voicePath}/profiles/es`;
  const audioWavBase64 = recording(3, 24_000).toString('base64');
  const takes = Array.from({ length: 6 }, (_, index) => ({ transcript: 'Fixture reading', audioWavBase64,
    ...(index === 0 ? { opening: { transcript: 'Opening.', audioWavBase64 } } : {}),
  }));
  const draft = await call(`${french}/guided/jobs`, 'POST', session, { consent: true, takes });
  expect(draft.status).toBe(202);
  const { id } = await draft.json();
  const frenchTicket = `${french}/guided/jobs/${id}`;
  await vi.waitFor(async () => expect((await call(frenchTicket, 'GET', session)).status).toBe(200));
  expect((await call(`${spanish}/guided/jobs/${id}`, 'PUT', session, { consent: true })).status).toBe(404);
  expect((await call(frenchTicket, 'PUT', session, { consent: true })).status).toBe(200);
  const staged = await call(requests, 'POST', { Authorization: 'Bearer owner-device' }, { language: 'fr', text: 'Bonjour.' });
  expect(staged.status).toBe(202);
  const { approvalUrl } = await staged.json();
  const review = await fetch(approvalUrl, { headers: session });
  expect(await review.text()).toContain('Output language: French. Saved voice: French.');
  expect((await approve(approvalUrl)).status).toBe(200);
  await vi.waitFor(() => expect(calls).toContainEqual(expect.objectContaining({ id: `fr-${sha('owner')}`, speech: true })));
});

it('renders approval pages for checkpoint-assigned qwen languages', async () => {
  const { call, profiles } = await fixture();
  const session = signedIn('owner');
  const device = { Authorization: 'Bearer owner-device' };
  profiles.add(`qwen-dutch-${sha('owner')}`);
  // A qwen code as the output language and saved source must not crash the formatter.
  const output = await call(requests, 'POST', device, { language: 'qwen-dutch', text: 'Goedemiddag.' });
  expect(output.status).toBe(202);
  const { approvalUrl } = await output.json();
  const page = await fetch(approvalUrl, { headers: session });
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('Output language: qwen-dutch. Saved voice: qwen-dutch.');
  // A qwen voice reused as the saved source for a language without its own enrollment.
  const fallback = await call(requests, 'POST', device, { language: 'es', text: 'Buenas tardes.' });
  expect(fallback.status).toBe(202);
  const { approvalUrl: fallbackUrl } = await fallback.json();
  const fallbackPage = await fetch(fallbackUrl, { headers: session });
  expect(fallbackPage.status).toBe(200);
  expect(await fallbackPage.text()).toContain('Output language: Spanish. Saved voice: qwen-dutch.');
});
