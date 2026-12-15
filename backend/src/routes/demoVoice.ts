import { createHash, randomBytes } from 'node:crypto';
import express, { Router, type RequestHandler, type Response } from 'express';
import { DEMO_VOICE_APPROVAL_PATH } from '../auth/postLoginReturn';
import { asyncHandler, statusForError } from '../middleware/errors';
import { rateLimit } from '../middleware/rateLimit';
import { escapeHtml, isSameOriginPost, messagePageHeaders, renderMessagePage } from '../services/cliAuth';
import { type DemoVoice, type VoiceLanguage, type VoiceSource, isVoiceLanguage, voiceProfileKey, guidedVoiceTakes, GUIDED_VOICE_BODY_LIMIT, isVoiceStyle, isVoiceTemperature, VOICE_ENROLLMENT_BODY_LIMIT, voiceEnrollment, VoiceError, voiceText } from '../services/demoVoice';
import type { DemoVoiceAccess, DemoVoiceEligibility } from '../services/demoVoiceAccess';
import { VOICE_PROGRESS_HEADER, type VoiceProgress } from '../services/demoVoiceProgress';
import { demoVoiceTurn } from '../services/demoVoiceTurn';
import type { CliAuth } from './cliApi';

export const SETTINGS_VOICE_PATH = '/api/me/demo-voice';
const APPROVAL_TTL_MS = 5 * 60_000;
const COLLECTION_GRACE_MS = 30_000;
const PREVIEW_AUDIO_TTL_MS = 10 * 60_000;
const MAX_PREVIEW_JOBS = 32;
const COLLECTOR_IDLE_MS = 90_000;
const COLLECTION_TTL_MS = 60_000;
const MAX_PENDING = 16;
const MAX_DIRECT_RECEIPTS = 4096;
const DIRECT_RETRY_MS = 15 * 60_000;
const elapsedSeconds = (progress: VoiceProgress) => Math.floor((performance.now() - progress.startedAt) / 1000);
const languageNames = new Intl.DisplayNames(['en'], { type: 'language' });
// Checkpoint-assigned codes (for example `qwen-dutch`) are valid profile codes
// but not well-formed locale tags, so `Intl.DisplayNames.of` throws for them.
// Fall back to the escaped raw code rather than failing the approval page.
const languageLabel = (code: string) => {
  if (code === 'legacy') return escapeHtml('Legacy');
  try { return escapeHtml(languageNames.of(code) ?? code); } catch { return escapeHtml(code); }
};
const ticket = () => randomBytes(24).toString('base64url');

function voiceFailure(res: Response, err: unknown): void {
  const failure = err instanceof VoiceError ? err : new VoiceError('unavailable');
  res.status({ unavailable: 503, not_enrolled: 404, busy: 429, timed_out: 504, profile_change_unconfirmed: 504, scene_too_long: 422, preview_incomplete: 422, sample_incomplete: 422, sample_expired: 404, invalid_take: 400, readings_changed: 409, unsupported_language: 400, source_changed: 409 }[failure.code]).json({ error: failure.message, code: failure.code });
}

function voiceDisabled(res: Response): void {
  res.status(403).json({ error: 'Demo voice is unavailable for this account.', code: 'demo_voice_disabled' });
}

function sendAudio(res: Response, wav: Buffer): void {
  res.type('audio/wav').set('X-Content-Type-Options', 'nosniff').send(wav);
}

function noStore(_req: unknown, res: Response, next: () => void): void {
  res.set('Cache-Control', 'no-store');
  next();
}

function sameOrigin(allowedOrigins: string[]): RequestHandler {
  return (req, res, next) => {
    if (isSameOriginPost({ origin: req.get('origin'), secFetchSite: req.get('sec-fetch-site') }, allowedOrigins)) next();
    else res.status(403).json({ error: 'Demo voice requests must come from Termag.', code: 'forbidden' });
  };
}

const enrollmentJson = express.json({ limit: VOICE_ENROLLMENT_BODY_LIMIT, inflate: false });
const guidedJson = express.json({ limit: GUIDED_VOICE_BODY_LIMIT, inflate: false });

export function demoVoiceSettingsRouter(voice: DemoVoice, session: RequestHandler, origins: string[], eligibility: DemoVoiceEligibility, invalidateNarration: (userId: string, language?: VoiceLanguage) => void): Router {
  const router = Router();
  const csrf = sameOrigin(origins);
  router.use(noStore, session);
  const requireEnabled: RequestHandler = asyncHandler(async (req, res, next) => {
    if (await eligibility(req.user!.id) === true) next();
    else voiceDisabled(res);
  });
  const languageOf = (res: Response): VoiceLanguage | undefined => res.locals.voiceLanguage;
  const profileRoutes = Router();
  router.use('/profiles/:language', (req, res, next) => {
    const { language } = req.params;
    if (!isVoiceLanguage(language)) {
      res.status(400).json({ error: 'Use a supported demo voice language code.', code: 'invalid_request' });
      return;
    }
    res.locals.voiceLanguage = language;
    next();
  }, profileRoutes);
  router.use((req, res, next) => {
    if (req.query.language === undefined) { next(); return; }
    res.status(400).json({ error: 'Select a demo voice language in the profile path.', code: 'invalid_request' });
  }, profileRoutes);
  const guidedKey = (id: string) => `guided:${id}`;
  const previews = new Map<string, { id: string; userId: string; language?: VoiceLanguage; guided: boolean; revision: number; progress: VoiceProgress; outcome?: Buffer | VoiceError; controller: AbortController; expiry?: NodeJS.Timeout }>();
  const clearPreview = (userId: string) => {
    const job = previews.get(userId);
    clearTimeout(job?.expiry);
    job?.controller.abort();
    previews.delete(userId);
  };
  const invalidate = (userId: string, language?: VoiceLanguage) => {
    const key = voiceProfileKey(userId, language);
    clearPreview(key);
    clearPreview(guidedKey(key));
    // Any named preview may have reused this source or may now prefer it.
    for (const [candidate, job] of previews) {
      if (job.userId === userId && job.language && !job.guided) clearPreview(candidate);
    }
    invalidateNarration(userId, language);
  };
  const previewFailure = (res: Response, error: unknown) => {
    if (error instanceof VoiceError && error.code === 'timed_out') {
      res.status(504).json({ error: 'The voice runtime stopped responding while generating the preview. Try again shortly.', code: error.code });
    } else voiceFailure(res, error);
  };
  const limit = rateLimit({ capacity: 4, perMinute: 4 });
  const guidedLimit = rateLimit({ capacity: 4, perMinute: 4 });
  let guidedUploads = 0;
  function mutationFailure(res: Response, err: unknown, userId: string): void {
    if (err instanceof VoiceError && err.code === 'profile_change_unconfirmed') invalidate(userId, languageOf(res));
    if (err instanceof VoiceError && err.code === 'timed_out') {
      res.status(504).json({ error: 'The voice profile change ran out of time and was not saved. Try again shortly.', code: err.code });
    } else voiceFailure(res, err);
  }
  router.get('/languages', requireEnabled, asyncHandler(async (req, res) => {
    try { res.json(await voice.languages(req.user!.id)); }
    catch (error) { voiceFailure(res, error); }
  }));
  profileRoutes.get('/', requireEnabled, asyncHandler(async (req, res) => {
    try { res.json(await voice.enrollmentStatus(req.user!.id, languageOf(res))); }
    catch (error) {
      if (error instanceof VoiceError && error.code === 'unsupported_language') { voiceFailure(res, error); return; }
      res.json({ status: error instanceof VoiceError && (error.code === 'busy' || error.code === 'timed_out') ? 'busy' : 'unavailable' });
    }
  }));
  router.get('/temperature', requireEnabled, asyncHandler(async (req, res) => {
    res.json({ temperature: (await voice.getTemperatureSnapshot(req.user!.id)).temperature });
  }));
  router.put('/temperature', csrf, requireEnabled, asyncHandler(async (req, res) => {
    const temperature: unknown = req.body?.temperature;
    if (!isVoiceTemperature(temperature)) {
      res.status(400).json({ error: 'Temperature must be between 0.60 and 1.30 in steps of 0.05.', code: 'invalid_request' });
      return;
    }
    await voice.setTemperature(req.user!.id, temperature);
    res.json({ temperature });
  }));
  router.put('/', csrf, requireEnabled, limit, (req, res, next) => {
    enrollmentJson(req, res, error => {
      if (!error) { next(); return; }
      res.status(statusForError(error).status).json({ error: 'Invalid demo voice upload.', code: 'invalid_request' });
    });
  }, asyncHandler(async (req, res) => {
    const enrollment = voiceEnrollment(req.body);
    if (!enrollment) {
      res.status(400).json({ error: 'Consent, a transcript, and a valid mono PCM16 WAV at 16–48 kHz are required.', code: 'invalid_request' });
      return;
    }
    try {
      const collection = await voice.enroll(req.user!.id, enrollment);
      if (collection?.previewUnchanged) invalidateNarration(req.user!.id);
      else invalidate(req.user!.id);
      res.json(collection ?? { status: 'ready' });
    } catch (err) { mutationFailure(res, err, req.user!.id); }
  }));
  router.get('/styles', requireEnabled, asyncHandler(async (req, res) => {
    try { res.json(await voice.styles(req.user!.id)); }
    catch (err) { voiceFailure(res, err); }
  }));
  router.patch('/styles', csrf, requireEnabled, asyncHandler(async (req, res) => {
    const style = req.body?.style;
    if (style !== 'quick' && !isVoiceStyle(style)) { res.sendStatus(400); return; }
    try {
      const collection = await voice.selectStyle(req.user!.id, style);
      invalidate(req.user!.id);
      res.json(collection);
    } catch (err) { mutationFailure(res, err, req.user!.id); }
  }));
  router.get('/styles/:style', requireEnabled, asyncHandler(async (req, res) => {
    const style = req.params.style;
    if (!isVoiceStyle(style)) { res.sendStatus(404); return; }
    try {
      const wav = await voice.styleAudio(req.user!.id, style);
      if (await eligibility(req.user!.id) === true) sendAudio(res, wav);
      else voiceDisabled(res);
    } catch (err) { voiceFailure(res, err); }
  }));
  router.delete('/styles/:style', csrf, requireEnabled, asyncHandler(async (req, res) => {
    const style = req.params.style;
    if (!isVoiceStyle(style)) { res.sendStatus(404); return; }
    try {
      const collection = await voice.removeStyle(req.user!.id, style);
      if (collection.previewUnchanged) invalidateNarration(req.user!.id);
      else invalidate(req.user!.id);
      res.json(collection);
    } catch (err) { mutationFailure(res, err, req.user!.id); }
  }));
  profileRoutes.delete('/', csrf, requireEnabled, asyncHandler(async (req, res) => {
    // Revoke the claim before waiting for a runtime call using this profile.
    const userId = req.user!.id;
    invalidate(userId, languageOf(res));
    try {
      await voice.remove(userId, languageOf(res));
      invalidate(userId, languageOf(res));
      res.status(204).end();
    } catch (err) { mutationFailure(res, err, userId); }
  }));
  profileRoutes.post('/preview', csrf, requireEnabled, limit, asyncHandler(async (req, res) => {
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    res.once('close', disconnect);
    try {
      const wav = await voice.preview(req.user!.id, undefined, controller.signal, undefined, languageOf(res));
      if (await eligibility(req.user!.id) === true) sendAudio(res, wav);
      else voiceDisabled(res);
    } catch (err) { if (!controller.signal.aborted) previewFailure(res, err); }
    finally { res.off('close', disconnect); }
  }));
  const requirePreviewAccess: RequestHandler = asyncHandler(async (req, res, next) => {
    const userId = req.user!.id;
    const access = await eligibility(userId).catch(() => null);
    if (access === null) {
      res.set('Retry-After', '1').status(503).json({ error: 'Could not check demo voice access. Try again shortly.', code: 'demo_voice_access_unavailable' });
      return;
    }
    if (access) { next(); return; }
    const key = voiceProfileKey(userId, languageOf(res));
    clearPreview(key);
    clearPreview(guidedKey(key));
    voiceDisabled(res);
  });
  function renewPreview(key: string, job: NonNullable<ReturnType<typeof previews.get>>) {
    clearTimeout(job.expiry);
    job.expiry = setTimeout(() => clearPreview(key), COLLECTOR_IDLE_MS).unref();
  }
  async function startPreview(userId: string, res: Response, takes?: NonNullable<ReturnType<typeof guidedVoiceTakes>>) {
    const { temperature, revision } = await voice.getTemperatureSnapshot(userId);
    const language = languageOf(res);
    const profile = voiceProfileKey(userId, language);
    const key = takes ? guidedKey(profile) : profile;
    const existing = previews.get(key);
    if (existing && !existing.outcome) {
      if (takes || existing.revision !== revision) voiceFailure(res, new VoiceError('busy'));
      else res.status(202).json({ id: existing.id });
      return;
    }
    if (!existing && previews.size >= MAX_PREVIEW_JOBS) {
      const completed = [...previews].find(([id, candidate]) => id !== userId && candidate.outcome);
      if (!completed) { voiceFailure(res, new VoiceError('busy')); return; }
      clearPreview(completed[0]);
    }
    clearPreview(key);
    const job: NonNullable<typeof existing> = {
      id: ticket(), userId, language, guided: !!takes, revision, controller: new AbortController(), progress: { phase: 'waiting', startedAt: performance.now() },
    };
    previews.set(key, job);
    renewPreview(key, job);
    const update = (phase: VoiceProgress['phase']) => { job.progress.phase = phase; };
    const completion = (takes ? voice.prepareVoice(userId, job.id, takes, update, job.controller.signal, temperature, language) : voice.preview(userId, update, job.controller.signal, temperature, language)).then(async wav => {
      if (previews.get(key) !== job) {
        if (takes) await voice.discardVoice(userId, job.id, languageOf(res)).catch(() => {});
        return;
      }
      const access = await eligibility(userId).catch(() => null);
      if (previews.get(key) !== job || access === false) {
        if (previews.get(key) === job) clearPreview(key);
        if (takes) await voice.discardVoice(userId, job.id, languageOf(res)).catch(() => {});
        return;
      }
      job.outcome = wav;
    }).catch(err => {
      job.outcome = err instanceof VoiceError ? err : new VoiceError('unavailable');
    }).finally(() => {
      if (previews.get(key) !== job) return;
      const ttl = Buffer.isBuffer(job.outcome) ? PREVIEW_AUDIO_TTL_MS : COLLECTION_GRACE_MS;
      clearTimeout(job.expiry);
      job.expiry = setTimeout(() => clearPreview(key), ttl).unref();
    });
    try {
      res.status(202).json({ id: job.id });
    } finally {
      await completion;
    }
  }
  profileRoutes.post('/preview/jobs', csrf, requirePreviewAccess, limit, asyncHandler((req, res) => startPreview(req.user!.id, res)));
  profileRoutes.post('/guided/jobs', csrf, requirePreviewAccess, guidedLimit, (req, res, next) => {
    // A slot covers parsing and preparation, which also retains the uploaded audio.
    if (guidedUploads >= 4) { voiceFailure(res, new VoiceError('busy')); return; }
    guidedUploads++;
    guidedJson(req, res, async error => {
      try {
        if (error) throw error;
        const takes = guidedVoiceTakes(req.body);
        req.body = undefined;
        if (!takes) { voiceFailure(res, new VoiceError('invalid_take')); return; }
        await startPreview(req.user!.id, res, takes);
      } catch (err) {
        next(err);
      } finally {
        guidedUploads--;
      }
    });
  });
  profileRoutes.put('/guided/jobs/:id', csrf, requireEnabled, asyncHandler(async (req, res) => {
    const userId = req.user!.id;
    const { revision } = await voice.getTemperatureSnapshot(userId);
    const job = previews.get(guidedKey(voiceProfileKey(userId, languageOf(res))));
    if (req.body?.consent !== true) { res.sendStatus(400); return; }
    if (!job || job.revision !== revision || job.id !== req.params.id || !Buffer.isBuffer(job.outcome)) {
      voiceFailure(res, new VoiceError('sample_expired'));
      return;
    }
    try {
      await voice.saveVoice(userId, job.id, languageOf(res));
      invalidate(userId, languageOf(res));
      res.json({ status: 'ready' });
    } catch (err) { mutationFailure(res, err, userId); }
  }));
  profileRoutes.delete('/guided/jobs/:id', csrf, requireEnabled, asyncHandler(async (req, res) => {
    const userId = req.user!.id;
    const key = guidedKey(voiceProfileKey(userId, languageOf(res)));
    const job = previews.get(key);
    if (job && job.id === req.params.id) {
      clearPreview(key);
      await voice.discardVoice(userId, job.id, languageOf(res)).catch(() => {}); // A cancelled draft has no save ticket and expires in the runtime.
    }
    res.sendStatus(204);
  }));
  profileRoutes.get('/preview/jobs', requirePreviewAccess, asyncHandler(async (req, res) => {
    const userId = req.user!.id;
    const { revision } = await voice.getTemperatureSnapshot(userId);
    const job = previews.get(voiceProfileKey(userId, languageOf(res)));
    res.json({ id: job?.revision === revision ? job.id : null });
  }));
  const collectPreview = (guided: boolean): RequestHandler => asyncHandler(async (req, res) => {
    const userId = req.user!.id;
    const { revision } = await voice.getTemperatureSnapshot(userId);
    const profile = voiceProfileKey(userId, languageOf(res));
    const key = guided ? guidedKey(profile) : profile;
    const job = previews.get(key);
    if (!job || job.revision !== revision || job.id !== req.params.id) {
      res.status(404).json({ error: 'This preview expired. Generate a new preview to try again.', code: 'request_expired' });
    } else if (!job.outcome) {
      renewPreview(key, job);
      res.status(202).json({ phase: job.progress.phase, elapsedSeconds: elapsedSeconds(job.progress) });
    } else if (Buffer.isBuffer(job.outcome)) sendAudio(res, job.outcome);
    else previewFailure(res, job.outcome);
  });
  profileRoutes.get('/preview/jobs/:id', requirePreviewAccess, collectPreview(false));
  profileRoutes.get('/guided/jobs/:id', requirePreviewAccess, collectPreview(true));
  return router;
}

type Narration = {
  language?: VoiceLanguage;
  source?: VoiceSource;
  id: string;
  userId: string;
  principal: string;
  claim: string;
  text: string;
  outcome?: Buffer | VoiceError | 'denied';
  approved: boolean;
  progress?: VoiceProgress;
  cancelled?: true;
  controller?: AbortController;
  receipt: boolean;
  directBoxId?: string;
  expiresAt: number;
  timer?: NodeJS.Timeout;
};

function principalOf(auth: CliAuth): string | undefined {
  const credential = auth.credential;
  if (credential.kind === 'device') return `device:${auth.user.id}:${credential.sessionId}`;
  if (credential.tokenId) return `box:${auth.user.id}:${credential.tokenId}`;
  return undefined;
}

export function demoVoiceNarrationRouters({ voice, bearer, session, basePath, frontendUrl, origins, enabled, privateBox, rememberReturnTo }: {
  voice: DemoVoice;
  bearer: RequestHandler;
  session: RequestHandler;
  basePath: string;
  frontendUrl: string;
  origins: string[];
  enabled: DemoVoiceAccess;
  privateBox?: (userId: string, boxId: string) => Promise<boolean>;
  rememberReturnTo?: (req: express.Request) => Promise<boolean>;
}) {
  const pending = new Map<string, Narration>(); // keyed by the collecting CLI’s claim
  // Keep lightweight start receipts after cancellation or collection, so a
  // retransmitted start cannot synthesize a second time.
  const directReceipts = new Map<string, { principal: string; digest: string; expiresAt: number }>();
  const api = Router();
  const approval = Router();
  const approvalPath = `${basePath}${DEMO_VOICE_APPROVAL_PATH}`;
  const end = (entry: Narration) => {
    if (pending.get(entry.claim) !== entry) return;
    clearTimeout(entry.timer);
    pending.delete(entry.claim);
    const receipt = directReceipts.get(entry.claim);
    if (receipt) receipt.expiresAt = Date.now() + DIRECT_RETRY_MS;
    entry.controller?.abort();
  };
  const live = (entry: Narration | undefined): Narration | undefined => {
    if (!entry || pending.get(entry.claim) !== entry) return undefined;
    if (Date.now() < entry.expiresAt) return entry;
    end(entry);
    return undefined;
  };
  const forProfile = (userId: string, language?: VoiceLanguage) => [...pending.values()]
    .find(entry => entry.userId === userId && entry.language === language && live(entry));
  const forApproval = (userId: string, id: string) => [...pending.values()]
    .find(entry => entry.userId === userId && entry.id === id && live(entry));
  const expireAfter = (entry: Narration, ttlMs: number) => {
    clearTimeout(entry.timer);
    entry.expiresAt = Date.now() + ttlMs;
    entry.timer = setTimeout(() => end(entry), ttlMs).unref();
  };
  const complete = (entry: Narration, outcome: NonNullable<Narration['outcome']>) => {
    if (!live(entry)) return;
    if (entry.cancelled) { end(entry); return; }
    entry.outcome = outcome;
    expireAfter(entry, COLLECTION_TTL_MS);
  };
  const actorFor = (auth: CliAuth, context: unknown) => auth.credential.kind === 'box'
    ? demoVoiceTurn.actor(context, { userId: auth.user.id, instanceId: auth.credential.boxId })
    : auth.user.id;
  const boxAllowed = async (userId: string, boxId: string) =>
    await privateBox?.(userId, boxId) === true;
  const outputSource = async (userId: string, language: VoiceLanguage) => {
    const profile = await voice.enrollmentStatus(userId, language);
    const source = 'source' in profile ? profile.source : undefined;
    return source && !voice.isRemoving(userId, source === 'legacy' ? undefined : source) ? source : undefined;
  };
  const enrolled = async (userId: string, language?: VoiceLanguage) => voice.available && (language
    ? !!await outputSource(userId, language).catch(() => undefined)
    : !voice.isRemoving(userId) && await voice.status(userId).catch(() => undefined) === 'ready');
  const directActor = (auth: CliAuth, context: unknown) => {
    const { credential, user } = auth;
    // A sign-in made on a box is a token every process there can read, so it doesn't stand in for the person's approval.
    if (credential.kind === 'device') return credential.issuedOnBoxId ? null : user.id;
    if (!credential.boxId || (context !== undefined && actorFor(auth, context) !== user.id)) return null;
    return user.id;
  };
  const cancel = (entry: Narration) => {
    if (entry.controller && !entry.outcome) {
      entry.cancelled = true;
      entry.controller.abort();
    } else end(entry);
  };
  const startSpeech = (entry: Narration) => {
    entry.approved = true;
    expireAfter(entry, COLLECTOR_IDLE_MS);
    const controller = new AbortController();
    entry.controller = controller;
    const progress: VoiceProgress = { phase: 'waiting', startedAt: performance.now() };
    entry.progress = progress;
    const text = entry.text;
    entry.text = '';
    void voice.speech(entry.userId, text, phase => { progress.phase = phase; }, controller.signal, entry.language, entry.source)
      .then(async wav => {
        // Recheck the flag and, for direct box callers, the enrollment and whole-box
        // privacy after synthesis, so a revocation during the model call drops the WAV.
        const boxId = entry.directBoxId;
        const allowed = await enabled(entry.userId)
          && (!boxId || (await enrolled(entry.userId, entry.language) && await boxAllowed(entry.userId, boxId)));
        complete(entry, allowed ? wav : 'denied');
      })
      .catch(err => complete(entry, err instanceof VoiceError ? err : new VoiceError('unavailable')));
  };
  // Legacy narration still requires the selected actor to approve in the browser.
  api.use(noStore, bearer, (req, res, next) => {
    const language: unknown = req.body?.language;
    if (language === undefined || isVoiceLanguage(language)) next();
    else res.status(400).json({ error: 'Use a supported demo voice language code.', code: 'invalid_request' });
  });
  api.post('/eligibility', asyncHandler(async (req, res) => {
    const auth = res.locals.cliAuth as CliAuth;
    const context = req.body?.context;
    const direct = principalOf(auth) && req.body?.direct === true && directActor(auth, context);
    const boxId = auth.credential.kind === 'box' ? auth.credential.boxId : null;
    const language: VoiceLanguage | undefined = req.body?.language;
    const actor = actorFor(auth, context);
    try {
      const directAllowed = direct && await enabled(direct) && (!boxId || await boxAllowed(direct, boxId));
      const source = language && (directAllowed || (actor && principalOf(auth) && await enabled(actor)))
        ? await outputSource(directAllowed ? direct : actor!, language) : undefined;
      if (directAllowed && (language ? source : await enrolled(direct))) {
        res.json({ eligible: true, direct: true, language, source }); return;
      }
      res.json({ eligible: !!principalOf(auth) && !!actor && await enabled(actor) && (!language || !!source), language, source });
    } catch (error) { voiceFailure(res, error); }
  }));
  api.post('/requests', asyncHandler(async (req, res) => {
    if (res.destroyed) return;
    const auth = res.locals.cliAuth as CliAuth;
    const principal = principalOf(auth);
    if (!principal) { res.status(403).json({ error: 'Sign in to Termag CLI first.', code: 'auth_required' }); return; }
    const direct = req.body?.direct === true;
    const context = req.body?.context;
    const actor = direct ? directActor(auth, context) : actorFor(auth, context);
    if (!actor) {
      if (direct) {
        res.status(403).json({ error: 'Direct demo voice requires a signed-in CLI device or an eligible private managed box.', code: 'device_required' });
        return;
      }
      res.status(403).json({ error: 'Start a fresh signed-in chat turn or use a signed-in CLI device.', code: 'context_expired' });
      return;
    }
    if (!await enabled(actor)) { voiceDisabled(res); return; }
    const directBoxId = direct && auth.credential.kind === 'box' ? auth.credential.boxId ?? undefined : undefined;
    const language: VoiceLanguage | undefined = req.body?.language;
    // Check privacy before touching the runtime and again after the profile lookup.
    if (directBoxId && (!await boxAllowed(actor, directBoxId) ||
        (!language && (!await enrolled(actor) || !await boxAllowed(actor, directBoxId))))) {
      res.status(403).json({ error: 'An enrolled voice on a private managed box is required.', code: 'forbidden' }); return;
    }
    if (res.destroyed) return;
    if (!voice.available) { voiceFailure(res, new VoiceError('unavailable')); return; }
    const text = voiceText(req.body?.text);
    if (!text) { res.status(400).json({ error: 'A valid UTF-8 scene of at most 512 bytes is required.', code: 'invalid_request' }); return; }
    const proposed = req.body?.stagingClaim;
    if (proposed !== undefined && (typeof proposed !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(proposed))) {
      res.status(400).json({ error: 'Invalid demo voice staging claim.', code: 'invalid_request' });
      return;
    }
    if (direct && !proposed) {
      res.status(400).json({ error: 'A staging claim is required for direct narration.', code: 'invalid_request' });
      return;
    }
    const claim = proposed ?? ticket();
    let digest: string | undefined;
    if (direct) {
      const now = Date.now();
      for (const [key, receipt] of directReceipts) {
        if (receipt.expiresAt <= now && !pending.has(key)) directReceipts.delete(key);
      }
      digest = createHash('sha256').update(language ? `${language}\0${text}` : text).digest('hex');
      const existing = directReceipts.get(claim);
      if (existing) {
        if (existing.principal !== principal || existing.digest !== digest) {
          res.status(409).json({ error: 'Demo voice staging claim is already in use.', code: 'claim_conflict' });
        } else if (!live(pending.get(claim)) || pending.get(claim)?.cancelled) {
          res.status(404).json({ error: 'Demo voice request already ended.', code: 'request_expired' });
        } else res.status(202).json({ claim, direct: true });
        return;
      }
      if (directReceipts.size >= MAX_DIRECT_RECEIPTS) { voiceFailure(res, new VoiceError('busy')); return; }
    }
    let source: VoiceSource | undefined;
    if (language) {
      try {
        source = await outputSource(actor, language);
        if (!source) throw new VoiceError('not_enrolled');
      } catch (error) { voiceFailure(res, error); return; }
      if (directBoxId && !await boxAllowed(actor, directBoxId)) {
        res.status(403).json({ error: 'A private managed box is required.', code: 'forbidden' }); return;
      }
      if (res.destroyed) return;
    }
    if (directReceipts.has(claim) || voice.isRemoving(actor, language) || forProfile(actor, language) || live(pending.get(claim)) || pending.size >= MAX_PENDING) {
      voiceFailure(res, new VoiceError('busy')); return;
    }
    const id = ticket();
    const entry: Narration = { id, principal, userId: actor, language, source, claim, text, directBoxId, approved: false, receipt: req.body?.receipt === true, expiresAt: 0 };
    pending.set(claim, entry);
    if (digest) {
      directReceipts.set(claim, { principal, digest, expiresAt: Date.now() + DIRECT_RETRY_MS });
      startSpeech(entry);
      res.status(202).json({ claim, direct: true });
      return;
    }
    expireAfter(entry, APPROVAL_TTL_MS);
    // An interrupted response might never deliver a legacy server-issued claim.
    res.once('close', () => {
      if (!res.writableFinished && pending.get(claim) === entry && !entry.approved) end(entry);
    });
    res.status(202).json({ claim, approvalUrl: new URL(`${approvalPath}/${id}`, frontendUrl).href });
  }));
  api.post('/cancel', (req, res) => {
    const auth = res.locals.cliAuth as CliAuth;
    const entry = typeof req.body?.claim === 'string' ? pending.get(req.body.claim) : undefined;
    const principal = principalOf(auth);
    if (entry && entry.principal === principal) cancel(entry);
    res.status(204).end();
  });
  api.post('/collect', asyncHandler(async (req, res) => {
    const auth = res.locals.cliAuth as CliAuth;
    const entry = typeof req.body?.claim === 'string' ? live(pending.get(req.body.claim)) : undefined;
    const principal = principalOf(auth);
    if (!entry || entry.cancelled || entry.principal !== principal) {
      res.status(404).json({ error: 'Demo voice request expired or is unavailable.', code: 'request_expired' });
      return;
    }
    if (!await enabled(entry.userId)) {
      if (live(entry)) cancel(entry);
      voiceDisabled(res);
      return;
    }
    const outcome = entry.outcome;
    if (entry.directBoxId && (auth.credential.kind !== 'box' || auth.credential.boxId !== entry.directBoxId
        || (Buffer.isBuffer(outcome) && !await enrolled(entry.userId, entry.language))
        || !await boxAllowed(entry.userId, entry.directBoxId))) {
      if (live(entry)) cancel(entry);
      res.status(403).json({ error: 'Private box narration is no longer available.', code: 'forbidden' });
      return;
    }
    if (!live(entry) || entry.cancelled) {
      res.status(404).json({ error: 'Demo voice request expired or is unavailable.', code: 'request_expired' });
      return;
    }
    if (req.body.received === true) {
      if (!Buffer.isBuffer(outcome)) {
        res.status(409).json({ error: 'No demo voice WAV is ready for collection.', code: 'result_not_ready' });
        return;
      }
      end(entry);
      res.status(204).end();
      return;
    }
    if (!outcome) {
      if (entry.progress && !entry.outcome) {
        expireAfter(entry, COLLECTOR_IDLE_MS);
        res.set(VOICE_PROGRESS_HEADER, entry.progress.phase);
        res.set('X-Termag-Voice-Elapsed', String(elapsedSeconds(entry.progress)));
      }
      res.status(202).end();
      return;
    }
    if (Buffer.isBuffer(outcome)) {
      // Every check above runs before an await. Re-validate at the delivery point so
      // a flag, enrollment, or privacy revocation during those lookups cannot leak an
      // already-synthesized WAV.
      if (!await enabled(entry.userId)) {
        if (live(entry)) cancel(entry);
        voiceDisabled(res);
        return;
      }
      if (entry.directBoxId && (auth.credential.kind !== 'box' || auth.credential.boxId !== entry.directBoxId
          || !await enrolled(entry.userId, entry.language) || !await boxAllowed(entry.userId, entry.directBoxId))) {
        if (live(entry)) cancel(entry);
        res.status(403).json({ error: 'Private box narration is no longer available.', code: 'forbidden' });
        return;
      }
      // A profile change can revoke the claim during either lookup above.
      if (!live(entry) || entry.cancelled) {
        res.status(404).json({ error: 'Demo voice request expired or is unavailable.', code: 'request_expired' });
        return;
      }
      // Only the client knows whether it received and saved the complete WAV.
      if (!entry.receipt) end(entry); // Older collectors have no saved-file receipt.
      sendAudio(res, outcome);
      return;
    }
    end(entry);
    if (outcome === 'denied') res.status(403).json({ error: 'Demo voice approval was declined.', code: 'approval_denied' });
    else voiceFailure(res, outcome);
  }));

  const html = (res: Response, status: number, title: string, message: string) =>
    res.status(status).type('html').send(renderMessagePage(title, message));
  approval.use((_req, res, next) => {
    res.set({ ...messagePageHeaders, 'Content-Security-Policy': `${messagePageHeaders['Content-Security-Policy']}; form-action 'self'` });
    next();
  });
  approval.get('/:id', asyncHandler(async (req, res) => {
    if (!req.user) {
      if (rememberReturnTo && await rememberReturnTo(req)) { res.redirect(303, `${basePath}/auth/login`); return; }
      html(res, 401, 'Sign in to Termag', 'Sign in to Termag, then reopen this link.');
      return;
    }
    const entry = forApproval(req.user.id, String(req.params.id));
    if (!entry || entry.approved) {
      html(res, 404, 'Demo voice request unavailable', 'This request expired or belongs to another account.');
      return;
    }
    if (!await enabled(entry.userId) || !live(entry) || entry.approved) {
      html(res, 403, 'Demo voice unavailable', 'This request is unavailable for your account.');
      return;
    }
    res.type('html').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Approve demo narration</title>
  <style>
    body { font: 1rem system-ui; margin: 2rem auto; padding: 0 1rem; max-width: 42rem; }
    pre { white-space: pre-wrap; overflow-wrap: anywhere; unicode-bidi: plaintext; padding: 1rem; border: 1px solid; }
    button { font: inherit; margin-right: 1rem; }
  </style>
</head>
<body>
<main>
  <h1>Approve demo narration</h1>
  <p>Signed in as ${escapeHtml(req.user.googleEmail)}. Approve only if you recognize the command and want its requesting terminal to receive a recording of this script in your voice.</p>
  ${entry.language ? `<p>Output language: ${languageLabel(entry.language)}. Saved voice: ${languageLabel(entry.source ?? entry.language)}.</p>` : ''}
  <pre>\n${escapeHtml(entry.text)}</pre>
  <form method="post">
    <button name="decision" value="approve">Approve narration</button>
    <button name="decision" value="deny">Decline</button>
  </form>
</main>
</body>
</html>`);
  }));
  approval.post('/:id', session, sameOrigin(origins), express.urlencoded({ extended: false, limit: '1kb' }), asyncHandler(async (req, res) => {
    const entry = forApproval(req.user!.id, String(req.params.id));
    if (!entry || entry.approved) {
      html(res, 404, 'Demo voice request unavailable', 'This request expired, was already answered, or belongs to another account.');
      return;
    }
    const decision = req.body?.decision;
    if (decision !== 'approve' && decision !== 'deny') {
      html(res, 400, 'Invalid decision', 'Reopen the request and use the approval form.');
      return;
    }
    if (decision === 'approve' && (!await enabled(entry.userId) || !live(entry) || entry.approved)) {
      html(res, 403, 'Demo voice unavailable', 'This request is unavailable for your account.');
      return;
    }
    if (decision === 'deny') {
      entry.approved = true;
      entry.text = '';
      complete(entry, 'denied');
    } else startSpeech(entry);
    html(res, 200, decision === 'approve' ? 'Narration approved' : 'Narration declined', 'Return to the Termag command for the result.');
  }));
  return { api, approval, invalidate(userId: string, language?: VoiceLanguage) {
    for (const entry of pending.values()) {
      if (entry.userId !== userId) continue;
      // A changed slot may take priority over any fallback. A matching source
      // is independent of mutations to the other slots.
      if (entry.language === language || (entry.language && entry.source !== entry.language)) end(entry);
    }
  } };
}
