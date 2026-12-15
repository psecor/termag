import { constants } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isUtf8 } from 'node:buffer';
import { Api } from './api.js';
import { type ParsedArgs } from './args.js';
import { bearerFor, session } from './commands.js';
import { type Ctx } from './context.js';
import { CliError, EXIT } from './errors.js';

const TEXT_LIMIT = 512;
const AUDIO_LIMIT = 8 * 1024 * 1024;
const COLLECT_PATH = '/demo-voice/collect';
// Signatures of a failure after the request may already have been written: the
// connection was reset or the body ended early. Node/undici report a peer-initiated
// HTTP/2 reset (RST_STREAM or GOAWAY) by error code rather than Go's message
// wording: ERR_HTTP2_STREAM_ERROR and UND_ERR_INFO. Those are ambiguous, since the
// request may already have been written. A refused stream (REFUSED_STREAM) is not
// listed: the peer did not process the request, so it is a hard failure. Everything
// else that fails to reach the orchestrator (DNS, refused or unreachable
// connections, TLS and connect timeouts) fails before the request is written and
// cannot have staged a narration. A denylist of the before-write failures is not
// enough: TLS handshake errors such as DEPTH_ZERO_SELF_SIGNED_CERT have many
// spellings.
const LOST_AFTER_WRITE = /(ECONNRESET|EPIPE|EOF|UND_ERR_SOCKET|UND_ERR_CLOSED_RESPONSE|UND_ERR_INFO|ERR_HTTP2_STREAM_ERROR|socket hang up|other side closed|broken pipe|aborted|stream error: stream ID [0-9]+; (?:CANCEL|INTERNAL_ERROR))/;
const phaseLabels = new Map([
  ['waiting', 'Waiting for the voice runtime'],
  ['preparing', 'Preparing the voice and text'],
  ['generating', 'Generating speech'],
  ['rendering', 'Rendering and checking audio'],
  ['retrying', 'Retrying the voice sample'],
]);

async function readScript(path: string): Promise<string> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error();
      const data = Buffer.alloc(TEXT_LIMIT + 1);
      let length = 0;
      while (length < data.length) {
        const { bytesRead } = await file.read(data, length, data.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const source = data.subarray(0, length);
      if (length <= TEXT_LIMIT && isUtf8(source) && source.toString('utf8').trim()) return source.toString('utf8');
    } finally { await file.close(); }
  } catch { /* use the same error for unreadable and invalid script files */ }
  throw new CliError('usage', 'The demo voice script must be a readable regular file containing at most 512 bytes of nonempty UTF-8');
}

async function saveAudio(output: string, wav: Buffer): Promise<void> {
  const temp = join(dirname(output), `.termag-voice-${randomUUID()}.wav`);
  const file = await open(temp, 'wx', 0o600);
  try {
    try { await file.writeFile(wav); }
    finally { await file.close(); }
    await rename(temp, output);
  } finally { await unlink(temp).catch(() => {}); }
}

function voiceTransport(ctx: Ctx, args: ParsedArgs): { api: Api; context?: string; box?: true } | undefined {
  const context = ctx.env.TERMAG_DEMO_VOICE_CONTEXT || undefined;
  if (context === 'demo_voice_disabled_for_this_job') return;
  const current = session(ctx, args);
  const box = current.target.box;
  if (box) return { api: new Api({ host: current.target.host, token: box.token, fetch: ctx.fetch }), context, box: true };
  if (context || ctx.env.TERMAG_SESSION_KIND === 'chat' || ctx.env.TERMAG_SESSION_KIND === 'ask') return;
  const device = { ...current, target: { ...current.target, box: null } };
  try {
    return { api: new Api({ host: current.target.host, token: bearerFor(ctx, device), fetch: ctx.fetch }) };
  } catch (error) {
    // A bare `termag login` on a box only checks the box credential and creates
    // no device session, so name the flag that does and the device that needs none.
    if (error instanceof CliError && error.code === 'auth_required') {
      throw new CliError('auth_required', `Not signed in to ${current.target.host} for demo voice; run \`termag login --device <name>\` at a terminal, or run demo voice on a personally signed-in device`);
    }
    throw error;
  }
}

/**
 * Whether a failed start may still have staged the narration. A client timeout,
 * or a connection lost after the request was written (ECONNRESET, EOF, EPIPE),
 * can precede a response the server never sent. A failure that never reached the
 * orchestrator, or an edge's 502/503/504 (which carry a status), cannot have.
 */
function startMayHaveLanded(error: unknown): boolean {
  if (!(error instanceof CliError)) return false;
  if (error.code === 'timeout') return true;
  if (error.code !== 'unreachable' || error.status !== undefined) return false;
  const transport = error.cause as { code?: string; message?: string; cause?: { code?: string; message?: string } } | undefined;
  const detail = [error.message, transport?.code, transport?.message, transport?.cause?.code, transport?.cause?.message].join(' ');
  return !detail.includes('REFUSED_STREAM') && LOST_AFTER_WRITE.test(detail);
}

function voiceLanguage(args: ParsedArgs): string | undefined {
  const option = args.options.language;
  if (option === undefined) return;
  const language = typeof option === 'string' ? option.trim().toLowerCase() : '';
  if (!/^([a-z]{2,3}|qwen-[a-z0-9-]{1,80})$/.test(language)) throw new CliError('usage', 'Use a supported demo voice language code.');
  return language;
}

export async function cmdDemoVoiceEligibility(ctx: Ctx, args: ParsedArgs) {
  const language = voiceLanguage(args);
  let eligible = false;
  let direct = false;
  let source: string | undefined;
  const transport = voiceTransport(ctx, args);
  if (transport) {
    const { api, context } = transport;
    const result = await api.request<{ eligible: boolean; direct?: boolean; language?: string; source?: string }>('POST', '/demo-voice/eligibility', { context, direct: true, language });
    if (language && result.language !== language) throw new CliError('failed', 'This Termag server does not support language-specific demo voices.');
    eligible = result.eligible === true;
    direct = eligible && result.direct === true;
    source = result.source;
  }
  ctx.out(args.json ? JSON.stringify({ eligible, ...(direct ? { direct: true } : {}), language, source })
    : eligible ? (source ? `Demo voice is available for ${language} using your ${source} saved voice.` : 'Demo voice is available.') : 'Demo voice is unavailable.');
  return EXIT.OK;
}

export async function cmdDemoVoiceNarrate(ctx: Ctx, args: ParsedArgs) {
  const language = voiceLanguage(args);
  const input = args.options['text-file'];
  const output = args.options.output;
  if (typeof input !== 'string' || !input || typeof output !== 'string' || !output) {
    throw new CliError('usage', 'Use termag demo-voice narrate --text-file <utf8-script> --output <wav>');
  }
  const transport = voiceTransport(ctx, args);
  if (!transport) throw new CliError('forbidden', 'Demo voice is unavailable in this chat turn.');
  const { api, context: turnContext, box } = transport;
  const text = await readScript(input);
  const controller = new AbortController();
  const { signal } = controller;
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
    controller.abort();
  };
  const stagingClaim = randomBytes(24).toString('base64url');
  let pendingClaim: string | undefined;
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    // A box with a legacy sender context can still explicitly stage browser approval.
    const capability = (language || (box && turnContext && args.options.direct !== true)) ? await api.request<{ eligible: boolean; direct?: boolean; language?: string; source?: string }>('POST', '/demo-voice/eligibility',
      { context: turnContext, direct: true, language }, { signal }) : undefined;
    if (language && capability?.language !== language) throw new CliError('failed', 'This Termag server does not support language-specific demo voices.');
    const direct = !box || !turnContext || args.options.direct === true || !capability || (capability.eligible === true && capability.direct === true);
    const payload = { text, language, receipt: true, stagingClaim, context: turnContext, ...(direct ? { direct: true } : {}) };
    type Start = { claim: string; direct?: boolean; approvalUrl?: string };
    pendingClaim = stagingClaim;
    const { claim, approvalUrl, direct: started } = await api.request<Start>('POST', '/demo-voice/requests', payload, { signal }).catch(error => {
      if (direct && !signal.aborted && startMayHaveLanded(error)) {
        // The server may have started synthesis before losing the response.
        return { claim: stagingClaim, direct: true, approvalUrl: undefined };
      }
      throw error;
    });
    if (typeof claim !== 'string' || !claim) throw new CliError('failed', 'Termag returned an invalid demo voice claim');
    pendingClaim = claim;
    if (direct) {
      if (started !== true) throw new CliError('failed', 'This Termag server needs an update for direct demo voice. Use a matching older CLI for browser approval.');
    } else {
      let url: URL;
      try { url = new URL(approvalUrl ?? ''); }
      catch { throw new CliError('failed', 'Termag returned an invalid demo voice approval URL'); }
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
        throw new CliError('failed', 'Termag returned an invalid demo voice approval request');
      }
      ctx.err(`Approve this script in your signed-in Termag browser: ${url.href}`);
    }
    let lastPhase: string | null = null;
    let lastElapsed = -15;
    function progress(headers: Headers) {
      const phase = headers.get('x-termag-voice-phase');
      const label = phase && phaseLabels.get(phase);
      if (!label) return;
      const rawElapsed = headers.get('x-termag-voice-elapsed') ?? '';
      const elapsed = /^\d{1,9}$/.test(rawElapsed) ? Number(rawElapsed) : lastElapsed;
      if (phase === lastPhase && elapsed - lastElapsed < 15) return;
      ctx.err(`${label}${elapsed >= 0 ? ` (${elapsed}s elapsed)` : ''}.`);
      lastPhase = phase;
      lastElapsed = elapsed;
    }
    let failures = 0;
    while (!signal.aborted) {
      let audio: Uint8Array | null;
      try {
        await delay(ctx.pollIntervalMs ?? 2000, undefined, { signal });
        audio = await api.collectAudio(COLLECT_PATH, { claim }, AUDIO_LIMIT, signal, progress);
      } catch (err) {
        if (signal.aborted) break;
        if (err instanceof CliError && (err.code === 'timeout' || err.code === 'unreachable') && ++failures < 3) continue;
        throw err;
      }
      failures = 0;
      if (!audio) continue;
      const wav = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength);
      if (wav.length < 44 || wav.toString('latin1', 0, 4) !== 'RIFF' || wav.readUInt32LE(4) !== wav.length - 8 || wav.toString('latin1', 8, 12) !== 'WAVE') {
        throw new CliError('failed', 'Termag returned an invalid demo voice WAV');
      }
      await saveAudio(output, wav);
      // If confirmation cannot reach the server, the collection deadline still clears the WAV.
      await api.request('POST', COLLECT_PATH, { claim, received: true }, { signal: AbortSignal.timeout(5000) })
        .then(() => { pendingClaim = undefined; }, () => {});
      ctx.out(args.json ? JSON.stringify({ output }) : output);
      return EXIT.OK;
    }
    throw new CliError('failed', 'Demo voice request expired. Run the command again.');
  } catch (error) {
    if (interrupted) throw new CliError('failed', 'Demo voice request cancelled.');
    throw error;
  } finally {
    if (pendingClaim) await api.request('POST', '/demo-voice/cancel', { claim: pendingClaim }, { signal: AbortSignal.timeout(2000) }).catch(() => {});
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}
