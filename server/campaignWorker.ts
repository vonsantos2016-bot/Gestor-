import { getDb, persistStore } from './store.ts';
import {
  isBaileysConnected,
  isBotQueueBusy,
  sendBaileysCampaignMessage,
} from './baileysManager.ts';
import { whatsappNumbersMatch } from './chatbot.ts';

export function parseSpintax(text: string): string {
  if (!text) return '';
  return text.replace(/(?<!\{)\{([^{}]+?\|[^{}]+?)\}(?!\})/g, (match, group) => {
    const options = String(group).split('|');
    const index = Math.floor(Math.random() * options.length);
    return options[index] ?? match;
  });
}

export function formatCampaignMessage(template: string, name: string): string {
  const parsed = parseSpintax(template);
  const replaced = parsed.replace(/\{\{nome\}\}/gi, (name || '').trim() || 'Cliente').trim();
  const footer = '_Responda SAIR para não receber promoções._';
  if (!/\bsair\b/i.test(replaced)) {
    return `${replaced}\n\n${footer}`;
  }
  return replaced;
}

export function getBrtDateKey(date = new Date()): string {
  return date.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
}

export function isWithinCampaignTimeWindow(
  horarioInicio: string,
  horarioFim: string,
  now = new Date(),
): boolean {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Sao_Paulo',
      hour: 'numeric',
      minute: 'numeric',
      hour12: false,
    });
    const parts = formatter.formatToParts(now);
    let hour = Number(parts.find((p) => p.type === 'hour')?.value || 0);
    if (hour === 24) hour = 0;
    const minute = Number(parts.find((p) => p.type === 'minute')?.value || 0);
    const currentMins = hour * 60 + minute;

    const [startH, startM] = (horarioInicio || '09:00').split(':').map(Number);
    const [endH, endM] = (horarioFim || '19:00').split(':').map(Number);
    const startMins = (Number.isFinite(startH) ? startH : 9) * 60 + (Number.isFinite(startM) ? startM : 0);
    const endMins = (Number.isFinite(endH) ? endH : 19) * 60 + (Number.isFinite(endM) ? endM : 0);

    return currentMins >= startMins && currentMins <= endMins;
  } catch {
    return true;
  }
}

const nextAllowedSendAtBySession = new Map<string, number>();
const inFlightSessions = new Set<string>();
const lastVariationByCampaign = new Map<string, '1' | '2'>();
let campaignWorkerInterval: NodeJS.Timeout | null = null;

export function startCampaignWorker(): void {
  if (campaignWorkerInterval) return;
  campaignWorkerInterval = setInterval(() => {
    void processRunningCampaignsOnce().catch((err) => {
      console.error('Campaign worker loop error:', err);
    });
  }, 15000);
}

export async function processRunningCampaignsOnce(): Promise<void> {
  const db = getDb();
  if (!db.campaigns || db.campaigns.length === 0) return;

  const runningCampaigns = db.campaigns.filter((c) => c.status === 'rodando');
  if (runningCampaigns.length === 0) return;

  const nowMs = Date.now();
  const todayBrt = getBrtDateKey(new Date(nowMs));
  const recipients = db.campaignRecipients || [];
  const optOuts = db.contactOptOuts || [];

  for (const camp of runningCampaigns) {
    const sessionTenantId = camp.sessaoBaileys || camp.tenantId;

    if (inFlightSessions.has(sessionTenantId)) continue;

    const nextAllowedMs = nextAllowedSendAtBySession.get(sessionTenantId) || 0;
    if (nowMs < nextAllowedMs) continue;

    if (!isWithinCampaignTimeWindow(camp.horarioInicio, camp.horarioFim, new Date(nowMs))) {
      continue;
    }

    // Rule 4: Priority to real customer service & billing queue
    if (isBotQueueBusy(sessionTenantId)) {
      continue;
    }

    if (!isBaileysConnected(sessionTenantId)) {
      continue;
    }

    // Rule 1: Daily cap per session across campaigns
    const sentTodayOnSession = recipients.filter((r) => {
      const rCamp = db.campaigns?.find((c) => c.id === r.campanhaId);
      const rSession = rCamp?.sessaoBaileys || r.tenantId;
      if (rSession !== sessionTenantId) return false;
      if (r.status !== 'enviado' && r.status !== 'respondeu') return false;
      if (!r.enviadoEm) return false;
      return getBrtDateKey(new Date(r.enviadoEm)) === todayBrt;
    }).length;

    if (sentTodayOnSession >= Math.max(1, camp.limiteDiario || 30)) {
      continue;
    }

    // Filter out any pending recipient that opted out since queue creation
    let pendingRecipient = recipients.find(
      (r) => r.campanhaId === camp.id && r.status === 'pendente',
    );
    while (pendingRecipient) {
      const isOptedOut = optOuts.some(
        (o) =>
          o.tenantId === camp.tenantId &&
          whatsappNumbersMatch(o.telefone, pendingRecipient!.telefone),
      );
      if (!isOptedOut) break;
      pendingRecipient.status = 'opt_out';
      persistStore();
      pendingRecipient = recipients.find(
        (r) => r.campanhaId === camp.id && r.status === 'pendente',
      );
    }

    if (!pendingRecipient) {
      camp.status = 'concluida';
      camp.updatedAt = new Date().toISOString();
      persistStore();
      continue;
    }

    // Rule 2: Alternate between variation 1 and 2 when both exist
    const hasVar2 = Boolean(camp.mensagemVariacao2 && camp.mensagemVariacao2.trim().length > 0);
    const prevVar = lastVariationByCampaign.get(camp.id);
    const variation: '1' | '2' = hasVar2 && prevVar === '1' ? '2' : '1';
    lastVariationByCampaign.set(camp.id, variation);

    const template = variation === '2' ? camp.mensagemVariacao2 : camp.mensagemVariacao1;
    const messageText = formatCampaignMessage(template, pendingRecipient.nome);

    inFlightSessions.add(sessionTenantId);
    try {
      const sendResult = await sendBaileysCampaignMessage({
        sessionTenantId,
        toWhatsapp: pendingRecipient.telefone,
        text: messageText,
        imageUrl: camp.imagemUrl,
      });

      if (sendResult.delivered) {
        pendingRecipient.status = 'enviado';
        pendingRecipient.variacaoUsada = variation;
        pendingRecipient.enviadoEm = new Date().toISOString();
      } else {
        pendingRecipient.status = 'erro';
      }

      // Check if campaign finished after this recipient
      const remainingPending = recipients.some(
        (r) => r.campanhaId === camp.id && r.status === 'pendente',
      );
      if (!remainingPending) {
        camp.status = 'concluida';
        camp.updatedAt = new Date().toISOString();
      }
      persistStore();

      // Rule 3: Random interval between delayMinSegundos and delayMaxSegundos + 5-8 min rest every 10 sends
      const minSec = Math.max(10, camp.delayMinSegundos || 45);
      const maxSec = Math.max(minSec, camp.delayMaxSegundos || 150);
      const randomDelayMs =
        (Math.floor(Math.random() * (maxSec - minSec + 1)) + minSec) * 1000;

      const totalSentOnSessionToday = sentTodayOnSession + (sendResult.delivered ? 1 : 0);
      let cooldownMs = randomDelayMs;
      if (sendResult.delivered && totalSentOnSessionToday > 0 && totalSentOnSessionToday % 10 === 0) {
        const restMinMs = 5 * 60 * 1000;
        const restMaxMs = 8 * 60 * 1000;
        cooldownMs = Math.floor(Math.random() * (restMaxMs - restMinMs + 1)) + restMinMs;
      }

      nextAllowedSendAtBySession.set(sessionTenantId, Date.now() + cooldownMs);
    } catch (err) {
      console.error(`Failed to send campaign message to ${pendingRecipient.telefone}:`, err);
      pendingRecipient.status = 'erro';
      persistStore();
      nextAllowedSendAtBySession.set(sessionTenantId, Date.now() + 30000);
    } finally {
      inFlightSessions.delete(sessionTenantId);
    }
  }
}