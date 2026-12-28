import { buildServer } from './server';
import { logger } from './logger';
import { env } from '../config/env';

async function main(): Promise<void> {
  const server = await buildServer();

  if (env.CORS_ORIGIN === '*' && env.NODE_ENV === 'production') {
    logger.warn('CORS_ORIGIN is "*" - set it to your frontend origin in production');
  }

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, 'shutting down');
    const timeout = setTimeout(() => {
      logger.error('graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, 15000);
    timeout.unref();

    try {
      await server.close();
      logger.info('shutdown complete');
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'shutdown failed');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  process.on('unhandledRejection', (reason) => {
    logger.error({ reason }, 'unhandled rejection');
  });
  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'uncaught exception');
    process.exit(1);
  });
}

void main().catch((err) => {
  logger.fatal({ err }, 'failed to start server');
  process.exit(1);
});
