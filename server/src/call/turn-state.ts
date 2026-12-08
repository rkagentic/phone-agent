/**
 * Explicit turn state machine for one call.
 *
 *   listening ──RESPONSE_STARTED──▶ thinking ──AUDIO_STARTED──▶ speaking
 *       ▲                              │  │                        │
 *       │◀────────RESPONSE_SILENT──────┘  │                        │
 *       │◀────────────────PLAYBACK_FINISHED───────────────────────┘
 *       │                                 │ CALLER_SPEECH          │ CALLER_SPEECH
 *       │                                 ▼                        ▼
 *       └──────INTERRUPTION_HANDLED──── interrupted ◀──────────────┘
 *
 *   any state ──HANGUP──▶ ended (absorbing)
 *
 * The reducer is pure so it can be tested exhaustively; `TurnStateMachine` adds a history.
 */

export type TurnState = 'listening' | 'thinking' | 'speaking' | 'interrupted' | 'ended';

export type TurnEvent =
  /** The agent begins producing a reply (caller finished an utterance, or the greeting). */
  | 'RESPONSE_STARTED'
  /** The first outbound audio frame for the reply was sent to Twilio. */
  | 'AUDIO_STARTED'
  /** The reply finished without producing any audio. */
  | 'RESPONSE_SILENT'
  /** Twilio echoed the reply's final mark: the caller has heard all of it. */
  | 'PLAYBACK_FINISHED'
  /** The caller started speaking. A barge-in when the agent is thinking or speaking. */
  | 'CALLER_SPEECH'
  /** In-flight LLM/TTS work was cancelled and Twilio's buffer cleared. */
  | 'INTERRUPTION_HANDLED'
  /** Call ended (Twilio `stop`, socket closed, or error). */
  | 'HANGUP';

const TABLE: Record<TurnState, Partial<Record<TurnEvent, TurnState>>> = {
  listening: {
    RESPONSE_STARTED: 'thinking',
    HANGUP: 'ended',
  },
  thinking: {
    AUDIO_STARTED: 'speaking',
    RESPONSE_SILENT: 'listening',
    CALLER_SPEECH: 'interrupted',
    HANGUP: 'ended',
  },
  speaking: {
    PLAYBACK_FINISHED: 'listening',
    CALLER_SPEECH: 'interrupted',
    HANGUP: 'ended',
  },
  interrupted: {
    INTERRUPTION_HANDLED: 'listening',
    HANGUP: 'ended',
  },
  ended: {},
};

/** Next state, or `null` when the event does not apply in `state` (ignored). */
export function transition(state: TurnState, event: TurnEvent): TurnState | null {
  return TABLE[state][event] ?? null;
}

/** True when caller speech in `state` should cancel the agent (barge-in). */
export function isBargeIn(state: TurnState): boolean {
  return transition(state, 'CALLER_SPEECH') === 'interrupted';
}

export interface Transition {
  from: TurnState;
  to: TurnState;
  event: TurnEvent;
  at: Date;
}

export class TurnStateMachine {
  private current: TurnState = 'listening';
  readonly history: Transition[] = [];

  constructor(private readonly onTransition?: (t: Transition) => void) {}

  get state(): TurnState {
    return this.current;
  }

  /** Apply an event. Returns the transition, or `null` if the event was ignored. */
  send(event: TurnEvent): Transition | null {
    const next = transition(this.current, event);
    if (next === null) return null;
    const t: Transition = { from: this.current, to: next, event, at: new Date() };
    this.current = next;
    this.history.push(t);
    this.onTransition?.(t);
    return t;
  }
}
