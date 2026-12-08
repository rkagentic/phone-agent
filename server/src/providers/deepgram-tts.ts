import type { TextToSpeech } from './types.js';

/**
 * Deepgram Aura text-to-speech over REST, one request per sentence, reading the response body
 * as a stream so the first audio bytes can be forwarded before synthesis finishes.
 *
 * Request shape (POST /v1/speak, JSON body {"text": ...}, query model/encoding/sample_rate/
 * container, `Authorization: Token <key>`):
 *   https://developers.deepgram.com/reference/text-to-speech/speak-request
 * `encoding=mulaw` supports `sample_rate=8000`; `container=none` returns raw samples without a
 * WAV header (the docs recommend it for telephony):
 *   https://developers.deepgram.com/docs/tts-media-output-settings
 * Playback can begin on the first byte while the rest streams in:
 *   https://developers.deepgram.com/docs/streaming-the-audio-output
 *
 * Why REST rather than the TTS WebSocket: the WebSocket allows at most 20 Flush messages per 60
 * seconds (https://developers.deepgram.com/docs/streaming-text-to-speech), and flushing per
 * sentence for low latency could exceed that on a chatty call. Per-sentence REST requests have no
 * such limit, reuse a keep-alive connection, and cancel cleanly with an AbortSignal on barge-in.
 */
export interface DeepgramTtsOptions {
  apiKey: string;
  model: string;
  /** Override for tests. */
  baseUrl?: string;
}

export class DeepgramTextToSpeech implements TextToSpeech {
  readonly name = 'deepgram-aura';

  constructor(private readonly options: DeepgramTtsOptions) {}

  buildUrl(): string {
    const params = new URLSearchParams({
      model: this.options.model,
      encoding: 'mulaw',
      sample_rate: '8000',
      container: 'none',
    });
    return `${this.options.baseUrl ?? 'https://api.deepgram.com'}/v1/speak?${params.toString()}`;
  }

  async *synthesize(text: string, signal: AbortSignal): AsyncIterable<Buffer> {
    const res = await fetch(this.buildUrl(), {
      method: 'POST',
      headers: {
        Authorization: `Token ${this.options.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text }),
      signal,
    });
    if (!res.ok || !res.body) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Deepgram TTS failed: HTTP ${res.status} ${detail.slice(0, 200)}`);
    }
    for await (const chunk of res.body) {
      yield Buffer.from(chunk);
    }
  }
}
