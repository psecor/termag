import { describe, expect, it } from 'vitest';
import { encodeVoiceWav, voiceWavBase64 } from './demoVoiceWav';

function audio(sampleRate: number, length: number) {
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  left.set([1, -2, 0.5]);
  right.set([1, -2, 0]);
  return { sampleRate, length, numberOfChannels: 2, getChannelData: (channel: number) => channel ? right : left };
}

describe('demo voice WAV', () => {
  it('writes a mono little-endian PCM16 WAV with mixed and clipped samples', async () => {
    const wav = encodeVoiceWav(audio(48000, 144000));
    const buffer = await wav.arrayBuffer();
    const header = new DataView(buffer);
    expect(wav.type).toBe('audio/wav');
    expect(new TextDecoder().decode(buffer.slice(0, 4))).toBe('RIFF');
    expect(new TextDecoder().decode(buffer.slice(8, 16))).toBe('WAVEfmt ');
    expect(new TextDecoder().decode(buffer.slice(36, 40))).toBe('data');
    expect(header.getUint32(4, true)).toBe(buffer.byteLength - 8);
    expect(header.getUint16(20, true)).toBe(1);
    expect(header.getUint16(22, true)).toBe(1);
    expect(header.getUint32(24, true)).toBe(48000);
    expect(header.getUint32(28, true)).toBe(96000);
    expect(header.getUint16(32, true)).toBe(2);
    expect(header.getUint16(34, true)).toBe(16);
    expect(header.getUint32(40, true)).toBe(288000);
    expect([44, 46, 48].map(offset => header.getInt16(offset, true))).toEqual([32767, -32768, 8192]);
    expect(atob(await voiceWavBase64(wav))).toHaveLength(buffer.byteLength);
  });

  it('accepts a short complete opening while keeping the normal reading minimum', () => {
    const shortOpening = audio(24_000, 60_000);
    expect(() => encodeVoiceWav(shortOpening, 17, 2)).not.toThrow();
    expect(() => encodeVoiceWav(audio(24_000, 47_999), 17, 2)).toThrow('2 and 17 seconds');
    expect(() => encodeVoiceWav(shortOpening, 150)).toThrow('3 and 150 seconds');
  });

  it('enforces sample rate and duration boundaries', () => {
    expect(() => encodeVoiceWav(audio(16000, 48000))).not.toThrow();
    expect(() => encodeVoiceWav(audio(48000, 1440000))).not.toThrow();
    expect(() => encodeVoiceWav(audio(16000, 47999))).toThrow('3 and 30 seconds');
    expect(() => encodeVoiceWav(audio(16000, 480001))).toThrow('3 and 30 seconds');
    expect(() => encodeVoiceWav(audio(8000, 24000))).toThrow('sample rate');
    expect(() => encodeVoiceWav(audio(96000, 288000))).toThrow('sample rate');
  });
});
