import crypto from 'node:crypto';
import { decryptSecret, encryptSecret } from './crypto.ts';
import { getDb, persistStore, resolvePlatformCredentials } from './store.ts';
import type { GatewayConfig } from './types.ts';

export type OAuthGatewayProvider = 'MERCADO_PAGO' | 'PAGBANK';

export interface OAuthStateEntry {
  tenantId: string;
  userId: string;
  provider: OAuthGatewayProvider;
  redirectUri: string;
  baseOrigin: string;
  expiresAt: number;
}

const DEFAULT_PUBLIC_ORIGIN = 'https://topgestor.shardweb.app';
const STATE_TTL_MS = 10 * 60 * 1000;
const REFRESH_MARGIN_MS = 24 * 60 * 60 * 1000;

const oauthStates = new Map<string, OAuthStateEntry>();

function cleanupExpiredStates(): void {
  const now = Date.now();
  for (const [key, entry] of oauthStates.entries()) {
    if (entry.expiresAt <= now) {
      oauthStates.delete(key);
    }
  }
}

export function createOAuthState(
  entry: Omit<OAuthStateEntry, 'expiresAt'>,
  ttlMs = STATE_TTL_MS,
): string {
  cleanupExpiredStates();
  const state = crypto.randomBytes(24).toString('hex');
  oauthStates.set(state, {
    ...entry,
    expiresAt: Date.now() + ttlMs,
  });
  return state;
}

export function consumeOAuthState(
  state: string,
  expectedProvider?: OAuthGatewayProvider,
): OAuthStateEntry | null {
  if (!state) return null;
  const entry = oauthStates.get(state);
  oauthStates.delete(state);
  if (!entry || entry.expiresAt < Date.now()) {
    return null;
  }
  if (expectedProvider && entry.provider !== expectedProvider) {
    return null;
  }
  return entry;
}

export function resolveRequestOrigin(host?: string, protocol?: string): string {
  const cleanHost = (host || '').trim();
  if (cleanHost) {
    const cleanProto = protocol === 'http' || protocol === 'https' ? protocol : 'https';
    return `${cleanProto}://${cleanHost}`;
  }
  const envUrl = (
    process.env.WEBHOOK_BASE_URL ||
    process.env.APP_URL ||
    process.env.PUBLIC_URL ||
    ''
  )
    .trim()
    .replace(/\/+$/, '');
  return envUrl || DEFAULT_PUBLIC_ORIGIN;
}

export function resolveWebhookOrigin(candidateOrigin?: string): string {
  const explicitWebhookUrl = (process.env.WEBHOOK_BASE_URL || '').trim().replace(/\/+$/, '');
  if (explicitWebhookUrl) return explicitWebhookUrl;

  const clean = (candidateOrigin || '').trim().replace(/\/+$/, '');
  if (clean) {
    const isLocalOrPreview =
      clean.includes('localhost') ||
      clean.includes('127.0.0.1') ||
      clean.includes('ais-dev-') ||
      clean.includes('ais-pre-') ||
      clean.startsWith('http://');
    if (!isLocalOrPreview) {
      return clean;
    }
  }

  const envUrl = (process.env.APP_URL || process.env.PUBLIC_URL || '')
    .trim()
    .replace(/\/+$/, '');
  const isEnvPreview =
    envUrl.includes('localhost') ||
    envUrl.includes('127.0.0.1') ||
    envUrl.includes('ais-dev-') ||
    envUrl.includes('ais-pre-') ||
    envUrl.startsWith('http://');
  if (envUrl && !isEnvPreview) return envUrl;

  return DEFAULT_PUBLIC_ORIGIN;
}

export function buildGatewayWebhookUrl(
  provider: OAuthGatewayProvider,
  tenantId: string,
  candidateOrigin?: string,
  txid?: string,
): string {
  const origin = resolveWebhookOrigin(candidateOrigin);
  if (provider === 'MERCADO_PAGO') {
    return `${origin}/api/webhook/mercadopago?tenant_id=${encodeURIComponent(tenantId)}`;
  }
  return `${origin}/api/webhook/pagbank?tenant_id=${encodeURIComponent(tenantId)}${
    txid ? `&txid=${encodeURIComponent(txid)}` : ''
  }`;
}

export function buildMercadoPagoAuthorizeUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const qs = new URLSearchParams({
    client_id: params.clientId,
    response_type: 'code',
    platform_id: 'mp',
    redirect_uri: params.redirectUri,
    state: params.state,
  });
  return `https://auth.mercadopago.com/authorization?${qs.toString()}`;
}

export function buildPagBankAuthorizeUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  sandbox?: boolean;
}): string {
  const base = params.sandbox
    ? 'https://connect.sandbox.pagseguro.uol.com.br/oauth2/authorize'
    : 'https://connect.pagbank.com.br/oauth2/authorize';
  const qs = new URLSearchParams({
    response_type: 'code',
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    scope: 'payments.read payments.create accounts.read',
    state: params.state,
  });
  return `${base}?${qs.toString()}`;
}

function isTokenExpiringSoon(expiresAtIso?: string, marginMs = REFRESH_MARGIN_MS): boolean {
  if (!expiresAtIso) return true;
  const parsed = Date.parse(expiresAtIso);
  if (!Number.isFinite(parsed)) return true;
  return parsed - Date.now() <= marginMs;
}

function isTokenHardExpired(expiresAtIso?: string): boolean {
  if (!expiresAtIso) return false;
  const parsed = Date.parse(expiresAtIso);
  if (!Number.isFinite(parsed)) return false;
  return parsed <= Date.now();
}

export async function refreshMercadoPagoGatewayToken(
  gateway: GatewayConfig,
  force = false,
): Promise<string> {
  const isOAuthMode =
    gateway.modoConexao === 'oauth' ||
    (!gateway.modoConexao && Boolean(gateway.oauthConnected));

  if (!isOAuthMode) {
    return decryptSecret(gateway.apiKeyEnc);
  }

  const currentAccessToken = gateway.oauthAccessTokenEnc
    ? decryptSecret(gateway.oauthAccessTokenEnc)
    : '';
  const currentRefreshToken = gateway.oauthRefreshTokenEnc
    ? decryptSecret(gateway.oauthRefreshTokenEnc)
    : '';

  const needsRefresh =
    force || !currentAccessToken || isTokenExpiringSoon(gateway.oauthTokenExpiresAt);

  if (!needsRefresh && currentAccessToken) {
    return currentAccessToken;
  }

  if (!currentRefreshToken) {
    if (currentAccessToken && !isTokenHardExpired(gateway.oauthTokenExpiresAt)) {
      return currentAccessToken;
    }
    throw new Error(
      'Token OAuth do Mercado Pago ausente ou expirado sem refresh_token. Reconecte sua conta via Zero Configuração.',
    );
  }

  const db = getDb();
  const creds = resolvePlatformCredentials(db);

  try {
    const resp = await fetch('https://api.mercadopago.com/oauth/token', {
      method: 'POST',
      signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: creds.mpClientId,
        client_secret: creds.mpClientSecret,
        grant_type: 'refresh_token',
        refresh_token: currentRefreshToken,
      }),
    });

    const json = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
    if (!resp.ok || !json?.access_token) {
      throw new Error(
        String(json?.message || json?.error_description || `HTTP ${resp.status}`),
      );
    }

    const nextAccessToken = String(json.access_token);
    const nextRefreshToken = String(json.refresh_token || currentRefreshToken);
    const expiresInSec = Number(json.expires_in || 15552000);
    const nextExpiresAt = new Date(Date.now() + expiresInSec * 1000).toISOString();

    gateway.oauthAccessTokenEnc = encryptSecret(nextAccessToken);
    gateway.oauthRefreshTokenEnc = encryptSecret(nextRefreshToken);
    gateway.oauthTokenExpiresAt = nextExpiresAt;
    gateway.updatedAt = new Date().toISOString();
    persistStore();

    return nextAccessToken;
  } catch (err) {
    if (!force && currentAccessToken && !isTokenHardExpired(gateway.oauthTokenExpiresAt)) {
      return currentAccessToken;
    }
    const detail = err instanceof Error ? err.message : 'erro desconhecido';
    throw new Error(
      `Falha ao renovar token OAuth do Mercado Pago (${detail}). Reconecte sua conta em Gateways Pix.`,
    );
  }
}

export async function refreshPagBankGatewayToken(
  gateway: GatewayConfig,
  force = false,
): Promise<string> {
  if (gateway.modoConexao === 'manual') {
    return decryptSecret(gateway.apiKeyEnc);
  }

  const db = getDb();
  const conn = db.pagbankConnections?.find(
    (c) => c.tenantId === gateway.tenantId && c.isConnected,
  );

  const isOAuthMode =
    gateway.modoConexao === 'oauth' ||
    Boolean(gateway.oauthConnected) ||
    Boolean(conn?.isConnected);

  if (!isOAuthMode) {
    return decryptSecret(gateway.apiKeyEnc);
  }

  const currentAccessToken =
    (conn?.accessTokenEnc ? decryptSecret(conn.accessTokenEnc) : '') ||
    (gateway.oauthAccessTokenEnc ? decryptSecret(gateway.oauthAccessTokenEnc) : '');
  const currentRefreshToken =
    (conn?.refreshTokenEnc ? decryptSecret(conn.refreshTokenEnc) : '') ||
    (gateway.oauthRefreshTokenEnc ? decryptSecret(gateway.oauthRefreshTokenEnc) : '');
  const expiresAtIso = conn?.expiresAt || gateway.oauthTokenExpiresAt;

  const needsRefresh = force || !currentAccessToken || isTokenExpiringSoon(expiresAtIso);
  if (!needsRefresh && currentAccessToken) {
    return currentAccessToken;
  }

  if (!currentRefreshToken) {
    if (currentAccessToken && !isTokenHardExpired(expiresAtIso)) {
      return currentAccessToken;
    }
    throw new Error(
      'Token OAuth do PagBank ausente ou expirado sem refresh_token. Reconecte sua conta via Zero Configuração.',
    );
  }

  const creds = resolvePlatformCredentials(db);

  try {
    const resp = await fetch('https://api.pagseguro.com/oauth2/token', {
      method: 'POST',
      signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: creds.pagbankClientId,
        client_secret: creds.pagbankClientSecret,
        refresh_token: currentRefreshToken,
      }),
    });

    const json = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
    if (!resp.ok || !json?.access_token) {
      throw new Error(
        String(json?.message || json?.error_description || `HTTP ${resp.status}`),
      );
    }

    const nextAccessToken = String(json.access_token);
    const nextRefreshToken = String(json.refresh_token || currentRefreshToken);
    const expiresInSec = Number(json.expires_in || 15552000);
    const nextExpiresAt = new Date(Date.now() + expiresInSec * 1000).toISOString();
    const nowIso = new Date().toISOString();

    if (conn) {
      conn.accessTokenEnc = encryptSecret(nextAccessToken);
      conn.refreshTokenEnc = encryptSecret(nextRefreshToken);
      conn.expiresAt = nextExpiresAt;
      conn.updatedAt = nowIso;
    }

    gateway.oauthConnected = true;
    gateway.oauthAccessTokenEnc = encryptSecret(nextAccessToken);
    gateway.oauthRefreshTokenEnc = encryptSecret(nextRefreshToken);
    gateway.oauthTokenExpiresAt = nextExpiresAt;
    gateway.updatedAt = nowIso;
    persistStore();

    return nextAccessToken;
  } catch (err) {
    if (!force && currentAccessToken && !isTokenHardExpired(expiresAtIso)) {
      return currentAccessToken;
    }
    const detail = err instanceof Error ? err.message : 'erro desconhecido';
    throw new Error(
      `Falha ao renovar token OAuth do PagBank (${detail}). Reconecte sua conta em Gateways Pix.`,
    );
  }
}

export async function ensureFreshGatewayAccessToken(
  gateway: GatewayConfig,
  force = false,
): Promise<string> {
  if (gateway.provider === 'MERCADO_PAGO') {
    return refreshMercadoPagoGatewayToken(gateway, force);
  }
  if (gateway.provider === 'PAGBANK') {
    return refreshPagBankGatewayToken(gateway, force);
  }
  return decryptSecret(gateway.apiKeyEnc);
}

export async function refreshExpiringGatewayTokens(): Promise<void> {
  const db = getDb();
  for (const gateway of db.gateways) {
    if (gateway.provider !== 'MERCADO_PAGO' && gateway.provider !== 'PAGBANK') continue;
    const isOAuth =
      Boolean(gateway.oauthConnected) ||
      (gateway.provider === 'PAGBANK' &&
        Boolean(db.pagbankConnections?.some((c) => c.tenantId === gateway.tenantId && c.isConnected)));
    if (!isOAuth) continue;
    try {
      await ensureFreshGatewayAccessToken(gateway, false);
    } catch (err) {
      console.warn(`[OAuthRefresh] Falha ao renovar token (${gateway.provider} / ${gateway.tenantId}):`, err);
    }
  }
}
