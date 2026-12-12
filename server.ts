import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStructuredLogger, loadConfig } from './packages/config/src/index.ts';
import { createApiApp } from './src/app-server.ts';
import { sweepPendingOutbox } from './src/core/outbox.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const config = loadConfig();
  const logger = createStructuredLogger('forgecore-server', config.LOG_LEVEL);
  const app = createApiApp();

  if (config.NODE_ENV === 'production' || config.NODE_ENV === 'staging') {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const server = app.listen(config.PORT, config.HOST, () => {
    logger.info('ForgeCore server listening', {
      host: config.HOST,
      port: config.PORT,
      environment: config.NODE_ENV,
    });
    const outboxTimer = setInterval(() => {
      sweepPendingOutbox().catch(() => undefined);
    }, 30_000);
    outboxTimer.unref();
  });

  const shutdown = (signal: string) => {
    logger.info('Received shutdown signal, closing HTTP server', { signal });
    server.close(() => {
      logger.info('HTTP server closed cleanly');
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('Failed to start ForgeCore server:', err);
  process.exit(1);
});
