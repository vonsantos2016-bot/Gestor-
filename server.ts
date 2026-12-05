import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';

const customTmp = path.resolve(process.cwd(), 'data', 'tmp');
fs.mkdirSync(customTmp, { recursive: true });
process.env.TMPDIR = customTmp;
process.env.TEMP = customTmp;
process.env.TMP = customTmp;

import express from 'express';
import { createServer as createViteServer } from 'vite';
import { createApiRouter } from './server/routes.ts';
import { isBillingCronTargetTime, runBillingCollectionSequence } from './server/billingEngine.ts';
import { restoreBaileysSessions } from './server/baileysManager.ts';
import { startCampaignWorker } from './server/campaignWorker.ts';
import { refreshExpiringGatewayTokens } from './server/gatewayOAuth.ts';
import { initStore, startDatabaseKeepAliveScheduler } from './server/store.ts';
import { startTrialFollowupWorker } from './server/trialFollowupWorker.ts';

process.on('uncaughtException', (err) => {
  console.error('[Process][uncaughtException] Erro não capturado (processo mantido ativo):', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Process][unhandledRejection] Promise rejeitada sem tratamento:', reason);
});

async function startServer() {
  await initStore();
  startDatabaseKeepAliveScheduler();
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  app.use('/api', createApiRouter());

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true, allowedHosts: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build não encontrado.');
      }
    });
  }

  // Internal Cron Scheduler for Billing Collection (Once a day at 09:00 America/Sao_Paulo)
  let lastRunDateKey = '';
  setInterval(() => {
    try {
      const { isTarget, dateKey } = isBillingCronTargetTime();

      if (isTarget && lastRunDateKey !== dateKey) {
        lastRunDateKey = dateKey;
        void runBillingCollectionSequence().catch((err) => {
          console.error('Automated billing cron execution error:', err);
        });
      }
    } catch (err) {
      console.error('Automated billing cron interval error:', err);
    }
  }, 60 * 1000);

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`PainelSync server listening on http://0.0.0.0:${PORT}`);
    void restoreBaileysSessions();
    startCampaignWorker();
    startTrialFollowupWorker();
    void refreshExpiringGatewayTokens();
    setInterval(() => {
      void refreshExpiringGatewayTokens();
    }, 6 * 60 * 60 * 1000);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
