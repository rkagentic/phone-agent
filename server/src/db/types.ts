import type { ObjectId } from 'mongodb';
import type { TurnState } from '../call/turn-state.js';
import type { ProviderMode } from '../config.js';

export type CallStatus = 'in-progress' | 'completed' | 'failed';

export interface TranscriptEntry {
  turn: number;
  role: 'caller' | 'agent';
  /** For the agent: what was spoken. If interrupted, only what the caller heard. */
  text: string;
  at: Date;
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
  startedAt: Date;
  durationMs: number;
}

export interface InterruptionRecord {
  turn: number;
  at: Date;
  /** State the agent was in when the caller barged in. */
  state: 'thinking' | 'speaking';
  heardText: string;
  generatedText: string;
}

/**
 * Per-turn latency, in milliseconds from `t0`. For caller turns `t0` is when the STT
 * end-of-utterance event arrived (the endpointing silence window happens before that); for the
 * greeting it is when the call started.
 */
export interface TurnMetrics {
  endOfSpeechAt: Date | null;
  llmFirstTokenMs: number | null;
  ttsFirstByteMs: number | null;
  firstAudioSentMs: number | null;
}

export type TurnOutcome = 'in-progress' | 'completed' | 'interrupted' | 'silent' | 'failed';

export interface TurnRecord {
  index: number;
  kind: 'greeting' | 'caller';
  callerText: string | null;
  agentText: string;
  startedAt: Date;
  endedAt: Date | null;
  outcome: TurnOutcome;
  error?: string;
  metrics: TurnMetrics;
}

export interface CallDoc {
  _id: ObjectId;
  callSid: string;
  streamSid: string;
  from: string | null;
  to: string | null;
  status: CallStatus;
  providerMode: ProviderMode;
  providers: { stt: string; llm: string; tts: string };
  state: TurnState;
  startedAt: Date;
  endedAt: Date | null;
  endReason: string | null;
  transcript: TranscriptEntry[];
  toolCalls: ToolCallRecord[];
  interruptions: InterruptionRecord[];
  turns: TurnRecord[];
  handoff: { reason: string; at: Date } | null;
}

/** JSON shape served by the API (ObjectId -> string id; Dates serialise to ISO strings). */
export type CallDto = Omit<CallDoc, '_id'> & { id: string };

export interface CallSummaryDto {
  id: string;
  callSid: string;
  from: string | null;
  status: CallStatus;
  state: TurnState;
  providerMode: ProviderMode;
  startedAt: Date;
  endedAt: Date | null;
  turnCount: number;
  interruptionCount: number;
  toolCallCount: number;
  handoff: boolean;
}

export function toDto(doc: CallDoc): CallDto {
  const { _id, ...rest } = doc;
  return { id: _id.toHexString(), ...rest };
}

export function summarize(call: CallDto): CallSummaryDto {
  return {
    id: call.id,
    callSid: call.callSid,
    from: call.from,
    status: call.status,
    state: call.state,
    providerMode: call.providerMode,
    startedAt: call.startedAt,
    endedAt: call.endedAt,
    turnCount: call.turns.filter((t) => t.kind === 'caller').length,
    interruptionCount: call.interruptions.length,
    toolCallCount: call.toolCalls.length,
    handoff: call.handoff !== null,
  };
}

export function toSummary(doc: CallDoc): CallSummaryDto {
  return summarize(toDto(doc));
}

export interface AppointmentDoc {
  reference: string;
  service: string;
  date: string;
  startTime: string;
  endTime: string;
  startMinutes: number;
  endMinutes: number;
  bay: number;
  customerName: string;
  phone: string | null;
  callSid: string | null;
  createdAt: Date;
}
