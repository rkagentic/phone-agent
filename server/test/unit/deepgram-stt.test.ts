import { describe, expect, it, vi } from 'vitest';
import { DeepgramSpeechToText, UtteranceTracker } from '../../src/providers/deepgram-stt.js';
import { silentLogger } from '../../src/logger.js';

function results(transcript: string, flags: { is_final?: boolean; speech_final?: boolean } = {}) {
  return { type: 'Results' as const, channel: { alternatives: [{ transcript }] }, ...flags };
}

function tracker(minWords = 1) {
  const handlers = {
    onSpeechStarted: vi.fn(),
    onUtterance: vi.fn(),
    onInterim: vi.fn(),
    onError: vi.fn(),
  };
  return { t: new UtteranceTracker(handlers, minWords), handlers };
}

describe('Deepgram utterance tracking', () => {
  it('joins is_final segments and emits on speech_final', () => {
    const { t, handlers } = tracker();
    t.onResults(results('what are'));
    t.onResults(results('what are your', { is_final: true }));
    t.onResults(results('opening hours', { is_final: true, speech_final: true }));
    expect(handlers.onUtterance).toHaveBeenCalledExactlyOnceWith('what are your opening hours');
    expect(handlers.onSpeechStarted).toHaveBeenCalledTimes(1);
    expect(handlers.onInterim).toHaveBeenCalledWith('what are');
  });

  it('ignores an UtteranceEnd that follows speech_final', () => {
    const { t, handlers } = tracker();
    t.onResults(results('hello', { is_final: true, speech_final: true }));
    t.onUtteranceEnd(1.2);
    expect(handlers.onUtterance).toHaveBeenCalledTimes(1);
  });

  it('emits on UtteranceEnd when speech_final never came', () => {
    const { t, handlers } = tracker();
    t.onResults(results('book a tune up', { is_final: true }));
    t.onResults(results('for friday'));
    t.onUtteranceEnd(2.4);
    expect(handlers.onUtterance).toHaveBeenCalledExactlyOnceWith('book a tune up for friday');
  });

  it('ignores UtteranceEnd with last_word_end -1', () => {
    const { t, handlers } = tracker();
    t.onResults(results('hi', { is_final: true }));
    t.onUtteranceEnd(-1);
    expect(handlers.onUtterance).not.toHaveBeenCalled();
  });

  it('reports speech only after the configured number of words, once per utterance', () => {
    const { t, handlers } = tracker(2);
    t.onResults(results('um'));
    expect(handlers.onSpeechStarted).not.toHaveBeenCalled();
    t.onResults(results('um wait'));
    t.onResults(results('um wait a second'));
    expect(handlers.onSpeechStarted).toHaveBeenCalledTimes(1);
    t.onResults(results('um wait a second', { is_final: true, speech_final: true }));
    t.onResults(results('next one'));
    expect(handlers.onSpeechStarted).toHaveBeenCalledTimes(2);
  });

  it('builds the documented live URL for 8 kHz μ-law', () => {
    const stt = new DeepgramSpeechToText({
      apiKey: 'unused',
      model: 'nova-3',
      endpointingMs: 300,
      utteranceEndMs: 1000,
      bargeInMinWords: 1,
      logger: silentLogger,
    });
    const url = new URL(stt.buildUrl());
    expect(url.origin + url.pathname).toBe('wss://api.deepgram.com/v1/listen');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      model: 'nova-3',
      encoding: 'mulaw',
      sample_rate: '8000',
      interim_results: 'true',
      endpointing: '300',
      utterance_end_ms: '1000',
    });
  });
});
