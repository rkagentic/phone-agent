import { ObjectId, type Collection } from 'mongodb';
import type { TurnState } from '../call/turn-state.js';
import type { ProviderMode } from '../config.js';
import type { Logger } from '../logger.js';
import type { CallEventBus } from './events.js';
import {
  toDto,
  type CallDoc,
  type CallStatus,
  type InterruptionRecord,
  type ToolCallRecord,
  type TranscriptEntry,
  type TurnMetrics,
  type TurnOutcome,
  type TurnRecord,
} from './types.js';

export class CallsRepository {
  constructor(private readonly calls: Collection<CallDoc>) {}

  async list(limit = 50): Promise<CallDoc[]> {
    return this.calls.find().sort({ startedAt: -1 }).limit(limit).toArray();
  }

  async get(id: string): Promise<CallDoc | null> {
    if (!ObjectId.isValid(id)) return null;
    return this.calls.findOne({ _id: new ObjectId(id) });
  }

  async insert(doc: CallDoc): Promise<void> {
    await this.calls.insertOne(doc);
  }

  /** Replace the stored document. Returns false if no document has this id. */
  async replace(id: ObjectId, body: Omit<CallDoc, '_id'>): Promise<boolean> {
    const res = await this.calls.replaceOne({ _id: id }, body);
    return res.matchedCount === 1;
  }

  /** Calls left "in-progress" by a previous process can never finish; mark them failed. */
  async failOrphans(): Promise<number> {
    const res = await this.calls.updateMany(
      { status: 'in-progress' },
      {
        $set: {
          status: 'failed',
          state: 'ended',
          endReason: 'server_restart',
          endedAt: new Date(),
        },
      },
    );
    return res.modifiedCount;
  }
}

export interface NewCall {
  callSid: string;
  streamSid: string;
  from: string | null;
  to: string | null;
  providerMode: ProviderMode;
  providers: CallDoc['providers'];
}

/**
 * Holds the live document for one call. Every change is applied in memory, published to SSE
 * subscribers immediately, and written to MongoDB. Writes are serialised and coalesced: while one
 * write is in flight further changes only mark the document dirty, so the database sees at most
 * one pending replace per call and never an out-of-order one.
 */
export class CallRecorder {
  private writing: Promise<void> | null = null;
  private dirty = false;

  private constructor(
    readonly doc: CallDoc,
    private readonly repo: CallsRepository,
    private readonly bus: CallEventBus,
    private readonly logger: Logger,
  ) {}

  static async create(
    repo: CallsRepository,
    bus: CallEventBus,
    logger: Logger,
    call: NewCall,
  ): Promise<CallRecorder> {
    const doc: CallDoc = {
      _id: new ObjectId(),
      ...call,
      status: 'in-progress',
      state: 'listening',
      startedAt: new Date(),
      endedAt: null,
      endReason: null,
      transcript: [],
      toolCalls: [],
      interruptions: [],
      turns: [],
      handoff: null,
    };
    await repo.insert(doc);
    const recorder = new CallRecorder(doc, repo, bus, logger);
    bus.publish(toDto(doc));
    return recorder;
  }

  get id(): string {
    return this.doc._id.toHexString();
  }

  setState(state: TurnState): void {
    this.doc.state = state;
    this.changed();
  }

  startTurn(
    turn: Omit<TurnRecord, 'endedAt' | 'outcome' | 'agentText' | 'metrics'> & {
      endOfSpeechAt: Date | null;
    },
  ): void {
    const { endOfSpeechAt, ...rest } = turn;
    this.doc.turns.push({
      ...rest,
      agentText: '',
      endedAt: null,
      outcome: 'in-progress',
      metrics: {
        endOfSpeechAt,
        llmFirstTokenMs: null,
        ttsFirstByteMs: null,
        firstAudioSentMs: null,
      },
    });
    this.changed();
  }

  /** Record a latency mark once (first occurrence wins). */
  markTurn(index: number, key: Exclude<keyof TurnMetrics, 'endOfSpeechAt'>, ms: number): void {
    const turn = this.turn(index);
    if (!turn || turn.metrics[key] !== null) return;
    turn.metrics[key] = Math.max(0, Math.round(ms));
    this.changed();
  }

  /** Live text of a turn still in progress (updated per sentence, for the dashboard). */
  setTurnText(index: number, agentText: string): void {
    const turn = this.turn(index);
    if (!turn || turn.outcome !== 'in-progress' || turn.agentText === agentText) return;
    turn.agentText = agentText;
    this.changed();
  }

  finishTurn(index: number, outcome: TurnOutcome, agentText: string, error?: string): void {
    const turn = this.turn(index);
    if (!turn || turn.outcome !== 'in-progress') return;
    turn.outcome = outcome;
    turn.agentText = agentText;
    turn.endedAt = new Date();
    if (error) turn.error = error;
    this.changed();
  }

  addTranscript(entry: TranscriptEntry): void {
    this.doc.transcript.push(entry);
    this.changed();
  }

  addToolCall(record: ToolCallRecord): void {
    this.doc.toolCalls.push(record);
    this.changed();
  }

  addInterruption(record: InterruptionRecord): void {
    this.doc.interruptions.push(record);
    this.changed();
  }

  setHandoff(reason: string): void {
    this.doc.handoff = { reason, at: new Date() };
    this.changed();
  }

  end(status: CallStatus, reason: string): void {
    if (this.doc.status !== 'in-progress') return;
    for (const turn of this.doc.turns) {
      if (turn.outcome === 'in-progress') {
        turn.outcome = 'failed';
        turn.endedAt = new Date();
        turn.error = `call ended (${reason})`;
      }
    }
    this.doc.status = status;
    this.doc.state = 'ended';
    this.doc.endReason = reason;
    this.doc.endedAt = new Date();
    this.changed();
  }

  /** Resolves once every change so far is in MongoDB. */
  async flush(): Promise<void> {
    while (this.writing) await this.writing;
  }

  private turn(index: number): TurnRecord | undefined {
    return this.doc.turns.find((t) => t.index === index);
  }

  private changed(): void {
    this.bus.publish(toDto(this.doc));
    if (this.writing) {
      this.dirty = true;
      return;
    }
    this.writing = this.writeLoop().finally(() => {
      this.writing = null;
    });
  }

  private async writeLoop(): Promise<void> {
    do {
      this.dirty = false;
      try {
        // Clone the body only: structuredClone would turn the ObjectId into a plain object.
        const { _id, ...body } = this.doc;
        const found = await this.repo.replace(_id, structuredClone(body));
        if (!found) this.logger.warn({ callId: this.id }, 'call document missing; update dropped');
      } catch (err) {
        this.logger.error({ err, callId: this.id }, 'failed to persist call');
      }
    } while (this.isDirty());
  }

  /** Set by `changed()` while a write is awaited; read through a call to avoid narrowing. */
  private isDirty(): boolean {
    return this.dirty;
  }
}
