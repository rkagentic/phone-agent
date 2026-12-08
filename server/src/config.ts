import { randomBytes } from 'node:crypto';
import { z } from 'zod';

/** Models that accept the server-side `fallbacks: "default"` refusal fallback. */
const MODELS_WITH_SERVER_FALLBACK = [
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-sonnet-5-5',
  'claude-fable-5-1',
  'claude-fable-5-2',
];

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim()));

const EnvSchema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().int().positive().default(4200),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  MONGODB_URI: z.string().default('mongodb://localhost:27119/phone_agent'),

  /** `live` uses Deepgram + Anthropic. `fake` uses deterministic in-process fakes (tests, demos). */
  PROVIDER_MODE: z.enum(['live', 'fake']).default('live'),

  /** Public https base URL Twilio reaches (e.g. your ngrok URL). Used for the wss:// stream URL. */
  PUBLIC_URL: optionalString,

  ANTHROPIC_MODEL: z.string().default('claude-opus-5-5'),
  ANTHROPIC_EFFORT: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('low'),
  ANTHROPIC_MAX_TOKENS: z.coerce.number().int().positive().default(16000),
  /** `default` sends `fallbacks: "default"`; `off` sends nothing. Unset: on for models that support it. */
  ANTHROPIC_REFUSAL_FALLBACK: z.enum(['default', 'off']).optional(),

  DEEPGRAM_API_KEY: optionalString,
  DEEPGRAM_STT_MODEL: z.string().default('nova-3'),
  DEEPGRAM_ENDPOINTING_MS: z.coerce.number().int().positive().default(300),
  DEEPGRAM_UTTERANCE_END_MS: z.coerce.number().int().min(1000).max(5000).default(1000),
  DEEPGRAM_TTS_MODEL: z.string().default('aura-2-thalia-en'),

  /** When set, incoming webhooks must carry a valid X-Twilio-Signature. */
  TWILIO_AUTH_TOKEN: optionalString,
  /** HMAC key for the per-call stream token. Random per process when unset. */
  STREAM_TOKEN_SECRET: optionalString,
  /** `user:password`. When set, /api requires HTTP basic auth. */
  DASHBOARD_BASIC_AUTH: optionalString,

  BUSINESS_TIMEZONE: z.string().default('America/New_York'),
  /** Minimum words in an interim transcript before the caller counts as barging in. */
  BARGE_IN_MIN_WORDS: z.coerce.number().int().min(1).default(1),
});

export type ProviderMode = 'live' | 'fake';

export interface AppConfig {
  nodeEnv: string;
  port: number;
  host: string;
  logLevel: z.infer<typeof EnvSchema>['LOG_LEVEL'];
  mongodbUri: string;
  providerMode: ProviderMode;
  publicUrl: string | undefined;
  anthropic: {
    model: string;
    effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    maxTokens: number;
    refusalFallback: 'default' | 'off';
  };
  deepgram: {
    apiKey: string | undefined;
    sttModel: string;
    endpointingMs: number;
    utteranceEndMs: number;
    ttsModel: string;
  };
  twilioAuthToken: string | undefined;
  streamTokenSecret: string;
  dashboardBasicAuth: { user: string; password: string } | undefined;
  businessTimezone: string;
  bargeInMinWords: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${issues}`);
  }
  const e = parsed.data;

  if (e.PROVIDER_MODE === 'live' && !e.DEEPGRAM_API_KEY) {
    throw new Error(
      'PROVIDER_MODE=live requires DEEPGRAM_API_KEY. Set PROVIDER_MODE=fake to run with fake providers.',
    );
  }

  try {
    new Intl.DateTimeFormat('en-US', { timeZone: e.BUSINESS_TIMEZONE });
  } catch {
    throw new Error(`BUSINESS_TIMEZONE is not a valid IANA time zone: ${e.BUSINESS_TIMEZONE}`);
  }

  let basicAuth: AppConfig['dashboardBasicAuth'];
  if (e.DASHBOARD_BASIC_AUTH) {
    const idx = e.DASHBOARD_BASIC_AUTH.indexOf(':');
    if (idx <= 0) throw new Error('DASHBOARD_BASIC_AUTH must look like user:password');
    basicAuth = {
      user: e.DASHBOARD_BASIC_AUTH.slice(0, idx),
      password: e.DASHBOARD_BASIC_AUTH.slice(idx + 1),
    };
  }

  const refusalFallback =
    e.ANTHROPIC_REFUSAL_FALLBACK ??
    (MODELS_WITH_SERVER_FALLBACK.includes(e.ANTHROPIC_MODEL) ? 'default' : 'off');

  return {
    nodeEnv: e.NODE_ENV,
    port: e.PORT,
    host: e.HOST,
    logLevel: e.LOG_LEVEL,
    mongodbUri: e.MONGODB_URI,
    providerMode: e.PROVIDER_MODE,
    publicUrl: e.PUBLIC_URL?.replace(/\/+$/, ''),
    anthropic: {
      model: e.ANTHROPIC_MODEL,
      effort: e.ANTHROPIC_EFFORT,
      maxTokens: e.ANTHROPIC_MAX_TOKENS,
      refusalFallback,
    },
    deepgram: {
      apiKey: e.DEEPGRAM_API_KEY,
      sttModel: e.DEEPGRAM_STT_MODEL,
      endpointingMs: e.DEEPGRAM_ENDPOINTING_MS,
      utteranceEndMs: e.DEEPGRAM_UTTERANCE_END_MS,
      ttsModel: e.DEEPGRAM_TTS_MODEL,
    },
    twilioAuthToken: e.TWILIO_AUTH_TOKEN,
    streamTokenSecret: e.STREAM_TOKEN_SECRET ?? randomBytes(32).toString('hex'),
    dashboardBasicAuth: basicAuth,
    businessTimezone: e.BUSINESS_TIMEZONE,
    bargeInMinWords: e.BARGE_IN_MIN_WORDS,
  };
}
