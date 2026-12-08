import { describe, expect, it } from 'vitest';
import {
  decodeMulaw,
  decodeSample,
  durationMs,
  encodeMulaw,
  encodeSample,
  FRAME_BYTES,
  Framer,
  MULAW_SILENCE,
  rms,
  silence,
  tone,
} from '../../src/audio/mulaw.js';

describe('μ-law codec', () => {
  it('maps zero to the silence byte and both silence codes back to zero', () => {
    expect(encodeSample(0)).toBe(MULAW_SILENCE);
    expect(decodeSample(0xff)).toBe(0);
    expect(decodeSample(0x7f)).toBe(0);
  });

  it('decodes the extreme codes to the G.711 maximum magnitude', () => {
    expect(decodeSample(0x80)).toBe(32124);
    expect(decodeSample(0x00)).toBe(-32124);
  });

  it('round-trips within half a quantisation step across the whole range', () => {
    for (let x = -32635; x <= 32635; x += 7) {
      const err = Math.abs(decodeSample(encodeSample(x)) - x);
      // Segment step is 2^(exp+3); the decoder returns the segment midpoint.
      expect(err).toBeLessThanOrEqual((Math.abs(x) + 132) / 32 + 1);
    }
  });

  it('is symmetric for positive and negative samples', () => {
    for (const x of [1, 50, 1000, 12345, 30000]) {
      expect(decodeSample(encodeSample(-x)) + decodeSample(encodeSample(x))).toBe(0);
    }
  });

  it('clips out-of-range input instead of wrapping', () => {
    expect(decodeSample(encodeSample(40000))).toBe(32124);
    expect(decodeSample(encodeSample(-40000))).toBe(-32124);
  });

  it('every byte decodes and re-encodes to itself (except negative zero)', () => {
    for (let b = 0; b < 256; b++) {
      if (b === 0x7f) continue; // -0 and +0 both encode to 0xff
      expect(encodeSample(decodeSample(b))).toBe(b);
    }
  });

  it('encodes and decodes buffers', () => {
    const pcm = Int16Array.from([0, 100, -100, 20000, -20000]);
    const back = decodeMulaw(encodeMulaw(pcm));
    expect(back.length).toBe(pcm.length);
    back.forEach((v, i) => {
      expect(Math.abs(v - (pcm[i] ?? 0))).toBeLessThan(700);
    });
  });

  it('measures level: tone is loud, silence is zero', () => {
    expect(rms(decodeMulaw(tone(440, 100, 8000)))).toBeGreaterThan(5000);
    expect(rms(decodeMulaw(silence(100)))).toBe(0);
    expect(rms(new Int16Array(0))).toBe(0);
  });

  it('computes duration at 8 kHz', () => {
    expect(durationMs(8000)).toBe(1000);
    expect(tone(440, 250).length).toBe(2000);
  });
});

describe('Framer', () => {
  it('re-chunks arbitrary sizes into 20 ms frames and pads the tail with silence', () => {
    const framer = new Framer();
    expect(framer.push(Buffer.alloc(100, 1))).toHaveLength(0);
    const frames = framer.push(Buffer.alloc(300, 2));
    expect(frames).toHaveLength(2);
    expect(frames.every((f) => f.length === FRAME_BYTES)).toBe(true);
    expect(frames[0]?.subarray(0, 100).every((b) => b === 1)).toBe(true);
    expect(frames[0]?.subarray(100).every((b) => b === 2)).toBe(true);

    const tail = framer.flush();
    expect(tail).toHaveLength(1);
    expect(tail[0]?.length).toBe(FRAME_BYTES);
    expect(tail[0]?.subarray(0, 80).every((b) => b === 2)).toBe(true);
    expect(tail[0]?.subarray(80).every((b) => b === MULAW_SILENCE)).toBe(true);
    expect(framer.flush()).toHaveLength(0);
  });
});
