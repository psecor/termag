import { afterEach, describe, expect, it, vi } from 'vitest';
import { readVoiceProgress, VoiceStalledError, SYNTHESIS_BODY_TIMEOUT_MS, SYNTHESIS_QUIET_MS } from './demoVoiceProgress';

function stream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  const emit = (event: object) => controller.enqueue(new TextEncoder().encode(JSON.stringify(event) + '\n'));
  return { response: new Response(body, { headers: { 'Content-Type': 'application/x-ndjson' } }), emit };
}

afterEach(() => vi.useRealTimers());

describe('readVoiceProgress', () => {
  it('lets a phase-only stream go quiet for as long as the model needs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { response, emit } = stream();
    const done = readVoiceProgress(response, 1 << 20, () => {}, 20_000, 270_000);
    emit({ phase: 'generating' });
    await vi.advanceTimersByTimeAsync(120_000);
    emit({ audio: Buffer.from('RIFF').toString('base64') });
    expect(await done).toMatchObject({ status: 200 });
  });

  it('stops waiting on a heartbeating stream that goes quiet', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { response, emit } = stream();
    const done = readVoiceProgress(response, 1 << 20, () => {}, 20_000);
    const failed = expect(done).rejects.toBeInstanceOf(VoiceStalledError);
    emit({ heartbeat: true });
    await vi.advanceTimersByTimeAsync(15_000);
    emit({ heartbeat: true });
    await vi.advanceTimersByTimeAsync(19_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await failed;
  });

  it('keeps waiting on a phase-only stream through a quiet stage longer than the runtime watchdog interval', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { response, emit } = stream();
    const done = readVoiceProgress(response, 1 << 20, () => {}, 20_000, SYNTHESIS_QUIET_MS);
    emit({ phase: 'generating' });
    await vi.advanceTimersByTimeAsync(300_000);
    emit({ audio: Buffer.from('RIFF').toString('base64') });
    expect(await done).toMatchObject({ status: 200 });
  });

  it('stops waiting on a stream that never sends a heartbeat once it has been quiet past the ceiling', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { response, emit } = stream();
    const done = readVoiceProgress(response, 1 << 20, () => {}, 20_000, SYNTHESIS_QUIET_MS);
    const failed = expect(done).rejects.toBeInstanceOf(VoiceStalledError);
    emit({ phase: 'generating' });
    await vi.advanceTimersByTimeAsync(SYNTHESIS_QUIET_MS + 1_000);
    await failed;
  });

  it('leaves the transport without a fixed body idle limit', () => {
    expect(SYNTHESIS_BODY_TIMEOUT_MS).toBe(0);
  });
});
