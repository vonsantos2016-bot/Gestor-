import { sendBaileysText } from './baileysManager.ts';
import {
  DEFAULT_BILLING_MESSAGE_TEMPLATE,
  DEFAULT_INVOICE_CANCELED_TEMPLATE,
  DEFAULT_RENEWAL_RECEIPT_TEMPLATE,
} from './store.ts';
import type { InvoiceStage, WhatsappConfig } from './types.ts';

export const DEFAULT_PUBLIC_APP_URL = 'https://topgestor.shardweb.app';

export function formatBrl(amountCents: number): string {
  return `R$ ${(amountCents / 100).toFixed(2).replace('.', ',')}`;
}

function isLocalOrPreviewOrigin(origin: string): boolean {
  const clean = origin.trim().toLowerCase();
  if (!clean) return true;
  return (
    clean.includes('localhost') ||
    clean.includes('127.0.0.1') ||
    clean.includes('ais-dev-') ||
    clean.includes('ais-pre-') ||
    clean.startsWith('http://')
  );
}

export function buildPublicPayUrl(chargeToken?: string, baseHostUrl?: string): string {
  if (!chargeToken) return '';
  const path = `/pagar/${encodeURIComponent(chargeToken)}`;
  const cleanBase = (baseHostUrl || '').trim().replace(/\/+$/, '');
  if (cleanBase && !isLocalOrPreviewOrigin(cleanBase)) {
    return `${cleanBase}${path}`;
  }
  const envUrl = (process.env.APP_URL || process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const resolvedOrigin =
    envUrl && !isLocalOrPreviewOrigin(envUrl) ? envUrl : DEFAULT_PUBLIC_APP_URL;
  return `${resolvedOrigin}${path}`;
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

  const rawTemplate = params.template?.trim() || DEFAULT_BILLING_MESSAGE_TEMPLATE;

  let stageBanner = '';
  if (params.stage === 'D_ZERO') {
    stageBanner = '[Lembrete de Vencimento — Hoje]\n';
  } else if (params.stage === 'D_PLUS_1' || params.stage === 'D_PLUS_3') {
    stageBanner = '[Aviso de Plano Vencido — Regularize seu Acesso]\n';
  }

  let messageText = rawTemplate
    .replace(/\{\{\s*nome\s*\}\}/gi, () => params.customerName || 'Cliente')
    .replace(/\{\{\s*usuario\s*\}\}/gi, () => params.username || '')
    .replace(/\{\{\s*senha\s*\}\}/gi, () => params.password || '******')
    .replace(/\{\{\s*servidor\s*\}\}/gi, () => params.serverName || 'Painel')
    .replace(/\{\{\s*whatsapp\s*\}\}/gi, () => params.whatsapp || '')
    .replace(/\{\{\s*plano\s*\}\}/gi, () => params.planName || 'Mensal')
    .replace(/\{\{\s*valor\s*\}\}/gi, () => valorBrl)
    .replace(/\{\{\s*vencimento\s*\}\}/gi, () => expiryPt)
    .replace(/\{\{\s*dias\s*\}\}/gi, () => days)
    .replace(/\{\{\s*link_pagamento\s*\}\}/gi, () => params.paymentUrl || '')
    .replace(/\{\{\s*pix_copia_cola\s*\}\}/gi, () => params.brCode || '');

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
    .replace(/\{\{\s*nome\s*\}\}/gi, () => params.customerName || 'Cliente')
    .replace(/\{\{\s*usuario\s*\}\}/gi, () => params.username || '')
    .replace(/\{\{\s*plano\s*\}\}/gi, () => params.planName || 'Mensal')
    .replace(/\{\{\s*valor\s*\}\}/gi, () => valorBrl)
    .replace(/\{\{\s*vencimento\s*\}\}/gi, () => expiryPt)
    .replace(/\{\{\s*dias\s*\}\}/gi, () => days)
    .replace(/\{\{\s*txid\s*\}\}/gi, () => params.txid || '');
}

export function buildSupportWhatsappVars(rawNumber?: string): {
  whatsappSuporte: string;
  linkSuporte: string;
} {
  const cleaned = String(rawNumber || '').replace(/\D/g, '').replace(/^0+/, '');
  const digitsWithout55 =
    cleaned.startsWith('55') && cleaned.length >= 12 ? cleaned.slice(2) : cleaned;
  const whatsappSuporte = digitsWithout55 ? `55${digitsWithout55}` : '';
  const linkSuporte = digitsWithout55
    ? `https://wa.me/55${digitsWithout55}?text=Ol%C3%A1!%20Minha%20fatura%20foi%20cancelada%20e%20gostaria%20de%20falar%20com%20o%20suporte.`
    : '';
  return { whatsappSuporte, linkSuporte };
}

export function formatInvoiceCanceledMessage(params: {
  template?: string;
  customerName: string;
  planName: string;
  amountCents: number;
  dueDateIso: string;
  supportWhatsapp?: string;
}): string {
  const duePt = params.dueDateIso
    ? new Date(params.dueDateIso).toLocaleDateString('pt-BR', {
        timeZone: 'America/Sao_Paulo',
      })
    : '—';
  const valorBrl = formatBrl(params.amountCents);
  const rawTemplate = params.template?.trim() || DEFAULT_INVOICE_CANCELED_TEMPLATE;
  const { whatsappSuporte, linkSuporte } = buildSupportWhatsappVars(params.supportWhatsapp);

  const formatted = rawTemplate
    .replace(/\{\{\s*nome\s*\}\}/gi, () => params.customerName || 'Cliente')
    .replace(/\{\{\s*valor\s*\}\}/gi, () => valorBrl)
    .replace(/\{\{\s*vencimento\s*\}\}/gi, () => duePt)
    .replace(/\{\{\s*plano\s*\}\}/gi, () => params.planName || 'Mensal')
    .replace(/\{\{\s*whatsapp_suporte\s*\}\}/gi, () => whatsappSuporte)
    .replace(/\{\{\s*link_suporte\s*\}\}/gi, () => linkSuporte);

  if (!linkSuporte) {
    return formatted.replace(/\n*👉\s*$/gm, '').trim();
  }
  return formatted;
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
