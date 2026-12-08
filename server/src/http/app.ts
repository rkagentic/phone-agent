import { createServer, type IncomingMessage, type Server } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { Duplex } from 'node:stream';
import express, { type NextFunction, type Request, type Response } from 'express';
import { WebSocketServer } from 'ws';
import type { Clock } from '../business/clock.js';
import type { CallSession } from '../call/call-session.js';
import type { AppConfig } from '../config.js';
import { AppointmentsRepository } from '../db/appointments-repo.js';
import { CallsRepository } from '../db/calls-repo.js';
import { CallEventBus } from '../db/events.js';
import type { Database } from '../db/mongo.js';
import { summarize, toDto, toSummary, type CallDto, type CallSummaryDto } from '../db/types.js';
import type { Logger } from '../logger.js';
import type { Providers } from '../providers/index.js';
import { handleMediaStream } from '../twilio/media-stream.js';
import {
  buildConnectTwiml,
  isValidTwilioSignature,
  rejectTwiml,
  streamToken,
} from '../twilio/webhook.js';
import { SseChannel } from './sse.js';

export const VOICE_WEBHOOK_PATH = '/twilio/voice';
export const MEDIA_STREAM_PATH = '/twilio/media';

export interface AppDeps {
  config: AppConfig;
  db: Database;
  providers: Providers;
  clock: Clock;
  logger: Logger;
}

export interface AppServer {
  server: Server;
  bus: CallEventBus;
  sessions: Set<CallSession>;
  listen(port: number, host: string): Promise<number>;
  close(): Promise<void>;
}

export function createAppServer(deps: AppDeps): AppServer {
  const { config, logger } = deps;
  const bus = new CallEventBus();
  const calls = new CallsRepository(deps.db.collections.calls);
  const appointments = new AppointmentsRepository(deps.db.collections);
  const sessions = new Set<CallSession>();

  const app = express();
  app.disable('x-powered-by');

  // ------------------------------------------------------------------ Twilio voice webhook
  app.post(VOICE_WEBHOOK_PATH, express.urlencoded({ extended: false }), (req, res) => {
    const params = formParams(req.body);
    const base = config.publicUrl ?? requestOrigin(req);
    if (config.twilioAuthToken) {
      const url = `${base}${req.originalUrl}`;
      if (
        !isValidTwilioSignature(config.twilioAuthToken, url, params, req.get('x-twilio-signature'))
      ) {
        logger.warn({ url }, 'rejected webhook with an invalid Twilio signature');
        res.status(403).type('text/plain').send('invalid signature');
        return;
      }
    }
    const callSid = params.CallSid;
    if (!callSid) {
      res.status(400).type('text/xml').send(rejectTwiml('Missing call information.'));
      return;
    }
    const streamUrl = `${base.replace(/^http/, 'ws')}${MEDIA_STREAM_PATH}`;
    const parameters: Record<string, string> = {
      token: streamToken(config.streamTokenSecret, callSid),
    };
    if (params.From) parameters.from = params.From;
    if (params.To) parameters.to = params.To;
    res.type('text/xml').send(buildConnectTwiml(streamUrl, parameters));
  });

  // ------------------------------------------------------------------ dashboard API
  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      providerMode: deps.providers.mode,
      providers: {
        stt: deps.providers.stt.name,
        llm: deps.providers.llm.name,
        tts: deps.providers.tts.name,
      },
      activeCalls: sessions.size,
    });
  });

  const api = express.Router();
  if (config.dashboardBasicAuth) api.use(basicAuth(config.dashboardBasicAuth));

  api.get('/calls', async (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    res.json((await calls.list(limit)).map(toSummary));
  });

  api.get('/calls/stream', (req, res) => {
    const channel = new SseChannel<CallSummaryDto>(req, res, 'call-summary', 100, () => {
      bus.off('call', listener);
    });
    const listener = (call: CallDto) => {
      channel.push(call.id, summarize(call));
    };
    bus.on('call', listener);
  });

  api.get('/calls/:id', async (req, res) => {
    const doc = await calls.get(req.params.id);
    if (!doc) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json(toDto(doc));
  });

  api.get('/calls/:id/stream', async (req, res) => {
    const id = req.params.id;
    const doc = await calls.get(id);
    if (!doc) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const channel = new SseChannel<CallDto>(req, res, 'call', 100, () => {
      bus.off('call', listener);
    });
    const listener = (call: CallDto) => {
      if (call.id === id) channel.push(id, call);
    };
    bus.on('call', listener);
    channel.sendNow(toDto(doc));
  });

  app.use('/api', api);

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    logger.error({ err }, 'request failed');
    if (!res.headersSent) res.status(500).json({ error: 'internal_error' });
  });

  // ------------------------------------------------------------------ media stream WebSocket
  const server = createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (path !== MEDIA_STREAM_PATH) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      handleMediaStream(ws, {
        config,
        providers: deps.providers,
        calls,
        appointments,
        bus,
        clock: deps.clock,
        logger,
        sessions,
      });
    });
  });

  return {
    server,
    bus,
    sessions,
    listen: (port, host) =>
      new Promise((resolve) => {
        server.listen(port, host, () => {
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : port);
        });
      }),
    close: async () => {
      await Promise.all([...sessions].map((s) => s.end('server_shutdown', 'failed')));
      for (const client of wss.clients) client.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

function formParams(body: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (body && typeof body === 'object') {
    for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
    }
  }
  return out;
}

/** Origin as the client saw it (honours a tunnel/proxy's X-Forwarded-* headers). */
function requestOrigin(req: Request): string {
  const proto = req.get('x-forwarded-proto')?.split(',')[0]?.trim() ?? req.protocol;
  const host = req.get('x-forwarded-host') ?? req.get('host') ?? 'localhost';
  return `${proto}://${host}`;
}

function basicAuth(creds: { user: string; password: string }) {
  const expected = Buffer.from(
    `Basic ${Buffer.from(`${creds.user}:${creds.password}`).toString('base64')}`,
  );
  return (req: Request, res: Response, next: NextFunction) => {
    const given = Buffer.from(req.get('authorization') ?? '');
    if (given.length === expected.length && timingSafeEqual(given, expected)) {
      next();
      return;
    }
    res
      .set('WWW-Authenticate', 'Basic realm="phone-agent"')
      .status(401)
      .json({ error: 'unauthorized' });
  };
}
