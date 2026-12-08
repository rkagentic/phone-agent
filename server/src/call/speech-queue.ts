import { Framer } from '../audio/mulaw.js';
import type { TextToSpeech } from '../providers/types.js';
import { isAborted } from '../util/async.js';

export interface SpeechQueueHooks {
  /** First audio byte of the turn came back from TTS. */
  onFirstByte(): void;
  /** A 20 ms frame is ready to send to Twilio. */
  onFrame(frame: Buffer): void;
  /** All audio for one sentence was handed to `onFrame`. */
  onSentenceSent(text: string): void;
}

/**
 * Synthesises sentences strictly in order (the caller must hear them in order) while the LLM keeps
 * streaming. Each sentence starts as soon as the previous one has been fully received; TTS runs
 * faster than real time, so Twilio's playback buffer stays ahead of the caller.
 *
 * Errors are captured rather than left as rejected promises between `enqueue` and `drain`, so a
 * TTS failure mid-turn cannot become an unhandled rejection; `drain` rethrows the first one.
 */
export class SpeechQueue {
  private chain: Promise<void> = Promise.resolve();
  private failure: Error | null = null;
  private sawFirstByte = false;

  constructor(
    private readonly tts: TextToSpeech,
    private readonly signal: AbortSignal,
    private readonly hooks: SpeechQueueHooks,
  ) {}

  enqueue(text: string): void {
    this.chain = this.chain
      .then(() => this.speak(text))
      .catch((err: unknown) => {
        this.failure ??= err instanceof Error ? err : new Error(String(err));
      });
  }

  /** Resolves when every queued sentence has been sent (or the queue was aborted). */
  async drain(): Promise<void> {
    await this.chain;
    if (this.failure !== null && !this.signal.aborted) throw this.failure;
  }

  private async speak(text: string): Promise<void> {
    if (this.signal.aborted || this.failure !== null) return;
    const framer = new Framer();
    for await (const chunk of this.tts.synthesize(text, this.signal)) {
      if (isAborted(this.signal)) return;
      if (!this.sawFirstByte && chunk.length > 0) {
        this.sawFirstByte = true;
        this.hooks.onFirstByte();
      }
      for (const frame of framer.push(chunk)) this.hooks.onFrame(frame);
    }
    if (isAborted(this.signal)) return;
    for (const frame of framer.flush()) this.hooks.onFrame(frame);
    this.hooks.onSentenceSent(text);
  }
}
