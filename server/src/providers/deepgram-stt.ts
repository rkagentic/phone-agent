import WebSocket from 'ws';
import { z } from 'zod';
import type { Logger } from '../logger.js';
import { rawDataToString } from '../util/async.js';
import type { SpeechToText, SttHandlers, SttSessionContext, SttStream } from './types.js';

/**
 * Deepgram live streaming speech-to-text over WebSocket.
 *
 * API reference (endpoint, query parameters, message schemas):
 *   https://developers.deepgram.com/reference/speech-to-text/listen-streaming
 * Auth header `Authorization: Token <key>`: https://developers.deepgram.com/docs/authenticating
 * is_final / speech_final semantics and buffering finals into an utterance:
 *   https://developers.deepgram.com/docs/understand-endpointing-interim-results
 * UtteranceEnd (needs interim_results=true, utterance_end_ms >= 1000, ignore last_word_end=-1):
 *   https://developers.deepgram.com/docs/utterance-end
 * Combining the two ("trigger on speech_final=true, ignore a following UtteranceEnd; trigger on
 * an UtteranceEnd with no preceding speech_final"):
 *   https://developers.deepgram.com/docs/understanding-end-of-speech-detection
 * CloseStream: https://developers.deepgram.com/docs/close-stream
 */

const ResultsSchema = z.object({
  type: z.literal('Results'),
  is_final: z.boolean().optional(),
  speech_final: z.boolean().optional(),
  channel: z.object({
    alternatives: z.array(z.object({ transcript: z.string() })).min(1),
  }),
});

const UtteranceEndSchema = z.object({
  type: z.literal('UtteranceEnd'),
  last_word_end: z.number().optional(),
});

const ServerMessageSchema = z.discriminatedUnion('type', [
  ResultsSchema,
  UtteranceEndSchema,
  z.object({ type: z.literal('Metadata') }).loose(),
  z.object({ type: z.literal('SpeechStarted') }).loose(),
  z.object({ type: z.literal('Error') }).loose(),
]);

export interface DeepgramSttOptions {
  apiKey: string;
  model: string;
  endpointingMs: number;
  utteranceEndMs: number;
  /** Minimum words in a transcript before we report the caller as speaking (barge-in). */
  bargeInMinWords: number;
  logger: Logger;
  /** Override for tests. */
  baseUrl?: string;
}

export class DeepgramSpeechToText implements SpeechToText {
  readonly name = 'deepgram';

  constructor(private readonly options: DeepgramSttOptions) {}

  buildUrl(): string {
    const params = new URLSearchParams({
      model: this.options.model,
      encoding: 'mulaw',
      sample_rate: '8000',
      channels: '1',
      language: 'en',
      punctuate: 'true',
      smart_format: 'true',
      interim_results: 'true',
      endpointing: String(this.options.endpointingMs),
      utterance_end_ms: String(this.options.utteranceEndMs),
    });
    return `${this.options.baseUrl ?? 'wss://api.deepgram.com'}/v1/listen?${params.toString()}`;
  }

  connect(handlers: SttHandlers, context: SttSessionContext): Promise<SttStream> {
    const log = this.options.logger.child({ provider: 'deepgram-stt', callSid: context.callSid });
    const ws = new WebSocket(this.buildUrl(), {
      headers: { Authorization: `Token ${this.options.apiKey}` },
    });
    const tracker = new UtteranceTracker(handlers, this.options.bargeInMinWords);
    const queued: Buffer[] = [];
    let lastAudioAt = Date.now();

    // Twilio streams audio continuously (silence included), so the socket rarely idles; the
    // KeepAlive message from the API reference covers gaps anyway.
    const keepAlive = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN && Date.now() - lastAudioAt > 5000) {
        ws.send(JSON.stringify({ type: 'KeepAlive' }));
      }
    }, 5000);
    keepAlive.unref();

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let json: unknown;
      try {
        json = JSON.parse(rawDataToString(data));
      } catch {
        log.warn('non-JSON message from Deepgram');
        return;
      }
      const parsed = ServerMessageSchema.safeParse(json);
      if (!parsed.success) return; // unknown message types are ignored on purpose
      const msg = parsed.data;
      if (msg.type === 'Results') tracker.onResults(msg);
      else if (msg.type === 'UtteranceEnd') tracker.onUtteranceEnd(msg.last_word_end);
      else if (msg.type === 'Error')
        handlers.onError(new Error(`Deepgram error: ${JSON.stringify(msg)}`));
    });

    ws.on('error', (err) => {
      handlers.onError(err);
    });

    return new Promise<SttStream>((resolve, reject) => {
      ws.once('open', () => {
        for (const chunk of queued.splice(0)) ws.send(chunk);
        resolve({
          send(audio: Buffer) {
            lastAudioAt = Date.now();
            if (ws.readyState === WebSocket.OPEN) ws.send(audio);
          },
          async close() {
            clearInterval(keepAlive);
            if (ws.readyState !== WebSocket.OPEN) return;
            ws.send(JSON.stringify({ type: 'CloseStream' }));
            await new Promise<void>((done) => {
              const timer = setTimeout(() => {
                ws.terminate();
                done();
              }, 2000);
              ws.once('close', () => {
                clearTimeout(timer);
                done();
              });
            });
          },
        });
      });
      ws.once('unexpected-response', (_req, res) => {
        clearInterval(keepAlive);
        reject(new Error(`Deepgram STT handshake failed: HTTP ${res.statusCode ?? '?'}`));
      });
      ws.once('close', () => {
        clearInterval(keepAlive);
      });
    });
  }
}

/**
 * Turns Deepgram `Results` / `UtteranceEnd` messages into utterance events. Exported for tests.
 */
export class UtteranceTracker {
  private finals: string[] = [];
  private lastInterim = '';
  private speechReported = false;

  constructor(
    private readonly handlers: SttHandlers,
    private readonly bargeInMinWords: number,
  ) {}

  onResults(msg: z.infer<typeof ResultsSchema>): void {
    const transcript = msg.channel.alternatives[0]?.transcript.trim() ?? '';
    if (transcript) {
      const words = [...this.finals, transcript].join(' ').split(/\s+/).filter(Boolean).length;
      if (!this.speechReported && words >= this.bargeInMinWords) {
        this.speechReported = true;
        this.handlers.onSpeechStarted();
      }
    }

    if (msg.is_final) {
      if (transcript) this.finals.push(transcript);
      this.lastInterim = '';
    } else {
      this.lastInterim = transcript;
      if (transcript) this.handlers.onInterim?.([...this.finals, transcript].join(' '));
    }

    if (msg.speech_final) this.emit();
  }

  onUtteranceEnd(lastWordEnd: number | undefined): void {
    if (lastWordEnd === -1) return; // already finalised; see the UtteranceEnd docs
    this.emit();
  }

  private emit(): void {
    const text = [...this.finals, this.lastInterim].join(' ').replace(/\s+/g, ' ').trim();
    this.finals = [];
    this.lastInterim = '';
    this.speechReported = false;
    if (text) this.handlers.onUtterance(text);
  }
}
