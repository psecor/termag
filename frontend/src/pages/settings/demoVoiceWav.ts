export const VOICE_CAPTURE_RATE = 48_000;

/** Convert the browser-decoded channels to the enrollment API's mono PCM16 format. */
export function encodeVoiceWav(audio: Pick<AudioBuffer, 'length' | 'numberOfChannels' | 'sampleRate' | 'getChannelData'>, maxSeconds = 30, minSeconds = 3): Blob {
  const { length, numberOfChannels, sampleRate } = audio;
  if (length < sampleRate * minSeconds || length > sampleRate * maxSeconds) {
    throw new Error(`Record between ${minSeconds} and ${maxSeconds} seconds. Try reading the full passage at a steady pace.`);
  }
  if (sampleRate < 16000 || sampleRate > 48000) throw new Error('This audio sample rate is unsupported.');

  const bytes = new DataView(new ArrayBuffer(44 + length * 2));
  for (const [offset, label] of [[0, 'RIFF'], [8, 'WAVE'], [12, 'fmt '], [36, 'data']] as const) {
    for (let i = 0; i < label.length; i++) bytes.setUint8(offset + i, label.charCodeAt(i));
  }
  bytes.setUint32(4, bytes.byteLength - 8, true);
  bytes.setUint32(16, 16, true);
  bytes.setUint16(20, 1, true); // PCM
  bytes.setUint16(22, 1, true); // mono
  bytes.setUint32(24, sampleRate, true);
  bytes.setUint32(28, sampleRate * 2, true);
  bytes.setUint16(32, 2, true);
  bytes.setUint16(34, 16, true);
  bytes.setUint32(40, length * 2, true);

  const channels = Array.from({ length: numberOfChannels }, (_, channel) => audio.getChannelData(channel));
  for (let i = 0; i < length; i++) {
    let sum = 0;
    for (const channel of channels) sum += channel[i];
    const sample = Math.max(-1, Math.min(1, sum / numberOfChannels));
    bytes.setInt16(44 + i * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
  }
  return new Blob([bytes.buffer], { type: 'audio/wav' });
}

export async function decodeVoiceRecording(chunks: Blob[], maxSeconds?: number, sampleRate = VOICE_CAPTURE_RATE, minSeconds?: number): Promise<Blob> {
  // decodeAudioData resamples to the context rate, including on devices that capture above 48 kHz.
  const context = new OfflineAudioContext(1, 1, sampleRate);
  const recording = new Blob(chunks, { type: chunks[0]?.type });
  const decoded = await context.decodeAudioData(await recording.arrayBuffer());
  return encodeVoiceWav(decoded, maxSeconds, minSeconds);
}

export async function voiceWavBase64(wav: Blob): Promise<string> {
  const bytes = new Uint8Array(await wav.arrayBuffer());
  const encoded: string[] = [];
  // Multiples of three allow each nonfinal chunk to encode without padding.
  for (let offset = 0; offset < bytes.length; offset += 12_288) {
    encoded.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 12_288))));
  }
  return encoded.join('');
}
