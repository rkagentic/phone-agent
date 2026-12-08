import { performance } from 'node:perf_hooks';
import type { CallRecorder } from '../db/calls-repo.js';
import type { CallStatus } from '../db/types.js';
import type { Logger } from '../logger.js';
import type {
  Conversation,
  LanguageModel,
  SpeechToText,
  SttSessionContext,
  SttStream,
  TextToSpeech,
  ToolCall,
  ToolOutcome,
  ToolSpec,
} from '../providers/types.js';
import { SentenceChunker } from '../text/sentence-chunker.js';
import type { AudioSink } from '../twilio/messages.js';
import { SpeechQueue } from './speech-queue.js';
import { isBargeIn, TurnStateMachine, type TurnState } from './turn-state.js';

export const REFUSAL_LINE =
  "Sorry, I can't help with that over the phone. Is there anything else I can do for you?";
export const APOLOGY_LINE = "Sorry, I'm having trouble right now. Could you say that again?";

export interface CallSessionDeps {
  sink: AudioSink;
  recorder: CallRecorder;
  stt: SpeechToText;
  llm: LanguageModel;
  tts: TextToSpeech;
  tools: { specs: ToolSpec[]; run(call: ToolCall): Promise<ToolOutcome> };
  systemPrompt: string;
  greeting: string;
  logger: Logger;
}

interface SentenceState {
  text: string;
  mark: string;
  played: boolean;
}

interface ActiveTurn {
  index: number;
  kind: 'greeting' | 'caller';
  controller: AbortController;
  /** performance.now() at the turn's reference point (see TurnMetrics). */
  t0: number;
  /** Everything the model has produced for this turn. */
  generated: string;
  sentences: SentenceState[];
  audioStarted: boolean;
  endMark: string | null;
  error: string | null;
}

interface ResponseInput {
  kind: 'greeting' | 'caller';
  text: string;
  t0: number;
  endOfSpeechAt: Date | null;
}

/**
 * One phone call: wires Twilio audio to STT, utterances to the LLM, LLM text to TTS, and TTS
 * audio back to Twilio, under the turn state machine. Handles barge-in and records transcript,
 * tool calls, interruptions and per-turn latency through the CallRecorder.
 */
export class CallSession {
  private readonly fsm: TurnStateMachine;
  private readonly conversation: Conversation;
  private stt: SttStream | null = null;
  private turn: ActiveTurn | null = null;
  private nextTurnIndex = 0;
  private ended = false;

  constructor(
    private readonly deps: CallSessionDeps,
    private readonly context: SttSessionContext,
  ) {
    this.fsm = new TurnStateMachine((t) => {
      deps.recorder.setState(t.to);
      deps.logger.debug({ from: t.from, to: t.to, event: t.event }, 'turn state');
    });
    this.conversation = deps.llm.startConversation({
      system: deps.systemPrompt,
      tools: deps.tools.specs,
    });
  }

  get state(): TurnState {
    return this.fsm.state;
  }

  async start(): Promise<void> {
    this.stt = await this.deps.stt.connect(
      {
        onSpeechStarted: () => {
          this.onCallerSpeech();
        },
        onUtterance: (text) => {
          this.onUtterance(text);
        },
        onError: (err) => {
          this.deps.logger.error({ err }, 'speech-to-text error');
        },
      },
      this.context,
    );
    void this.respond({
      kind: 'greeting',
      text: this.deps.greeting,
      t0: performance.now(),
      endOfSpeechAt: null,
    });
  }

  /** Inbound caller audio (8 kHz μ-law). */
  onAudio(audio: Buffer): void {
    if (!this.ended) this.stt?.send(audio);
  }

  /** Twilio echoed a mark: playback reached that point (or the buffer was cleared). */
  onMark(name: string): void {
    const turn = this.turn;
    if (!turn) return; // marks from an interrupted turn arrive after `clear`; ignore them
    const sentence = turn.sentences.find((s) => s.mark === name);
    if (sentence) {
      sentence.played = true;
      return;
    }
    if (name === turn.endMark) this.completeTurn(turn);
  }

  async end(reason: string, status: CallStatus = 'completed'): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    if (this.turn) {
      this.turn.controller.abort();
      this.turn = null;
    }
    this.fsm.send('HANGUP');
    try {
      await this.stt?.close();
    } catch (err) {
      this.deps.logger.warn({ err }, 'closing speech-to-text failed');
    }
    this.deps.recorder.end(status, reason);
    await this.deps.recorder.flush();
  }

  private onCallerSpeech(): void {
    if (!this.ended && isBargeIn(this.fsm.state)) this.bargeIn();
  }

  private onUtterance(text: string): void {
    if (this.ended) return;
    const t0 = performance.now();
    const endOfSpeechAt = new Date();
    // An utterance can arrive without a prior speech-start signal (e.g. a short reply).
    if (isBargeIn(this.fsm.state)) this.bargeIn();
    this.deps.recorder.addTranscript({
      turn: this.nextTurnIndex,
      role: 'caller',
      text,
      at: endOfSpeechAt,
    });
    void this.respond({ kind: 'caller', text, t0, endOfSpeechAt });
  }

  /**
   * Barge-in: stop Twilio playback, cancel the LLM and TTS streams, and tell the model what the
   * caller actually heard (sentences whose marks Twilio had echoed before the clear).
   */
  private bargeIn(): void {
    const turn = this.turn;
    const state = this.fsm.state;
    if (state !== 'thinking' && state !== 'speaking') return;
    this.fsm.send('CALLER_SPEECH');
    this.deps.sink.sendClear();
    if (turn) {
      turn.controller.abort();
      this.turn = null;
      const heard = turn.sentences
        .filter((s) => s.played)
        .map((s) => s.text)
        .join(' ');
      const generated = turn.generated.trim();
      const { recorder } = this.deps;
      this.conversation.noteInterruption(heard);
      recorder.addInterruption({
        turn: turn.index,
        at: new Date(),
        state,
        heardText: heard,
        generatedText: generated,
      });
      recorder.addTranscript({
        turn: turn.index,
        role: 'agent',
        text: heard,
        at: new Date(),
        interrupted: true,
        generatedText: generated,
      });
      recorder.finishTurn(turn.index, 'interrupted', generated);
    }
    this.fsm.send('INTERRUPTION_HANDLED');
  }

  private async respond(input: ResponseInput): Promise<void> {
    const { recorder, logger } = this.deps;
    const turn: ActiveTurn = {
      index: this.nextTurnIndex++,
      kind: input.kind,
      controller: new AbortController(),
      t0: input.t0,
      generated: '',
      sentences: [],
      audioStarted: false,
      endMark: null,
      error: null,
    };
    const { signal } = turn.controller;
    this.turn = turn;
    this.fsm.send('RESPONSE_STARTED');
    recorder.startTurn({
      index: turn.index,
      kind: input.kind,
      callerText: input.kind === 'caller' ? input.text : null,
      startedAt: new Date(),
      endOfSpeechAt: input.endOfSpeechAt,
    });

    try {
      if (input.kind === 'greeting') {
        turn.generated = input.text;
        await this.speak(turn, [input.text]);
      } else {
        await this.generateAndSpeak(turn, input.text);
      }
    } catch (err) {
      if (signal.aborted) return;
      turn.error = err instanceof Error ? err.message : String(err);
      logger.error({ err, turn: turn.index }, 'turn failed');
      try {
        await this.speak(turn, [APOLOGY_LINE]);
      } catch (apologyErr) {
        logger.error({ err: apologyErr }, 'could not speak the apology either');
      }
    }

    if (signal.aborted || this.turn !== turn) return; // interrupted or call ended
    if (!turn.audioStarted) {
      this.turn = null;
      recorder.finishTurn(
        turn.index,
        turn.error ? 'failed' : 'silent',
        turn.generated.trim(),
        turn.error ?? undefined,
      );
      this.fsm.send('RESPONSE_SILENT');
      return;
    }
    // Completion is signalled by Twilio echoing this mark once playback has caught up.
    turn.endMark = `t${turn.index}-end`;
    this.deps.sink.sendMark(turn.endMark);
  }

  private async generateAndSpeak(turn: ActiveTurn, userText: string): Promise<void> {
    const { signal } = turn.controller;
    const queue = this.createQueue(turn);
    const chunker = new SentenceChunker();
    const enqueue = (sentences: string[]) => {
      for (const s of sentences) queue.enqueue(s);
    };

    const events = this.conversation.reply(userText, {
      signal,
      runTool: (call) => this.runTool(turn, call),
    });
    for await (const event of events) {
      if (signal.aborted) break;
      if (event.type === 'text') {
        this.deps.recorder.markTurn(turn.index, 'llmFirstTokenMs', performance.now() - turn.t0);
        turn.generated += event.text;
        enqueue(chunker.push(event.text));
      } else if (event.stopReason === 'refusal') {
        enqueue(chunker.flush());
        turn.generated += ` ${REFUSAL_LINE}`;
        queue.enqueue(REFUSAL_LINE);
      }
    }
    if (!signal.aborted) enqueue(chunker.flush());
    await queue.drain();
  }

  private async speak(turn: ActiveTurn, sentences: string[]): Promise<void> {
    const queue = this.createQueue(turn);
    for (const s of sentences) queue.enqueue(s);
    await queue.drain();
  }

  private createQueue(turn: ActiveTurn): SpeechQueue {
    const { recorder, sink } = this.deps;
    return new SpeechQueue(this.deps.tts, turn.controller.signal, {
      onFirstByte: () => {
        recorder.markTurn(turn.index, 'ttsFirstByteMs', performance.now() - turn.t0);
      },
      onFrame: (frame) => {
        if (turn.controller.signal.aborted || this.turn !== turn) return;
        sink.sendMedia(frame);
        if (!turn.audioStarted) {
          turn.audioStarted = true;
          recorder.markTurn(turn.index, 'firstAudioSentMs', performance.now() - turn.t0);
          this.fsm.send('AUDIO_STARTED');
        }
      },
      onSentenceSent: (text) => {
        if (turn.controller.signal.aborted || this.turn !== turn) return;
        const mark = `t${turn.index}-s${turn.sentences.length}`;
        turn.sentences.push({ text, mark, played: false });
        sink.sendMark(mark);
        recorder.setTurnText(turn.index, turn.sentences.map((s) => s.text).join(' '));
      },
    });
  }

  private completeTurn(turn: ActiveTurn): void {
    this.turn = null;
    const spoken = turn.sentences.map((s) => s.text).join(' ');
    const { recorder } = this.deps;
    recorder.addTranscript({ turn: turn.index, role: 'agent', text: spoken, at: new Date() });
    recorder.finishTurn(
      turn.index,
      turn.error ? 'failed' : 'completed',
      spoken,
      turn.error ?? undefined,
    );
    this.fsm.send('PLAYBACK_FINISHED');
  }

  private async runTool(turn: ActiveTurn, call: ToolCall): Promise<ToolOutcome> {
    const startedAt = new Date();
    const t = performance.now();
    const outcome = await this.deps.tools.run(call);
    this.deps.recorder.addToolCall({
      turn: turn.index,
      id: call.id,
      name: call.name,
      input: call.input,
      output: outcome.output,
      isError: outcome.isError,
      startedAt,
      durationMs: Math.round(performance.now() - t),
    });
    return outcome;
  }
}
