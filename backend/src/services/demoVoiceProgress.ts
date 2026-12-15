export const VOICE_PROGRESS_HEADER = 'X-Termag-Voice-Phase';
export const VOICE_PROGRESS_MEDIA = 'application/x-ndjson';
// Older runtimes ignore this header and stay on the legacy phase-only stream.
export const VOICE_HEARTBEAT_HEADER = 'X-Termag-Voice-Heartbeat';
export type VoicePhase = 'waiting' | 'preparing' | 'generating' | 'rendering' | 'retrying';
export interface VoiceProgress {
  phase: VoicePhase;
  startedAt: number;
}

/**
 * The transport sets no idle limit on a synthesis body: a runtime that answers
 * with phases only is quiet while it generates. readVoiceProgress holds a stream
 * to `quietMs` between frames until it has sent a heartbeat, and to `idleMs`
 * after.
 */
export const SYNTHESIS_BODY_TIMEOUT_MS = 0;

/**
 * The longest a synthesis body may be quiet before it has heartbeated. A phase-only runtime is silent through a
 * whole model stage, which can outlast the runtime's own 270-second watchdog interval, so this is a ceiling on
 * one quiet stage and not an expected duration.
 */
export const SYNTHESIS_QUIET_MS = 900_000;

export class VoiceStalledError extends Error {
  constructor() { super('Voice progress stream stalled'); }
}

function withinIdle<T>(read: Promise<T>, idleMs: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const stalled = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new VoiceStalledError()), idleMs); timer.unref?.(); });
  return Promise.race([read, stalled]).finally(() => clearTimeout(timer));
}

export async function readVoiceProgress(response: Response, maxAudio: number, update: (phase: VoicePhase) => void, idleMs?: number, quietMs?: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing voice progress stream');
  const decoder = new TextDecoder();
  const limit = Math.ceil(maxAudio / 3) * 4 + 4096;
  let pending = '';
  let heartbeats = false;
  try {
    for (;;) {
      const wait = heartbeats ? idleMs : quietMs;
      const { done, value } = await (wait ? withinIdle(reader.read(), wait) : reader.read());
      if (done) throw new Error('Incomplete voice progress stream');
      pending += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = pending.indexOf('\n')) !== -1) {
        if (newline > limit) throw new Error('Voice progress frame exceeds the limit');
        const event = JSON.parse(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        if (event?.heartbeat === true) { heartbeats = true; continue; }
        switch (event?.phase) {
          case 'preparing': case 'generating': case 'rendering': case 'retrying':
            update(event.phase);
            continue;
        }
        if (typeof event?.audio === 'string') {
          const wav = Buffer.from(event.audio, 'base64');
          if (wav.length > maxAudio) throw new Error('Voice WAV exceeds the limit');
          return { status: 200, wav };
        }
        if (event?.status === 422 || event?.status === 408) {
          return { status: event.status, trace: typeof event.trace === 'string' ? event.trace : '' };
        }
        throw new Error('Voice runtime failed');
      }
      if (pending.length > limit) throw new Error('Voice progress frame exceeds the limit');
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}
