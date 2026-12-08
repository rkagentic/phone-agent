import type { Call, CallSummary, TurnRecord } from '../app/core/models';

export function turn(
  index: number,
  metrics: [number | null, number | null, number | null],
  overrides: Partial<TurnRecord> = {},
): TurnRecord {
  const [llmFirstTokenMs, ttsFirstByteMs, firstAudioSentMs] = metrics;
  return {
    index,
    kind: index === 0 ? 'greeting' : 'caller',
    callerText: index === 0 ? null : `utterance ${index}`,
    agentText: `reply ${index}`,
    startedAt: '2026-12-08T15:00:00.000Z',
    endedAt: '2026-12-08T15:00:02.000Z',
    outcome: 'completed',
    metrics: {
      endOfSpeechAt: index === 0 ? null : '2026-12-08T15:00:00.000Z',
      llmFirstTokenMs,
      ttsFirstByteMs,
      firstAudioSentMs,
    },
    ...overrides,
  };
}

export function makeCall(overrides: Partial<Call> = {}): Call {
  return {
    id: 'c1',
    callSid: 'CA0001',
    streamSid: 'MZ0001',
    from: '+15550100',
    to: '+15550199',
    status: 'completed',
    providerMode: 'fake',
    providers: { stt: 'fake-stt', llm: 'fake-llm', tts: 'fake-tts' },
    state: 'ended',
    startedAt: '2026-12-08T15:00:00.000Z',
    endedAt: '2026-12-08T15:01:05.000Z',
    endReason: 'stop',
    transcript: [
      { turn: 0, role: 'agent', text: 'Thanks for calling.', at: '2026-12-08T15:00:01.000Z' },
      { turn: 1, role: 'caller', text: 'Any slots?', at: '2026-12-08T15:00:05.000Z' },
      {
        turn: 1,
        role: 'agent',
        text: 'Let me check what we have.',
        at: '2026-12-08T15:00:08.000Z',
        interrupted: true,
        generatedText: 'Let me check what we have. We have 10 am free.',
      },
    ],
    toolCalls: [
      {
        turn: 1,
        id: 'toolu_1',
        name: 'find_available_slots',
        input: { date: '2026-12-09', service: 'tune_up' },
        output: { slots: ['10:00', '10:30'] },
        isError: false,
        startedAt: '2026-12-08T15:00:06.000Z',
        durationMs: 12,
      },
    ],
    interruptions: [
      {
        turn: 1,
        at: '2026-12-08T15:00:08.000Z',
        state: 'speaking',
        heardText: 'Let me check what we have.',
        generatedText: 'Let me check what we have. We have 10 am free.',
      },
    ],
    turns: [turn(0, [null, 40, 45]), turn(1, [300, 520, 530], { outcome: 'interrupted' })],
    handoff: null,
    ...overrides,
  };
}

export function makeSummary(overrides: Partial<CallSummary> = {}): CallSummary {
  return {
    id: 'c1',
    callSid: 'CA0001',
    from: '+15550100',
    status: 'completed',
    state: 'ended',
    providerMode: 'live',
    startedAt: '2026-12-08T15:00:00.000Z',
    endedAt: '2026-12-08T15:01:05.000Z',
    turnCount: 3,
    interruptionCount: 1,
    toolCallCount: 2,
    handoff: false,
    ...overrides,
  };
}
