import crypto from 'node:crypto';
import { getPanelAdapter } from './adapters/PanelAdapter.ts';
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
      normalizeBrWhatsapp(c.whatsapp) === whatsappNormalized,
  );

  const command = cleanText.split(/\s+/)[0];
  const baseHostUrl =
    params.baseHostUrl || (process.env.APP_URL ? process.env.APP_URL.trim() : undefined);

  let replyText = '';
  let actionTaken = 'MENU';

  if (command === '0') {
    actionTaken = 'HANDOFF_OPERATOR';
    botSession.pausedUntil = new Date(nowMs + 4 * 60 * 60 * 1000).toISOString();

    const alert: OperatorNotification = {
      id: newId('alt'),
      tenantId,
      customerId: customer?.id || null,
      customerName: customer?.name || String(pushName || whatsappNormalized),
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
    if (!customer) {
      replyText =
        'Não localizamos uma assinatura ativa para este número de WhatsApp. Digite 3 para gerar um Teste Grátis ou 0 para falar com um atendente.';
    } else {
      const gateway =
        db.gateways.find((g) => g.tenantId === tenantId && g.active) ||
        db.gateways.find((g) => g.tenantId === tenantId);

      if (!gateway) {
        replyText =
          'No momento nenhum gateway PIX está disponível. Digite 0 para falar com um atendente.';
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
    }
  } else if (command === '2') {
    actionTaken = 'ACCESS_DATA';
    if (!customer) {
      replyText =
        'Não localizamos cadastro vinculado a este WhatsApp. Digite 3 para gerar um Teste Grátis ou 0 para falar com um atendente.';
    } else {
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
    }
  } else if (command === '3') {
    actionTaken = 'FREE_TRIAL';
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    const lastTestTime = botSession.lastTestCreatedAt
      ? new Date(botSession.lastTestCreatedAt).getTime()
      : 0;

    if (lastTestTime && nowMs - lastTestTime < thirtyDaysMs) {
      actionTaken = 'FREE_TRIAL_BLOCKED';
      replyText =
        'Este número já utilizou um teste grátis nos últimos 30 dias. Digite 1 para renovar sua assinatura ou 0 para falar com um atendente.';
    } else {
      const defaultServer =
        db.servers.find((s) => s.tenantId === tenantId && s.status === 'ONLINE') ||
        db.servers.find((s) => s.tenantId === tenantId);
      if (!defaultServer) {
        replyText =
          'Nenhum servidor disponível para teste no momento. Digite 0 para falar com um atendente.';
      } else {
        const adapter = getPanelAdapter(defaultServer);
        const trialRes = await adapter.createQuickTest(defaultServer);
        if (!trialRes.ok) {
          replyText =
            'Não foi possível gerar o teste agora. Digite 0 para falar com um atendente.';
        } else {
          botSession.lastTestCreatedAt = nowIso;
          const testUser = trialRes.username || `teste_${crypto.randomBytes(3).toString('hex')}`;
          const testPass = trialRes.password || crypto.randomBytes(4).toString('hex');
          replyText = [
            'Teste Grátis gerado com sucesso (4 horas):',
            `Servidor: ${defaultServer.name}`,
            `Usuário: ${testUser}`,
            `Senha: ${testPass}`,
            `Endereço: ${defaultServer.url}`,
          ].join('\n');
        }
      }
    }
  } else {
    const greetingName = customer?.name || String(pushName || 'Cliente');
    replyText = [
      `Olá ${greetingName}! Bem-vindo ao autoatendimento ${tenant.name}.`,
      'Responda apenas com o número da opção desejada:',
      '',
      '1 — Renovar Assinatura / Gerar PIX',
      '2 — Meus Dados de Acesso',
      '3 — Gerar Teste Grátis',
      '0 — Falar com Atendente',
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
