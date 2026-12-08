import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { FakeTwilioClient } from '../../scripts/lib/fake-twilio-client.js';
import { FRAME_BYTES } from '../../src/audio/mulaw.js';
import { localNow } from '../../src/business/clock.js';
import { loadConfig } from '../../src/config.js';
import { AppointmentsRepository } from '../../src/db/appointments-repo.js';
import { connectDatabase, type Database } from '../../src/db/mongo.js';
import type { CallDto, CallSummaryDto } from '../../src/db/types.js';
import { createAppServer, type AppServer } from '../../src/http/app.js';
import { silentLogger } from '../../src/logger.js';
import { FakeLanguageModel, FakeSpeechToText, FakeTextToSpeech } from '../../src/providers/fake.js';
import type { Providers } from '../../src/providers/index.js';

/**
 * End-to-end call over the real server: real HTTP + WebSocket endpoints, real MongoDB, fake
 * STT/LLM/TTS. A fake Twilio client places the call exactly as Twilio would.
 *
 * Needs MongoDB: `docker compose up -d mongo` (port 27119) or MONGODB_URI.
 */

const MONGODB_URI = process.env.MONGODB_URI ?? 'mongodb://localhost:27119';
const TZ = 'America/New_York';
// Tuesday 8 December 2026, 10:00 in New York. "Next open day" for the fake LLM is Wednesday 9th.
const FIXED_NOW = new Date('2026-12-08T15:00:00Z');
const clock = () => FIXED_NOW;
const WEDNESDAY = '2026-12-09';

const SCRIPT = [
  'What are your opening hours?',
  'Do you have any tune-up slots available?',
  'Actually, book a tune-up at 10 am. My name is Sam Lee.',
  'Please book another tune-up at 10 am, my name is Alex Kim.',
  'Can I talk to a person?',
];

let db: Database;
let app: AppServer;
let baseUrl: string;

function fakeProviders(): Providers {
  return {
    mode: 'fake',
    stt: new FakeSpeechToText(),
    llm: new FakeLanguageModel({ clock, timeZone: TZ, tokenDelayMs: 1 }),
    tts: new FakeTextToSpeech({ msPerChar: 20, firstByteDelayMs: 2, chunkDelayMs: 1 }),
  };
}

async function startApp(
  env: Record<string, string> = {},
): Promise<{ app: AppServer; url: string }> {
  const config = loadConfig({
    PROVIDER_MODE: 'fake',
    BUSINESS_TIMEZONE: TZ,
    STREAM_TOKEN_SECRET: 'integration-secret',
    LOG_LEVEL: 'silent',
    ...env,
  });
  const server = createAppServer({
    config,
    db,
    providers: fakeProviders(),
    clock,
    logger: silentLogger,
  });
  const port = await server.listen(0, '127.0.0.1');
  return { app: server, url: `http://127.0.0.1:${port}` };
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`${baseUrl}${path}`);
  expect(res.status).toBe(200);
  return (await res.json()) as T;
}

async function waitForCall(callSid: string, predicate: (c: CallDto) => boolean): Promise<CallDto> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const list = await getJson<CallSummaryDto[]>('/api/calls');
    const summary = list.find((c) => c.callSid === callSid);
    if (summary) {
      const call = await getJson<CallDto>(`/api/calls/${summary.id}`);
      if (predicate(call)) return call;
    }
    if (Date.now() > deadline) throw new Error(`call ${callSid} did not reach the expected state`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Collect SSE events from a streaming endpoint in the background. */
function subscribe(path: string): { events: { event: string; data: unknown }[]; stop: () => void } {
  const controller = new AbortController();
  const events: { event: string; data: unknown }[] = [];
  void (async () => {
    const res = await fetch(`${baseUrl}${path}`, { signal: controller.signal });
    if (!res.body) return;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      buffer += decoder.decode(chunk.value as Uint8Array, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const event = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (event && data) events.push({ event, data: JSON.parse(data) as unknown });
      }
    }
  })().catch(() => undefined);
  return {
    events,
    stop: () => {
      controller.abort();
    },
  };
}

beforeAll(async () => {
  db = await connectDatabase(MONGODB_URI, `phone_agent_it_${process.pid}_${Date.now()}`);
  ({ app, url: baseUrl } = await startApp());
});

afterAll(async () => {
  await app.close();
  await db.db.dropDatabase();
  await db.close();
});

describe('a whole call through the real server', () => {
  it('greets, answers with tools, handles barge-in, books with a conflict check, and persists everything', async () => {
    // Mechanic 0 is already booked at 10:00 on Wednesday; one mechanic remains.
    const appointments = new AppointmentsRepository(db.collections);
    const seeded = await appointments.book(
      {
        date: WEDNESDAY,
        service: 'tune_up',
        startTime: '10:00',
        customerName: 'Existing',
        phone: null,
        callSid: null,
      },
      localNow(FIXED_NOW, TZ),
    );
    expect(seeded.booked).toBe(true);

    const sse = subscribe('/api/calls/stream');
    const client = await FakeTwilioClient.dial({
      baseUrl,
      callSid: 'CAintegration0000000000000000001',
      from: '+15550100',
      extraParameters: { fakeUtterances: JSON.stringify(SCRIPT) },
      playbackSpeed: 50,
    });

    // Turn 0: greeting.
    await client.waitFor(() => client.echoedMarks.includes('t0-end'), 'greeting played');

    // Turn 1: opening hours (tool: get_opening_hours).
    await client.say();
    await client.waitFor(() => client.echoedMarks.includes('t1-end'), 'turn 1 played');

    // Turn 2: availability. Hold playback so the agent is still speaking, let the caller hear the
    // first sentence, then talk over the rest.
    client.pausePlayback();
    await client.say();
    await client.waitFor(() => client.marks.includes('t2-s1'), 'turn 2 second sentence sent');
    client.playThrough('t2-s0');
    const clearsBefore = client.clears;
    await client.say(); // barge-in; this utterance becomes turn 3
    await client.waitFor(() => client.clears === clearsBefore + 1, 'clear after barge-in');
    client.resumePlayback();

    // Turn 3: booking (succeeds on the free mechanic). Turn 4: same slot again (conflict).
    await client.waitFor(() => client.echoedMarks.includes('t3-end'), 'turn 3 played');
    await client.say();
    await client.waitFor(() => client.echoedMarks.includes('t4-end'), 'turn 4 played');

    // Turn 5: hand-off.
    await client.say();
    await client.waitFor(() => client.echoedMarks.includes('t5-end'), 'turn 5 played');
    client.hangup();

    const call = await waitForCall(client.callSid, (c) => c.status !== 'in-progress');
    sse.stop();

    // --- outbound audio and control messages
    expect(client.mediaFrames.length).toBeGreaterThan(50);
    expect(client.mediaFrames.every((f) => f.length === FRAME_BYTES)).toBe(true);
    expect(client.clears).toBe(1);
    const clearIndex = client.received.findIndex((m) => m.event === 'clear');
    const t2s1Index = client.received.findIndex(
      (m) => m.event === 'mark' && m.mark.name === 't2-s1',
    );
    expect(clearIndex).toBeGreaterThan(t2s1Index);
    expect(client.marks).not.toContain('t2-end'); // the interrupted turn never finished
    for (const t of [0, 1, 3, 4, 5]) expect(client.marks).toContain(`t${t}-end`);

    // --- call document
    expect(call).toMatchObject({
      status: 'completed',
      endReason: 'stop',
      state: 'ended',
      providerMode: 'fake',
      from: '+15550100',
      providers: { stt: 'fake-stt', llm: 'fake-llm', tts: 'fake-tts' },
    });

    // Transcript: every caller utterance in order, agent turns interleaved.
    expect(call.transcript.filter((e) => e.role === 'caller').map((e) => e.text)).toEqual(SCRIPT);
    expect(call.transcript[0]).toMatchObject({
      role: 'agent',
      turn: 0,
      text: expect.stringContaining('Northgate'),
    });

    // Interruption: during turn 2, while speaking, after the caller heard the first sentence.
    expect(call.interruptions).toHaveLength(1);
    expect(call.interruptions[0]).toMatchObject({
      turn: 2,
      state: 'speaking',
      heardText: 'Let me check what we have.',
    });
    expect(call.interruptions[0]?.generatedText.length).toBeGreaterThan(
      call.interruptions[0]?.heardText.length ?? 0,
    );
    expect(call.transcript.find((e) => e.turn === 2 && e.role === 'agent')).toMatchObject({
      interrupted: true,
      text: 'Let me check what we have.',
    });

    // Tool calls and results.
    expect(call.toolCalls.map((t) => [t.turn, t.name])).toEqual([
      [1, 'get_opening_hours'],
      [2, 'find_available_slots'],
      [3, 'book_appointment'],
      [4, 'book_appointment'],
      [5, 'transfer_to_human'],
    ]);
    expect(call.toolCalls.every((t) => !t.isError)).toBe(true);
    const [, slots, booked, conflict] = call.toolCalls;
    expect(slots?.output).toMatchObject({
      date: WEDNESDAY,
      slots: expect.arrayContaining(['09:00']),
    });
    expect(booked?.input).toMatchObject({
      date: WEDNESDAY,
      start_time: '10:00',
      customer_name: 'Sam Lee',
    });
    expect(booked?.output).toMatchObject({
      booked: true,
      start_time: '10:00',
      reference: expect.stringMatching(/^NCW-/),
    });
    expect(conflict?.output).toMatchObject({ booked: false, reason: 'slot_unavailable' });
    const alternatives = (conflict?.output as { alternatives: string[] }).alternatives;
    expect(alternatives.length).toBeGreaterThan(0);
    expect(alternatives).not.toContain('10:00');
    expect(call.handoff).toMatchObject({ reason: expect.stringContaining('person') });

    // Bookings in MongoDB: the seeded one and Sam's, on different mechanics.
    const stored = await db.collections.appointments
      .find({ date: WEDNESDAY })
      .sort({ bay: 1 })
      .toArray();
    expect(stored.map((a) => [a.customerName, a.startTime, a.bay])).toEqual([
      ['Existing', '10:00', 0],
      ['Sam Lee', '10:00', 1],
    ]);

    // Per-turn latency breakdown.
    expect(call.turns.map((t) => t.outcome)).toEqual([
      'completed',
      'completed',
      'interrupted',
      'completed',
      'completed',
      'completed',
    ]);
    for (const turn of call.turns.filter((t) => t.kind === 'caller' && t.outcome === 'completed')) {
      const m = turn.metrics;
      expect(m.endOfSpeechAt).not.toBeNull();
      expect(m.llmFirstTokenMs).toEqual(expect.any(Number));
      expect(m.ttsFirstByteMs).toEqual(expect.any(Number));
      expect(m.firstAudioSentMs).toEqual(expect.any(Number));
      expect(m.llmFirstTokenMs ?? Infinity).toBeLessThanOrEqual(m.ttsFirstByteMs ?? -1);
      expect(m.ttsFirstByteMs ?? Infinity).toBeLessThanOrEqual(m.firstAudioSentMs ?? -1);
    }
    expect(call.turns[0]?.metrics.llmFirstTokenMs).toBeNull(); // the greeting has no LLM step

    // Live updates were published over SSE.
    const summaries = sse.events
      .filter((e) => e.event === 'call-summary')
      .map((e) => e.data as CallSummaryDto)
      .filter((s) => s.callSid === client.callSid);
    expect(summaries.length).toBeGreaterThan(0);
  });

  it('streams a call document over SSE, starting with a snapshot', async () => {
    const client = await FakeTwilioClient.dial({
      baseUrl,
      extraParameters: { fakeUtterances: JSON.stringify(['thanks, bye']) },
      playbackSpeed: 50,
    });
    const started = await waitForCall(client.callSid, () => true);
    const sse = subscribe(`/api/calls/${started.id}/stream`);
    await client.waitFor(() => client.echoedMarks.includes('t0-end'), 'greeting played');
    await client.say();
    await client.waitFor(() => client.echoedMarks.includes('t1-end'), 'turn 1 played');
    client.hangup();
    await waitForCall(client.callSid, (c) => c.status === 'completed');
    await client.waitFor(
      () => sse.events.some((e) => (e.data as CallDto).status === 'completed'),
      'completed event over SSE',
    );
    sse.stop();
    expect(sse.events[0]?.event).toBe('call');
    expect((sse.events[0]?.data as CallDto).id).toBe(started.id);
  });

  it('refuses a media stream that did not come through the webhook', async () => {
    const ws = new WebSocket(`${baseUrl.replace('http', 'ws')}/twilio/media`);
    await new Promise((resolve) => {
      ws.once('open', resolve);
    });
    const closed = new Promise<number>((resolve) => {
      ws.once('close', (code) => {
        resolve(code);
      });
    });
    ws.send(JSON.stringify({ event: 'connected', protocol: 'Call', version: '1.0.0' }));
    ws.send(
      JSON.stringify({
        event: 'start',
        streamSid: 'MZforged',
        start: { streamSid: 'MZforged', callSid: 'CAforged', customParameters: { token: 'nope' } },
      }),
    );
    expect(await closed).toBe(1008);
    expect(await db.collections.calls.countDocuments({ callSid: 'CAforged' })).toBe(0);
  });

  it('returns 404 for unknown calls and reports provider mode on /api/health', async () => {
    expect((await fetch(`${baseUrl}/api/calls/000000000000000000000000`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/calls/not-an-id`)).status).toBe(404);
    expect(await getJson('/api/health')).toMatchObject({ status: 'ok', providerMode: 'fake' });
  });
});

describe('webhook signature validation and dashboard auth', () => {
  it('rejects unsigned webhooks and accepts signed ones when TWILIO_AUTH_TOKEN is set', async () => {
    const { app: secured, url } = await startApp({
      TWILIO_AUTH_TOKEN: 'test-auth-token',
      DASHBOARD_BASIC_AUTH: 'admin:secret',
    });
    try {
      const unsigned = await fetch(`${url}/twilio/voice`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'CallSid=CAx&From=%2B1555',
      });
      expect(unsigned.status).toBe(403);

      const client = await FakeTwilioClient.dial({
        baseUrl: url,
        authToken: 'test-auth-token',
        extraParameters: { fakeUtterances: '[]' },
      });
      await client.waitFor(() => client.marks.includes('t0-end'), 'greeting sent');
      client.hangup();

      expect((await fetch(`${url}/api/calls`)).status).toBe(401);
      const authed = await fetch(`${url}/api/calls`, {
        headers: { authorization: `Basic ${Buffer.from('admin:secret').toString('base64')}` },
      });
      expect(authed.status).toBe(200);
      expect((await fetch(`${url}/api/health`)).status).toBe(200);
    } finally {
      await secured.close();
    }
  });
});
