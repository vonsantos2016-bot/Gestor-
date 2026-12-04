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
import { runBillingCollectionSequence } from './server/billingEngine.ts';
import { restoreBaileysSessions } from './server/baileysManager.ts';
import { startCampaignWorker } from './server/campaignWorker.ts';
import { refreshExpiringGatewayTokens } from './server/gatewayOAuth.ts';
import { initStore } from './server/store.ts';

process.on('uncaughtException', (err) => {
  console.error('[Process][uncaughtException] Erro não capturado (processo mantido ativo):', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Process][unhandledRejection] Promise rejeitada sem tratamento:', reason);
});

async function startServer() {
  await initStore();
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  app.get('/download-project', (_req, res) => {
    const zipPath = path.resolve(process.cwd(), 'PainelSync-Project-Source.zip');
    const tgzPath = path.resolve(process.cwd(), 'PainelSync-Project-Source.tar.gz');
    if (fs.existsSync(tgzPath)) {
      res.download(tgzPath, 'PainelSync-Project-Source.tar.gz');
    } else if (fs.existsSync(zipPath)) {
      res.download(zipPath, 'PainelSync-Project-Source.zip');
    } else {
      res.status(404).send('Arquivo do projeto não encontrado.');
    }
  });

  app.get('/download-baileys-update', (_req, res) => {
    const patchZipPath = path.resolve(process.cwd(), 'PainelSync-Baileys-Update.zip');
    if (fs.existsSync(patchZipPath)) {
      res.download(patchZipPath, 'PainelSync-Baileys-Update.zip');
    } else {
      res.status(404).send('Pacote de atualização do Baileys não encontrado.');
    }
  });

  app.get('/download-audit-report', (_req, res) => {
    const reportPath = path.resolve(process.cwd(), 'public', 'relatorio-auditoria-pix.md');
    if (fs.existsSync(reportPath)) {
      res.download(reportPath, 'relatorio-auditoria-pix.md');
    } else {
      res.status(404).send('Relatório de auditoria não encontrado.');
    }
  });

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

  // Internal Cron Scheduler for Billing Collection (Business Hours: 09:00, 14:00, 18:00 America/Sao_Paulo)
  let lastRunRunKey = '';
  setInterval(() => {
    try {
      const now = new Date();
      const saoPauloTimeStr = now.toLocaleString('en-US', {
        timeZone: 'America/Sao_Paulo',
        hour12: false,
        hour: '2-digit',
        minute: '2-digit',
      });
      const [hourStr, minStr] = saoPauloTimeStr.split(':');
      const hour = Number.parseInt(hourStr, 10);
      const minute = Number.parseInt(minStr, 10);
      const dateKey = now.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });

      const isTargetHour = (hour === 9 || hour === 14 || hour === 18) && minute <= 35;
      const runKey = `${dateKey}-${hour}`;

      if (isTargetHour && lastRunRunKey !== runKey) {
        lastRunRunKey = runKey;
        void runBillingCollectionSequence().catch((err) => {
          console.error('Automated billing cron execution error:', err);
        });
      }
    } catch (err) {
      console.error('Automated billing cron interval error:', err);
    }
  }, 30 * 60 * 1000);

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`PainelSync server listening on http://0.0.0.0:${PORT}`);
    void restoreBaileysSessions();
    startCampaignWorker();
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
