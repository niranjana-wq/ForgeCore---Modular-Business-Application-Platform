import 'dotenv/config';
import http from 'node:http';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiApp } from './src/app-server.ts';
import { loadRuntimeConfig } from './src/core/config.ts';
import { sweepPendingOutbox } from './src/core/outbox.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const config = loadRuntimeConfig();
const PORT = config.PORT;
const HOST = config.HOST;

async function startServer() {
  const app = createApiApp();
  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get(/^\/(?!api(?:\/|$)).*/, (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const hmrDisabled =
      process.env.DISABLE_HMR === 'true' ||
      (process.env.DISABLE_HMR !== 'false' && process.env.ENABLE_HMR !== 'true');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: hmrDisabled ? false : undefined,
        hmr: hmrDisabled ? false : { server: httpServer },
      },
      plugins: hmrDisabled
        ? [
            {
              name: 'forgecore-disable-hmr-ws',
              transform(code, id) {
                if (id.replace(/\\/g, '/').includes('vite/dist/client/client.mjs')) {
                  return code.replace(
                    'transport.connect(createHMRHandler(handleMessage));',
                    'transport.send = async () => {}; transport.invoke = async () => undefined; console.debug("[vite] HMR transport disabled.");',
                  );
                }
              },
            },
          ]
        : [],
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  httpServer.listen(PORT, HOST, () => {
    console.log(`ForgeCore server listening on http://${HOST}:${PORT}`);
    if (config.inProcessOutboxSweepEnabled) {
      const outboxTimer = setInterval(() => {
        sweepPendingOutbox().catch(() => undefined);
      }, 30_000);
      outboxTimer.unref();
    } else {
      console.log('In-process outbox sweep disabled (delegated to dedicated worker nodes).');
    }
  });
}

startServer().catch((err) => {
  console.error('Failed to start ForgeCore server:', err);
  process.exit(1);
});
