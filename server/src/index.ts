import { systemClock } from './business/clock.js';
import { loadConfig } from './config.js';
import { CallsRepository } from './db/calls-repo.js';
import { connectDatabase } from './db/mongo.js';
import { createAppServer, MEDIA_STREAM_PATH, VOICE_WEBHOOK_PATH } from './http/app.js';
import { createLogger } from './logger.js';
import { createProviders } from './providers/index.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);

  if (config.providerMode === 'fake') {
    logger.warn(
      'PROVIDER_MODE=fake: speech-to-text, the language model and text-to-speech are scripted fakes. ' +
        'No real caller audio is understood and no Claude or Deepgram request is made. ' +
        'Use PROVIDER_MODE=live for real calls.',
    );
  } else if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    logger.warn(
      'ANTHROPIC_API_KEY is not set; the Anthropic SDK will look for other configured credentials',
    );
  }

  const db = await connectDatabase(config.mongodbUri);
  const orphaned = await new CallsRepository(db.collections.calls).failOrphans();
  if (orphaned > 0)
    logger.warn({ orphaned }, 'marked calls left in progress by a previous run as failed');

  const providers = createProviders(config, logger, systemClock);
  const app = createAppServer({ config, db, providers, clock: systemClock, logger });
  const port = await app.listen(config.port, config.host);
  logger.info(
    {
      port,
      providerMode: providers.mode,
      llm: providers.llm.name,
      voiceWebhook: VOICE_WEBHOOK_PATH,
      mediaStream: MEDIA_STREAM_PATH,
      publicUrl: config.publicUrl ?? '(derived from request headers)',
      twilioSignatureValidation: Boolean(config.twilioAuthToken),
    },
    'phone-agent server listening',
  );

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    app
      .close()
      .then(() => db.close())
      .then(() => process.exit(0))
      .catch((err: unknown) => {
        logger.error({ err }, 'error during shutdown');
        process.exit(1);
      });
  };
  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
