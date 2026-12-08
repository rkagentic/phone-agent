import { describe, expect, it } from 'vitest';
import { parseInbound, TwilioAudioSink, type TwilioOutbound } from '../../src/twilio/messages.js';
import {
  buildConnectTwiml,
  isValidStreamToken,
  isValidTwilioSignature,
  streamToken,
  twilioSignature,
} from '../../src/twilio/webhook.js';

describe('TwiML', () => {
  it('connects the call to a bidirectional stream and escapes parameters', () => {
    const xml = buildConnectTwiml('wss://example.test/twilio/media', {
      from: '+15550100',
      token: 'a"b<c>&',
    });
    expect(xml).toContain('<Connect>');
    expect(xml).toContain('<Stream url="wss://example.test/twilio/media">');
    expect(xml).toContain('<Parameter name="from" value="+15550100" />');
    expect(xml).toContain('<Parameter name="token" value="a&quot;b&lt;c&gt;&amp;" />');
  });
});

describe('Twilio request signature', () => {
  const url = 'https://example.test/twilio/voice';
  const params = { CallSid: 'CA123', From: '+15550100', To: '+15550199' };

  it('accepts a matching signature regardless of parameter order', () => {
    const sig = twilioSignature('token', url, params);
    const reordered = { To: params.To, CallSid: params.CallSid, From: params.From };
    expect(isValidTwilioSignature('token', url, reordered, sig)).toBe(true);
  });

  it('rejects a changed parameter, URL, token or a missing header', () => {
    const sig = twilioSignature('token', url, params);
    expect(isValidTwilioSignature('token', url, { ...params, From: '+1999' }, sig)).toBe(false);
    expect(isValidTwilioSignature('token', `${url}?x=1`, params, sig)).toBe(false);
    expect(isValidTwilioSignature('other', url, params, sig)).toBe(false);
    expect(isValidTwilioSignature('token', url, params, undefined)).toBe(false);
  });

  it('signs URL + sorted name/value pairs with HMAC-SHA1, base64', async () => {
    const { createHmac } = await import('node:crypto');
    const expected = createHmac('sha1', 'token')
      .update(`${url}CallSidCA123From+15550100To+15550199`)
      .digest('base64');
    expect(twilioSignature('token', url, params)).toBe(expected);
  });
});

describe('stream token', () => {
  it('is bound to the call SID and the secret', () => {
    const token = streamToken('secret', 'CA1');
    expect(isValidStreamToken('secret', 'CA1', token)).toBe(true);
    expect(isValidStreamToken('secret', 'CA2', token)).toBe(false);
    expect(isValidStreamToken('other', 'CA1', token)).toBe(false);
    expect(isValidStreamToken('secret', 'CA1', undefined)).toBe(false);
  });
});

describe('Media Streams messages', () => {
  it('parses the documented inbound events', () => {
    expect(parseInbound('{"event":"connected","protocol":"Call","version":"1.0.0"}')).toMatchObject(
      {
        event: 'connected',
      },
    );
    const start = parseInbound(
      JSON.stringify({
        event: 'start',
        sequenceNumber: '1',
        streamSid: 'MZ1',
        start: {
          accountSid: 'AC1',
          streamSid: 'MZ1',
          callSid: 'CA1',
          tracks: ['inbound'],
          mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 },
          customParameters: { token: 't' },
        },
      }),
    );
    expect(start).toMatchObject({
      event: 'start',
      start: { callSid: 'CA1', customParameters: { token: 't' } },
    });
    expect(
      parseInbound(
        '{"event":"media","sequenceNumber":"3","streamSid":"MZ1","media":{"track":"inbound","chunk":"1","timestamp":"5","payload":"/w=="}}',
      ),
    ).toMatchObject({ event: 'media', media: { payload: '/w==' } });
    expect(
      parseInbound(
        '{"event":"mark","sequenceNumber":"4","streamSid":"MZ1","mark":{"name":"t1-end"}}',
      ),
    ).toMatchObject({
      mark: { name: 't1-end' },
    });
    expect(
      parseInbound(
        '{"event":"stop","sequenceNumber":"5","streamSid":"MZ1","stop":{"accountSid":"AC1","callSid":"CA1"}}',
      ),
    ).toMatchObject({
      event: 'stop',
    });
  });

  it('rejects malformed or unknown messages', () => {
    expect(parseInbound('not json')).toBeNull();
    expect(parseInbound('{"event":"media","streamSid":"MZ1"}')).toBeNull();
    expect(parseInbound('{"event":"mystery"}')).toBeNull();
  });

  it('writes outbound media, mark and clear in the documented shape', () => {
    const sent: TwilioOutbound[] = [];
    const sink = new TwilioAudioSink((m) => sent.push(m), 'MZ1');
    sink.sendMedia(Buffer.from([0xff, 0x7f]));
    sink.sendMark('t1-s0');
    sink.sendClear();
    expect(sent).toEqual([
      { event: 'media', streamSid: 'MZ1', media: { payload: '/38=' } },
      { event: 'mark', streamSid: 'MZ1', mark: { name: 't1-s0' } },
      { event: 'clear', streamSid: 'MZ1' },
    ]);
  });
});
