import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { APOLOGY_LINE, CallSession } from '../../src/call/call-session.js';
import { CallRecorder, type CallsRepository } from '../../src/db/calls-repo.js';
import { CallEventBus } from '../../src/db/events.js';
import { silentLogger } from '../../src/logger.js';
import { FakeTextToSpeech } from '../../src/providers/fake.js';
import type {
  Conversation,
  LanguageModel,
  LlmEvent,
  SpeechToText,
  SttHandlers,
  ToolRunner,
} from '../../src/providers/types.js';
import type { TwilioOutbound } from '../../src/twilio/messages.js';

type Script = (text: string, signal: AbortSignal, runTool: ToolRunner) => AsyncIterable<LlmEvent>;

class ScriptedLlm implements LanguageModel {
  readonly name = 'scripted';
  readonly signals: AbortSignal[] = [];
  readonly interruptions: string[] = [];
  constructor(private readonly script: Script) {}
  startConversation(): Conversation {
    return {
      reply: (text, { signal, runTool }) => {
        this.signals.push(signal);
        return this.script(text, signal, runTool);
      },
      noteInterruption: (heard) => this.interruptions.push(heard),
    };
  }
}

async function* words(text: string, signal: AbortSignal): AsyncIterable<LlmEvent> {
  for (const w of text.split(/(?<= )/)) {
    if (signal.aborted) return;
    yield { type: 'text', text: w };
    await sleep(1);
  }
  yield { type: 'done', stopReason: 'end_turn' };
}

async function setup(script: Script) {
  let handlers!: SttHandlers;
  const stt: SpeechToText = {
    name: 'test-stt',
    connect(h) {
      handlers = h;
      return Promise.resolve({ send: () => undefined, close: () => Promise.resolve() });
    },
  };
  const repo = { insert: () => Promise.resolve(), replace: () => Promise.resolve(true) };
  const recorder = await CallRecorder.create(
    repo as unknown as CallsRepository,
    new CallEventBus(),
    silentLogger,
    {
      callSid: 'CA1',
      streamSid: 'MZ1',
      from: null,
      to: null,
      providerMode: 'fake',
      providers: { stt: 'test', llm: 'test', tts: 'test' },
    },
  );
  const sent: TwilioOutbound[] = [];
  const llm = new ScriptedLlm(script);
  const session = new CallSession(
    {
      sink: {
        sendMedia: (f) =>
          sent.push({ event: 'media', streamSid: 'MZ1', media: { payload: f.toString('base64') } }),
        sendMark: (name) => sent.push({ event: 'mark', streamSid: 'MZ1', mark: { name } }),
        sendClear: () => sent.push({ event: 'clear', streamSid: 'MZ1' }),
      },
      recorder,
      stt,
      llm,
      tts: new FakeTextToSpeech({ msPerChar: 10, firstByteDelayMs: 1, chunkDelayMs: 1 }),
      tools: { specs: [], run: () => Promise.resolve({ isError: false, output: null }) },
      systemPrompt: 'S',
      greeting: 'Hello there.',
      logger: silentLogger,
    },
    { callSid: 'CA1', customParameters: {} },
  );
  await session.start();
  const marks = () => sent.filter((m) => m.event === 'mark').map((m) => m.mark.name);
  const waitFor = async (cond: () => boolean, what: string) => {
    for (let i = 0; i < 400; i++) {
      if (cond()) return;
      await sleep(5);
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  /** Echo every outstanding mark, like Twilio does after playback. */
  const playAll = () => {
    for (const m of marks()) session.onMark(m);
  };
  // Finish the greeting so each test starts in `listening`.
  await waitFor(() => marks().includes('t0-end'), 'greeting end mark');
  playAll();
  return { session, handlers: () => handlers, sent, marks, waitFor, playAll, recorder, llm };
}

describe('CallSession', () => {
  it('speaks the greeting with latency marks, then returns to listening', async () => {
    const { session, recorder, sent } = await setup(words);
    expect(session.state).toBe('listening');
    const greeting = recorder.doc.turns[0];
    expect(greeting).toMatchObject({
      kind: 'greeting',
      outcome: 'completed',
      agentText: 'Hello there.',
    });
    expect(greeting?.metrics.llmFirstTokenMs).toBeNull();
    expect(greeting?.metrics.ttsFirstByteMs).not.toBeNull();
    expect(greeting?.metrics.firstAudioSentMs).not.toBeNull();
    expect(sent.some((m) => m.event === 'clear')).toBe(false);
  });

  it('barge-in while speaking clears Twilio, aborts the LLM, and records what was heard', async () => {
    const ctx = await setup((_text, signal) =>
      words('First sentence here. Second sentence that the caller never hears. Third one.', signal),
    );
    ctx.handlers().onUtterance('Any slots tomorrow?');
    await ctx.waitFor(() => ctx.marks().includes('t1-s0'), 'first sentence mark');
    expect(ctx.session.state).toBe('speaking');
    ctx.session.onMark('t1-s0'); // Twilio finished playing sentence 1

    ctx.handlers().onSpeechStarted();

    expect(ctx.sent.at(-1)).toEqual({ event: 'clear', streamSid: 'MZ1' });
    expect(ctx.session.state).toBe('listening');
    expect(ctx.llm.signals[0]?.aborted).toBe(true);
    expect(ctx.llm.interruptions).toEqual(['First sentence here.']);
    expect(ctx.recorder.doc.interruptions).toMatchObject([
      { turn: 1, state: 'speaking', heardText: 'First sentence here.' },
    ]);
    expect(ctx.recorder.doc.turns[1]?.outcome).toBe('interrupted');
    expect(ctx.recorder.doc.transcript.at(-1)).toMatchObject({
      role: 'agent',
      text: 'First sentence here.',
      interrupted: true,
    });

    // Nothing more is sent for the cancelled turn, and its late marks are ignored.
    const before = ctx.sent.length;
    await sleep(50);
    ctx.session.onMark('t1-end');
    expect(ctx.sent.length).toBe(before);
    expect(ctx.session.state).toBe('listening');
  });

  it('barge-in while thinking cancels before any audio', async () => {
    const ctx = await setup(async function* (_text, signal) {
      await new Promise((resolve) => {
        signal.addEventListener('abort', resolve);
      });
      yield* [];
    });
    ctx.handlers().onUtterance('Hello?');
    expect(ctx.session.state).toBe('thinking');
    ctx.handlers().onSpeechStarted();
    expect(ctx.session.state).toBe('listening');
    expect(ctx.sent.at(-1)?.event).toBe('clear');
    expect(ctx.recorder.doc.interruptions[0]).toMatchObject({ state: 'thinking', heardText: '' });
  });

  it('a new utterance while speaking interrupts and starts the next turn', async () => {
    const ctx = await setup((text, signal) =>
      words(`You said ${text}. That is a long answer.`, signal),
    );
    ctx.handlers().onUtterance('one');
    await ctx.waitFor(() => ctx.session.state === 'speaking', 'speaking');
    ctx.handlers().onUtterance('two');
    expect(ctx.recorder.doc.interruptions).toHaveLength(1);
    await ctx.waitFor(() => ctx.marks().includes('t2-end'), 'turn 2 end mark');
    ctx.playAll();
    expect(ctx.session.state).toBe('listening');
    expect(ctx.recorder.doc.turns.map((t) => t.outcome)).toEqual([
      'completed',
      'interrupted',
      'completed',
    ]);
    expect(ctx.recorder.doc.turns[2]?.agentText).toBe('You said two. That is a long answer.');
    const m = ctx.recorder.doc.turns[2]?.metrics;
    expect(m?.llmFirstTokenMs).not.toBeNull();
    expect(m?.llmFirstTokenMs ?? Infinity).toBeLessThanOrEqual(m?.ttsFirstByteMs ?? -1);
    expect(m?.ttsFirstByteMs ?? Infinity).toBeLessThanOrEqual(m?.firstAudioSentMs ?? -1);
  });

  it('speaks an apology when the LLM fails, and marks the turn failed', async () => {
    const ctx = await setup(async function* () {
      await sleep(1);
      yield* [];
      throw new Error('upstream unavailable');
    });
    ctx.handlers().onUtterance('hi');
    await ctx.waitFor(() => ctx.marks().includes('t1-end'), 'apology end mark');
    ctx.playAll();
    const turn = ctx.recorder.doc.turns[1];
    expect(turn).toMatchObject({
      outcome: 'failed',
      agentText: APOLOGY_LINE,
      error: 'upstream unavailable',
    });
    expect(ctx.session.state).toBe('listening');
  });

  it('ends cleanly mid-turn', async () => {
    const ctx = await setup((_t, signal) =>
      words('A fairly long reply that will be cut off by hangup.', signal),
    );
    ctx.handlers().onUtterance('hi');
    await ctx.session.end('stop');
    expect(ctx.session.state).toBe('ended');
    expect(ctx.recorder.doc).toMatchObject({
      status: 'completed',
      endReason: 'stop',
      state: 'ended',
    });
    expect(ctx.llm.signals[0]?.aborted).toBe(true);
  });
});
