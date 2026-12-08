/**
 * Places a scripted call against a running server (e.g. the docker compose stack) the way Twilio
 * would, including a barge-in, then checks what the server stored.
 *
 *   npm run fake-call -- --url http://localhost:4200
 *
 * The server must run with PROVIDER_MODE=fake: the script refuses to run against live providers,
 * so it can never trigger paid Deepgram or Claude requests.
 */
import { parseArgs } from 'node:util';
import type { CallDto, CallSummaryDto } from '../src/db/types.js';
import { FakeTwilioClient } from './lib/fake-twilio-client.js';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:4200' },
    auth: { type: 'string', default: process.env.DASHBOARD_BASIC_AUTH ?? '' },
    'twilio-auth-token': { type: 'string', default: process.env.TWILIO_AUTH_TOKEN ?? '' },
  },
});
const baseUrl = values.url.replace(/\/+$/, '');
const headers: Record<string, string> = values.auth
  ? { authorization: `Basic ${Buffer.from(values.auth).toString('base64')}` }
  : {};

const SCRIPT = [
  'What are your opening hours?',
  'Do you have any tune-up slots available?',
  'Actually, book a tune-up at 2 pm. My name is Sam Lee.',
  'Can I talk to a person?',
];

async function api<T>(path: string): Promise<T> {
  const res = await fetch(`${baseUrl}${path}`, { headers });
  if (!res.ok) throw new Error(`GET ${path} -> HTTP ${res.status}`);
  return (await res.json()) as T;
}

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`check failed: ${message}`);
  console.log(`  ok  ${message}`);
}

async function main(): Promise<void> {
  const health = await api<{ providerMode: string }>('/api/health');
  if (health.providerMode !== 'fake') {
    throw new Error(
      `server reports providerMode=${health.providerMode}; this script only runs against PROVIDER_MODE=fake`,
    );
  }

  console.log(`Calling ${baseUrl} (fake providers)`);
  const client = await FakeTwilioClient.dial({
    baseUrl,
    from: '+15550100',
    extraParameters: { fakeUtterances: JSON.stringify(SCRIPT) },
    playbackSpeed: 10,
    ...(values['twilio-auth-token'] ? { authToken: values['twilio-auth-token'] } : {}),
  });

  await client.waitFor(() => client.echoedMarks.includes('t0-end'), 'greeting');
  await client.say();
  await client.waitFor(() => client.echoedMarks.includes('t1-end'), 'turn 1');

  // Barge in on turn 2 after its first sentence has played.
  client.pausePlayback();
  await client.say();
  await client.waitFor(() => client.marks.includes('t2-s1'), 'turn 2 speaking');
  client.playThrough('t2-s0');
  await client.say();
  await client.waitFor(() => client.clears === 1, 'clear after barge-in');
  client.resumePlayback();

  await client.waitFor(() => client.echoedMarks.includes('t3-end'), 'turn 3');
  await client.say();
  await client.waitFor(() => client.echoedMarks.includes('t4-end'), 'turn 4');
  client.hangup();

  let call: CallDto | null = null;
  for (let i = 0; i < 100 && call?.status !== 'completed'; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const summary = (await api<CallSummaryDto[]>('/api/calls')).find(
      (c) => c.callSid === client.callSid,
    );
    if (summary) call = await api<CallDto>(`/api/calls/${summary.id}`);
  }
  if (!call) throw new Error('call not found via the API');

  console.log(`\nCall ${call.id} (${call.callSid})`);
  check(call.status === 'completed', 'call completed');
  check(call.providerMode === 'fake', 'call is labelled as fake-provider');
  check(
    client.mediaFrames.length > 0,
    `received ${client.mediaFrames.length} outbound media frames`,
  );
  check(client.clears === 1, 'server sent exactly one clear (barge-in)');
  check(
    call.interruptions.length === 1 && call.interruptions[0]?.turn === 2,
    'interruption recorded on turn 2',
  );
  check(
    JSON.stringify(call.transcript.filter((t) => t.role === 'caller').map((t) => t.text)) ===
      JSON.stringify(SCRIPT),
    'caller transcript persisted in order',
  );
  check(
    call.toolCalls.map((t) => t.name).join(',') ===
      'get_opening_hours,find_available_slots,book_appointment,transfer_to_human',
    `tool calls: ${call.toolCalls.map((t) => t.name).join(', ')}`,
  );
  check(
    call.toolCalls.every((t) => !t.isError),
    'no tool errors',
  );
  const measured = call.turns.filter(
    (t) => t.kind === 'caller' && t.outcome === 'completed' && t.metrics.firstAudioSentMs !== null,
  );
  check(measured.length === 3, 'latency metrics stored for the 3 completed caller turns');

  console.log(
    '\nTurn  outcome      llm-first-token  tts-first-byte  first-audio-sent  (ms from t0)',
  );
  for (const t of call.turns) {
    const m = t.metrics;
    const f = (v: number | null) => String(v ?? '-').padStart(15);
    console.log(
      `${String(t.index).padStart(4)}  ${t.outcome.padEnd(11)} ${f(m.llmFirstTokenMs)} ${f(m.ttsFirstByteMs)} ${f(m.firstAudioSentMs)}`,
    );
  }
  console.log('\n(Fake providers: these timings measure the pipeline only, not real STT/LLM/TTS.)');
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
