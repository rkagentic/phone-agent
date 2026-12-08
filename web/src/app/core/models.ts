/**
 * JSON shapes served by the server's dashboard API. They mirror `server/src/db/types.ts`
 * (`CallDto`, `CallSummaryDto`) with dates as ISO strings, which is how they arrive over HTTP/SSE.
 */

export type CallStatus = 'in-progress' | 'completed' | 'failed';
export type TurnState = 'listening' | 'thinking' | 'speaking' | 'interrupted' | 'ended';
export type ProviderMode = 'live' | 'fake';
export type TurnOutcome = 'in-progress' | 'completed' | 'interrupted' | 'silent' | 'failed';

export interface TranscriptEntry {
  turn: number;
  role: 'caller' | 'agent';
  /** For the agent: what was spoken. If interrupted, only what the caller heard. */
  text: string;
  at: string;
  interrupted?: boolean;
  /** For an interrupted agent turn: everything the model generated before it was cut off. */
  generatedText?: string;
}

export interface ToolCallRecord {
  turn: number;
  id: string;
  name: string;
  input: unknown;
  output: unknown;
  isError: boolean;
  startedAt: string;
  durationMs: number;
}

export interface InterruptionRecord {
  turn: number;
  at: string;
  state: 'thinking' | 'speaking';
  heardText: string;
  generatedText: string;
}

/**
 * Milliseconds from `t0`: for caller turns, when the STT end-of-utterance event arrived; for the
 * greeting, when the call started.
 */
export interface TurnMetrics {
  endOfSpeechAt: string | null;
  llmFirstTokenMs: number | null;
  ttsFirstByteMs: number | null;
  firstAudioSentMs: number | null;
}

export interface TurnRecord {
  index: number;
  kind: 'greeting' | 'caller';
  callerText: string | null;
  agentText: string;
  startedAt: string;
  endedAt: string | null;
  outcome: TurnOutcome;
  error?: string;
  metrics: TurnMetrics;
}

export interface Call {
  id: string;
  callSid: string;
  streamSid: string;
  from: string | null;
  to: string | null;
  status: CallStatus;
  providerMode: ProviderMode;
  providers: { stt: string; llm: string; tts: string };
  state: TurnState;
  startedAt: string;
  endedAt: string | null;
  endReason: string | null;
  transcript: TranscriptEntry[];
  toolCalls: ToolCallRecord[];
  interruptions: InterruptionRecord[];
  turns: TurnRecord[];
  handoff: { reason: string; at: string } | null;
}

export interface CallSummary {
  id: string;
  callSid: string;
  from: string | null;
  status: CallStatus;
  state: TurnState;
  providerMode: ProviderMode;
  startedAt: string;
  endedAt: string | null;
  turnCount: number;
  interruptionCount: number;
  toolCallCount: number;
  handoff: boolean;
}

export interface Health {
  status: 'ok';
  providerMode: ProviderMode;
  providers: { stt: string; llm: string; tts: string };
  activeCalls: number;
}
