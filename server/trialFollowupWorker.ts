import { generatePostTrialFollowupWithAi } from './aiSupport.ts';
import { ensureTenantWhatsappConfig, getDb, persistStore } from './store.ts';
import type { TrialFollowupRecord } from './types.ts';
import { sendWhatsappText } from './whatsapp.ts';

let followupIntervalTimer: ReturnType<typeof setInterval> | null = null;

export function scheduleTrialFollowup(params: {
  tenantId: string;
  whatsappNormalized: string;
  customerName?: string | null;
  serverId?: string | null;
  trialUsername: string;
  delayMs?: number;
}): TrialFollowupRecord {
  const db = getDb();
  if (!db.trialFollowups) {
    db.trialFollowups = [];
  }

  const nowMs = Date.now();
  const delay = params.delayMs ?? 3 * 60 * 60 * 1000; // default 3 hours
  const scheduledFor = new Date(nowMs + delay).toISOString();
  const nowIso = new Date(nowMs).toISOString();

  // Idempotent check: if already pending for this phone in tenant, update or skip
  const existing = db.trialFollowups.find(
    (f) =>
      f.tenantId === params.tenantId &&
      f.whatsappNormalized === params.whatsappNormalized &&
      f.status === 'PENDING',
  );

  if (existing) {
    existing.trialUsername = params.trialUsername;
    existing.scheduledFor = scheduledFor;
    existing.customerName = params.customerName || existing.customerName;
    existing.serverId = params.serverId || existing.serverId;
    existing.updatedAt = nowIso;
    persistStore();
    return existing;
  }

  const record: TrialFollowupRecord = {
    id: `tfu_${Math.random().toString(36).slice(2, 10)}`,
    tenantId: params.tenantId,
    whatsappNormalized: params.whatsappNormalized,
    customerName: params.customerName || null,
    serverId: params.serverId || null,
    trialUsername: params.trialUsername,
    scheduledFor,
    status: 'PENDING',
    attempts: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  db.trialFollowups.unshift(record);
  if (db.trialFollowups.length > 3000) {
    db.trialFollowups = db.trialFollowups.slice(0, 3000);
  }
  persistStore();
  return record;
}

export async function processDueTrialFollowups(): Promise<number> {
  const db = getDb();
  if (!db.trialFollowups || db.trialFollowups.length === 0) return 0;

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let processedCount = 0;

  const pendingItems = db.trialFollowups.filter(
    (f) => f.status === 'PENDING' && new Date(f.scheduledFor).getTime() <= nowMs,
  );

  for (const followup of pendingItems) {
    try {
      const tenant = db.tenants.find((t) => t.id === followup.tenantId);
      if (!tenant) {
        followup.status = 'SKIPPED';
        followup.lastError = 'Tenant não encontrado.';
        followup.updatedAt = nowIso;
        continue;
      }

      const wpp = ensureTenantWhatsappConfig(followup.tenantId);
      if (wpp.botTrialFollowupEnabled === false || wpp.botOption3Enabled === false) {
        followup.status = 'SKIPPED';
        followup.lastError = 'Follow-up pós-teste desativado nas configurações.';
        followup.updatedAt = nowIso;
        processedCount += 1;
        continue;
      }
      if (!wpp.active) {
        // Retry later when WhatsApp is active
        continue;
      }

      // Check if customer already renewed/converted to paid
      const customer = db.customers.find(
        (c) =>
          c.tenantId === followup.tenantId &&
          c.whatsapp === followup.whatsappNormalized &&
          c.status === 'ACTIVE',
      );
      if (customer) {
        followup.status = 'SKIPPED';
        followup.lastError = 'Cliente já está ativo/convertido.';
        followup.sentAt = nowIso;
        followup.updatedAt = nowIso;
        processedCount += 1;
        continue;
      }

      const server = followup.serverId
        ? db.servers.find((s) => s.id === followup.serverId && s.tenantId === followup.tenantId)
        : db.servers.find((s) => s.tenantId === followup.tenantId);

      const followupText = await generatePostTrialFollowupWithAi({
        tenantId: followup.tenantId,
        customerName: followup.customerName || 'Cliente',
        username: followup.trialUsername,
        serverName: server?.name,
      });

      const delivery = await sendWhatsappText({
        config: wpp,
        toWhatsapp: followup.whatsappNormalized,
        text: followupText,
      });

      followup.attempts += 1;
      followup.updatedAt = nowIso;

      if (delivery.delivered) {
        followup.status = 'SENT';
        followup.sentAt = nowIso;
        processedCount += 1;
      } else if (followup.attempts >= 3) {
        followup.status = 'FAILED';
        followup.lastError = delivery.reason;
      }
    } catch (err) {
      followup.attempts += 1;
      followup.lastError = err instanceof Error ? err.message : String(err);
      followup.updatedAt = nowIso;
      if (followup.attempts >= 3) {
        followup.status = 'FAILED';
      }
    }
  }

  if (processedCount > 0) {
    persistStore();
  }
  return processedCount;
}

export function startTrialFollowupWorker(): void {
  if (followupIntervalTimer) return;
  followupIntervalTimer = setInterval(() => {
    void processDueTrialFollowups().catch((err) => {
      console.error('[Trial Follow-up Worker] Erro:', err);
    });
  }, 60 * 1000);
}

export function stopTrialFollowupWorker(): void {
  if (followupIntervalTimer) {
    clearInterval(followupIntervalTimer);
    followupIntervalTimer = null;
  }
}
