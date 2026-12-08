/**
 * G.711 μ-law codec helpers.
 *
 * Twilio Media Streams carry `audio/x-mulaw`, 8000 Hz, mono, base64-encoded with no header
 * (https://www.twilio.com/docs/voice/media-streams/websocket-messages). Deepgram accepts it as
 * `encoding=mulaw&sample_rate=8000` and Aura can return it in the same format, so the live
 * pipeline never resamples. The codec is used by the fake providers (to synthesise and detect
 * audio) and by tests.
 */

export const SAMPLE_RATE = 8000;
/** 20 ms of 8 kHz μ-law = 160 bytes (one byte per sample). */
export const FRAME_BYTES = 160;
export const FRAME_MS = 20;
/** μ-law encoding of a zero sample. */
export const MULAW_SILENCE = 0xff;

const BIAS = 0x84;
const CLIP = 32635;

/** Encode one signed 16-bit PCM sample to a μ-law byte. */
export function encodeSample(pcm: number): number {
  let sample = Math.max(-32768, Math.min(32767, Math.trunc(pcm)));
  const sign = sample < 0 ? 0x80 : 0;
  if (sign) sample = -sample;
  if (sample > CLIP) sample = CLIP;
  sample += BIAS;

  let exponent = 7;
  for (let mask = 0x4000; (sample & mask) === 0 && exponent > 0; mask >>= 1) {
    exponent--;
  }
  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

/** Decode one μ-law byte to a signed 16-bit PCM sample. */
export function decodeSample(byte: number): number {
  const u = ~byte & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  const magnitude = (((mantissa << 3) + BIAS) << exponent) - BIAS;
  if (magnitude === 0) return 0; // 0x7f is "negative zero"; return +0
  return sign ? -magnitude : magnitude;
}

export function encodeMulaw(pcm: Int16Array): Buffer {
  const out = Buffer.allocUnsafe(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = encodeSample(pcm[i] ?? 0);
  return out;
}

export function decodeMulaw(bytes: Uint8Array): Int16Array {
  const out = new Int16Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = decodeSample(bytes[i] ?? MULAW_SILENCE);
  return out;
}

/** Root-mean-square level of PCM samples (0..32768). */
export function rms(pcm: Int16Array): number {
  if (pcm.length === 0) return 0;
  let sum = 0;
  for (const s of pcm) sum += s * s;
  return Math.sqrt(sum / pcm.length);
}

/** Duration in milliseconds of a μ-law buffer at 8 kHz. */
export function durationMs(byteLength: number): number {
  return (byteLength / SAMPLE_RATE) * 1000;
}

/** A sine tone encoded as μ-law. Used by fakes and tests as stand-in "speech". */
export function tone(frequencyHz: number, ms: number, amplitude = 8000): Buffer {
  const samples = Math.round((ms / 1000) * SAMPLE_RATE);
  const pcm = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    pcm[i] = Math.round(amplitude * Math.sin((2 * Math.PI * frequencyHz * i) / SAMPLE_RATE));
  }
  return encodeMulaw(pcm);
}

export function silence(ms: number): Buffer {
  return Buffer.alloc(Math.round((ms / 1000) * SAMPLE_RATE), MULAW_SILENCE);
}

/**
 * Re-chunks an arbitrary byte stream into fixed 20 ms frames. TTS providers return audio in
 * whatever chunk sizes the network delivers; Twilio playback is smoothest with even frames.
 */
export class Framer {
  private pending: Buffer = Buffer.alloc(0);

  constructor(private readonly frameBytes = FRAME_BYTES) {}

  push(chunk: Uint8Array): Buffer[] {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : Buffer.from(chunk);
    const frames: Buffer[] = [];
    while (this.pending.length >= this.frameBytes) {
      frames.push(this.pending.subarray(0, this.frameBytes));
      this.pending = this.pending.subarray(this.frameBytes);
    }
    return frames;
  }

  /** Emit any remainder, padded with μ-law silence to a full frame. */
  flush(): Buffer[] {
    if (this.pending.length === 0) return [];
    const frame = Buffer.alloc(this.frameBytes, MULAW_SILENCE);
    this.pending.copy(frame);
    this.pending = Buffer.alloc(0);
    return [frame];
  }
}
