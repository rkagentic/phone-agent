import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import { FRAME_BYTES, silence, tone } from '../../src/audio/mulaw.js';
import type { TwilioOutbound } from '../../src/twilio/messages.js';
import { twilioSignature } from '../../src/twilio/webhook.js';
import { rawDataToString } from '../../src/util/async.js';

/**
 * A stand-in for Twilio, for tests and the local smoke script. It does what Twilio does on an
 * inbound call, using the documented message shapes
 * (https://www.twilio.com/docs/voice/media-streams/websocket-messages):
 *
 * 1. POSTs the voice webhook and reads `<Connect><Stream url>` + `<Parameter>`s from the TwiML.
 * 2. Opens the stream WebSocket and sends `connected` and `start`.
 * 3. Sends caller audio as `media` frames (20 ms of 8 kHz μ-law each).
 * 4. "Plays" received audio in simulated time and echoes each `mark` once the audio queued before
 *    it has played; on `clear` it drops queued audio and echoes pending marks immediately.
 */

export interface DialOptions {
  baseUrl: string;
  callSid?: string;
  from?: string;
  to?: string;
  /** Added to the `start` message's customParameters (e.g. `fakeUtterances` for the fake STT). */
  extraParameters?: Record<string, string>;
  /** Simulated playback speed relative to real time. */
  playbackSpeed?: number;
  /** When the server validates signatures, sign the webhook with this auth token. */
  authToken?: string;
}

type QueueItem = { kind: 'audio'; ms: number } | { kind: 'mark'; name: string };

export class FakeTwilioClient {
  readonly received: TwilioOutbound[] = [];
  readonly echoedMarks: string[] = [];
  readonly streamSid: string;
  private readonly queue: QueueItem[] = [];
  private paused = false;
  private pumping = false;
  private seq = 1;
  private chunk = 0;
  private closed = false;

  private constructor(
    private readonly ws: WebSocket,
    readonly callSid: string,
    private readonly playbackSpeed: number,
  ) {
    this.streamSid = `MZ${callSid.slice(2)}`;
    ws.on('message', (data) => {
      this.onMessage(rawDataToString(data));
    });
    ws.on('close', () => {
      this.closed = true;
    });
  }

  static async dial(options: DialOptions): Promise<FakeTwilioClient> {
    const callSid =
      options.callSid ?? `CA${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`;
    const params: Record<string, string> = {
      AccountSid: 'ACfake00000000000000000000000000',
      CallSid: callSid,
      From: options.from ?? '+15550100',
      To: options.to ?? '+15550199',
      CallStatus: 'ringing',
      Direction: 'inbound',
    };
    const webhookUrl = `${options.baseUrl}/twilio/voice`;
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
    if (options.authToken) {
      headers['x-twilio-signature'] = twilioSignature(options.authToken, webhookUrl, params);
    }
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers,
      body: new URLSearchParams(params).toString(),
    });
    if (!res.ok) throw new Error(`voice webhook returned HTTP ${res.status}`);
    const twiml = await res.text();

    const streamUrl = /<Stream url="([^"]+)"/.exec(twiml)?.[1];
    if (!streamUrl) throw new Error(`no <Stream> in TwiML:\n${twiml}`);
    const parameters: Record<string, string> = {};
    for (const m of twiml.matchAll(/<Parameter name="([^"]+)" value="([^"]*)"/g)) {
      parameters[unescapeXml(m[1] ?? '')] = unescapeXml(m[2] ?? '');
    }

    // Twilio requires wss://; a local http server is reached over plain ws://.
    const wsUrl = options.baseUrl.startsWith('https')
      ? unescapeXml(streamUrl)
      : unescapeXml(streamUrl).replace(/^wss:/, 'ws:');
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => {
        resolve();
      });
      ws.once('error', reject);
    });

    const client = new FakeTwilioClient(ws, callSid, options.playbackSpeed ?? 20);
    client.send({ event: 'connected', protocol: 'Call', version: '1.0.0' });
    client.send({
      event: 'start',
      sequenceNumber: String(client.seq++),
      streamSid: client.streamSid,
      start: {
        accountSid: params.AccountSid,
        streamSid: client.streamSid,
        callSid,
        tracks: ['inbound'],
        mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 },
        customParameters: { ...parameters, ...options.extraParameters },
      },
    });
    return client;
  }

  // ------------------------------------------------------------------ caller side

  /** Send μ-law audio as 20 ms media frames. */
  async sendAudio(audio: Buffer): Promise<void> {
    for (let off = 0; off < audio.length; off += FRAME_BYTES) {
      const frame = audio.subarray(off, off + FRAME_BYTES);
      this.send({
        event: 'media',
        sequenceNumber: String(this.seq++),
        streamSid: this.streamSid,
        media: {
          track: 'inbound',
          chunk: String(++this.chunk),
          timestamp: String(this.chunk * 20),
          payload: frame.toString('base64'),
        },
      });
      if (this.chunk % 25 === 0) await sleep(0); // let the server breathe
    }
  }

  /** "Speak": a loud tone the fake STT detects as speech, then enough silence to end the turn. */
  async say(ms = 600): Promise<void> {
    await this.sendAudio(tone(300, ms, 8000));
    await this.sendAudio(silence(400));
  }

  hangup(): void {
    if (this.closed) return;
    this.send({
      event: 'stop',
      sequenceNumber: String(this.seq++),
      streamSid: this.streamSid,
      stop: { accountSid: 'ACfake00000000000000000000000000', callSid: this.callSid },
    });
    this.ws.close();
  }

  // ------------------------------------------------------------------ playback simulation

  /** Stop echoing marks (audio stays queued), e.g. to hold the agent in `speaking`. */
  pausePlayback(): void {
    this.paused = true;
  }

  resumePlayback(): void {
    this.paused = false;
    void this.pump();
  }

  /** While paused: play everything up to and including mark `name`. */
  playThrough(name: string): void {
    const idx = this.queue.findIndex((q) => q.kind === 'mark' && q.name === name);
    if (idx === -1) throw new Error(`mark ${name} is not queued`);
    for (const item of this.queue.splice(0, idx + 1)) {
      if (item.kind === 'mark') this.echoMark(item.name);
    }
  }

  get mediaFrames(): Buffer[] {
    return this.received
      .filter((m): m is Extract<TwilioOutbound, { event: 'media' }> => m.event === 'media')
      .map((m) => Buffer.from(m.media.payload, 'base64'));
  }

  get marks(): string[] {
    return this.received
      .filter((m): m is Extract<TwilioOutbound, { event: 'mark' }> => m.event === 'mark')
      .map((m) => m.mark.name);
  }

  get clears(): number {
    return this.received.filter((m) => m.event === 'clear').length;
  }

  async waitFor(condition: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await sleep(5);
    }
  }

  private onMessage(raw: string): void {
    const msg = JSON.parse(raw) as TwilioOutbound;
    this.received.push(msg);
    if (msg.event === 'media') {
      this.queue.push({ kind: 'audio', ms: Buffer.from(msg.media.payload, 'base64').length / 8 });
    } else if (msg.event === 'mark') {
      this.queue.push({ kind: 'mark', name: msg.mark.name });
    } else {
      // clear: drop buffered audio, return pending marks right away.
      for (const item of this.queue.splice(0)) {
        if (item.kind === 'mark') this.echoMark(item.name);
      }
    }
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.paused && this.queue.length > 0) {
        let ms = 0;
        while (this.queue[0]?.kind === 'audio') {
          const item = this.queue.shift();
          if (item?.kind === 'audio') ms += item.ms;
        }
        if (ms > 0) await sleep(ms / this.playbackSpeed);
        if (this.isPaused()) break;
        const next = this.queue[0];
        if (next?.kind === 'mark') {
          this.queue.shift();
          this.echoMark(next.name);
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  /** Read through a call: `paused` can change while the pump awaits. */
  private isPaused(): boolean {
    return this.paused;
  }

  private echoMark(name: string): void {
    this.echoedMarks.push(name);
    this.send({
      event: 'mark',
      sequenceNumber: String(this.seq++),
      streamSid: this.streamSid,
      mark: { name },
    });
  }

  private send(message: Record<string, unknown>): void {
    if (!this.closed && this.ws.readyState === WebSocket.OPEN)
      this.ws.send(JSON.stringify(message));
  }
}

function unescapeXml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}
