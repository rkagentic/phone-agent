import { turn } from '../../../testing/fixtures';
import { latencyRows, median, niceTicks } from './latency';

describe('latencyRows', () => {
  it('splits a caller turn into contiguous LLM, TTS and send stages', () => {
    const [row] = latencyRows([turn(1, [300, 520, 530])]);
    expect(row?.label).toBe('Turn 1');
    expect(row?.totalMs).toBe(530);
    expect(row?.segments).toEqual([
      { stage: 'llm', startMs: 0, endMs: 300 },
      { stage: 'tts', startMs: 300, endMs: 520 },
      { stage: 'send', startMs: 520, endMs: 530 },
    ]);
  });

  it('has no LLM stage for the greeting', () => {
    const [row] = latencyRows([turn(0, [null, 40, 45])]);
    expect(row?.label).toBe('Greeting');
    expect(row?.segments.map((s) => s.stage)).toEqual(['tts', 'send']);
    expect(row?.segments[0]).toEqual({ stage: 'tts', startMs: 0, endMs: 40 });
  });

  it('keeps the stages that happened when a turn was cut off', () => {
    const [thinking, beforeFirstFrame] = latencyRows([
      turn(2, [null, null, null], { outcome: 'interrupted' }),
      turn(3, [200, 400, null], { outcome: 'interrupted' }),
    ]);
    expect(thinking?.segments).toEqual([]);
    expect(thinking?.totalMs).toBeNull();
    expect(beforeFirstFrame?.segments.map((s) => s.stage)).toEqual(['llm', 'tts']);
    expect(beforeFirstFrame?.totalMs).toBeNull();
  });
});

describe('niceTicks', () => {
  it('covers the maximum with round steps from zero', () => {
    expect(niceTicks(830)).toEqual([0, 250, 500, 750, 1000]);
    expect(niceTicks(1200)).toEqual([0, 500, 1000, 1500]);
    expect(niceTicks(45)).toEqual([0, 20, 40, 60]);
  });

  it('ends exactly on a maximum that is already round', () => {
    expect(niceTicks(1000)).toEqual([0, 250, 500, 750, 1000]);
  });

  it('falls back to a unit axis with no data', () => {
    expect(niceTicks(0)).toEqual([0, 1]);
  });
});

describe('median', () => {
  it('handles odd, even and empty inputs', () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNull();
  });
});
