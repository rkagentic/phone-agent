import type { Clock } from '../business/clock.js';
import type { AppConfig, ProviderMode } from '../config.js';
import type { Logger } from '../logger.js';
import { AnthropicLanguageModel } from './anthropic-llm.js';
import { DeepgramSpeechToText } from './deepgram-stt.js';
import { DeepgramTextToSpeech } from './deepgram-tts.js';
import { FakeLanguageModel, FakeSpeechToText, FakeTextToSpeech } from './fake.js';
import type { LanguageModel, SpeechToText, TextToSpeech } from './types.js';

export interface Providers {
  mode: ProviderMode;
  stt: SpeechToText;
  llm: LanguageModel;
  tts: TextToSpeech;
}

export function createProviders(config: AppConfig, logger: Logger, clock: Clock): Providers {
  if (config.providerMode === 'fake') {
    return {
      mode: 'fake',
      stt: new FakeSpeechToText(),
      llm: new FakeLanguageModel({ clock, timeZone: config.businessTimezone }),
      tts: new FakeTextToSpeech(),
    };
  }
  const apiKey = config.deepgram.apiKey;
  if (!apiKey) throw new Error('DEEPGRAM_API_KEY is required in live mode');
  return {
    mode: 'live',
    stt: new DeepgramSpeechToText({
      apiKey,
      model: config.deepgram.sttModel,
      endpointingMs: config.deepgram.endpointingMs,
      utteranceEndMs: config.deepgram.utteranceEndMs,
      bargeInMinWords: config.bargeInMinWords,
      logger,
    }),
    llm: new AnthropicLanguageModel(config.anthropic, logger),
    tts: new DeepgramTextToSpeech({ apiKey, model: config.deepgram.ttsModel }),
  };
}
