import { z } from 'zod';

/**
 * Twilio Media Streams WebSocket messages, bidirectional stream.
 * Schema source: https://www.twilio.com/docs/voice/media-streams/websocket-messages
 *
 * Twilio -> server: connected, start, media, dtmf, mark, stop. Every message after `connected`
 * carries `streamSid` and a string `sequenceNumber`. Audio is always audio/x-mulaw, 8000 Hz,
 * mono; `media.payload` is base64 with no file header.
 * Server -> Twilio: media (audio to play), mark (notify when playback reaches this point),
 * clear (drop buffered audio; Twilio then returns any pending marks).
 */

const ConnectedSchema = z.object({
  event: z.literal('connected'),
  protocol: z.string().optional(),
  version: z.string().optional(),
});

const StartSchema = z.object({
  event: z.literal('start'),
  sequenceNumber: z.string().optional(),
  streamSid: z.string(),
  start: z.object({
    accountSid: z.string().optional(),
    streamSid: z.string(),
    callSid: z.string(),
    tracks: z.array(z.string()).optional(),
    mediaFormat: z
      .object({ encoding: z.string(), sampleRate: z.number(), channels: z.number() })
      .optional(),
    customParameters: z.record(z.string(), z.string()).optional(),
  }),
});

const MediaSchema = z.object({
  event: z.literal('media'),
  sequenceNumber: z.string().optional(),
  streamSid: z.string(),
  media: z.object({
    track: z.string().optional(),
    chunk: z.string().optional(),
    timestamp: z.string().optional(),
    payload: z.string(),
  }),
});

const MarkSchema = z.object({
  event: z.literal('mark'),
  sequenceNumber: z.string().optional(),
  streamSid: z.string(),
  mark: z.object({ name: z.string() }),
});

const DtmfSchema = z.object({
  event: z.literal('dtmf'),
  streamSid: z.string(),
  dtmf: z.object({ track: z.string().optional(), digit: z.string() }),
});

const StopSchema = z.object({
  event: z.literal('stop'),
  sequenceNumber: z.string().optional(),
  streamSid: z.string(),
  stop: z.object({ accountSid: z.string().optional(), callSid: z.string() }).optional(),
});

export const TwilioInboundSchema = z.discriminatedUnion('event', [
  ConnectedSchema,
  StartSchema,
  MediaSchema,
  MarkSchema,
  DtmfSchema,
  StopSchema,
]);

export type TwilioInbound = z.infer<typeof TwilioInboundSchema>;
export type TwilioStart = z.infer<typeof StartSchema>;

export type TwilioOutbound =
  | { event: 'media'; streamSid: string; media: { payload: string } }
  | { event: 'mark'; streamSid: string; mark: { name: string } }
  | { event: 'clear'; streamSid: string };

export function parseInbound(raw: string): TwilioInbound | null {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = TwilioInboundSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

/** What a call session needs to talk back to Twilio. */
export interface AudioSink {
  sendMedia(frame: Buffer): void;
  sendMark(name: string): void;
  sendClear(): void;
}

export class TwilioAudioSink implements AudioSink {
  constructor(
    private readonly send: (message: TwilioOutbound) => void,
    private readonly streamSid: string,
  ) {}

  sendMedia(frame: Buffer): void {
    this.send({
      event: 'media',
      streamSid: this.streamSid,
      media: { payload: frame.toString('base64') },
    });
  }

  sendMark(name: string): void {
    this.send({ event: 'mark', streamSid: this.streamSid, mark: { name } });
  }

  sendClear(): void {
    this.send({ event: 'clear', streamSid: this.streamSid });
  }
}
