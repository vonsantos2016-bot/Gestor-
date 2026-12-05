import crypto from 'node:crypto';
import type { PanelCallResult } from './adapters/PanelAdapter.ts';
import { generatePainelSyncAiReply } from './aiSupport.ts';
import { upsertInvoiceForCharge } from './billingEngine.ts';
import { decryptSecret } from './crypto.ts';
import { normalizeBrWhatsapp, whatsappNumbersMatch } from './nameExtractor.ts';
import { executeServerQuickTest, resolveTrialCandidateServers } from './quickTestService.ts';
import { scheduleTrialFollowup } from './trialFollowupWorker.ts';
import {
  DEFAULT_ACCESS_DELIVERY_TEMPLATE,
  DEFAULT_BOT_AI_WELCOME_TEMPLATE,
  DEFAULT_BOT_EXACT_MATCH_KEYWORDS,
  DEFAULT_BOT_WELCOME_TEMPLATE,
  DEFAULT_HUMAN_AGENT_TEMPLATE,
  DEFAULT_OPTION2_DATA_TEMPLATE,
  DEFAULT_OPTION5_DENIED_TEMPLATE,
  DEFAULT_TRIAL_BLOCKED_TEMPLATE,
  addIntegrationLog,
  cleanupOldAiSupportRecords,
  ensureTenantWhatsappConfig,
  getDb,
  isCustomerNotDeleted,
  newId,
  persistStore,
} from './store.ts';
import { getPaymentGatewayStrategy } from './strategies/PaymentGatewayStrategy.ts';
import type {
  BotTriggerRule,
  Customer,
  OperatorNotification,
  PixCharge,
  ServerRecord,
  Tenant,
  WhatsappConfig,
} from './types.ts';
import { buildPublicPayUrl, formatBrl } from './whatsapp.ts';

function formatBotTemplate(
  template: { text: string; mediaType: 'text' | 'image' | 'audio'; mediaUrl?: string } | undefined,
  fallbackText: string,
  vars: Record<string, string>,
): { text: string; mediaType: 'text' | 'image' | 'audio'; mediaUrl?: string } {
  const rawText = template?.text || fallbackText;
  let text = rawText;
  for (const [key, val] of Object.entries(vars)) {
    const regex = new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, 'gi');
    text = text.replace(regex, () => val || '');
  }
  return {
    text,
    mediaType: template?.mediaType || 'text',
    mediaUrl: template?.mediaUrl || undefined,
  };
}

export function buildOption2AccessDataMessage(params: {
  wpp: WhatsappConfig;
  customer: Pick<Customer, 'name' | 'username' | 'passwordEnc' | 'expiresAt'>;
  planName?: string | null;
  serverName?: string | null;
}): { text: string; mediaType: 'text' | 'image' | 'audio'; mediaUrl?: string } {
  const plainPass = decryptSecret(params.customer.passwordEnc);
  const expiryPt = new Date(params.customer.expiresAt).toLocaleDateString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
  });

  return formatBotTemplate(
    params.wpp.botOption2Data,
    DEFAULT_OPTION2_DATA_TEMPLATE,
    {
      nome: params.customer.name || 'Cliente',
      usuario: params.customer.username,
      senha: plainPass || '******',
      servidor: params.serverName || 'Principal',
      plano: params.planName || 'Mensal',
      vencimento: expiryPt,
    },
  );
}

function extractTrialDetailsFromApiResult(
  apiRes: PanelCallResult,
  trialServer: ServerRecord,
  fallbackPlanName?: string,
): {
  usuario: string;
  senha: string;
  plano: string;
  vencimento: string;
  servidor: string;
  urlDns: string;
} {
  const rawObj =
    apiRes.raw && typeof apiRes.raw === 'object' && !Array.isArray(apiRes.raw)
      ? (apiRes.raw as Record<string, unknown>)
      : {};
  const subObj =
    (rawObj.data && typeof rawObj.data === 'object' && !Array.isArray(rawObj.data)
      ? (rawObj.data as Record<string, unknown>)
      : undefined) ||
    (rawObj.user && typeof rawObj.user === 'object' && !Array.isArray(rawObj.user)
      ? (rawObj.user as Record<string, unknown>)
      : undefined) ||
    (rawObj.cliente && typeof rawObj.cliente === 'object' && !Array.isArray(rawObj.cliente)
      ? (rawObj.cliente as Record<string, unknown>)
      : undefined) ||
    (rawObj.account && typeof rawObj.account === 'object' && !Array.isArray(rawObj.account)
      ? (rawObj.account as Record<string, unknown>)
      : undefined) ||
    {};

  const pick = (...vals: unknown[]): string => {
    for (const v of vals) {
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    }
    return '';
  };

  const usuario =
    apiRes.username ||
    pick(rawObj.username, rawObj.usuario, rawObj.login, rawObj.user, subObj.username, subObj.usuario, subObj.login) ||
    `teste_${crypto.randomBytes(3).toString('hex')}`;

  const senha =
    apiRes.password ||
    pick(rawObj.password, rawObj.senha, rawObj.pass, subObj.password, subObj.senha, subObj.pass) ||
    '******';

  const plano =
    pick(
      rawObj.plan_name,
      rawObj.package_name,
      rawObj.plano,
      rawObj.plan,
      rawObj.package,
      subObj.plan_name,
      subObj.package_name,
      subObj.plano,
      subObj.plan,
      subObj.package,
    ) ||
    fallbackPlanName ||
    'Teste Grátis';

  let vencimento = '';
  if (apiRes.newExpiresAt) {
    const parsedDate = new Date(apiRes.newExpiresAt);
    if (!Number.isNaN(parsedDate.getTime())) {
      vencimento = parsedDate.toLocaleString('pt-BR', {
        timeZone: 'America/Sao_Paulo',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    }
  }
  if (!vencimento) {
    const rawExp = pick(
      rawObj.vencimento,
      rawObj.validade,
      rawObj.exp_date,
      rawObj.expires_at,
      rawObj.expiresAt,
      rawObj.data_expiracao,
      rawObj.expire_date,
      subObj.vencimento,
      subObj.validade,
      subObj.exp_date,
      subObj.expires_at,
      subObj.expiresAt,
    );
    if (rawExp) {
      const parsedRawDate = new Date(rawExp);
      vencimento = !Number.isNaN(parsedRawDate.getTime())
        ? parsedRawDate.toLocaleString('pt-BR', {
            timeZone: 'America/Sao_Paulo',
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          })
        : rawExp;
    } else {
      vencimento = new Date(Date.now() + 4 * 60 * 60 * 1000).toLocaleString('pt-BR', {
        timeZone: 'America/Sao_Paulo',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    }
  }

  let fallbackOrigin = String(trialServer.url || '').trim();
  let fallbackHost = trialServer.name || 'Principal';
  try {
    const u = new URL(fallbackOrigin);
    if (u.hostname) fallbackHost = u.hostname;
    if (u.origin) fallbackOrigin = u.origin;
  } catch {
    // keep fallbackHost
  }

  const rawServerOrDns = pick(
    rawObj.servidor,
    rawObj.server,
    rawObj.server_name,
    rawObj.dns,
    rawObj.host,
    rawObj.domain,
    rawObj.url,
    rawObj.server_url,
    rawObj.serverUrl,
    subObj.servidor,
    subObj.server,
    subObj.server_name,
    subObj.dns,
    subObj.host,
    subObj.domain,
    subObj.url,
    subObj.server_url,
  );

  let servidor = fallbackHost;
  let urlDns = fallbackOrigin || fallbackHost;
  if (rawServerOrDns) {
    urlDns = rawServerOrDns;
    try {
      const parsedDns = new URL(
        rawServerOrDns.startsWith('http://') || rawServerOrDns.startsWith('https://')
          ? rawServerOrDns
          : `https://${rawServerOrDns}`,
      );
      servidor = parsedDns.hostname || rawServerOrDns;
    } catch {
      servidor = rawServerOrDns.replace(/^https?:\/\//i, '').split('/')[0] || fallbackHost;
    }
  }

  return { usuario, senha, plano, vencimento, servidor, urlDns };
}

export { whatsappNumbersMatch };

function getBrtDateKey(nowMs = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(nowMs));
}

export function extractJidPhoneDigits(jid?: string | null): string {
  if (!jid) return '';
  return String(jid).split('@')[0].split(':')[0].replace(/\D/g, '');
}

export function resolveEffectiveAiConfig(
  tenantId: string,
  connectedPhoneNumber?: string | null,
  sockUserId?: string | null,
): WhatsappConfig | null {
  const db = getDb();
  const effectiveConnected = connectedPhoneNumber || extractJidPhoneDigits(sockUserId) || null;
  const ownWpp = ensureTenantWhatsappConfig(tenantId);
  if (ownWpp.botAiEnabled) {
    const targetTenantId = (ownWpp.botAiPrimarySessionTenantId || '').trim();
    const targetPhone = (ownWpp.botAiPrimaryPhoneNumber || '').trim();
    if (
      !targetTenantId ||
      targetTenantId === 'CURRENT' ||
      targetTenantId === tenantId ||
      (effectiveConnected && targetPhone && whatsappNumbersMatch(effectiveConnected, targetPhone))
    ) {
      return ownWpp;
    }
  }

  for (const cfg of db.whatsappConfigs) {
    if (!cfg.botAiEnabled) continue;
    const targetTenantId = (cfg.botAiPrimarySessionTenantId || '').trim();
    const targetPhone = (cfg.botAiPrimaryPhoneNumber || '').trim();
    if (targetTenantId && targetTenantId === tenantId) {
      return cfg;
    }
    if (effectiveConnected && targetPhone && whatsappNumbersMatch(effectiveConnected, targetPhone)) {
      return cfg;
    }
  }

  return null;
}

export function isChatInAiSupportMode(tenantId: string, remoteJid: string): boolean {
  const db = getDb();
  const rawDigits = String(remoteJid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
  const whatsappNormalized = normalizeBrWhatsapp(rawDigits);
  if (!whatsappNormalized) return false;
  const botSession = db.whatsappBotSessions.find(
    (s) => s.tenantId === tenantId && whatsappNumbersMatch(s.whatsappNormalized, whatsappNormalized),
  );
  if (!botSession?.aiSupportMode) return false;
  if (botSession.pausedUntil && new Date(botSession.pausedUntil).getTime() > Date.now()) {
    return false;
  }
  if (
    botSession.humanHandoffUntil &&
    new Date(botSession.humanHandoffUntil).getTime() > Date.now()
  ) {
    return false;
  }
  return true;
}

function isSenderAdminOwner(params: {
  aiConfig: WhatsappConfig;
  senderNormalized: string;
  remoteJid?: string;
  participant?: string | null;
  connectedPhoneNumber?: string | null;
  sockUserId?: string | null;
  fromMe?: boolean;
  isFromMeSelfChat?: boolean;
}): boolean {
  if (params.fromMe || params.isFromMeSelfChat) return false;

  const db = getDb();
  const senderCandidates = [
    params.senderNormalized,
    extractJidPhoneDigits(params.remoteJid),
    extractJidPhoneDigits(params.participant),
  ].filter(Boolean);

  const ownerCandidates: string[] = [];
  if (params.connectedPhoneNumber) {
    ownerCandidates.push(extractJidPhoneDigits(params.connectedPhoneNumber));
  }
  const sockUserDigits = extractJidPhoneDigits(params.sockUserId);
  if (sockUserDigits) {
    ownerCandidates.push(sockUserDigits);
  }
  if (params.aiConfig.botAiPrimaryPhoneNumber) {
    ownerCandidates.push(extractJidPhoneDigits(params.aiConfig.botAiPrimaryPhoneNumber));
  }
  if (db.platformSupport?.supportWhatsapp) {
    ownerCandidates.push(extractJidPhoneDigits(db.platformSupport.supportWhatsapp));
  }
  const extraAdmins = String(params.aiConfig.botAiAdminNumbers || '')
    .split(/[,;\n\r\s]+/)
    .map((s) => extractJidPhoneDigits(s))
    .filter(Boolean);
  ownerCandidates.push(...extraAdmins);

  return senderCandidates.some((sender) =>
    ownerCandidates.some((owner) => whatsappNumbersMatch(sender, owner)),
  );
}

function isTenantActiveAndUpToDate(tenant: Tenant, nowMs: number): boolean {
  if (tenant.subscriptionStatus === 'SUSPENDED' || tenant.subscriptionStatus === 'PAST_DUE') {
    return false;
  }
  const expMs = new Date(tenant.expiresAt).getTime();
  return Number.isFinite(expMs) && expMs > nowMs;
}

function getTenantDailyAiCount(tenantId: string, dateKey: string): number {
  const db = getDb();
  const rec = (db.aiDailyQuotas || []).find(
    (q) => q.tenantId === tenantId && q.dateKey === dateKey,
  );
  return rec?.count || 0;
}

function incrementTenantDailyAiCount(tenantId: string, dateKey: string, nowIso: string): number {
  const db = getDb();
  if (!Array.isArray(db.aiDailyQuotas)) db.aiDailyQuotas = [];
  let rec = db.aiDailyQuotas.find((q) => q.tenantId === tenantId && q.dateKey === dateKey);
  if (!rec) {
    rec = { tenantId, dateKey, count: 0, updatedAt: nowIso };
    db.aiDailyQuotas.push(rec);
  }
  rec.count += 1;
  rec.updatedAt = nowIso;
  return rec.count;
}

function checkAiSupportAccess(params: {
  aiConfig: WhatsappConfig;
  senderNormalized: string;
  remoteJid?: string;
  participant?: string | null;
  customerName?: string;
  connectedPhoneNumber?: string | null;
  sockUserId?: string | null;
  fromMe?: boolean;
  isFromMeSelfChat?: boolean;
  nowMs: number;
}):
  | { allowed: true; isAdminOwner: boolean; matchedTenant: Tenant | null; remainingDaily: number | null }
  | { allowed: false; reason: 'NOT_AUTHORIZED' | 'QUOTA_EXCEEDED'; replyText: string; mediaType: 'text' | 'image' | 'audio'; mediaUrl?: string } {
  const {
    aiConfig,
    senderNormalized,
    remoteJid,
    participant,
    customerName,
    connectedPhoneNumber,
    sockUserId,
    fromMe,
    isFromMeSelfChat,
    nowMs,
  } = params;

  if (
    isSenderAdminOwner({
      aiConfig,
      senderNormalized,
      remoteJid,
      participant,
      connectedPhoneNumber,
      sockUserId,
      fromMe,
      isFromMeSelfChat,
    })
  ) {
    return { allowed: true, isAdminOwner: true, matchedTenant: null, remainingDaily: null };
  }

  const db = getDb();
  const matchedTenant = db.tenants.find(
    (t) =>
      Boolean(t.aiSupportEnabled) &&
      isTenantActiveAndUpToDate(t, nowMs) &&
      Array.isArray(t.aiSupportNumbers) &&
      t.aiSupportNumbers.some((num) => whatsappNumbersMatch(num, senderNormalized)),
  );

  if (!matchedTenant) {
    const deniedTpl = formatBotTemplate(
      aiConfig.botOption5DeniedMessage,
      DEFAULT_OPTION5_DENIED_TEMPLATE,
      { nome: customerName || 'Cliente' },
    );
    return {
      allowed: false,
      reason: 'NOT_AUTHORIZED',
      replyText: deniedTpl.text,
      mediaType: deniedTpl.mediaType,
      mediaUrl: deniedTpl.mediaUrl,
    };
  }

  const dailyLimit = Math.max(1, Number(aiConfig.botAiDailyLimit) || 30);
  const dateKey = getBrtDateKey(nowMs);
  const used = getTenantDailyAiCount(matchedTenant.id, dateKey);
  if (used >= dailyLimit) {
    return {
      allowed: false,
      reason: 'QUOTA_EXCEEDED',
      replyText: `Você atingiu o limite diário de ${dailyLimit} interações com o Assistente IA para hoje (${matchedTenant.name}). Amanhã a cota será renovada automaticamente ou digite *0* para falar com um atendente.`,
      mediaType: 'text',
    };
  }

  return {
    allowed: true,
    isAdminOwner: false,
    matchedTenant,
    remainingDaily: dailyLimit - used,
  };
}

export function injectAiMenuOptionIfEnabled(menuText: string, aiEnabled: boolean): string {
  const cleanMenu = menuText.replace(/\n*5\s*✨[^\n]*/gi, '').trim();
  const safeBaseMenu = cleanMenu || DEFAULT_BOT_WELCOME_TEMPLATE;
  if (!aiEnabled) {
    return safeBaseMenu;
  }
  const option5Line = '5 ✨ Ajuda para Integrar Painel / Gateway';
  return `${safeBaseMenu}\n${option5Line}`;
}

export interface ChatbotProcessParams {
  tenantId: string;
  remoteJid: string;
  pushName?: string;
  incomingText: string;
  baseHostUrl?: string;
  connectedPhoneNumber?: string | null;
  sockUserId?: string | null;
  participant?: string | null;
  fromMe?: boolean;
  isFromMeSelfChat?: boolean;
  imageBuffer?: Buffer;
  imageMimeType?: string;
}

export interface ChatbotProcessResult {
  ignored?: boolean;
  reason?: string;
  action?: string;
  replyText?: string;
  mediaType?: 'text' | 'image' | 'audio';
  mediaUrl?: string;
  whatsappNormalized?: string;
  customerName?: string | null;
}

export async function processWhatsappChatbotMessage(
  params: ChatbotProcessParams,
): Promise<ChatbotProcessResult> {
  const { tenantId, remoteJid, pushName, incomingText } = params;
  const db = getDb();
  const tenant = db.tenants.find((t) => t.id === tenantId);
  if (!tenant) {
    return { ignored: true, reason: 'Tenant não encontrado.' };
  }

  if (params.fromMe) {
    return {
      ignored: true,
      reason: 'FROM_ME_BLOCKED: Mensagens enviadas pelo próprio aparelho nunca são processadas.',
    };
  }

  if (
    !remoteJid ||
    remoteJid.includes('@g.us') ||
    remoteJid === 'status@broadcast' ||
    remoteJid.includes('@newsletter')
  ) {
    return { ignored: true, reason: 'Remetente inválido ou mensagem de grupo.' };
  }

  const cleanText = incomingText.trim();
  const hasImage = Boolean(params.imageBuffer && params.imageBuffer.length > 0);
  if (!cleanText && !hasImage) {
    return { ignored: true, reason: 'Mensagem sem conteúdo textual.' };
  }

  const rawDigits =
    extractJidPhoneDigits(remoteJid) || extractJidPhoneDigits(params.participant);
  const whatsappNormalized = normalizeBrWhatsapp(rawDigits);
  if (!whatsappNormalized) {
    return { ignored: true, reason: 'Telefone não reconhecido.' };
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  cleanupOldAiSupportRecords(nowMs);
  const wpp = ensureTenantWhatsappConfig(tenantId);

  let botSession = db.whatsappBotSessions.find(
    (s) => s.tenantId === tenantId && whatsappNumbersMatch(s.whatsappNormalized, whatsappNormalized),
  );
  if (!botSession) {
    botSession = {
      id: newId('bot'),
      tenantId,
      whatsappNormalized,
      pausedUntil: null,
      lastTestCreatedAt: null,
      sessionClosedAt: null,
      lastInteractionAt: nowIso,
      aiSupportMode: false,
      aiHistory: [],
    };
    db.whatsappBotSessions.push(botSession);
  }
  botSession.lastInteractionAt = nowIso;

  const effectiveAiConfig = resolveEffectiveAiConfig(
    tenantId,
    params.connectedPhoneNumber,
    params.sockUserId,
  );
  const isAiOption5Enabled = Boolean(effectiveAiConfig);
  if (!isAiOption5Enabled && botSession.aiSupportMode) {
    botSession.aiSupportMode = false;
  }
  if (botSession.aiSupportMode && botSession.aiUpdatedAt) {
    const aiAgeMs = nowMs - new Date(botSession.aiUpdatedAt).getTime();
    if (Number.isFinite(aiAgeMs) && aiAgeMs > 2 * 60 * 60 * 1000) {
      botSession.aiSupportMode = false;
    }
  }

  const sanitizedText = cleanText.replace(/[\u200B-\u200F\uFEFF]/g, '').trim();
  const explicitNumericMatch = sanitizedText.match(
    /^(?:(?:op[çc][aã]o|opc|n[uú]mero|num)\s*)?([012359])(?:[\s\p{P}\p{S}\p{M}]*)$/iu,
  );
  const explicitDigit = explicitNumericMatch?.[1] || '';
  const resolveDirectNumericOption = (
    aiActive: boolean,
  ): '0' | '1' | '2' | '3' | '5' | '9' | null => {
    if (!explicitDigit) return null;
    if (explicitDigit === '5') {
      return aiActive ? '5' : null;
    }
    if (
      explicitDigit === '0' ||
      explicitDigit === '1' ||
      explicitDigit === '2' ||
      explicitDigit === '3' ||
      explicitDigit === '9'
    ) {
      return explicitDigit;
    }
    return null;
  };
  const isOption5Trigger =
    isAiOption5Enabled &&
    (explicitDigit === '5' ||
      /^5(\s*✨.*)?$/i.test(sanitizedText) ||
      /^(ia|ajuda\s+painel|integrar\s+painel|suporte\s*ia|assistente\s*ia|ajuda\s+gateway|integrar\s+gateway)(\s*✨.*)?$/i.test(
        sanitizedText,
      ));

  const handoffUntilMs = botSession.humanHandoffUntil
    ? new Date(botSession.humanHandoffUntil).getTime()
    : 0;
  const pausedUntilMs = botSession.pausedUntil ? new Date(botSession.pausedUntil).getTime() : 0;
  const hasActiveHumanHandoff = Number.isFinite(handoffUntilMs) && handoffUntilMs > nowMs;
  const hasActiveBotPause = Number.isFinite(pausedUntilMs) && pausedUntilMs > nowMs;

  if (hasActiveHumanHandoff) {
    persistStore();
    return { ignored: true, reason: 'BOT_PAUSED', whatsappNormalized };
  }

  if (hasActiveBotPause) {
    if (isOption5Trigger) {
      botSession.pausedUntil = null;
    } else {
      persistStore();
      return { ignored: true, reason: 'BOT_PAUSED', whatsappNormalized };
    }
  }

  const customer = db.customers.find(
    (c) =>
      c.tenantId === tenantId &&
      isCustomerNotDeleted(c) &&
      whatsappNumbersMatch(c.whatsapp, whatsappNormalized),
  );

  const sentPendingInvoices = customer
    ? db.invoices.filter(
        (inv) =>
          inv.tenantId === tenantId &&
          inv.customerId === customer.id &&
          inv.whatsappSent &&
          inv.status === 'PENDING',
      )
    : [];

  const isAdminOwner = effectiveAiConfig
    ? isSenderAdminOwner({
        aiConfig: effectiveAiConfig,
        senderNormalized: whatsappNormalized,
        remoteJid,
        participant: params.participant,
        connectedPhoneNumber: params.connectedPhoneNumber,
        sockUserId: params.sockUserId,
        fromMe: false,
        isFromMeSelfChat: false,
      })
    : false;

  const rawTriggerRule = String(wpp.botTriggerRule || 'AFTER_COLLECTION_OR_EXACT_MATCH');
  const triggerRule: BotTriggerRule =
    rawTriggerRule === 'AFTER_COLLECTION_ONLY' || rawTriggerRule === 'AFTER_BILLING_ONLY'
      ? 'AFTER_COLLECTION_ONLY'
      : rawTriggerRule === 'ALWAYS_ACTIVE'
        ? 'ALWAYS_ACTIVE'
        : 'AFTER_COLLECTION_OR_EXACT_MATCH';

  const hasActiveCollection = Boolean(customer && sentPendingInvoices.length > 0);
  const isInActiveAiMode = Boolean(isAiOption5Enabled && botSession.aiSupportMode);
  const configuredExactKeywords = (
    wpp.botExactMatchKeywords !== undefined
      ? wpp.botExactMatchKeywords
      : DEFAULT_BOT_EXACT_MATCH_KEYWORDS
  )
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
  const normalizedIncomingLower = cleanText.trim().toLowerCase();
  const isCustomExactMatch = configuredExactKeywords.includes(normalizedIncomingLower);
  const directNumericOption = resolveDirectNumericOption(isAiOption5Enabled);
  const isKnownMenuCommand = Boolean(explicitDigit);
  const isExactMatchTrigger =
    isCustomExactMatch || isKnownMenuCommand || isOption5Trigger;

  if (!isInActiveAiMode) {
    if (triggerRule === 'AFTER_COLLECTION_ONLY') {
      if (!hasActiveCollection) {
        return {
          ignored: true,
          reason: 'AFTER_COLLECTION_ONLY: Silêncio absoluto para contato sem cobrança ativa recente.',
          whatsappNormalized,
        };
      }
    } else if (triggerRule === 'AFTER_COLLECTION_OR_EXACT_MATCH') {
      if (!hasActiveCollection && !isExactMatchTrigger) {
        return {
          ignored: true,
          reason:
            'AFTER_COLLECTION_OR_EXACT_MATCH: Silêncio absoluto pois não há cobrança ativa nem match exato/comando.',
          whatsappNormalized,
        };
      }
    }
  }

  if (botSession.sessionClosedAt) {
    const closedAtMs = new Date(botSession.sessionClosedAt).getTime();
    const hasNewerCollection = sentPendingInvoices.some((inv) => {
      const invTimeMs = new Date(inv.updatedAt || inv.createdAt).getTime();
      return invTimeMs > closedAtMs;
    });
    const canReopenByRule =
      triggerRule !== 'AFTER_COLLECTION_ONLY' &&
      (isCustomExactMatch ||
        (Boolean(directNumericOption) && directNumericOption !== '9') ||
        isOption5Trigger ||
        triggerRule === 'ALWAYS_ACTIVE');
    const canReopenByAi =
      triggerRule === 'AFTER_COLLECTION_ONLY'
        ? isInActiveAiMode
        : isAiOption5Enabled && (Boolean(botSession.aiSupportMode) || isOption5Trigger || isAdminOwner);
    if (!hasNewerCollection && !canReopenByRule && !canReopenByAi) {
      return {
        ignored: true,
        reason: 'SESSION_CLOSED: Atendimento encerrado até o próximo ciclo de cobrança.',
        whatsappNormalized,
      };
    }
    botSession.sessionClosedAt = null;
    botSession.mainMenuShown = false;
  }

  const baseHostUrl =
    params.baseHostUrl || (process.env.APP_URL ? process.env.APP_URL.trim() : undefined);

  let replyText = '';
  let mediaType: 'text' | 'image' | 'audio' = 'text';
  let mediaUrl: string | undefined = undefined;
  let actionTaken = 'MENU';

  const server = customer
    ? db.servers.find((s) => s.id === customer.serverId && s.tenantId === tenantId)
    : undefined;
  const plan = customer
    ? db.plans.find((p) => p.id === customer.planId && p.tenantId === tenantId)
    : undefined;
  const plainPass = customer ? decryptSecret(customer.passwordEnc) : '';
  const expiryPt = customer
    ? new Date(customer.expiresAt).toLocaleDateString('pt-BR', {
        timeZone: 'America/Sao_Paulo',
      })
    : '';
  const displayName = customer?.name || String(pushName || 'Cliente');

  const buildWelcomeMenu = (fallbackOnly = false) => {
    botSession.mainMenuShown = true;
    const targetTpl = fallbackOnly ? wpp.botFallback : wpp.botWelcomeMessage;
    const defaultMenuStr = DEFAULT_BOT_WELCOME_TEMPLATE;
    const fallbackStr = fallbackOnly
      ? 'Opção inválida. Digite 1 para Renovar, 2 para Dados de Acesso, 3 para Teste Grátis, 0 para Atendente ou 9 para Encerrar.'
      : defaultMenuStr;

    const resTpl = formatBotTemplate(targetTpl, fallbackStr, {
      nome: displayName,
      usuario: customer?.username || '—',
      servidor: server?.name || 'Principal',
      plano: plan?.name || 'Mensal',
      vencimento: expiryPt || '—',
      valor: customer ? formatBrl(customer.planPriceCents || plan?.priceCents || 3500) : 'R$ 0,00',
    });

    return {
      ...resTpl,
      text: fallbackOnly ? resTpl.text : injectAiMenuOptionIfEnabled(resTpl.text, isAiOption5Enabled),
    };
  };

  const isFarewellOrPostponement =
    directNumericOption === '9' ||
    /^(obrigad|valeu|tchau|pode encerrar|depois eu pago|ja paguei|já paguei|tudo certo|só vou ter|so vou ter|agradec)/i.test(
      sanitizedText,
    );

  if (isAiOption5Enabled && effectiveAiConfig && botSession.aiSupportMode) {
    if (/^(0|sair|voltar|menu)$/i.test(sanitizedText)) {
      actionTaken = 'MENU';
      botSession.aiSupportMode = false;
      botSession.aiUpdatedAt = nowIso;
      const menuTpl = buildWelcomeMenu(false);
      replyText = menuTpl.text;
      mediaType = menuTpl.mediaType;
      mediaUrl = menuTpl.mediaUrl;
    } else {
      const access = checkAiSupportAccess({
        aiConfig: effectiveAiConfig,
        senderNormalized: whatsappNormalized,
        remoteJid,
        participant: params.participant,
        customerName: displayName,
        connectedPhoneNumber: params.connectedPhoneNumber,
        sockUserId: params.sockUserId,
        fromMe: params.fromMe,
        isFromMeSelfChat: params.isFromMeSelfChat,
        nowMs,
      });

      if (!access.allowed) {
        actionTaken = 'AI_SUPPORT_DENIED';
        botSession.aiSupportMode = false;
        botSession.aiUpdatedAt = nowIso;
        replyText = access.replyText;
        mediaType = access.mediaType;
        mediaUrl = access.mediaUrl;
      } else {
        actionTaken = 'AI_SUPPORT';
        const aiRes = await generatePainelSyncAiReply({
          tenantId: access.matchedTenant?.id || params.tenantId,
          systemContext: effectiveAiConfig.botAiSystemContext,
          history: botSession.aiHistory || [],
          userMessage: cleanText,
          imageBuffer: params.imageBuffer,
          imageMimeType: params.imageMimeType,
          isAdminOwner: access.isAdminOwner,
          tenantName: access.matchedTenant?.name,
        });

        const userHistoryText = hasImage
          ? cleanText
            ? `[Print enviado] ${cleanText}`
            : '[Print/Imagem enviada pelo usuário]'
          : cleanText;

        const nextHistory = [
          ...(botSession.aiHistory || []),
          { role: 'user' as const, text: userHistoryText, createdAt: nowIso },
          { role: 'model' as const, text: aiRes.replyText, createdAt: nowIso },
        ].slice(-10);

        botSession.aiHistory = nextHistory;
        botSession.aiUpdatedAt = nowIso;

        if (aiRes.ok && !access.isAdminOwner && access.matchedTenant) {
          incrementTenantDailyAiCount(access.matchedTenant.id, getBrtDateKey(nowMs), nowIso);
        }

        replyText = aiRes.replyText;
      }
    }
  } else if ((isOption5Trigger || directNumericOption === '5') && effectiveAiConfig) {
    botSession.mainMenuShown = true;
    const access = checkAiSupportAccess({
      aiConfig: effectiveAiConfig,
      senderNormalized: whatsappNormalized,
      remoteJid,
      participant: params.participant,
      customerName: displayName,
      connectedPhoneNumber: params.connectedPhoneNumber,
      sockUserId: params.sockUserId,
      fromMe: params.fromMe,
      isFromMeSelfChat: params.isFromMeSelfChat,
      nowMs,
    });

    if (!access.allowed) {
      actionTaken = 'AI_SUPPORT_DENIED';
      replyText = access.replyText;
      mediaType = access.mediaType;
      mediaUrl = access.mediaUrl;
    } else {
      actionTaken = 'AI_SUPPORT_START';
      const defaultIntro = DEFAULT_BOT_AI_WELCOME_TEMPLATE;
      const introTpl = formatBotTemplate(
        effectiveAiConfig.botAiWelcomeMessage,
        defaultIntro,
        { nome: displayName },
      );
      botSession.aiSupportMode = true;
      botSession.aiMatchedTenantId = access.matchedTenant?.id || null;
      botSession.aiIsAdminOwner = access.isAdminOwner;
      botSession.aiUpdatedAt = nowIso;
      botSession.pausedUntil = null;
      botSession.sessionClosedAt = null;
      botSession.aiHistory = [{ role: 'model', text: introTpl.text, createdAt: nowIso }];
      replyText = introTpl.text;
      mediaType = introTpl.mediaType;
      mediaUrl = introTpl.mediaUrl;
    }
  } else if (isFarewellOrPostponement) {
    actionTaken = 'CLOSE_SESSION';
    botSession.sessionClosedAt = nowIso;
    botSession.aiSupportMode = false;
    botSession.mainMenuShown = false;
    const resTpl = formatBotTemplate(
      wpp.botOption9Close,
      'Atendimento encerrado. Caso precise de algo mais, é só mandar uma mensagem. Tenha um ótimo dia!',
      { nome: displayName },
    );
    replyText = resTpl.text;
    mediaType = resTpl.mediaType;
    mediaUrl = resTpl.mediaUrl;
  } else if (directNumericOption === '0') {
    actionTaken = 'HANDOFF_OPERATOR';
    botSession.aiSupportMode = false;
    botSession.aiHistory = [];
    botSession.mainMenuShown = false;
    botSession.sessionClosedAt = nowIso;
    botSession.pausedUntil = new Date(nowMs + 4 * 60 * 60 * 1000).toISOString();

    const alert: OperatorNotification = {
      id: newId('alt'),
      tenantId,
      customerId: customer?.id || null,
      customerName: customer?.name || String(pushName || whatsappNormalized),
      whatsappNormalized,
      message: customer
        ? 'Cliente solicitou atendimento humano pelo chatbot WhatsApp (Opção 0).'
        : 'Contato solicitou atendimento humano pelo chatbot WhatsApp (Opção 0 — possível liberação de Suporte IA).',
      status: 'OPEN',
      createdAt: nowIso,
    };
    db.supportAlerts.unshift(alert);
    if (db.supportAlerts.length > 200) db.supportAlerts = db.supportAlerts.slice(0, 200);

    const firstAdminNumber = String(wpp.botAiAdminNumbers || '')
      .split(/[\n,;]+/)
      .map((item) => item.trim())
      .find(Boolean);
    const rawAgentSource =
      (wpp.humanAgentWhatsapp || '').trim() ||
      (wpp.botAiPrimaryPhoneNumber || '').trim() ||
      firstAdminNumber ||
      (db.platformSupport?.supportWhatsapp || '').trim();
    const cleanedAgentDigits = rawAgentSource.replace(/\D/g, '').replace(/^0+/, '');
    const digitsWithout55 =
      cleanedAgentDigits.startsWith('55') && cleanedAgentDigits.length >= 12
        ? cleanedAgentDigits.slice(2)
        : cleanedAgentDigits;
    const whatsappAtendente = digitsWithout55 ? `55${digitsWithout55}` : '';
    const linkAtendente = digitsWithout55
      ? `https://wa.me/55${digitsWithout55}?text=Ol%C3%A1!%20Vim%20pelo%20autoatendimento%20e%20preciso%20falar%20com%20um%20atendente.`
      : '';

    const candidateTemplate = wpp.humanAgentTemplate?.text?.trim()
      ? wpp.humanAgentTemplate
      : wpp.botOption0Handoff;
    const templateNeedsLink = (candidateTemplate?.text || DEFAULT_HUMAN_AGENT_TEMPLATE).includes(
      '{{link_atendente}}',
    );
    const resTpl =
      !linkAtendente && templateNeedsLink
        ? formatBotTemplate(
            wpp.botOption0Handoff,
            'Atendimento humano solicitado! As respostas automáticas foram pausadas por 4 horas e um operador já foi notificado para falar com você.',
            {
              nome: displayName,
              whatsapp_atendente: '',
              link_atendente: '',
            },
          )
        : formatBotTemplate(
            wpp.humanAgentTemplate,
            DEFAULT_HUMAN_AGENT_TEMPLATE,
            {
              nome: displayName,
              whatsapp_atendente: whatsappAtendente,
              link_atendente: linkAtendente,
            },
          );
    replyText = resTpl.text;
    mediaType = resTpl.mediaType;
    mediaUrl = resTpl.mediaUrl;
  } else if (directNumericOption === '1') {
    botSession.mainMenuShown = true;
    if (!customer) {
      actionTaken = 'RENEW_PIX_NO_CUSTOMER';
      replyText =
        'Não encontramos uma assinatura ativa vinculada a este número.\n\nDigite *3* para gerar um Teste Grátis, *0* para falar com um atendente ou *menu* para ver as opções.';
    } else {
      actionTaken = 'RENEW_PIX';
      const gateway =
        db.gateways.find((g) => g.tenantId === tenantId && g.active) ||
        db.gateways.find((g) => g.tenantId === tenantId);

      if (!gateway) {
        replyText =
          'No momento nenhum gateway PIX está disponível. Digite 0 para falar com um atendente ou 9 para encerrar.';
      } else {
        const amountCents = customer.planPriceCents || plan?.priceCents || 3500;
        const webhookUrl = baseHostUrl
          ? `${baseHostUrl.replace(/\/$/, '')}/api/webhooks/pix/${tenantId}/${gateway.provider}`
          : undefined;
        let generated;
        try {
          generated = await getPaymentGatewayStrategy(gateway.provider).gerarCobranca({
            gateway,
            amountCents,
            merchantName: tenant.name,
            description: `${plan?.name || 'Renovação'} - ${customer.name}`,
            customerName: customer.name,
            customerEmail: customer.email || undefined,
            customerPhone: customer.whatsapp || undefined,
            customerId: customer.id,
            customerCpfCnpj: customer.cpfCnpj || undefined,
            webhookUrl,
            txidPrefix: 'BOT',
          });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : 'Falha ao gerar cobrança PIX no gateway.';
          actionTaken = 'RENEW_PIX_ERROR';
          addIntegrationLog({
            tenantId,
            action: 'CHATBOT_PIX_ERROR',
            engine: `PIX_${gateway.provider}`,
            status: 'ERROR',
            summary: `Falha ao gerar PIX via Chatbot para ${customer.name}: ${errMsg}`,
            durationMs: Date.now() - nowMs,
            sandbox: gateway.sandbox,
            errorScreenshot: null,
            metadata: { customerId: customer.id, provider: gateway.provider },
          });
          replyText =
            'Não foi possível gerar o PIX automático neste momento devido a uma indisponibilidade no gateway de pagamento. Digite *0* para falar com um atendente.';
          generated = null;
        }

        if (generated) {
          const chargeToken = crypto.randomBytes(12).toString('hex');
          const charge: PixCharge = {
            id: newId('pix'),
            tenantId,
            gatewayId: gateway.id,
            provider: gateway.provider,
            customerId: customer.id,
            description: `${plan?.name || 'Renovação'} - Autoatendimento`,
            chargeToken,
            txid: generated.txid,
            providerReferenceId: generated.providerReferenceId,
            amountCents,
            brCode: generated.brCode,
            qrCodeDataUrl: generated.qrCodeDataUrl,
            status: 'PENDING',
            sandbox: gateway.sandbox,
            expiresAt: new Date(nowMs + 60 * 60 * 1000).toISOString(),
            paidAt: null,
            createdAt: nowIso,
          };
          db.pixCharges.unshift(charge);
          upsertInvoiceForCharge({
            tenantId,
            customer,
            planId: customer.planId,
            charge,
            stage: 'MANUAL',
            whatsappSent: true,
          });
          const payUrl = buildPublicPayUrl(chargeToken, baseHostUrl);
          const resTpl = formatBotTemplate(
            wpp.botOption1Renew,
            'PIX gerado para {{nome}} ({{plano}}) — Valor: {{valor}}\n\nLink de pagamento:\n{{link_pagamento}}\n\nPIX Copia e Cola:\n{{pix_copia_cola}}',
            {
              nome: customer.name || 'Cliente',
              usuario: customer.username,
              servidor: server?.name || 'Principal',
              plano: plan?.name || 'Assinatura',
              valor: formatBrl(amountCents),
              vencimento: expiryPt,
              pix_copia_cola: generated.brCode,
              link_pagamento: payUrl || '',
              dias: String(plan?.durationDays || 30),
            },
          );
          replyText = resTpl.text;
          mediaType = resTpl.mediaType;
          mediaUrl = resTpl.mediaUrl;
        }
      }
    }
  } else if (directNumericOption === '2') {
    botSession.mainMenuShown = true;
    if (!customer) {
      actionTaken = 'ACCESS_DATA_NO_CUSTOMER';
      replyText =
        'Não encontramos dados de acesso vinculados a este número.\n\nDigite *3* para gerar um Teste Grátis, *0* para falar com um atendente ou *menu* para ver as opções.';
    } else {
      actionTaken = 'ACCESS_DATA';
      const resTpl = buildOption2AccessDataMessage({
        wpp,
        customer,
        planName: plan?.name,
        serverName: server?.name,
      });
      replyText = resTpl.text;
      mediaType = resTpl.mediaType;
      mediaUrl = resTpl.mediaUrl;
    }
  } else if (directNumericOption === '3') {
    botSession.mainMenuShown = true;
    actionTaken = 'FREE_TRIAL';
    const blockDays = Math.max(1, Number(wpp.botTrialBlockDays) || 30);
    const blockWindowMs = blockDays * 24 * 60 * 60 * 1000;
    const hasUsedSessionTest = db.whatsappBotSessions.some(
      (s) =>
        s.tenantId === tenantId &&
        whatsappNumbersMatch(s.whatsappNormalized, whatsappNormalized) &&
        Boolean(s.lastTestCreatedAt) &&
        nowMs - new Date(s.lastTestCreatedAt as string).getTime() < blockWindowMs,
    );
    const hasUsedLoggedTest = db.logs.some(
      (l) =>
        l.tenantId === tenantId &&
        l.action === 'WHATSAPP_BOT_FREE_TRIAL' &&
        l.status !== 'ERROR' &&
        whatsappNumbersMatch(String(l.metadata?.whatsappNormalized || ''), whatsappNormalized) &&
        nowMs - new Date(l.createdAt).getTime() < blockWindowMs,
    );
    const hasUsedRecentTest = hasUsedSessionTest || hasUsedLoggedTest;

    if (hasUsedRecentTest) {
      const resTpl = formatBotTemplate(
        wpp.botOption3TrialBlocked,
        DEFAULT_TRIAL_BLOCKED_TEMPLATE,
        {
          nome: customer?.name || String(pushName || 'Cliente'),
          dias: String(blockDays),
        },
      );
      replyText = resTpl.text;
      mediaType = resTpl.mediaType;
      mediaUrl = resTpl.mediaUrl;
    } else {
      const candidateServers = resolveTrialCandidateServers(tenantId, server);

      if (candidateServers.length === 0) {
        console.error('[Chatbot Opção 3] Nenhum servidor configurado para gerar teste grátis.', {
          tenantId,
          whatsappNormalized,
        });
        replyText =
          'No momento nenhum servidor está configurado para liberar o teste grátis. Digite *0* para falar com um atendente.';
      } else {
        const trialStartedAt = Date.now();
        const actionName = wpp.botTrialActionName?.trim() || 'create_test';
        const packageId = wpp.botTrialPackageId?.trim() || undefined;
        let succeededServer: ServerRecord | null = null;
        let succeededRes: Awaited<ReturnType<typeof executeServerQuickTest>> | null = null;
        let lastFailedServer: ServerRecord = candidateServers[0];
        let lastFailedMessage = 'Falha ao gerar teste no servidor ativo.';
        let lastFailedHttpStatus: number | null = null;

        for (const candidate of candidateServers.slice(0, 3)) {
          try {
            const quickRes = await executeServerQuickTest(candidate, {
              actionName,
              packageId,
              allowAiBrowserFallback: true,
            });
            if (quickRes.ok) {
              succeededServer = candidate;
              succeededRes = quickRes;
              break;
            }
            lastFailedServer = candidate;
            lastFailedMessage = quickRes.message;
            lastFailedHttpStatus = quickRes.httpStatus ?? null;
          } catch (err) {
            lastFailedServer = candidate;
            lastFailedMessage = err instanceof Error ? err.message : String(err);
          }
        }

        if (succeededServer && succeededRes) {
          const extracted = extractTrialDetailsFromApiResult(
            succeededRes,
            succeededServer,
            plan?.name,
          );
          botSession.lastTestCreatedAt = nowIso;
          scheduleTrialFollowup({
            tenantId,
            whatsappNormalized,
            customerName: customer?.name || pushName,
            serverId: succeededServer.id,
            trialUsername: extracted.usuario,
            delayMs: 3 * 60 * 60 * 1000,
          });
          addIntegrationLog({
            tenantId,
            action: 'WHATSAPP_BOT_FREE_TRIAL',
            engine: succeededServer.integrationMode,
            status: succeededServer.sandbox ? 'SANDBOX' : 'SUCCESS',
            summary: `Teste grátis "${extracted.usuario}" gerado via chatbot (${succeededRes.actionUsed || actionName}) em "${succeededServer.name}" para ${whatsappNormalized}.`,
            durationMs: Date.now() - trialStartedAt,
            sandbox: succeededServer.sandbox,
            errorScreenshot: null,
            metadata: {
              whatsappNormalized,
              remoteJid,
              serverId: succeededServer.id,
              username: extracted.usuario,
              actionUsed: succeededRes.actionUsed || actionName,
              usedAiFallback: succeededRes.usedAiFallback,
            },
          });

          const resTpl = formatBotTemplate(
            wpp.botOption3Trial,
            DEFAULT_ACCESS_DELIVERY_TEMPLATE,
            {
              nome: customer?.name || String(pushName || 'Cliente'),
              usuario: extracted.usuario,
              senha: extracted.senha,
              plano: extracted.plano,
              vencimento: extracted.vencimento,
              validade: extracted.vencimento,
              servidor: extracted.servidor,
              url: extracted.urlDns,
              dns: extracted.urlDns,
            },
          );
          replyText = resTpl.text;
          mediaType = resTpl.mediaType;
          mediaUrl = resTpl.mediaUrl;
        } else {
          console.error('[Chatbot Opção 3] Falha ao gerar teste grátis:', {
            tenantId,
            serverId: lastFailedServer.id,
            serverName: lastFailedServer.name,
            actionName,
            packageId,
            httpStatus: lastFailedHttpStatus,
            message: lastFailedMessage,
          });
          addIntegrationLog({
            tenantId,
            action: 'WHATSAPP_BOT_FREE_TRIAL_ERROR',
            engine: lastFailedServer.integrationMode,
            status: 'ERROR',
            summary: `Falha ao gerar teste grátis para ${whatsappNormalized} em "${lastFailedServer.name}": ${lastFailedMessage}`,
            durationMs: Date.now() - trialStartedAt,
            sandbox: lastFailedServer.sandbox,
            errorScreenshot: null,
            metadata: {
              whatsappNormalized,
              remoteJid,
              serverId: lastFailedServer.id,
              actionName,
              httpStatus: lastFailedHttpStatus,
            },
          });
          replyText =
            'No momento não foi possível gerar seu teste grátis automaticamente. Digite *0* para falar com um atendente que iremos liberar para você.';
        }
      }
    }
  } else {
    const isMenuTrigger =
      isCustomExactMatch ||
      /^(menu|oi|olá|ola|bom dia|boa tarde|boa noite|start|ajuda|help|inicio|início|voltar|teste|teste\s*gr[aá]tis)$/i.test(
        cleanText,
      );
    const shouldShowFullMenu = isMenuTrigger || !botSession.mainMenuShown;
    actionTaken = shouldShowFullMenu ? 'MENU' : 'FALLBACK';
    const resTpl = buildWelcomeMenu(!shouldShowFullMenu);
    replyText = resTpl.text;
    mediaType = resTpl.mediaType;
    mediaUrl = resTpl.mediaUrl;
  }

  persistStore();

  return {
    ignored: false,
    action: actionTaken,
    replyText,
    mediaType,
    mediaUrl,
    whatsappNormalized,
    customerName: customer?.name || null,
  };
}

export function logChatbotInteraction(params: {
  tenantId: string;
  engine: string;
  action: string;
  whatsappNormalized: string;
  customerName: string | null;
  delivered: boolean;
  durationMs: number;
}) {
  addIntegrationLog({
    tenantId: params.tenantId,
    action: `WHATSAPP_BOT_${params.action}`,
    engine: params.engine,
    status: params.delivered ? 'SUCCESS' : 'SANDBOX',
    summary: `Chatbot respondeu [${params.action}] para ${params.whatsappNormalized}${params.customerName ? ` (${params.customerName})` : ''}.`,
    durationMs: params.durationMs,
    sandbox: !params.delivered,
    errorScreenshot: null,
    metadata: {
      whatsappNormalized: params.whatsappNormalized,
      actionTaken: params.action,
      delivered: params.delivered,
    },
  });
}
