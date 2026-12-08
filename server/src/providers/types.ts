/**
 * Provider interfaces. The call pipeline only depends on these; real adapters (Deepgram,
 * Anthropic) and deterministic fakes (tests, demos) implement them.
 */

// ---------------------------------------------------------------------------------------------
// Speech-to-text
// ---------------------------------------------------------------------------------------------

export interface SttHandlers {
  /** The caller started talking (fired at most once per utterance). Drives barge-in. */
  onSpeechStarted(): void;
  /** Running transcript of the utterance in progress (not final). */
  onInterim?(text: string): void;
  /** The caller finished an utterance (endpointing / utterance-end). */
  onUtterance(text: string): void;
  onError(error: Error): void;
}

export interface SttStream {
  /** 8 kHz μ-law audio from the caller, as received from Twilio. */
  send(audio: Buffer): void;
  close(): Promise<void>;
}

export interface SttSessionContext {
  callSid: string;
  /** Custom parameters from the Twilio `start` message. */
  customParameters: Record<string, string>;
}

export interface SpeechToText {
  readonly name: string;
  connect(handlers: SttHandlers, context: SttSessionContext): Promise<SttStream>;
}

// ---------------------------------------------------------------------------------------------
// Language model
// ---------------------------------------------------------------------------------------------

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema (object) for the tool input. */
  inputSchema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface ToolOutcome {
  output: unknown;
  /** True for invalid arguments or a failed tool; domain outcomes ("slot taken") are not errors. */
  isError: boolean;
}

export type ToolRunner = (call: ToolCall) => Promise<ToolOutcome>;

export type LlmEvent =
  /** A fragment of speakable reply text. */
  | { type: 'text'; text: string }
  /** The reply is complete. `refusal` means the model declined and no reply should be trusted. */
  | { type: 'done'; stopReason: string };

export interface Conversation {
  /**
   * Stream the agent's reply to one caller utterance. Tool calls are executed through `runTool`
   * and fed back to the model inside this call. Aborting `signal` stops generation promptly; the
   * iterator then ends without a `done` event.
   */
  reply(
    userText: string,
    options: { signal: AbortSignal; runTool: ToolRunner },
  ): AsyncIterable<LlmEvent>;
  /** The caller cut the agent off; `heardText` is what they actually heard before the cut. */
  noteInterruption(heardText: string): void;
}

export interface LanguageModel {
  readonly name: string;
  startConversation(options: { system: string; tools: ToolSpec[] }): Conversation;
}

// ---------------------------------------------------------------------------------------------
// Text-to-speech
// ---------------------------------------------------------------------------------------------

export interface TextToSpeech {
  readonly name: string;
  /** Synthesize one chunk of text as 8 kHz μ-law audio (no header), streamed as it is produced. */
  synthesize(text: string, signal: AbortSignal): AsyncIterable<Buffer>;
}
