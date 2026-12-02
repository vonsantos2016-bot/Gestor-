import crypto from 'node:crypto';
import { upsertInvoiceForCharge } from './billingEngine.ts';
import { decryptSecret } from './crypto.ts';
import { normalizeBrWhatsapp } from './nameExtractor.ts';
import {
  addIntegrationLog,
  getDb,
  isCustomerNotDeleted,
  newId,
  persistStore,
} from './store.ts';
import { getPaymentGatewayStrategy } from './strategies/PaymentGatewayStrategy.ts';
import type { OperatorNotification, PixCharge } from './types.ts';
import { buildPublicPayUrl, formatBrl } from './whatsapp.ts';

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

  const command = cleanText.split(/\s+/)[0];
  const baseHostUrl =
    params.baseHostUrl || (process.env.APP_URL ? process.env.APP_URL.trim() : undefined);

  let replyText = '';
  let actionTaken = 'MENU';

  // Regra 4: Detecção de encerramento (Opção 9 ou expressões de despedida / pagamento futuro)
  const isFarewellOrPostponement =
    command === '9' ||
    /^(9|obrigad|valeu|tchau|pode encerrar|depois eu pago|ja paguei|já paguei|tudo certo|só vou ter|so vou ter|agradec)/i.test(
      cleanText,
    );

  if (isFarewellOrPostponement) {
    actionTaken = 'CLOSE_SESSION';
    botSession.sessionClosedAt = nowIso;
    replyText =
      'Atendimento encerrado. Caso precise de algo mais, é só mandar uma mensagem. Tenha um ótimo dia!';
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

    replyText =
      'Atendimento humano solicitado! As respostas automáticas foram pausadas por 4 horas e um operador já foi notificado para falar com você.';
  } else if (command === '1') {
    actionTaken = 'RENEW_PIX';
    const gateway =
      db.gateways.find((g) => g.tenantId === tenantId && g.active) ||
      db.gateways.find((g) => g.tenantId === tenantId);

    if (!gateway) {
      replyText =
        'No momento nenhum gateway PIX está disponível. Digite 0 para falar com um atendente ou 9 para encerrar.';
    } else {
      const plan = db.plans.find((p) => p.id === customer.planId && p.tenantId === tenantId);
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
      replyText = [
        `PIX gerado para ${customer.name} (${plan?.name || 'Assinatura'}) — Valor: ${formatBrl(amountCents)}`,
        '',
        payUrl ? `Link de pagamento: ${payUrl}` : '',
        payUrl ? '' : '',
        'PIX Copia e Cola:',
        generated.brCode,
      ]
        .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
        .join('\n');
    }
  } else if (command === '2') {
    actionTaken = 'ACCESS_DATA';
    const server = db.servers.find((s) => s.id === customer.serverId && s.tenantId === tenantId);
    const plan = db.plans.find((p) => p.id === customer.planId && p.tenantId === tenantId);
    const plainPass = decryptSecret(customer.passwordEnc);
    const expiryPt = new Date(customer.expiresAt).toLocaleDateString('pt-BR', {
      timeZone: 'America/Sao_Paulo',
    });
    replyText = [
      `Seus Dados de Acesso (${customer.name}):`,
      `Servidor: ${server?.name || 'Principal'}`,
      `Usuário: ${customer.username}`,
      `Senha: ${plainPass || '******'}`,
      `Plano: ${plan?.name || 'Mensal'}`,
      `Vencimento: ${expiryPt}`,
    ].join('\n');
  } else {
    // Regra 2: Disparo do Menu de Autoatendimento SOMENTE APÓS cobrança enviada e interação válida
    const greetingName = customer.name || String(pushName || 'Cliente');
    replyText = [
      `Olá ${greetingName}! Bem-vindo ao autoatendimento.`,
      'Responda apenas com o número da opção desejada:',
      '',
      '1 — Renovar Assinatura / Gerar PIX',
      '2 — Meus Dados de Acesso',
      '0 — Falar com Atendente',
      '9 — Encerrar Atendimento',
    ].join('\n');
  }

  persistStore();

  return {
    ignored: false,
    action: actionTaken,
    replyText,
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
