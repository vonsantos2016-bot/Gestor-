import crypto from 'node:crypto';
import { getPanelAdapter, type PanelCallResult } from './adapters/PanelAdapter.ts';
import { upsertInvoiceForCharge } from './billingEngine.ts';
import { decryptSecret } from './crypto.ts';
import { normalizeBrWhatsapp } from './nameExtractor.ts';
import {
  DEFAULT_ACCESS_DELIVERY_TEMPLATE,
  DEFAULT_OPTION2_DATA_TEMPLATE,
  DEFAULT_TRIAL_BLOCKED_TEMPLATE,
  addIntegrationLog,
  ensureTenantWhatsappConfig,
  getDb,
  isCustomerNotDeleted,
  newId,
  persistStore,
} from './store.ts';
import { getPaymentGatewayStrategy } from './strategies/PaymentGatewayStrategy.ts';
import type { OperatorNotification, PixCharge, ServerRecord } from './types.ts';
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
      rawObj.exp_date,
      rawObj.expires_at,
      rawObj.expiresAt,
      rawObj.data_expiracao,
      subObj.vencimento,
      subObj.exp_date,
      subObj.expires_at,
      subObj.expiresAt,
    );
    if (rawExp) {
      vencimento = rawExp;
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

  let fallbackHost = trialServer.name || 'Principal';
  try {
    const u = new URL(String(trialServer.url || '').trim());
    if (u.hostname) fallbackHost = u.hostname;
  } catch {
    // keep trialServer.name
  }

  const servidor =
    pick(
      rawObj.servidor,
      rawObj.server,
      rawObj.server_name,
      rawObj.dns,
      rawObj.host,
      rawObj.domain,
      subObj.servidor,
      subObj.server,
      subObj.server_name,
      subObj.dns,
      subObj.host,
      subObj.domain,
    ) || fallbackHost;

  return { usuario, senha, plano, vencimento, servidor };
}

function whatsappNumbersMatch(rawA: string, rawB: string): boolean {
  const a = normalizeBrWhatsapp(rawA);
  const b = normalizeBrWhatsapp(rawB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.startsWith('55') && b.startsWith('55')) {
    const stripNinth = (n: string) =>
      n.length === 13 && n[4] === '9' ? `${n.slice(0, 4)}${n.slice(5)}` : n;
    return stripNinth(a) === stripNinth(b);
  }
  return false;
}

export interface ChatbotProcessParams {
  tenantId: string;
  remoteJid: string;
  pushName?: string;
  incomingText: string;
  baseHostUrl?: string;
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

  if (
    !remoteJid ||
    remoteJid.includes('@g.us') ||
    remoteJid === 'status@broadcast' ||
    remoteJid.includes('@newsletter')
  ) {
    return { ignored: true, reason: 'Remetente inválido ou mensagem de grupo.' };
  }

  const cleanText = incomingText.trim();
  if (!cleanText) {
    return { ignored: true, reason: 'Mensagem sem conteúdo textual.' };
  }

  const rawDigits = remoteJid.split('@')[0].split(':')[0].replace(/\D/g, '');
  const whatsappNormalized = normalizeBrWhatsapp(rawDigits);
  if (!whatsappNormalized) {
    return { ignored: true, reason: 'Telefone não reconhecido.' };
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  let botSession = db.whatsappBotSessions.find(
    (s) => s.tenantId === tenantId && s.whatsappNormalized === whatsappNormalized,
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
    };
    db.whatsappBotSessions.push(botSession);
  }
  botSession.lastInteractionAt = nowIso;

  if (botSession.pausedUntil && new Date(botSession.pausedUntil).getTime() > nowMs) {
    persistStore();
    return { ignored: true, reason: 'BOT_PAUSED', whatsappNormalized };
  }

  const customer = db.customers.find(
    (c) =>
      c.tenantId === tenantId &&
      isCustomerNotDeleted(c) &&
      whatsappNumbersMatch(c.whatsapp, whatsappNormalized),
  );

  // Regra 1: Gatilho Inicial (Bloqueio antes da cobrança)
  // Se o contato não for um cliente com cobrança pendente já enviada (whatsappSent = true), permanecer em silêncio absoluto
  if (!customer) {
    return {
      ignored: true,
      reason: 'COLLECTION_NOT_SENT_YET: Contato sem cobrança enviada.',
      whatsappNormalized,
    };
  }

  const sentPendingInvoices = db.invoices.filter(
    (inv) => inv.customerId === customer.id && inv.whatsappSent && inv.status === 'PENDING',
  );

  if (sentPendingInvoices.length === 0) {
    return {
      ignored: true,
      reason: 'COLLECTION_NOT_SENT_YET: Aguardando disparo da mensagem automática de cobrança.',
      whatsappNormalized,
    };
  }

  if (botSession.sessionClosedAt) {
    const closedAtMs = new Date(botSession.sessionClosedAt).getTime();
    const hasNewerCollection = sentPendingInvoices.some((inv) => {
      const invTimeMs = new Date(inv.updatedAt || inv.createdAt).getTime();
      return invTimeMs > closedAtMs;
    });
    if (!hasNewerCollection) {
      return {
        ignored: true,
        reason: 'SESSION_CLOSED: Atendimento encerrado até o próximo ciclo de cobrança.',
        whatsappNormalized,
      };
    }
    botSession.sessionClosedAt = null;
  }

  const wpp = ensureTenantWhatsappConfig(tenantId);
  const command = cleanText.split(/\s+/)[0];
  const baseHostUrl =
    params.baseHostUrl || (process.env.APP_URL ? process.env.APP_URL.trim() : undefined);

  let replyText = '';
  let mediaType: 'text' | 'image' | 'audio' = 'text';
  let mediaUrl: string | undefined = undefined;
  let actionTaken = 'MENU';

  const server = db.servers.find((s) => s.id === customer.serverId && s.tenantId === tenantId);
  const plan = db.plans.find((p) => p.id === customer.planId && p.tenantId === tenantId);
  const plainPass = decryptSecret(customer.passwordEnc);
  const expiryPt = new Date(customer.expiresAt).toLocaleDateString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
  });

  const isFarewellOrPostponement =
    command === '9' ||
    /^(9|obrigad|valeu|tchau|pode encerrar|depois eu pago|ja paguei|já paguei|tudo certo|só vou ter|so vou ter|agradec)/i.test(
      cleanText,
    );

  if (isFarewellOrPostponement) {
    actionTaken = 'CLOSE_SESSION';
    botSession.sessionClosedAt = nowIso;
    const resTpl = formatBotTemplate(
      wpp.botOption9Close,
      'Atendimento encerrado. Caso precise de algo mais, é só mandar uma mensagem. Tenha um ótimo dia!',
      { nome: customer.name || 'Cliente' },
    );
    replyText = resTpl.text;
    mediaType = resTpl.mediaType;
    mediaUrl = resTpl.mediaUrl;
  } else if (command === '0') {
    actionTaken = 'HANDOFF_OPERATOR';
    botSession.pausedUntil = new Date(nowMs + 4 * 60 * 60 * 1000).toISOString();

    const alert: OperatorNotification = {
      id: newId('alt'),
      tenantId,
      customerId: customer.id,
      customerName: customer.name || String(pushName || whatsappNormalized),
      whatsappNormalized,
      message: 'Cliente solicitou atendimento humano pelo chatbot WhatsApp (Opção 0).',
      status: 'OPEN',
      createdAt: nowIso,
    };
    db.supportAlerts.unshift(alert);
    if (db.supportAlerts.length > 200) db.supportAlerts = db.supportAlerts.slice(0, 200);

    const resTpl = formatBotTemplate(
      wpp.botOption0Handoff,
      'Atendimento humano solicitado! As respostas automáticas foram pausadas por 4 horas e um operador já foi notificado para falar com você.',
      { nome: customer.name || 'Cliente' },
    );
    replyText = resTpl.text;
    mediaType = resTpl.mediaType;
    mediaUrl = resTpl.mediaUrl;
  } else if (command === '1') {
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
      const generated = await getPaymentGatewayStrategy(gateway.provider).gerarCobranca({
        gateway,
        amountCents,
        merchantName: tenant.name,
        description: `${plan?.name || 'Renovação'} - ${customer.name}`,
        customerName: customer.name,
        customerEmail: customer.email || undefined,
        customerCpfCnpj: customer.cpfCnpj || undefined,
        webhookUrl,
        txidPrefix: 'BOT',
      });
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
  } else if (command === '2') {
    actionTaken = 'ACCESS_DATA';
    const resTpl = formatBotTemplate(
      wpp.botOption2Data,
      DEFAULT_OPTION2_DATA_TEMPLATE,
      {
        nome: customer.name || 'Cliente',
        usuario: customer.username,
        senha: plainPass || '******',
        servidor: server?.name || 'Principal',
        plano: plan?.name || 'Mensal',
        vencimento: expiryPt,
      },
    );
    replyText = resTpl.text;
    mediaType = resTpl.mediaType;
    mediaUrl = resTpl.mediaUrl;
  } else if (command === '3') {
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
          nome: customer.name || 'Cliente',
          dias: String(blockDays),
        },
      );
      replyText = resTpl.text;
      mediaType = resTpl.mediaType;
      mediaUrl = resTpl.mediaUrl;
    } else {
      const trialServer =
        server ||
        db.servers.find((s) => s.tenantId === tenantId && s.status === 'ONLINE') ||
        db.servers.find((s) => s.tenantId === tenantId);

      if (!trialServer) {
        console.error('[Chatbot Opção 3] Nenhum servidor configurado para gerar teste grátis.', {
          tenantId,
          whatsappNormalized,
        });
        replyText =
          'No momento nenhum servidor está configurado para liberar o teste grátis. Digite 0 para falar com um atendente.';
      } else {
        const trialStartedAt = Date.now();
        const actionName = wpp.botTrialActionName?.trim() || 'create_test';
        const packageId = wpp.botTrialPackageId?.trim() || undefined;
        try {
          const adapter = getPanelAdapter(trialServer);
          const apiRes = await adapter.createQuickTest(trialServer, {
            actionName,
            packageId,
          });

          if (!apiRes.ok) {
            console.error('[Chatbot Opção 3] Erro na manager-api ao gerar teste grátis:', {
              tenantId,
              serverId: trialServer.id,
              serverName: trialServer.name,
              actionName,
              packageId,
              httpStatus: apiRes.httpStatus,
              message: apiRes.message,
              raw: apiRes.raw,
            });
            addIntegrationLog({
              tenantId,
              action: 'WHATSAPP_BOT_FREE_TRIAL_ERROR',
              engine: trialServer.integrationMode,
              status: 'ERROR',
              summary: `Falha ao gerar teste grátis para ${whatsappNormalized} em "${trialServer.name}": ${apiRes.message}`,
              durationMs: Date.now() - trialStartedAt,
              sandbox: trialServer.sandbox,
              errorScreenshot: null,
              metadata: {
                whatsappNormalized,
                remoteJid,
                serverId: trialServer.id,
                actionName,
                httpStatus: apiRes.httpStatus ?? null,
              },
            });
            replyText =
              'Não foi possível gerar seu teste grátis no momento. Por favor, digite 0 para falar com um atendente que iremos liberar para você.';
          } else {
            const extracted = extractTrialDetailsFromApiResult(apiRes, trialServer, plan?.name);
            botSession.lastTestCreatedAt = nowIso;
            addIntegrationLog({
              tenantId,
              action: 'WHATSAPP_BOT_FREE_TRIAL',
              engine: trialServer.integrationMode,
              status: trialServer.sandbox ? 'SANDBOX' : 'SUCCESS',
              summary: `Teste grátis "${extracted.usuario}" gerado via chatbot (${apiRes.actionUsed || actionName}) em "${trialServer.name}" para ${whatsappNormalized}.`,
              durationMs: Date.now() - trialStartedAt,
              sandbox: trialServer.sandbox,
              errorScreenshot: null,
              metadata: {
                whatsappNormalized,
                remoteJid,
                serverId: trialServer.id,
                username: extracted.usuario,
                actionUsed: apiRes.actionUsed || actionName,
              },
            });

            const resTpl = formatBotTemplate(
              wpp.botOption3Trial,
              DEFAULT_ACCESS_DELIVERY_TEMPLATE,
              {
                nome: customer.name || String(pushName || 'Cliente'),
                usuario: extracted.usuario,
                senha: extracted.senha,
                plano: extracted.plano,
                vencimento: extracted.vencimento,
                servidor: extracted.servidor,
              },
            );
            replyText = resTpl.text;
            mediaType = resTpl.mediaType;
            mediaUrl = resTpl.mediaUrl;
          }
        } catch (err) {
          console.error('[Chatbot Opção 3] Exceção ao chamar manager-api para teste grátis:', {
            tenantId,
            serverId: trialServer.id,
            actionName,
            error: err instanceof Error ? err.message : String(err),
          });
          replyText =
            'Ocorreu uma instabilidade ao gerar seu teste grátis. Por favor, digite 0 para falar com um atendente.';
        }
      }
    }
  } else {
    const isMenuTrigger =
      /^(menu|oi|olá|ola|bom dia|boa tarde|boa noite|start|ajuda|help)/i.test(cleanText) ||
      !['1', '2', '3', '0', '9'].includes(command);

    const targetTpl = isMenuTrigger ? wpp.botWelcomeMessage : wpp.botFallback;
    const fallbackStr = isMenuTrigger
      ? 'Olá {{nome}}! Bem-vindo ao autoatendimento.\n\n1 — Renovar Assinatura / Gerar PIX\n2 — Meus Dados de Acesso\n3 — Teste Grátis\n0 — Falar com Atendente\n9 — Encerrar Atendimento'
      : 'Opção inválida. Digite 1 para Renovar, 2 para Dados de Acesso, 3 para Teste Grátis, 0 para Atendente ou 9 para Encerrar.';

    const resTpl = formatBotTemplate(targetTpl, fallbackStr, {
      nome: customer.name || String(pushName || 'Cliente'),
      usuario: customer.username,
      servidor: server?.name || 'Principal',
      plano: plan?.name || 'Mensal',
      vencimento: expiryPt,
      valor: formatBrl(customer.planPriceCents || plan?.priceCents || 3500),
    });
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
