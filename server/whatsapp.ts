import { sendBaileysText } from './baileysManager.ts';
import {
  DEFAULT_INVOICE_CANCELED_TEMPLATE,
  DEFAULT_RENEWAL_RECEIPT_TEMPLATE,
} from './store.ts';
import type { InvoiceStage, WhatsappConfig } from './types.ts';

export function formatBrl(amountCents: number): string {
  return `R$ ${(amountCents / 100).toFixed(2).replace('.', ',')}`;
}

export function buildPublicPayUrl(chargeToken?: string, baseHostUrl?: string): string {
  if (!chargeToken) return '';
  const path = `/pagar/${encodeURIComponent(chargeToken)}`;
  if (baseHostUrl) {
    return `${baseHostUrl.replace(/\/$/, '')}${path}`;
  }
  return path;
}

export function formatBillingMessage(params: {
  template: string;
  customerName: string;
  username: string;
  password?: string;
  serverName?: string;
  whatsapp: string;
  planName: string;
  amountCents: number;
  expiresAtIso: string;
  durationDays: number;
  brCode: string;
  paymentUrl?: string;
  stage?: InvoiceStage;
}): string {
  const expiryPt = new Date(params.expiresAtIso).toLocaleDateString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
  });
  const valorBrl = formatBrl(params.amountCents);
  const days = String(params.durationDays || 30);

  const rawTemplate =
    params.template?.trim() ||
    'Olá {{nome}}, seu acesso ({{usuario}} / senha {{senha}}) no servidor {{servidor}} vence em {{vencimento}}. Valor: {{valor}}.\n\nLink de pagamento:\n{{link_pagamento}}\n\nPix Copia e Cola:\n{{pix_copia_cola}}';

  let stageBanner = '';
  if (params.stage === 'D_ZERO') {
    stageBanner = '[Lembrete de Vencimento — Hoje]\n';
  } else if (params.stage === 'D_PLUS_1' || params.stage === 'D_PLUS_3') {
    stageBanner = '[Aviso de Plano Vencido — Regularize seu Acesso]\n';
  }

  let messageText = rawTemplate
    .replace(/\{\{nome\}\}/gi, params.customerName)
    .replace(/\{\{usuario\}\}/gi, params.username)
    .replace(/\{\{senha\}\}/gi, params.password || '******')
    .replace(/\{\{servidor\}\}/gi, params.serverName || 'Painel')
    .replace(/\{\{whatsapp\}\}/gi, params.whatsapp)
    .replace(/\{\{plano\}\}/gi, params.planName || 'Mensal')
    .replace(/\{\{valor\}\}/gi, valorBrl)
    .replace(/\{\{vencimento\}\}/gi, expiryPt)
    .replace(/\{\{dias\}\}/gi, days)
    .replace(/\{\{link_pagamento\}\}/gi, params.paymentUrl || '')
    .replace(/\{\{pix_copia_cola\}\}/gi, params.brCode);

  if (!rawTemplate.toLowerCase().includes('{{pix_copia_cola}}')) {
    const linkPart = params.paymentUrl ? `\nPague online: ${params.paymentUrl}` : '';
    messageText = `${messageText}\n\nValor: ${valorBrl}${linkPart}\nPix Copia e Cola:\n${params.brCode}`;
  }

  return `${stageBanner}${messageText}`;
}

export function formatRenewalReceiptMessage(params: {
  template?: string;
  customerName: string;
  username: string;
  planName: string;
  amountCents: number;
  newExpiresAtIso: string;
  durationDays: number;
  txid: string;
}): string {
  const expiryPt = new Date(params.newExpiresAtIso).toLocaleDateString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
  });
  const valorBrl = formatBrl(params.amountCents);
  const days = String(params.durationDays || 30);
  const rawTemplate = params.template?.trim() || DEFAULT_RENEWAL_RECEIPT_TEMPLATE;

  return rawTemplate
    .replace(/\{\{nome\}\}/gi, params.customerName)
    .replace(/\{\{usuario\}\}/gi, params.username)
    .replace(/\{\{plano\}\}/gi, params.planName || 'Mensal')
    .replace(/\{\{valor\}\}/gi, valorBrl)
    .replace(/\{\{vencimento\}\}/gi, expiryPt)
    .replace(/\{\{dias\}\}/gi, days)
    .replace(/\{\{txid\}\}/gi, params.txid);
}

export function formatInvoiceCanceledMessage(params: {
  template?: string;
  customerName: string;
  planName: string;
  amountCents: number;
  dueDateIso: string;
}): string {
  const duePt = params.dueDateIso
    ? new Date(params.dueDateIso).toLocaleDateString('pt-BR', {
        timeZone: 'America/Sao_Paulo',
      })
    : '—';
  const valorBrl = formatBrl(params.amountCents);
  const rawTemplate = params.template?.trim() || DEFAULT_INVOICE_CANCELED_TEMPLATE;

  return rawTemplate
    .replace(/\{\{\s*nome\s*\}\}/gi, params.customerName || 'Cliente')
    .replace(/\{\{\s*valor\s*\}\}/gi, valorBrl)
    .replace(/\{\{\s*vencimento\s*\}\}/gi, duePt)
    .replace(/\{\{\s*plano\s*\}\}/gi, params.planName || 'Mensal');
}

export async function sendWhatsappText(params: {
  config: WhatsappConfig;
  toWhatsapp: string;
  text: string;
  mediaType?: 'text' | 'image' | 'audio';
  mediaUrl?: string;
  spintax?: boolean;
}): Promise<{ delivered: boolean; reason: string }> {
  const { config, toWhatsapp, text, mediaType, mediaUrl, spintax } = params;
  if (!config.active) {
    return { delivered: false, reason: 'WhatsApp (Baileys) desativado.' };
  }
  const hasMediaOpts = Boolean(mediaUrl || spintax || (mediaType && mediaType !== 'text'));
  return sendBaileysText(
    config.tenantId,
    toWhatsapp,
    text,
    config.antiBanLevel || 'REINFORCED',
    hasMediaOpts ? { mediaType, mediaUrl, spintax } : undefined,
  );
}

// Legacy alias kept so any external callers remain compatible
export const sendEvolutionWhatsappText = sendWhatsappText;
