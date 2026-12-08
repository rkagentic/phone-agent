import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * TwiML that answers a call by connecting it to a bidirectional Media Stream.
 * https://www.twilio.com/docs/voice/twiml/stream — `<Connect><Stream url="wss://...">`; the url
 * must be wss and cannot carry a query string, so per-call values go in `<Parameter>` elements
 * (they arrive in the `start` message as `customParameters`).
 */
export function buildConnectTwiml(streamUrl: string, parameters: Record<string, string>): string {
  const params = Object.entries(parameters)
    .map(([name, value]) => `      <Parameter name="${xml(name)}" value="${xml(value)}" />`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${xml(streamUrl)}">
${params}
    </Stream>
  </Connect>
</Response>
`;
}

export function rejectTwiml(message: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>${xml(message)}</Say>
  <Hangup />
</Response>
`;
}

function xml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * X-Twilio-Signature for a form-encoded POST, per https://www.twilio.com/docs/usage/security:
 * full URL, then each POST parameter name+value appended in case-sensitive alphabetical order of
 * names, HMAC-SHA1 keyed with the auth token, Base64-encoded.
 */
export function twilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string>,
): string {
  const payload =
    url +
    Object.keys(params)
      .sort()
      .map((k) => k + (params[k] ?? ''))
      .join('');
  return createHmac('sha1', authToken).update(payload, 'utf8').digest('base64');
}

export function isValidTwilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string>,
  signature: string | undefined,
): boolean {
  if (!signature) return false;
  return safeEqual(twilioSignature(authToken, url, params), signature);
}

/**
 * Per-call token put in the TwiML `<Parameter>`s and checked when the media WebSocket starts, so
 * only streams that came through our webhook (and therefore through Twilio when signature
 * validation is on) can open a session and spend provider credits.
 */
export function streamToken(secret: string, callSid: string): string {
  return createHmac('sha256', secret).update(`stream:${callSid}`).digest('hex');
}

export function isValidStreamToken(
  secret: string,
  callSid: string,
  token: string | undefined,
): boolean {
  return token !== undefined && safeEqual(streamToken(secret, callSid), token);
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
