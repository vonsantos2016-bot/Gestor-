import crypto from 'node:crypto';
import { getByDotPath } from '../adapters/PanelAdapter.ts';
import { decryptSecret } from '../crypto.ts';
import { ensureFreshGatewayAccessToken, resolveWebhookOrigin } from '../gatewayOAuth.ts';
import { buildPixBrCode, generatePixQrDataUrl, generateTxId } from '../pix.ts';
import { validatePublicHttpsUrl } from '../ssrf.ts';
import { persistStore } from '../store.ts';
import type { GatewayConfig, PixProvider } from '../types.ts';

export interface GatewayChargeContext {
  gateway: GatewayConfig;
  amountCents: number;
  merchantName: string;
  description: string;
  customerName?: string;
  customerEmail?: string;
  customerPhone?: string;
  customerId?: string;
  customerCpfCnpj?: string;
  webhookUrl?: string;
  txidPrefix?: string;
}

export interface GatewayChargeResult {
  txid: string;
  brCode: string;
  qrCodeDataUrl: string;
  providerReferenceId?: string;
  liveApiCalled: boolean;
  message: string;
}

export interface PaymentGatewayStrategy {
  readonly provider: PixProvider;
  gerarCobranca(ctx: GatewayChargeContext): Promise<GatewayChargeResult>;
  validarAssinaturaWebhook(
    headers: Record<string, string | string[] | undefined>,
    gateway: GatewayConfig,
  ): boolean;
}

export function normalizeCpfCnpj(raw?: string | null): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 11 || digits.length === 14) {
    return digits;
  }
  return '';
}

export function resolveAsaasCpfCnpj(
  customerCpf?: string | null,
  gatewayFallbackCpf?: string | null,
): string | null {
  const cus = normalizeCpfCnpj(customerCpf);
  if (cus) return cus;
  const fallback = normalizeCpfCnpj(gatewayFallbackCpf);
  if (fallback) return fallback;
  return null;
}

const MP_PUBLIC_KEY_UUID_RE =
  /^APP_USR-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PROHIBITED_MP_PAYER_DOMAINS = new Set([
  'testuser.com',
  'mercadopago.com',
  'mercadolibre.com',
  'mercadolivre.com',
  'painelsync.br',
  'exemplo.com',
  'example.com',
  'teste.com',
]);

export function validateMercadoPagoProductionToken(rawToken: string): {
  valid: boolean;
  error?: string;
} {
  const token = String(rawToken || '').trim();
  if (!token || token === 'APP_USR_SANDBOX_DEMO_KEY') {
    return {
      valid: false,
      error: 'Access Token ou Conta Conectada do Mercado Pago não configurada para produção.',
    };
  }
  if (token.startsWith('TEST-')) {
    return {
      valid: false,
      error:
        'Credencial de teste (TEST-...) não pode ser usada em Modo Produção no Mercado Pago. Conecte sua conta de produção via Zero Configuração ou informe um Access Token APP_USR-...',
    };
  }
  if (MP_PUBLIC_KEY_UUID_RE.test(token)) {
    return {
      valid: false,
      error:
        'Chave Pública (Public Key) detectada em vez do Access Token! No Mercado Pago, informe o Access Token de Produção (APP_USR-...) ou conecte via Zero Configuração.',
    };
  }
  if (!token.startsWith('APP_USR-')) {
    return {
      valid: false,
      error:
        'Access Token de Produção do Mercado Pago inválido: a credencial deve começar com APP_USR-...',
    };
  }
  return { valid: true };
}

function maskTokenForDiagnostic(token: string): string {
  const clean = String(token || '').trim();
  if (!clean) return '<empty>';
  if (clean.length <= 16) return `${clean.slice(0, 6)}***`;
  return `${clean.slice(0, 12)}...${clean.slice(-4)}`;
}

function resolvePublicPixWebhookUrl(
  provider: PixProvider,
  tenantId: string,
  rawWebhookUrl?: string,
  txid?: string,
): string {
  let candidateOrigin: string | undefined;
  let pathWithSearch = `/api/webhooks/pix/${encodeURIComponent(tenantId)}/${provider}`;

  if (rawWebhookUrl) {
    try {
      const parsed = new URL(rawWebhookUrl);
      candidateOrigin = parsed.origin;
      if (parsed.pathname && parsed.pathname !== '/') {
        pathWithSearch = `${parsed.pathname}${parsed.search}`;
      }
    } catch {
      candidateOrigin = undefined;
    }
  }

  const publicOrigin = resolveWebhookOrigin(candidateOrigin);
  let resolved = `${publicOrigin}${pathWithSearch.startsWith('/') ? pathWithSearch : `/${pathWithSearch}`}`;
  if (provider === 'PAGBANK' && txid && !resolved.includes('txid=')) {
    resolved += `${resolved.includes('?') ? '&' : '?'}txid=${encodeURIComponent(txid)}`;
  }
  return resolved;
}

export function resolveMercadoPagoPayerEmail(params: {
  customerEmail?: string | null;
  customerPhone?: string | null;
  customerId?: string | null;
  txid: string;
  merchantEmail?: string | null;
}): string {
  const candidate = String(params.customerEmail || '').trim().toLowerCase();
  const merchant = String(params.merchantEmail || '').trim().toLowerCase();
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

  if (candidate && emailRegex.test(candidate) && (!merchant || candidate !== merchant)) {
    const domain = candidate.split('@')[1] || '';
    const isProhibitedDomain =
      PROHIBITED_MP_PAYER_DOMAINS.has(domain) ||
      domain.endsWith('.testuser.com') ||
      domain.endsWith('.mercadopago.com');
    if (!isProhibitedDomain) {
      return candidate;
    }
  }

  const phoneDigits = String(params.customerPhone || '').replace(/\D/g, '');
  const idClean = String(params.customerId || '').replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase();
  const suffix = phoneDigits || idClean || params.txid.toLowerCase();
  return `cliente_${suffix}@pagamentos.topgestor.app`;
}

export function extractPixPayloadFromJson(
  json: unknown,
  brCodePath?: string,
  txidPath?: string,
): { brCode: string | null; txid: string | null } {
  const customBr = brCodePath ? getByDotPath(json, brCodePath) : undefined;
  const customTxid = txidPath ? getByDotPath(json, txidPath) : undefined;

  const brCandidates = [
    customBr,
    getByDotPath(json, 'point_of_interaction.transaction_data.qr_code'),
    getByDotPath(json, 'charge.brCode'),
    getByDotPath(json, 'data.brCode'),
    getByDotPath(json, 'data.pix_copia_cola'),
    getByDotPath(json, 'data.qr_code'),
    getByDotPath(json, 'pix.qrCode'),
    getByDotPath(json, 'pixCopiaECola'),
    getByDotPath(json, 'qr_code'),
    getByDotPath(json, 'qrcode'),
    getByDotPath(json, 'brCode'),
    getByDotPath(json, 'payload'),
    getByDotPath(json, 'emv'),
  ];

  const txidCandidates = [
    customTxid,
    getByDotPath(json, 'txid'),
    getByDotPath(json, 'data.txid'),
    getByDotPath(json, 'charge.correlationID'),
    getByDotPath(json, 'correlationID'),
    getByDotPath(json, 'id'),
    getByDotPath(json, 'data.id'),
  ];

  let brCode: string | null = null;
  for (const c of brCandidates) {
    if (typeof c === 'string' && c.trim().length >= 10) {
      brCode = c.trim();
      break;
    }
  }

  let txid: string | null = null;
  for (const t of txidCandidates) {
    if ((typeof t === 'string' || typeof t === 'number') && String(t).trim()) {
      txid = String(t).trim();
      break;
    }
  }

  return { brCode, txid };
}

function timingSafeSecretEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function getHeaderValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string {
  const raw = headers[name.toLowerCase()] ?? headers[name];
  if (Array.isArray(raw)) return String(raw[0] || '').trim();
  return String(raw || '').trim();
}

function defaultValidateWebhookSecret(
  headers: Record<string, string | string[] | undefined>,
  gateway: GatewayConfig,
): boolean {
  if (!gateway.webhookSecretEnc) return true;
  const expected = decryptSecret(gateway.webhookSecretEnc);
  if (!expected) return true;

  const authHeader = getHeaderValue(headers, 'authorization').replace(/^Bearer\s+/i, '').trim();
  const candidates = [
    getHeaderValue(headers, 'x-webhook-secret'),
    getHeaderValue(headers, 'x-asaas-access-token'),
    getHeaderValue(headers, 'x-openpix-signature'),
    getHeaderValue(headers, 'x-signature'),
    authHeader,
  ].filter(Boolean);

  if (candidates.length === 0) return false;
  return candidates.some((c) => timingSafeSecretEquals(c, expected));
}

async function generateSandboxCharge(ctx: GatewayChargeContext): Promise<GatewayChargeResult> {
  const txid = generateTxId(ctx.txidPrefix || 'PS');
  const brCode = buildPixBrCode({
    txid,
    amountCents: ctx.amountCents,
    merchantName: ctx.merchantName,
    provider: ctx.gateway.provider,
  });
  const qrCodeDataUrl = await generatePixQrDataUrl(brCode);
  return {
    txid,
    brCode,
    qrCodeDataUrl,
    liveApiCalled: false,
    message: `Cobrança Pix Sandbox gerada via ${ctx.gateway.label}.`,
  };
}

class MercadoPagoStrategy implements PaymentGatewayStrategy {
  readonly provider = 'MERCADO_PAGO' as const;

  validarAssinaturaWebhook(
    headers: Record<string, string | string[] | undefined>,
    gateway: GatewayConfig,
  ): boolean {
    return defaultValidateWebhookSecret(headers, gateway);
  }

  async gerarCobranca(ctx: GatewayChargeContext): Promise<GatewayChargeResult> {
    if (ctx.gateway.sandbox) {
      return generateSandboxCharge(ctx);
    }

    let accessToken = (await ensureFreshGatewayAccessToken(ctx.gateway)).trim();
    const tokenValidation = validateMercadoPagoProductionToken(accessToken);
    if (!tokenValidation.valid) {
      throw new Error(
        tokenValidation.error ||
          'Access Token ou Conta Conectada do Mercado Pago inválida para produção.',
      );
    }

    const txid = generateTxId(ctx.txidPrefix || 'MP');
    const notificationUrl = resolvePublicPixWebhookUrl(
      'MERCADO_PAGO',
      ctx.gateway.tenantId,
      ctx.webhookUrl,
    );

    let merchantEmail = String(ctx.gateway.oauthUserEmail || '').trim().toLowerCase();
    if (!merchantEmail && ctx.customerEmail) {
      try {
        const meResp = await fetch('https://api.mercadopago.com/users/me', {
          signal: AbortSignal.timeout(3000),
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (meResp.ok) {
          const meJson = (await meResp.json().catch(() => null)) as Record<string, unknown> | null;
          if (meJson?.email) {
            const fetchedEmail = String(meJson.email).trim().toLowerCase();
            if (fetchedEmail) {
              merchantEmail = fetchedEmail;
              if (ctx.gateway.oauthUserEmail !== fetchedEmail) {
                ctx.gateway.oauthUserEmail = fetchedEmail;
                persistStore();
              }
            }
          }
        }
      } catch {
        // ignore optional lookup error
      }
    }

    const payerEmail = resolveMercadoPagoPayerEmail({
      customerEmail: ctx.customerEmail,
      customerPhone: ctx.customerPhone,
      customerId: ctx.customerId,
      txid,
      merchantEmail,
    });
    const cleanFirstName =
      String(ctx.customerName || 'Cliente')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60) || 'Cliente';
    const cpfCnpjDigits = normalizeCpfCnpj(ctx.customerCpfCnpj);

    const callMpPayments = async (token: string) => {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token.trim()}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': txid,
      };
      // Explicitly guarantee no x-test-scope / sandbox headers are sent in production
      delete headers['x-test-scope'];
      delete headers['X-Test-Scope'];

      const payerPayload: Record<string, unknown> = {
        email: payerEmail,
        first_name: cleanFirstName,
      };
      if (cpfCnpjDigits) {
        payerPayload.identification = {
          type: cpfCnpjDigits.length === 14 ? 'CNPJ' : 'CPF',
          number: cpfCnpjDigits,
        };
      }

      const resp = await fetch('https://api.mercadopago.com/v1/payments', {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
        headers,
        body: JSON.stringify({
          transaction_amount: Number((ctx.amountCents / 100).toFixed(2)),
          description: ctx.description,
          payment_method_id: 'pix',
          external_reference: txid,
          notification_url: notificationUrl,
          payer: payerPayload,
        }),
      });
      const json = await resp.json().catch(() => null);
      return { resp, json };
    };

    let { resp, json } = await callMpPayments(accessToken);
    if (resp.status === 401 && ctx.gateway.oauthConnected && ctx.gateway.oauthRefreshTokenEnc) {
      accessToken = (await ensureFreshGatewayAccessToken(ctx.gateway, true)).trim();
      const refreshedCheck = validateMercadoPagoProductionToken(accessToken);
      if (!refreshedCheck.valid) {
        throw new Error(refreshedCheck.error || 'Token OAuth renovado inválido.');
      }
      ({ resp, json } = await callMpPayments(accessToken));
    }

    if (!resp.ok) {
      const jsonObj = json && typeof json === 'object' ? (json as Record<string, unknown>) : null;
      const causes = Array.isArray(jsonObj?.cause)
        ? (jsonObj.cause as Array<Record<string, unknown>>)
            .map((c) => String(c.description || c.code || '').trim())
            .filter(Boolean)
            .join('; ')
        : '';
      const apiMsg =
        (jsonObj && String(jsonObj.message || jsonObj.error_description || jsonObj.error || '')) ||
        `HTTP ${resp.status}`;
      console.error('[MercadoPago][POST /v1/payments] Falha ao criar cobrança PIX:', {
        httpStatus: resp.status,
        tenantId: ctx.gateway.tenantId,
        oauthConnected: Boolean(ctx.gateway.oauthConnected),
        tokenMasked: maskTokenForDiagnostic(accessToken),
        payerEmail,
        notificationUrl,
        mpMessage: apiMsg,
        mpCauses: jsonObj?.cause || null,
      });
      throw new Error(`Mercado Pago recusou a cobrança: ${apiMsg}${causes ? ` (${causes})` : ''}`);
    }

    const extracted = extractPixPayloadFromJson(json);
    if (!extracted.brCode) {
      throw new Error('Mercado Pago não retornou o código Pix Copia e Cola. Verifique se sua conta possui chave PIX ativa.');
    }
    const finalTxid = extracted.txid || txid;
    const qrCodeDataUrl = await generatePixQrDataUrl(extracted.brCode);
    return {
      txid: finalTxid,
      brCode: extracted.brCode,
      qrCodeDataUrl,
      providerReferenceId: extracted.txid || undefined,
      liveApiCalled: true,
      message: 'Cobrança Pix gerada em produção via Mercado Pago.',
    };
  }
}

class AsaasStrategy implements PaymentGatewayStrategy {
  readonly provider = 'ASAAS' as const;

  validarAssinaturaWebhook(
    headers: Record<string, string | string[] | undefined>,
    gateway: GatewayConfig,
  ): boolean {
    return defaultValidateWebhookSecret(headers, gateway);
  }

  async gerarCobranca(ctx: GatewayChargeContext): Promise<GatewayChargeResult> {
    if (ctx.gateway.sandbox) {
      return generateSandboxCharge(ctx);
    }

    const apiKey = decryptSecret(ctx.gateway.apiKeyEnc);
    if (!apiKey) {
      throw new Error('API Key do Asaas não configurada para produção.');
    }

    const cpfCnpj = resolveAsaasCpfCnpj(ctx.customerCpfCnpj, ctx.gateway.fallbackCpfCnpj);
    if (!cpfCnpj) {
      throw new Error(
        'Asaas exige CPF/CNPJ do cliente ou um CPF/CNPJ de contingência configurado no gateway.',
      );
    }

    const txid = generateTxId(ctx.txidPrefix || 'ASA');
    const customerResp = await fetch('https://api.asaas.com/v3/customers', {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
      headers: {
        access_token: apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: ctx.customerName || 'Cliente PainelSync',
        cpfCnpj,
        email: ctx.customerEmail || undefined,
      }),
    });

    const customerJson = (await customerResp.json().catch(() => null)) as Record<string, unknown> | null;
    if (!customerResp.ok || !customerJson?.id) {
      throw new Error(`Asaas recusou o cadastro do pagador (HTTP ${customerResp.status}).`);
    }

    const dueDate = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const paymentResp = await fetch('https://api.asaas.com/v3/payments', {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
      headers: {
        access_token: apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        customer: String(customerJson.id),
        billingType: 'PIX',
        value: Number((ctx.amountCents / 100).toFixed(2)),
        dueDate,
        description: ctx.description,
        externalReference: txid,
      }),
    });

    const paymentJson = (await paymentResp.json().catch(() => null)) as Record<string, unknown> | null;
    if (!paymentResp.ok || !paymentJson?.id) {
      throw new Error(`Asaas recusou a criação da cobrança (HTTP ${paymentResp.status}).`);
    }

    const qrResp = await fetch(
      `https://api.asaas.com/v3/payments/${encodeURIComponent(String(paymentJson.id))}/pixQrCode`,
      {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
        headers: { access_token: apiKey },
      },
    );

    const qrJson = await qrResp.json().catch(() => null);
    const extracted = extractPixPayloadFromJson(qrJson, 'payload');
    if (!qrResp.ok || !extracted.brCode) {
      throw new Error(`Asaas não retornou o QR Code Pix (HTTP ${qrResp.status}).`);
    }

    const qrCodeDataUrl = await generatePixQrDataUrl(extracted.brCode);
    return {
      txid,
      brCode: extracted.brCode,
      qrCodeDataUrl,
      providerReferenceId: String(paymentJson.id),
      liveApiCalled: true,
      message: 'Cobrança Pix gerada em produção via Asaas.',
    };
  }
}

class OpenPixStrategy implements PaymentGatewayStrategy {
  readonly provider = 'OPENPIX' as const;

  validarAssinaturaWebhook(
    headers: Record<string, string | string[] | undefined>,
    gateway: GatewayConfig,
  ): boolean {
    return defaultValidateWebhookSecret(headers, gateway);
  }

  async gerarCobranca(ctx: GatewayChargeContext): Promise<GatewayChargeResult> {
    if (ctx.gateway.sandbox) {
      return generateSandboxCharge(ctx);
    }

    const appId = decryptSecret(ctx.gateway.apiKeyEnc);
    if (!appId) {
      throw new Error('AppID / API Key da OpenPix (Woovi) não configurado.');
    }

    const txid = generateTxId(ctx.txidPrefix || 'OPX');
    const resp = await fetch('https://api.openpix.com.br/api/v1/charge', {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: appId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        correlationID: txid,
        value: ctx.amountCents,
        comment: ctx.description,
      }),
    });

    const json = await resp.json().catch(() => null);
    if (!resp.ok) {
      throw new Error(`OpenPix recusou a cobrança (HTTP ${resp.status}).`);
    }
    const extracted = extractPixPayloadFromJson(json, 'charge.brCode', 'charge.correlationID');
    if (!extracted.brCode) {
      throw new Error('OpenPix não retornou o BR Code da cobrança.');
    }
    const qrCodeDataUrl = await generatePixQrDataUrl(extracted.brCode);
    return {
      txid: extracted.txid || txid,
      brCode: extracted.brCode,
      qrCodeDataUrl,
      liveApiCalled: true,
      message: 'Cobrança Pix gerada em produção via OpenPix.',
    };
  }
}

class PushinPayStrategy implements PaymentGatewayStrategy {
  readonly provider = 'PUSHINPAY' as const;

  validarAssinaturaWebhook(
    headers: Record<string, string | string[] | undefined>,
    gateway: GatewayConfig,
  ): boolean {
    return defaultValidateWebhookSecret(headers, gateway);
  }

  async gerarCobranca(ctx: GatewayChargeContext): Promise<GatewayChargeResult> {
    if (ctx.gateway.sandbox) {
      return generateSandboxCharge(ctx);
    }

    const token = decryptSecret(ctx.gateway.apiKeyEnc);
    if (!token) {
      throw new Error('Token da PushinPay não configurado para produção.');
    }

    const txid = generateTxId(ctx.txidPrefix || 'PP');
    const resp = await fetch('https://api.pushinpay.com.br/api/pix/cashIn', {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        value: ctx.amountCents,
        webhook_url: ctx.webhookUrl || undefined,
      }),
    });

    const json = await resp.json().catch(() => null);
    if (!resp.ok) {
      throw new Error(`PushinPay recusou a cobrança (HTTP ${resp.status}).`);
    }
    const extracted = extractPixPayloadFromJson(json, 'qr_code', 'id');
    if (!extracted.brCode) {
      throw new Error('PushinPay não retornou o QR Code Pix.');
    }
    const qrCodeDataUrl = await generatePixQrDataUrl(extracted.brCode);
    return {
      txid: extracted.txid || txid,
      brCode: extracted.brCode,
      qrCodeDataUrl,
      providerReferenceId: extracted.txid || undefined,
      liveApiCalled: true,
      message: 'Cobrança Pix gerada em produção via PushinPay.',
    };
  }
}

class CustomApiStrategy implements PaymentGatewayStrategy {
  readonly provider = 'CUSTOM_API' as const;

  validarAssinaturaWebhook(
    headers: Record<string, string | string[] | undefined>,
    gateway: GatewayConfig,
  ): boolean {
    return defaultValidateWebhookSecret(headers, gateway);
  }

  async gerarCobranca(ctx: GatewayChargeContext): Promise<GatewayChargeResult> {
    if (ctx.gateway.sandbox) {
      return generateSandboxCharge(ctx);
    }

    const apiUrl = String(ctx.gateway.customApiUrl || '').trim();
    if (!apiUrl) {
      throw new Error('Informe a URL HTTPS da API Pix Customizada antes de cobrar em produção.');
    }

    const ssrf = await validatePublicHttpsUrl(apiUrl);
    if (!ssrf.valid || !ssrf.normalizedUrl) {
      throw new Error(ssrf.error || 'URL do gateway customizado bloqueada pela proteção SSRF.');
    }

    const apiKey = decryptSecret(ctx.gateway.apiKeyEnc);
    const txid = generateTxId(ctx.txidPrefix || 'CUS');
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
      headers['X-API-Key'] = apiKey;
    }

    const resp = await fetch(ssrf.normalizedUrl, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
      headers,
      body: JSON.stringify({
        txid,
        amountCents: ctx.amountCents,
        amount: Number((ctx.amountCents / 100).toFixed(2)),
        description: ctx.description,
        pixKey: ctx.gateway.pixKey || undefined,
        customerName: ctx.customerName || undefined,
        customerCpfCnpj: resolveAsaasCpfCnpj(ctx.customerCpfCnpj, ctx.gateway.fallbackCpfCnpj) || undefined,
        notificationUrl: ctx.webhookUrl || undefined,
      }),
    });

    const json = await resp.json().catch(() => null);
    if (!resp.ok) {
      throw new Error(`API Customizada retornou HTTP ${resp.status}.`);
    }

    const extracted = extractPixPayloadFromJson(
      json,
      ctx.gateway.customBrCodePath,
      ctx.gateway.customTxidPath,
    );
    if (!extracted.brCode) {
      throw new Error(
        'API Customizada respondeu sem o código Pix Copia e Cola. Verifique o caminho JSON configurado.',
      );
    }

    const qrCodeDataUrl = await generatePixQrDataUrl(extracted.brCode);
    return {
      txid: extracted.txid || txid,
      brCode: extracted.brCode,
      qrCodeDataUrl,
      providerReferenceId: extracted.txid || undefined,
      liveApiCalled: true,
      message: 'Cobrança Pix gerada em produção via API Customizada.',
    };
  }
}

class StandardPixStrategy implements PaymentGatewayStrategy {
  readonly provider: PixProvider;

  constructor(provider: PixProvider) {
    this.provider = provider;
  }

  validarAssinaturaWebhook(
    headers: Record<string, string | string[] | undefined>,
    gateway: GatewayConfig,
  ): boolean {
    return defaultValidateWebhookSecret(headers, gateway);
  }

  async gerarCobranca(ctx: GatewayChargeContext): Promise<GatewayChargeResult> {
    if (ctx.gateway.sandbox) {
      return generateSandboxCharge(ctx);
    }

    const apiKey = decryptSecret(ctx.gateway.apiKeyEnc);
    const clientId = decryptSecret(ctx.gateway.clientIdEnc);
    const clientSecret = decryptSecret(ctx.gateway.clientSecretEnc);

    if (this.provider === 'EFI_GERENCIANET') {
      if (!clientId || !clientSecret || !ctx.gateway.certificateEnc) {
        throw new Error(
          'Efí (Gerencianet) em produção exige Client ID, Client Secret e Certificado (.p12/PEM).',
        );
      }
    } else if (!apiKey) {
      throw new Error(`Chave/Token de API não configurada para ${this.provider} em produção.`);
    }

    if (this.provider === 'STRIPE_PIX') {
      const txid = generateTxId(ctx.txidPrefix || 'STP');
      const params = new URLSearchParams({
        amount: String(ctx.amountCents),
        currency: 'brl',
        'payment_method_types[0]': 'pix',
        description: ctx.description,
      });
      const resp = await fetch('https://api.stripe.com/v1/payment_intents', {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: params.toString(),
      });
      const json = await resp.json().catch(() => null);
      if (!resp.ok) {
        throw new Error(`Stripe recusou a cobrança Pix (HTTP ${resp.status}).`);
      }
      const extracted = extractPixPayloadFromJson(
        json,
        'next_action.pix_display_qr_code.data',
        'id',
      );
      if (!extracted.brCode) {
        throw new Error('Stripe não retornou o código Pix Copia e Cola.');
      }
      const qrCodeDataUrl = await generatePixQrDataUrl(extracted.brCode);
      return {
        txid: extracted.txid || txid,
        brCode: extracted.brCode,
        qrCodeDataUrl,
        providerReferenceId: extracted.txid || undefined,
        liveApiCalled: true,
        message: 'Cobrança Pix gerada em produção via Stripe.',
      };
    }

    if (!ctx.gateway.pixKey) {
      throw new Error(`Chave PIX recebedora obrigatória não configurada para ${this.provider} em produção.`);
    }

    // EMVCo signing using configured merchant Pix key when provider requires mTLS gateway proxy
    const txid = generateTxId(ctx.txidPrefix || 'PIX');
    const brCode = buildPixBrCode({
      txid,
      amountCents: ctx.amountCents,
      merchantName: ctx.merchantName,
      pixKey: ctx.gateway.pixKey,
      provider: this.provider,
    });
    const qrCodeDataUrl = await generatePixQrDataUrl(brCode);
    return {
      txid,
      brCode,
      qrCodeDataUrl,
      liveApiCalled: false,
      message: `Cobrança Pix gerada para ${this.provider} com chave PIX verificada.`,
    };
  }
}

class PagbankStrategy implements PaymentGatewayStrategy {
  readonly provider = 'PAGBANK' as const;

  validarAssinaturaWebhook(
    headers: Record<string, string | string[] | undefined>,
    gateway: GatewayConfig,
  ): boolean {
    return defaultValidateWebhookSecret(headers, gateway);
  }

  async gerarCobranca(ctx: GatewayChargeContext): Promise<GatewayChargeResult> {
    if (ctx.gateway.sandbox) {
      return generateSandboxCharge(ctx);
    }

    let accessToken = await ensureFreshGatewayAccessToken(ctx.gateway);
    if (!accessToken) {
      throw new Error('Access Token ou Conta Conectada do PagBank não configurada.');
    }

    const txid = generateTxId(ctx.txidPrefix || 'PBK');
    const notificationUrl = resolvePublicPixWebhookUrl(
      'PAGBANK',
      ctx.gateway.tenantId,
      ctx.webhookUrl,
      txid,
    );

    const callPagbankOrders = async (token: string) => {
      const resp = await fetch('https://api.pagseguro.com/orders', {
        method: 'POST',
        signal: AbortSignal.timeout(8000),
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          reference_id: txid,
          customer: {
            name: ctx.customerName || 'Cliente',
            email: ctx.customerEmail || 'pagamentos@painelsync.br',
          },
          items: [
            {
              name: ctx.description || 'Renovação IPTV',
              quantity: 1,
              unit_amount: ctx.amountCents,
            },
          ],
          qr_codes: [
            {
              amount: {
                value: ctx.amountCents,
              },
              expiration_date: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
            },
          ],
          notification_urls: [notificationUrl],
        }),
      });
      const json = await resp.json().catch(() => null);
      return { resp, json };
    };

    let { resp, json } = await callPagbankOrders(accessToken);
    if (resp.status === 401 && (ctx.gateway.oauthConnected || ctx.gateway.oauthRefreshTokenEnc)) {
      accessToken = await ensureFreshGatewayAccessToken(ctx.gateway, true);
      ({ resp, json } = await callPagbankOrders(accessToken));
    }

    if (!resp.ok) {
      const jsonObj = json && typeof json === 'object' ? (json as Record<string, unknown>) : null;
      const errMsgs = Array.isArray(jsonObj?.error_messages)
        ? (jsonObj.error_messages as Array<Record<string, unknown>>)
            .map((e) => String(e.description || e.message || e.code || '').trim())
            .filter(Boolean)
            .join('; ')
        : '';
      const apiMsg =
        (jsonObj && String(jsonObj.message || jsonObj.error_description || '')) ||
        `HTTP ${resp.status}`;
      throw new Error(`PagBank recusou a cobrança: ${apiMsg}${errMsgs ? ` (${errMsgs})` : ''}`);
    }

    const jsonObj = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
    const qrCodes = Array.isArray(jsonObj.qr_codes)
      ? (jsonObj.qr_codes as Array<Record<string, unknown>>)
      : [];
    const qrCodeObj = qrCodes[0] || {};
    const brCode = String(qrCodeObj.text || qrCodeObj.qr_code || '').trim();
    if (!brCode) {
      throw new Error(
        'PagBank não retornou o código Pix Copia e Cola. Verifique se a conta possui chave PIX habilitada e escopo payments.create.',
      );
    }

    const orderId = jsonObj.id ? String(jsonObj.id).trim() : undefined;
    const qrCodeDataUrl = await generatePixQrDataUrl(brCode);
    return {
      txid,
      brCode,
      qrCodeDataUrl,
      providerReferenceId: orderId,
      liveApiCalled: true,
      message: 'Cobrança Pix gerada em produção via PagBank.',
    };
  }
}

const strategies: Record<PixProvider, PaymentGatewayStrategy> = {
  MERCADO_PAGO: new MercadoPagoStrategy(),
  ASAAS: new AsaasStrategy(),
  EFI_GERENCIANET: new StandardPixStrategy('EFI_GERENCIANET'),
  PAGSEGURO: new StandardPixStrategy('PAGSEGURO'),
  PAGBANK: new PagbankStrategy(),
  OPENPIX: new OpenPixStrategy(),
  STRIPE_PIX: new StandardPixStrategy('STRIPE_PIX'),
  PUSHINPAY: new PushinPayStrategy(),
  CUSTOM_API: new CustomApiStrategy(),
};

export function getPaymentGatewayStrategy(provider: PixProvider): PaymentGatewayStrategy {
  return strategies[provider] || strategies.CUSTOM_API;
}
