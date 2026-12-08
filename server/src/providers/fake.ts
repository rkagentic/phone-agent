import { setTimeout as sleep } from 'node:timers/promises';
import { decodeMulaw, FRAME_BYTES, rms, tone } from '../audio/mulaw.js';
import { openingHours } from '../business/booking.js';
import { addDays, localNow, type Clock } from '../business/clock.js';
import type { ServiceId } from '../business/shop.js';
import type {
  Conversation,
  LanguageModel,
  LlmEvent,
  SpeechToText,
  SttHandlers,
  SttSessionContext,
  SttStream,
  TextToSpeech,
  ToolRunner,
} from './types.js';
import { isAborted } from '../util/async.js';

/*
 * FAKE PROVIDERS — for tests and offline demos only. They never call a network service and their
 * output is scripted. The server logs a warning at startup, `/api/health` reports
 * `providerMode: "fake"`, every call stores `providerMode: "fake"`, and the dashboard labels
 * those calls. Select them with PROVIDER_MODE=fake.
 */

// ---------------------------------------------------------------------------------------------
// Fake STT: energy-based voice activity detection + a script of utterance texts
// ---------------------------------------------------------------------------------------------

export interface FakeSttOptions {
  /** RMS level (16-bit PCM) at or above which a 20 ms frame counts as speech. */
  threshold?: number;
  /** Consecutive voiced frames before speech is reported (barge-in trigger). */
  startFrames?: number;
  /** Consecutive silent frames after speech that end an utterance. */
  endFrames?: number;
  /** Default script when the call provides none. */
  utterances?: string[];
}

/**
 * Detects "speech" (any loud audio, e.g. a test tone) in the caller's μ-law audio and, when it
 * ends, reports the next utterance from a script. The script comes from the Twilio `start`
 * custom parameter `fakeUtterances` (a JSON array of strings) or from the constructor.
 */
export class FakeSpeechToText implements SpeechToText {
  readonly name = 'fake-stt';

  constructor(private readonly options: FakeSttOptions = {}) {}

  connect(handlers: SttHandlers, context: SttSessionContext): Promise<SttStream> {
    const threshold = this.options.threshold ?? 500;
    const startFrames = this.options.startFrames ?? 3;
    const endFrames = this.options.endFrames ?? 15;
    const script = parseScript(context.customParameters.fakeUtterances) ?? [
      ...(this.options.utterances ?? []),
    ];
    let voiced = 0;
    let silent = 0;
    let inSpeech = false;

    const onFrame = (frame: Buffer) => {
      const loud = rms(decodeMulaw(frame)) >= threshold;
      if (!inSpeech) {
        voiced = loud ? voiced + 1 : 0;
        if (voiced >= startFrames) {
          inSpeech = true;
          silent = 0;
          handlers.onSpeechStarted();
        }
        return;
      }
      silent = loud ? 0 : silent + 1;
      if (silent >= endFrames) {
        inSpeech = false;
        voiced = 0;
        handlers.onUtterance(script.shift() ?? '(unscripted speech)');
      }
    };

    return Promise.resolve({
      send(audio: Buffer) {
        for (let off = 0; off < audio.length; off += FRAME_BYTES) {
          onFrame(audio.subarray(off, off + FRAME_BYTES));
        }
      },
      close: () => Promise.resolve(),
    });
  }
}

function parseScript(raw: string | undefined): string[] | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.map(String) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Fake TTS: a tone whose length is proportional to the text
// ---------------------------------------------------------------------------------------------

export interface FakeTtsOptions {
  msPerChar?: number;
  chunkMs?: number;
  /** Delay before the first chunk (stands in for synthesis latency). */
  firstByteDelayMs?: number;
  chunkDelayMs?: number;
}

export class FakeTextToSpeech implements TextToSpeech {
  readonly name = 'fake-tts';

  constructor(private readonly options: FakeTtsOptions = {}) {}

  async *synthesize(text: string, signal: AbortSignal): AsyncIterable<Buffer> {
    const msPerChar = this.options.msPerChar ?? 40;
    const chunkBytes = Math.round((this.options.chunkMs ?? 200) * 8);
    const audio = tone(220, Math.min(10_000, Math.max(200, text.length * msPerChar)), 3000);
    await sleep(this.options.firstByteDelayMs ?? 10, undefined, { signal });
    for (let off = 0; off < audio.length; off += chunkBytes) {
      if (signal.aborted) return;
      yield audio.subarray(off, off + chunkBytes);
      await sleep(this.options.chunkDelayMs ?? 2, undefined, { signal });
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Fake LLM: keyword rules that call the real tools
// ---------------------------------------------------------------------------------------------

export interface FakeLlmOptions {
  clock: Clock;
  timeZone: string;
  tokenDelayMs?: number;
}

interface Plan {
  preamble?: string;
  tool?: { name: string; input: Record<string, unknown> };
  respond(output: unknown, isError: boolean): string;
}

export class FakeLanguageModel implements LanguageModel {
  readonly name = 'fake-llm';

  constructor(private readonly options: FakeLlmOptions) {}

  startConversation(): FakeConversation {
    return new FakeConversation(this.options);
  }
}

export class FakeConversation implements Conversation {
  readonly interruptions: string[] = [];
  private toolSeq = 0;

  constructor(private readonly options: FakeLlmOptions) {}

  noteInterruption(heardText: string): void {
    this.interruptions.push(heardText);
  }

  async *reply(
    userText: string,
    { signal, runTool }: { signal: AbortSignal; runTool: ToolRunner },
  ): AsyncIterable<LlmEvent> {
    const plan = this.plan(userText);
    if (plan.preamble) yield* this.say(plan.preamble, signal);
    let output: unknown = null;
    let isError = false;
    if (plan.tool) {
      if (signal.aborted) return;
      const outcome = await runTool({ id: `fake_tool_${++this.toolSeq}`, ...plan.tool });
      output = outcome.output;
      isError = outcome.isError;
    }
    if (isAborted(signal)) return;
    yield* this.say(plan.respond(output, isError), signal);
    if (!isAborted(signal)) yield { type: 'done', stopReason: 'end_turn' };
  }

  private async *say(text: string, signal: AbortSignal): AsyncIterable<LlmEvent> {
    for (const word of text.split(/(?<= )/)) {
      if (signal.aborted) return;
      yield { type: 'text', text: word };
      try {
        await sleep(this.options.tokenDelayMs ?? 3, undefined, { signal });
      } catch {
        return;
      }
    }
  }

  private nextOpenDate(): string {
    let date = addDays(localNow(this.options.clock(), this.options.timeZone).date, 1);
    while (!openingHours(date)) date = addDays(date, 1);
    return date;
  }

  private plan(userText: string): Plan {
    const text = userText.toLowerCase();
    const service = detectService(text);

    if (/\b(person|human|someone|staff|manager)\b/.test(text)) {
      return {
        preamble: 'Sure, let me arrange that. ',
        tool: { name: 'transfer_to_human', input: { reason: `Caller asked: ${userText}` } },
        respond: () => "I've asked a member of the team to call you back today. Anything else?",
      };
    }

    if (/\b(book|reserve|schedule)\b/.test(text)) {
      const name = /(?:my name is|name's|under the name)\s+([A-Za-z]+(?:\s+[A-Za-z]+)?)/i.exec(
        userText,
      )?.[1];
      if (!name) return { respond: () => 'I can book that. What name should I put it under?' };
      const startTime = parseTime(text) ?? '10:00';
      return {
        preamble: 'Let me book that for you. ',
        tool: {
          name: 'book_appointment',
          input: {
            service,
            date: this.nextOpenDate(),
            start_time: startTime,
            customer_name: name,
          },
        },
        respond: (output, isError) => {
          if (isError) return 'Sorry, something went wrong with that booking.';
          const o = output as {
            booked: boolean;
            weekday?: string;
            start_time?: string;
            reference?: string;
            alternatives?: string[];
          };
          if (o.booked) {
            return `You're booked in on ${o.weekday ?? ''} at ${o.start_time ?? ''}. Your reference is ${o.reference ?? ''}.`;
          }
          const alts = o.alternatives ?? [];
          return alts.length
            ? `Sorry, ${startTime} is already taken. I could do ${alts.join(' or ')} instead. Would one of those work?`
            : `Sorry, there is nothing free that day.`;
        },
      };
    }

    if (/\b(slots?|available|availability|free|appointment)\b/.test(text)) {
      return {
        preamble: 'Let me check what we have. ',
        tool: { name: 'find_available_slots', input: { service, date: this.nextOpenDate() } },
        respond: (output) => {
          const o = output as { weekday?: string; slots?: string[] };
          const slots = o.slots ?? [];
          if (slots.length === 0) return 'Sorry, that day is fully booked.';
          return `On ${o.weekday ?? 'that day'} the earliest time is ${slots[0] ?? ''}. I also have ${slots.slice(1, 4).join(', ')}. There are later times in the afternoon as well. Would you like me to book one of those?`;
        },
      };
    }

    if (/\b(hours?|open|close|closing)\b/.test(text)) {
      return {
        preamble: 'Let me check our hours. ',
        tool: { name: 'get_opening_hours', input: {} },
        respond: (output) => {
          const today = (output as { today?: { open: boolean; opens?: string; closes?: string } })
            .today;
          const first = today?.open
            ? `Today we're open from ${today.opens ?? ''} until ${today.closes ?? ''}.`
            : "We're closed today.";
          return `${first} On Saturdays we open from ten until four, and we're closed on Sundays.`;
        },
      };
    }

    if (/\b(bye|goodbye|thanks|thank you)\b/.test(text)) {
      return { respond: () => 'Thanks for calling Northgate Cycle Works. Goodbye!' };
    }

    return {
      respond: () =>
        'I can help with opening hours, available times, or booking a service. What would you like to do?',
    };
  }
}

function detectService(text: string): ServiceId {
  if (/\b(flat|puncture|tyre|tire)\b/.test(text)) return 'flat_repair';
  if (/\b(full service|overhaul)\b/.test(text)) return 'full_service';
  return 'tune_up';
}

function parseTime(text: string): string | null {
  const m = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?(?=\W|$)/.exec(text);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] ?? '00';
  const suffix = m[3]?.replace(/\./g, '');
  if (suffix === 'pm' && hour < 12) hour += 12;
  if (suffix === 'am' && hour === 12) hour = 0;
  if (hour > 23) return null;
  return `${String(hour).padStart(2, '0')}:${minute}`;
}
