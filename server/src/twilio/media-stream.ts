import type { WebSocket } from 'ws';
import type { Clock } from '../business/clock.js';
import { CallSession } from '../call/call-session.js';
import { buildSystemPrompt, GREETING } from '../call/prompt.js';
import type { AppConfig } from '../config.js';
import type { AppointmentsRepository } from '../db/appointments-repo.js';
import { CallRecorder, type CallsRepository } from '../db/calls-repo.js';
import type { CallEventBus } from '../db/events.js';
import type { Logger } from '../logger.js';
import type { Providers } from '../providers/index.js';
import { rawDataToString } from '../util/async.js';
import { executeTool, toolSpecs } from '../tools/registry.js';
import { parseInbound, TwilioAudioSink, type TwilioStart } from './messages.js';
import { isValidStreamToken } from './webhook.js';

export interface MediaStreamDeps {
  config: AppConfig;
  providers: Providers;
  calls: CallsRepository;
  appointments: AppointmentsRepository;
  bus: CallEventBus;
  clock: Clock;
  logger: Logger;
  sessions: Set<CallSession>;
}

/** Audio received before the session is ready is buffered, up to ~10 s. */
const MAX_PENDING_FRAMES = 500;

/**
 * Handles one Twilio Media Streams WebSocket (one call). Message flow per
 * https://www.twilio.com/docs/voice/media-streams/websocket-messages:
 * `connected` -> `start` -> `media`* / `mark`* / `dtmf`* -> `stop`.
 */
export function handleMediaStream(ws: WebSocket, deps: MediaStreamDeps): void {
  let log = deps.logger.child({ component: 'media-stream' });
  let session: CallSession | null = null;
  let starting = false;
  let ending: Promise<void> | null = null;
  const pending: Buffer[] = [];

  const end = (reason: string): Promise<void> => {
    ending ??= (async () => {
      if (session) {
        await session.end(reason);
        deps.sessions.delete(session);
      }
      log.info({ reason }, 'call ended');
    })().catch((err: unknown) => {
      log.error({ err }, 'error while ending call');
    });
    return ending;
  };

  const start = async (msg: TwilioStart) => {
    const { callSid, customParameters = {} } = msg.start;
    log = log.child({ callSid });
    if (!isValidStreamToken(deps.config.streamTokenSecret, callSid, customParameters.token)) {
      log.warn('rejecting media stream with a missing or invalid token');
      ws.close(1008, 'invalid stream token');
      return;
    }

    const sink = new TwilioAudioSink((m) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
    }, msg.streamSid);

    const { providers } = deps;
    const recorder = await CallRecorder.create(deps.calls, deps.bus, log, {
      callSid,
      streamSid: msg.streamSid,
      from: customParameters.from ?? null,
      to: customParameters.to ?? null,
      providerMode: providers.mode,
      providers: { stt: providers.stt.name, llm: providers.llm.name, tts: providers.tts.name },
    });

    const s = new CallSession(
      {
        sink,
        recorder,
        stt: providers.stt,
        llm: providers.llm,
        tts: providers.tts,
        tools: {
          specs: toolSpecs(),
          run: (call) =>
            executeTool(call.name, call.input, {
              callSid,
              timeZone: deps.config.businessTimezone,
              clock: deps.clock,
              appointments: deps.appointments,
              onHandoff: (reason) => {
                recorder.setHandoff(reason);
              },
            }),
        },
        systemPrompt: buildSystemPrompt(deps.clock, deps.config.businessTimezone),
        greeting: GREETING,
        logger: log,
      },
      { callSid, customParameters },
    );
    await s.start();
    if (ending) {
      // The caller hung up while the session was starting.
      await s.end('stop');
      return;
    }
    session = s;
    deps.sessions.add(s);
    log.info({ callId: recorder.id, providerMode: providers.mode }, 'call started');
    for (const audio of pending.splice(0)) s.onAudio(audio);
  };

  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    const msg = parseInbound(rawDataToString(data));
    if (!msg) {
      log.warn('ignoring an unrecognised message');
      return;
    }
    switch (msg.event) {
      case 'connected':
        break;
      case 'start':
        if (starting) return;
        starting = true;
        start(msg).catch((err: unknown) => {
          log.error({ err }, 'could not start call session');
          ws.close(1011, 'session start failed');
        });
        break;
      case 'media': {
        if (msg.media.track && msg.media.track !== 'inbound') return;
        const audio = Buffer.from(msg.media.payload, 'base64');
        if (session) session.onAudio(audio);
        else if (pending.length < MAX_PENDING_FRAMES) pending.push(audio);
        break;
      }
      case 'mark':
        session?.onMark(msg.mark.name);
        break;
      case 'dtmf':
        log.debug({ digit: msg.dtmf.digit }, 'dtmf');
        break;
      case 'stop':
        void end('stop');
        break;
    }
  });

  ws.on('close', () => {
    void end('socket_closed');
  });
  ws.on('error', (err) => {
    log.warn({ err }, 'media stream socket error');
  });
}
