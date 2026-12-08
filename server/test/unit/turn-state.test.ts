import { describe, expect, it, vi } from 'vitest';
import {
  isBargeIn,
  transition,
  TurnStateMachine,
  type TurnEvent,
  type TurnState,
} from '../../src/call/turn-state.js';

const STATES: TurnState[] = ['listening', 'thinking', 'speaking', 'interrupted', 'ended'];
const EVENTS: TurnEvent[] = [
  'RESPONSE_STARTED',
  'AUDIO_STARTED',
  'RESPONSE_SILENT',
  'PLAYBACK_FINISHED',
  'CALLER_SPEECH',
  'INTERRUPTION_HANDLED',
  'HANGUP',
];

describe('turn state machine', () => {
  it('runs a normal turn: listening -> thinking -> speaking -> listening', () => {
    const fsm = new TurnStateMachine();
    expect(fsm.state).toBe('listening');
    fsm.send('RESPONSE_STARTED');
    expect(fsm.state).toBe('thinking');
    fsm.send('AUDIO_STARTED');
    expect(fsm.state).toBe('speaking');
    fsm.send('PLAYBACK_FINISHED');
    expect(fsm.state).toBe('listening');
    expect(fsm.history.map((t) => `${t.from}>${t.to}`)).toEqual([
      'listening>thinking',
      'thinking>speaking',
      'speaking>listening',
    ]);
  });

  it('returns to listening when a reply produced no audio', () => {
    expect(transition('thinking', 'RESPONSE_SILENT')).toBe('listening');
  });

  it('barge-in while speaking: speaking -> interrupted -> listening', () => {
    const onTransition = vi.fn();
    const fsm = new TurnStateMachine(onTransition);
    fsm.send('RESPONSE_STARTED');
    fsm.send('AUDIO_STARTED');
    expect(isBargeIn(fsm.state)).toBe(true);
    expect(fsm.send('CALLER_SPEECH')?.to).toBe('interrupted');
    // Late playback marks after `clear` must not resume the old turn.
    expect(fsm.send('PLAYBACK_FINISHED')).toBeNull();
    expect(fsm.send('AUDIO_STARTED')).toBeNull();
    expect(fsm.send('INTERRUPTION_HANDLED')?.to).toBe('listening');
    expect(onTransition).toHaveBeenCalledTimes(4);
  });

  it('barge-in while thinking cancels before any audio', () => {
    expect(isBargeIn('thinking')).toBe(true);
    expect(transition('thinking', 'CALLER_SPEECH')).toBe('interrupted');
  });

  it('caller speech while already listening is not a barge-in', () => {
    expect(isBargeIn('listening')).toBe(false);
    expect(isBargeIn('interrupted')).toBe(false);
    expect(isBargeIn('ended')).toBe(false);
    const fsm = new TurnStateMachine();
    expect(fsm.send('CALLER_SPEECH')).toBeNull();
    expect(fsm.state).toBe('listening');
    expect(fsm.history).toHaveLength(0);
  });

  it('ignores events that do not apply, leaving the state unchanged', () => {
    expect(transition('listening', 'AUDIO_STARTED')).toBeNull();
    expect(transition('listening', 'PLAYBACK_FINISHED')).toBeNull();
    expect(transition('thinking', 'PLAYBACK_FINISHED')).toBeNull();
    expect(transition('thinking', 'RESPONSE_STARTED')).toBeNull();
    expect(transition('speaking', 'RESPONSE_STARTED')).toBeNull();
    expect(transition('interrupted', 'RESPONSE_STARTED')).toBeNull();
  });

  it('HANGUP ends the call from every live state, and ended absorbs everything', () => {
    for (const s of STATES.filter((x) => x !== 'ended'))
      expect(transition(s, 'HANGUP')).toBe('ended');
    for (const e of EVENTS) expect(transition('ended', e)).toBeNull();
  });

  it('every transition leads to a known state', () => {
    for (const s of STATES) {
      for (const e of EVENTS) {
        const next = transition(s, e);
        if (next !== null) expect(STATES).toContain(next);
      }
    }
  });
});
