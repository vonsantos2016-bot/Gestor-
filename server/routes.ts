import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  hashToken,
  maskSecret,
  signAccessToken,
  signRefreshToken,
  verifyAccessToken,
  verifyPassword,
  verifyRefreshToken,
} from './crypto.ts';
import type { AccessTokenPayload } from './crypto.ts';
import { PIX_PROVIDER_META } from './pix.ts';
import { normalizeOptionalRoutePath } from './panelAuthHelpers.ts';
import {
  getPaymentGatewayStrategy,
  normalizeCpfCnpj,
  validateMercadoPagoProductionToken,
} from './strategies/PaymentGatewayStrategy.ts';
import {
  buildMercadoPagoAuthorizeUrl,
  buildPagBankAuthorizeUrl,
  consumeOAuthState,
  createOAuthState,
  ensureFreshGatewayAccessToken,
  resolveRequestOrigin,
} from './gatewayOAuth.ts';
import {
  probeServerUrl,
  validateProxyUrl,
  validatePublicHttpsUrl,
  validateRemoteBrowserWsUrl,
} from './ssrf.ts';
import {
  clearStealthRpaCache,
  getExternalPanelAdapter,
  getPanelAdapter,
  resolveServerIntegrationMode,
} from './adapters/PanelAdapter.ts';
import {
  applyBridgeSessionToServer,
  buildBridgeBookmarkletScript,
  connectAndLearn,
  createBridgeToken,
  getBridgeTokenRecord,
  getLatestBridgeTokenForServer,
  parseManualSessionInput,
  parsePainelSyncBridgePayload,
  startAdvancedConnectionJob,
  testRemoteBrowserWsConnection,
  type BridgeTokenRecord,
} from './advancedPanelEngine.ts';
import {
  createManualInvoice,
  markInvoiceAsPaidManually,
  reconcilePaidPixAndRenew,
  runBillingCollectionSequence,
  sendInvoiceViaWhatsapp,
  upsertInvoiceForCharge,
} from './billingEngine.ts';
import {
  buildPublicPayUrl,
  formatBillingMessage,
  formatBrl,
  formatInvoiceCanceledMessage,
  sendWhatsappText,
} from './whatsapp.ts';
import {
  connectBaileysSession,
  disconnectBaileysSession,
  getBaileysSessionStatus,
  getBotDiagnostics,
  isBaileysConnected,
  listBaileysSessionsSnapshot,
  sendBaileysText,
} from './baileysManager.ts';
import { testGeminiConnection } from './aiSupport.ts';
import { generateBillingFeedbackInsights } from './aiBillingController.ts';
import {
  buildOption2AccessDataMessage,
  logChatbotInteraction,
  processWhatsappChatbotMessage,
  whatsappNumbersMatch,
} from './chatbot.ts';
import {
  extrairNomePessoa,
  isValidBrWhatsapp,
  normalizeBrWhatsapp,
} from './nameExtractor.ts';
import {
  detectSuperAdminFallbackWhatsapp,
  normalizeSupportWhatsapp,
  resolvePlatformSupportPublicInfo,
  sanitizeTutorialUrl,
} from './supportBanner.ts';
import { CLOUDFLARE_FRIENDLY_MESSAGE } from './panelConnector.ts';
import { executeServerQuickTest } from './quickTestService.ts';
import {
  DEFAULT_AI_SYSTEM_CONTEXT,
  DEFAULT_BILLING_MESSAGE_TEMPLATE,
  DEFAULT_BOT_AI_WELCOME_TEMPLATE,
  DEFAULT_BOT_EXACT_MATCH_KEYWORDS,
  DEFAULT_HUMAN_AGENT_TEMPLATE,
  DEFAULT_INVOICE_CANCELED_TEMPLATE,
  DEFAULT_OPTION5_DENIED_TEMPLATE,
  addIntegrationLog,
  computeEffectiveCustomerStatus,
  createDiagnosticErrorScreenshotSvg,
  ensureTenantWhatsappConfig,
  exportStateJson,
  getDb,
  resolvePlatformCredentials,
  importStateJson,
  isCustomerNotDeleted,
  newId,
  persistStore,
  pingDatabaseKeepAlive,
  resetBotSessionForNewCharge,
  seedWorkspaceForSuperAdmin,
} from './store.ts';
import {
  createSyncJob,
  getLatestSyncJobForTenant,
  getSyncJob,
  runServerSyncJob,
  startAsyncServerSync,
} from './syncWorker.ts';
import type {
  CampaignRecord,
  CampaignType,
  CampaignRecipientRecord,
  ContactOptOutRecord,
  Customer,
  FinancialTransaction,
  GatewayConfig,
  IntegrationMode,
  PixCharge,
  PixProvider,
  Plan,
  PlanType,
  Quote,
  QuoteItem,
  ServerConnectionMode,
  ServerJsonFieldMapping,
  ServerRecord,
  ServerRpaConfig,
  ServerType,
  StoreItem,
  StoreItemCategory,
  StoreOrder,
  SubscriptionStatus,
  Tenant,
  User,
} from './types.ts';

interface AuthenticatedRequest extends Request {
  auth?: AccessTokenPayload;
}

function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Token de autenticação ausente.' });
    return;
  }
  const token = header.slice(7).trim();
  const decoded = verifyAccessToken(token);
  if (!decoded) {
    res.status(401).json({ error: 'Sessão expirada ou token inválido.' });
    return;
  }
  const db = getDb();
  const user = db.users.find((u) => u.id === decoded.sub && u.tenantId === decoded.tenantId);
  const tenant = db.tenants.find((t) => t.id === decoded.tenantId);
  if (!user || !tenant) {
    res.status(401).json({ error: 'Usuário ou tenant não encontrado.' });
    return;
  }
  req.auth = decoded;
  next();
}

function requireSuperAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.auth || req.auth.role !== 'SUPER_ADMIN') {
    res.status(403).json({ error: 'Acesso restrito a administradores da plataforma (SUPER_ADMIN).' });
    return;
  }
  next();
}

function sanitizeUser(user: User) {
  return {
    id: user.id,
    tenantId: user.tenantId,
    name: user.name,
    email: user.email,
    role: user.role,
    createdAt: user.createdAt,
  };
}

function sanitizeFieldMapping(raw: unknown): ServerJsonFieldMapping | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const cleaned: ServerJsonFieldMapping = {
    listRootPath: String(obj.listRootPath || '').trim() || undefined,
    idField: String(obj.idField || '').trim() || undefined,
    usernameField: String(obj.usernameField || '').trim() || undefined,
    nameField: String(obj.nameField || '').trim() || undefined,
    expiresAtField: String(obj.expiresAtField || '').trim() || undefined,
    whatsappField: String(obj.whatsappField || '').trim() || undefined,
    statusField: String(obj.statusField || '').trim() || undefined,
  };
  return Object.values(cleaned).some(Boolean) ? cleaned : undefined;
}

function sanitizeRpaConfig(raw: unknown): ServerRpaConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const cleaned: ServerRpaConfig = {
    loginUrl: String(obj.loginUrl || '').trim() || undefined,
    usernameSelector: String(obj.usernameSelector || '').trim() || undefined,
    passwordSelector: String(obj.passwordSelector || '').trim() || undefined,
    submitSelector: String(obj.submitSelector || '').trim() || undefined,
    clientsPageUrl: String(obj.clientsPageUrl || '').trim() || undefined,
    searchInputSelector: String(obj.searchInputSelector || '').trim() || undefined,
    renewButtonSelector: String(obj.renewButtonSelector || '').trim() || undefined,
    deleteButtonSelector: String(obj.deleteButtonSelector || '').trim() || undefined,
  };
  return Object.values(cleaned).some(Boolean) ? cleaned : undefined;
}

async function resolveAntiBlockCredentialInputs(
  creds: Record<string, unknown>,
  existing?: {
    proxyEnc?: string;
    remoteBrowserWsEnc?: string;
    manualSessionCookieEnc?: string;
  },
): Promise<{
  ok: true;
  proxyEnc: string;
  remoteBrowserWsEnc?: string;
  manualSessionCookieEnc?: string;
  sessionInvalidated: boolean;
} | {
  ok: false;
  error: string;
}> {
  let proxyEnc = existing?.proxyEnc || '';
  let remoteBrowserWsEnc = existing?.remoteBrowserWsEnc;
  let manualSessionCookieEnc = existing?.manualSessionCookieEnc;
  let sessionInvalidated = false;

  if (creds.antiBlockEndpoint !== undefined && creds.antiBlockEndpoint !== '••••••••') {
    const raw = String(creds.antiBlockEndpoint).trim();
    if (!raw) {
      if (proxyEnc || remoteBrowserWsEnc) sessionInvalidated = true;
      proxyEnc = '';
      remoteBrowserWsEnc = undefined;
    } else if (/^wss?:\/\//i.test(raw)) {
      const wsCheck = await validateRemoteBrowserWsUrl(raw);
      if (!wsCheck.valid || !wsCheck.normalizedUrl) {
        return { ok: false, error: wsCheck.error || 'WebSocket Browser inválido.' };
      }
      remoteBrowserWsEnc = encryptSecret(wsCheck.normalizedUrl);
      proxyEnc = '';
      sessionInvalidated = true;
    } else {
      const proxyCheck = await validateProxyUrl(raw);
      if (!proxyCheck.valid || !proxyCheck.normalizedUrl) {
        return { ok: false, error: proxyCheck.error || 'Proxy HTTP/SOCKS inválido.' };
      }
      proxyEnc = encryptSecret(proxyCheck.normalizedUrl);
      remoteBrowserWsEnc = undefined;
      sessionInvalidated = true;
    }
  } else {
    const explicitProxy = creds.proxyUrl !== undefined ? creds.proxyUrl : creds.proxy;
    if (explicitProxy !== undefined && explicitProxy !== '••••••••') {
      const rawProxy = String(explicitProxy).trim();
      if (!rawProxy) {
        if (proxyEnc) sessionInvalidated = true;
        proxyEnc = '';
      } else {
        const proxyCheck = await validateProxyUrl(rawProxy);
        if (!proxyCheck.valid || !proxyCheck.normalizedUrl) {
          return { ok: false, error: proxyCheck.error || 'Proxy HTTP/SOCKS inválido.' };
        }
        proxyEnc = encryptSecret(proxyCheck.normalizedUrl);
        sessionInvalidated = true;
      }
    }

    if (creds.remoteBrowserWsUrl !== undefined && creds.remoteBrowserWsUrl !== '••••••••') {
      const rawWs = String(creds.remoteBrowserWsUrl).trim();
      if (!rawWs) {
        if (remoteBrowserWsEnc) sessionInvalidated = true;
        remoteBrowserWsEnc = undefined;
      } else {
        const wsCheck = await validateRemoteBrowserWsUrl(rawWs);
        if (!wsCheck.valid || !wsCheck.normalizedUrl) {
          return { ok: false, error: wsCheck.error || 'WebSocket Browser inválido.' };
        }
        remoteBrowserWsEnc = encryptSecret(wsCheck.normalizedUrl);
        sessionInvalidated = true;
      }
    }
  }

  if (creds.manualSessionCookie !== undefined && creds.manualSessionCookie !== '••••••••') {
    const rawCookie = String(creds.manualSessionCookie).trim();
    if (!rawCookie) {
      if (manualSessionCookieEnc) sessionInvalidated = true;
      manualSessionCookieEnc = undefined;
    } else {
      const parsed = parseManualSessionInput(rawCookie);
      if (parsed.cookies.length === 0 && !parsed.bearerToken) {
        return {
          ok: false,
          error:
            'Cookie de Sessão / cURL inválido. Cole o cabeçalho Cookie (chave=valor) ou um comando cURL autenticado.',
        };
      }
      manualSessionCookieEnc = encryptSecret(rawCookie);
      sessionInvalidated = true;
    }
  }

  return {
    ok: true,
    proxyEnc,
    remoteBrowserWsEnc,
    manualSessionCookieEnc,
    sessionInvalidated,
  };
}

function sanitizeServer(server: ServerRecord) {
  return {
    id: server.id,
    tenantId: server.tenantId,
    name: server.name,
    type: server.type,
    url: server.url,
    clientsPath: normalizeOptionalRoutePath(server.clientsPath) || '',
    configPath: normalizeOptionalRoutePath(server.configPath) || '',
    integrationMode: server.integrationMode,
    connectionMode: server.connectionMode || 'STANDARD',
    sandbox: server.sandbox,
    creditsTotal: server.creditsTotal,
    creditsRemaining: server.creditsRemaining,
    status: server.status,
    lastSyncAt: server.lastSyncAt,
    hasAdvancedSession: Boolean(server.advancedSessionEnc),
    hasLearnedRecipe: Boolean(server.learnedRecipeEnc),
    lastConnectionStage: server.lastConnectionStage,
    lastStageSummary: server.lastStageSummary,
    lastLatencyMs: server.lastLatencyMs,
    customActions: server.customActions || {},
    fieldMapping: server.fieldMapping || {},
    rpaConfig: server.rpaConfig || {},
    credentials: {
      username: decryptSecret(server.credentials.usernameEnc),
      passwordMasked: maskSecret(server.credentials.passwordEnc),
      hasPassword: Boolean(server.credentials.passwordEnc),
      apiKeyMasked: maskSecret(server.credentials.apiKeyEnc),
      hasApiKey: Boolean(server.credentials.apiKeyEnc),
      proxyMasked: maskSecret(server.credentials.proxyEnc),
      hasProxy: Boolean(server.credentials.proxyEnc),
      remoteBrowserWsMasked: maskSecret(server.credentials.remoteBrowserWsEnc || ''),
      hasRemoteBrowserWs: Boolean(server.credentials.remoteBrowserWsEnc),
      hasManualSessionCookie: Boolean(server.credentials.manualSessionCookieEnc),
    },
    createdAt: server.createdAt,
    updatedAt: server.updatedAt,
  };
}

const processingCustomerLocks = new Set<string>();
const recentCustomerRenewals = new Map<
  string,
  { timestampMs: number; days: number; idempotencyKey?: string; expiresAt: string }
>();
const RENEWAL_DEDUP_WINDOW_MS = 45_000;

export function clearCustomerRenewalGuardsForTests(): void {
  processingCustomerLocks.clear();
  recentCustomerRenewals.clear();
}

function sanitizeCustomer(customer: Customer) {
  return {
    id: customer.id,
    tenantId: customer.tenantId,
    serverId: customer.serverId,
    planId: customer.planId,
    externalId: customer.externalId ?? null,
    name: customer.name,
    manualName: Boolean(customer.manualName),
    pendingReview: Boolean(customer.pendingReview),
    syncError: Boolean(customer.syncError),
    whatsapp: customer.whatsapp,
    cpfCnpj: customer.cpfCnpj || '',
    planPriceCents: customer.planPriceCents ?? null,
    email: customer.email,
    username: customer.username,
    password: decryptSecret(customer.passwordEnc),
    status: computeEffectiveCustomerStatus(customer),
    rawStatus: customer.status,
    expiresAt: customer.expiresAt,
    notes: customer.notes,
    lastSyncedAt: customer.lastSyncedAt ?? null,
    optOutBilling: Boolean(customer.optOutBilling),
    optOutBillingAt: customer.optOutBillingAt ?? null,
    deletedAt: customer.deletedAt ?? null,
    createdAt: customer.createdAt,
    updatedAt: customer.updatedAt,
  };
}

const DEMO_GATEWAY_PLACEHOLDERS = new Set([
  'APP_USR_SANDBOX_DEMO_KEY',
  '$aact_sandbox_demo',
  'MP_CLIENT_DEMO',
  'MP_SECRET_DEMO',
]);

function isRealGatewaySecret(enc?: string): boolean {
  if (!enc) return false;
  const dec = decryptSecret(enc).trim();
  return Boolean(dec && !DEMO_GATEWAY_PLACEHOLDERS.has(dec));
}

function hasManualGatewayCredentials(gateway: GatewayConfig): boolean {
  if (gateway.provider === 'EFI_GERENCIANET') {
    return (
      isRealGatewaySecret(gateway.clientIdEnc) &&
      isRealGatewaySecret(gateway.clientSecretEnc) &&
      Boolean(gateway.certificateEnc)
    );
  }
  if (gateway.provider === 'CUSTOM_API') {
    return (
      Boolean(gateway.customApiUrl) &&
      (isRealGatewaySecret(gateway.apiKeyEnc) || isRealGatewaySecret(gateway.clientIdEnc))
    );
  }
  return isRealGatewaySecret(gateway.apiKeyEnc);
}

export function sanitizeGateway(gateway: GatewayConfig) {
  const db = getDb();
  const pbkConn =
    gateway.provider === 'PAGBANK'
      ? db.pagbankConnections?.find((c) => c.tenantId === gateway.tenantId && c.isConnected)
      : undefined;

  const effectiveOAuthConnected = Boolean(gateway.oauthConnected || pbkConn?.isConnected);
  const effectiveAccessEnc = pbkConn?.accessTokenEnc || gateway.oauthAccessTokenEnc || '';
  const effectiveRefreshEnc = pbkConn?.refreshTokenEnc || gateway.oauthRefreshTokenEnc || '';
  const effectiveExpiresAt = pbkConn?.expiresAt || gateway.oauthTokenExpiresAt;
  const hasRefreshToken = Boolean(effectiveRefreshEnc);
  const hasOAuthCreds = Boolean(
    effectiveOAuthConnected && (effectiveAccessEnc || effectiveRefreshEnc),
  );
  const hasManualCreds = hasManualGatewayCredentials(gateway);

  const modoConexao: 'oauth' | 'manual' | undefined =
    gateway.modoConexao === 'manual'
      ? 'manual'
      : gateway.modoConexao === 'oauth'
        ? 'oauth'
        : hasOAuthCreds
          ? 'oauth'
          : hasManualCreds
            ? 'manual'
            : undefined;

  const isOAuthMode = modoConexao === 'oauth';
  const expiresAtMs = effectiveExpiresAt ? Date.parse(effectiveExpiresAt) : Number.NaN;
  const isAccessExpired = Boolean(
    isOAuthMode && effectiveOAuthConnected && Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now(),
  );
  const isTokenExpired = Boolean(
    isOAuthMode && effectiveOAuthConnected && (!effectiveAccessEnc || isAccessExpired) && !hasRefreshToken,
  );

  const connectionMode: 'OAUTH' | 'MANUAL' | 'NONE' = isOAuthMode
    ? hasOAuthCreds
      ? 'OAUTH'
      : 'NONE'
    : modoConexao === 'manual' && hasManualCreds
      ? 'MANUAL'
      : 'NONE';

  let connectionStatus: 'PRODUCTION_CONNECTED' | 'SANDBOX' | 'TOKEN_EXPIRED' | 'DISCONNECTED' =
    'DISCONNECTED';
  if (!gateway.active) {
    connectionStatus = 'DISCONNECTED';
  } else if (gateway.sandbox) {
    connectionStatus = 'SANDBOX';
  } else if (connectionMode === 'NONE') {
    connectionStatus = 'DISCONNECTED';
  } else if (isTokenExpired) {
    connectionStatus = 'TOKEN_EXPIRED';
  } else {
    connectionStatus = 'PRODUCTION_CONNECTED';
  }

  return {
    id: gateway.id,
    tenantId: gateway.tenantId,
    provider: gateway.provider,
    providerName: PIX_PROVIDER_META[gateway.provider]?.name || gateway.provider,
    providerDescription: PIX_PROVIDER_META[gateway.provider]?.description || '',
    label: gateway.label,
    sandbox: gateway.sandbox,
    active: gateway.active,
    modoConexao,
    hasApiKey: isRealGatewaySecret(gateway.apiKeyEnc),
    apiKeyMasked: maskSecret(gateway.apiKeyEnc),
    hasClientId: isRealGatewaySecret(gateway.clientIdEnc),
    clientIdMasked: maskSecret(gateway.clientIdEnc),
    hasClientSecret: isRealGatewaySecret(gateway.clientSecretEnc),
    clientSecretMasked: maskSecret(gateway.clientSecretEnc),
    hasWebhookSecret: Boolean(gateway.webhookSecretEnc),
    webhookSecretMasked: maskSecret(gateway.webhookSecretEnc),
    hasCertificate: Boolean(gateway.certificateEnc),
    certificateMasked: maskSecret(gateway.certificateEnc),
    hasCertificatePassword: Boolean(gateway.certificatePasswordEnc),
    pixKey: gateway.pixKey || '',
    customApiUrl: gateway.customApiUrl || '',
    customBrCodePath: gateway.customBrCodePath || '',
    customTxidPath: gateway.customTxidPath || '',
    fallbackCpfCnpj: gateway.fallbackCpfCnpj || '',
    webhookPath: `/api/webhooks/pix/${gateway.tenantId}/${gateway.provider}`,
    oauthConnected: isOAuthMode && effectiveOAuthConnected,
    oauthUserNickname: isOAuthMode ? gateway.oauthUserNickname || undefined : undefined,
    oauthTokenExpiresAt: isOAuthMode ? effectiveExpiresAt || undefined : undefined,
    connectionMode,
    connectionStatus,
    isTokenExpired,
    hasRefreshToken: isOAuthMode && hasRefreshToken,
    createdAt: gateway.createdAt,
    updatedAt: gateway.updatedAt,
  };
}

function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'workspace'
  );
}

const VALID_PROVIDERS = new Set<PixProvider>([
  'MERCADO_PAGO',
  'ASAAS',
  'EFI_GERENCIANET',
  'PAGSEGURO',
  'PAGBANK',
  'OPENPIX',
  'STRIPE_PIX',
  'PUSHINPAY',
  'CUSTOM_API',
]);

const VALID_SERVER_TYPES = new Set<ServerType>([
  'XTREAM_UI',
  'XUI_ONE',
  'UNIPLAY',
  'SIGMA',
  'CUSTOM',
]);

const VALID_MODES = new Set<IntegrationMode>([
  'REST_API',
  'WEB_SESSION',
  'CUSTOM_WEBHOOK',
]);

function maskPersonName(fullName: string): string {
  const parts = String(fullName || 'Cliente')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return 'Cliente';
  return parts
    .map((p, idx) => {
      if (idx === 0) {
        return p.length <= 2 ? p : `${p.slice(0, 2)}${'*'.repeat(Math.min(4, p.length - 2))}`;
      }
      return `${p[0]}***`;
    })
    .join(' ');
}

function timingSafeSecretEqual(expected: string, provided: string): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function createApiRouter(): express.Router {
  const router = express.Router();

  // =========================================================================
  // AUTHENTICATION ROUTES
  // =========================================================================

  router.get('/auth/bootstrap-status', (_req, res) => {
    const db = getDb();
    const hasSuperAdmin = db.users.some((u) => u.role === 'SUPER_ADMIN');
    res.json({ needsBootstrap: !hasSuperAdmin });
  });

  router.post('/auth/bootstrap-admin', (req, res) => {
    const db = getDb();
    const hasSuperAdmin = db.users.some((u) => u.role === 'SUPER_ADMIN');
    if (hasSuperAdmin) {
      res.status(409).json({ error: 'O Super Admin inicial já foi configurado.' });
      return;
    }

    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const companyName = String(req.body?.companyName || 'PainelSync Operações').trim();

    if (!name || !email || !email.includes('@') || password.length < 8) {
      res.status(400).json({
        error: 'Informe nome completo, e-mail válido e senha com pelo menos 8 caracteres.',
      });
      return;
    }

    const now = new Date().toISOString();
    const tenant: Tenant = {
      id: newId('tnt'),
      name: companyName,
      slug: slugify(companyName),
      planType: 'ENTERPRISE',
      maxServers: 50,
      maxClients: 5000,
      subscriptionStatus: 'ACTIVE',
      expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
      aiSupportEnabled: false,
      aiSupportMaxNumbers: 1,
      aiSupportNumbers: [],
      createdAt: now,
    };

    const user: User = {
      id: newId('usr'),
      tenantId: tenant.id,
      name,
      email,
      passwordHash: hashPassword(password),
      role: 'SUPER_ADMIN',
      createdAt: now,
    };

    db.tenants.push(tenant);
    db.users.push(user);
    seedWorkspaceForSuperAdmin(tenant, user);
    persistStore();

    const accessToken = signAccessToken(user);
    const refreshToken = signRefreshToken(user);

    res.status(201).json({
      accessToken,
      refreshToken,
      user: sanitizeUser(user),
      tenant,
    });
  });

  // POST /api/auth/login
  router.post('/auth/login', (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');

    if (!email || !password) {
      res.status(400).json({ error: 'Informe e-mail e senha para entrar.' });
      return;
    }

    const db = getDb();
    const user = db.users.find((u) => u.email === email);
    if (!user || !verifyPassword(password, user.passwordHash)) {
      res.status(401).json({ error: 'Credenciais inválidas.' });
      return;
    }

    const tenant = db.tenants.find((t) => t.id === user.tenantId);
    if (!tenant) {
      res.status(403).json({ error: 'Tenant associado não encontrado.' });
      return;
    }

    if (tenant.subscriptionStatus === 'SUSPENDED') {
      res.status(403).json({ error: 'Assinatura suspensa. Contate o administrador.' });
      return;
    }

    const accessToken = signAccessToken(user);
    const refreshToken = signRefreshToken(user);

    res.json({
      accessToken,
      refreshToken,
      user: sanitizeUser(user),
      tenant,
    });
  });

  // POST /api/auth/register
  router.post('/auth/register', (req, res) => {
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const companyName = String(req.body?.companyName || '').trim() || `${name} Workspace`;

    if (!name || !email || !email.includes('@') || password.length < 8) {
      res.status(400).json({
        error: 'Preencha nome, e-mail válido e senha com no mínimo 8 caracteres.',
      });
      return;
    }

    const db = getDb();
    if (db.users.some((u) => u.email === email)) {
      res.status(409).json({ error: 'Já existe uma conta cadastrada com este e-mail.' });
      return;
    }

    const now = new Date().toISOString();
    const trialExpires = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();

    const tenant: Tenant = {
      id: newId('tnt'),
      name: companyName,
      slug: `${slugify(companyName)}-${crypto.randomBytes(2).toString('hex')}`,
      planType: 'TRIAL',
      maxServers: 2,
      maxClients: 50,
      subscriptionStatus: 'TRIAL',
      expiresAt: trialExpires,
      aiSupportEnabled: false,
      aiSupportMaxNumbers: 1,
      aiSupportNumbers: [],
      createdAt: now,
    };

    const user: User = {
      id: newId('usr'),
      tenantId: tenant.id,
      name,
      email,
      passwordHash: hashPassword(password),
      role: 'TENANT_ADMIN',
      createdAt: now,
    };

    db.tenants.push(tenant);
    db.users.push(user);
    ensureTenantWhatsappConfig(tenant.id);
    addIntegrationLog({
      tenantId: tenant.id,
      action: 'TENANT_REGISTER',
      engine: 'AUTH',
      status: 'SUCCESS',
      summary: `Workspace trial "${tenant.name}" criado com validade de 14 dias.`,
      durationMs: 24,
      sandbox: false,
      errorScreenshot: null,
      metadata: { email: user.email, planType: 'TRIAL' },
    });
    persistStore();

    const accessToken = signAccessToken(user);
    const refreshToken = signRefreshToken(user);

    res.status(201).json({
      accessToken,
      refreshToken,
      user: sanitizeUser(user),
      tenant,
    });
  });

  // POST /api/auth/refresh
  router.post('/auth/refresh', (req, res) => {
    const refreshToken = String(req.body?.refreshToken || '').trim();
    if (!refreshToken) {
      res.status(400).json({ error: 'Refresh token obrigatório.' });
      return;
    }

    const decoded = verifyRefreshToken(refreshToken);
    if (!decoded) {
      res.status(401).json({ error: 'Refresh token inválido ou expirado.' });
      return;
    }

    const db = getDb();
    const user = db.users.find((u) => u.id === decoded.sub && u.tenantId === decoded.tenantId);
    const tenant = db.tenants.find((t) => t.id === decoded.tenantId);
    if (!user || !tenant) {
      res.status(401).json({ error: 'Conta não encontrada.' });
      return;
    }

    const accessToken = signAccessToken(user);
    const nextRefreshToken = signRefreshToken(user);

    res.json({
      accessToken,
      refreshToken: nextRefreshToken,
      user: sanitizeUser(user),
      tenant,
    });
  });

  // POST /api/auth/forgot-password
  router.post('/auth/forgot-password', (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) {
      res.status(400).json({ error: 'Informe um e-mail válido.' });
      return;
    }

    const db = getDb();
    const user = db.users.find((u) => u.email === email);
    if (user) {
      const resetToken = crypto.randomBytes(24).toString('hex');
      db.passwordResets.push({
        id: newId('rst'),
        email,
        tokenHash: hashToken(resetToken),
        expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        createdAt: new Date().toISOString(),
      });
      persistStore();
    }

    res.json({
      ok: true,
      message:
        'Se o e-mail estiver cadastrado em nossa base, enviaremos as instruções de redefinição em instantes.',
    });
  });

  // =========================================================================
  // UNIVERSAL PAYMENT WEBHOOK (unauthenticated external callback, tenant-scoped)
  // =========================================================================

  const handlePaymentWebhook = async (
    req: Request,
    res: Response,
    gatewayParam: PixProvider,
    tenantId: string,
  ) => {
    const db = getDb();

    const tenant = db.tenants.find((t) => t.id === tenantId);
    if (!tenant) {
      res.status(404).json({ error: 'Tenant não encontrado.' });
      return;
    }

    if (!VALID_PROVIDERS.has(gatewayParam)) {
      res.status(400).json({ error: 'Gateway de pagamento inválido.' });
      return;
    }

    const gatewayConfig = db.gateways.find(
      (g) => g.tenantId === tenantId && g.provider === gatewayParam,
    );

    if (gatewayConfig?.webhookSecretEnc) {
      const strategy = getPaymentGatewayStrategy(gatewayParam);
      const validSig = strategy.validarAssinaturaWebhook(req.headers, gatewayConfig);
      const authHeader = req.headers['authorization'];
      const hasAnyHeader = Boolean(
        req.headers['x-webhook-secret'] ||
          req.headers['x-asaas-access-token'] ||
          req.headers['x-openpix-signature'] ||
          req.headers['x-signature'] ||
          authHeader,
      );
      if ((!gatewayConfig.sandbox && !validSig) || (hasAnyHeader && !validSig)) {
        res.status(401).json({ error: 'Assinatura de webhook inválida.' });
        return;
      }
    }

    const bodyObj = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;
    const paymentSub =
      bodyObj.payment && typeof bodyObj.payment === 'object'
        ? (bodyObj.payment as Record<string, unknown>)
        : null;
    const dataSub =
      bodyObj.data && typeof bodyObj.data === 'object'
        ? (bodyObj.data as Record<string, unknown>)
        : null;
    const chargesArr = Array.isArray(bodyObj.charges)
      ? (bodyObj.charges as Array<Record<string, unknown>>)
      : [];
    const firstCharge = chargesArr[0] || null;

    let txid = String(
      req.query.txid ||
        bodyObj.txid ||
        bodyObj.correlationID ||
        paymentSub?.externalReference ||
        bodyObj.external_reference ||
        bodyObj.reference_id ||
        firstCharge?.reference_id ||
        dataSub?.id ||
        req.query['data.id'] ||
        req.query.id ||
        bodyObj.id ||
        '',
    ).trim();

    let statusRaw = String(
      firstCharge?.status ||
        bodyObj.status ||
        paymentSub?.status ||
        '',
    )
      .trim()
      .toUpperCase();

    // Production Anti-Fraud Verification: NEVER trust incoming webhook status alone for Mercado Pago / PagBank.
    // Always re-query the gateway's live API to confirm the real transaction status.
    if (gatewayParam === 'MERCADO_PAGO') {
      const resourceMatch = String(bodyObj.resource || '').match(/(\d+)$/);
      const mpPaymentId = String(
        dataSub?.id ||
          req.query['data.id'] ||
          req.query.id ||
          (bodyObj.type === 'payment' ? bodyObj.id : '') ||
          (resourceMatch ? resourceMatch[1] : '') ||
          '',
      ).trim();

      const matchedCharge = db.pixCharges.find(
        (c) =>
          c.tenantId === tenantId &&
          c.provider === 'MERCADO_PAGO' &&
          ((txid && c.txid === txid) ||
            (mpPaymentId && (c.providerReferenceId === mpPaymentId || c.txid === mpPaymentId))),
      );

      const shouldVerifyLive =
        Boolean(gatewayConfig && !gatewayConfig.sandbox) ||
        Boolean(matchedCharge && !matchedCharge.sandbox);

      if (shouldVerifyLive) {
        statusRaw = 'UNVERIFIED';
        const targetMpId =
          mpPaymentId || matchedCharge?.providerReferenceId || (/^\d+$/.test(txid) ? txid : '');

        if (gatewayConfig) {
          try {
            let mpToken = await ensureFreshGatewayAccessToken(gatewayConfig);
            if (mpToken) {
              let mpJson: Record<string, unknown> | null = null;
              if (targetMpId) {
                let mpResp = await fetch(
                  `https://api.mercadopago.com/v1/payments/${encodeURIComponent(targetMpId)}`,
                  {
                    signal: AbortSignal.timeout(8000),
                    headers: { Authorization: `Bearer ${mpToken}` },
                  },
                );
                if (
                  mpResp.status === 401 &&
                  gatewayConfig.oauthConnected &&
                  gatewayConfig.oauthRefreshTokenEnc
                ) {
                  mpToken = await ensureFreshGatewayAccessToken(gatewayConfig, true);
                  mpResp = await fetch(
                    `https://api.mercadopago.com/v1/payments/${encodeURIComponent(targetMpId)}`,
                    {
                      signal: AbortSignal.timeout(8000),
                      headers: { Authorization: `Bearer ${mpToken}` },
                    },
                  );
                }
                if (mpResp.ok) {
                  mpJson = (await mpResp.json().catch(() => null)) as Record<string, unknown> | null;
                } else {
                  console.warn(
                    `[Webhook][MercadoPago] GET /v1/payments/${targetMpId} retornou HTTP ${mpResp.status}`,
                  );
                }
              } else if (txid) {
                let searchResp = await fetch(
                  `https://api.mercadopago.com/v1/payments/search?external_reference=${encodeURIComponent(txid)}&sort=date_created&criteria=desc`,
                  {
                    signal: AbortSignal.timeout(8000),
                    headers: { Authorization: `Bearer ${mpToken}` },
                  },
                );
                if (
                  searchResp.status === 401 &&
                  gatewayConfig.oauthConnected &&
                  gatewayConfig.oauthRefreshTokenEnc
                ) {
                  mpToken = await ensureFreshGatewayAccessToken(gatewayConfig, true);
                  searchResp = await fetch(
                    `https://api.mercadopago.com/v1/payments/search?external_reference=${encodeURIComponent(txid)}&sort=date_created&criteria=desc`,
                    {
                      signal: AbortSignal.timeout(8000),
                      headers: { Authorization: `Bearer ${mpToken}` },
                    },
                  );
                }
                const searchJson = (await searchResp.json().catch(() => null)) as {
                  results?: Array<Record<string, unknown>>;
                } | null;
                if (searchResp.ok && Array.isArray(searchJson?.results) && searchJson.results[0]) {
                  mpJson = searchJson.results[0];
                }
              }

              if (mpJson) {
                const liveStatus = String(mpJson.status || '').trim().toUpperCase();
                const extRef = String(mpJson.external_reference || '').trim();
                const mpIdStr = String(mpJson.id || targetMpId || '').trim();
                const matchedById = db.pixCharges.find(
                  (c) =>
                    c.tenantId === tenantId &&
                    c.provider === 'MERCADO_PAGO' &&
                    ((extRef && c.txid === extRef) ||
                      (mpIdStr && (c.providerReferenceId === mpIdStr || c.txid === mpIdStr))),
                );
                txid = matchedById?.txid || extRef || mpIdStr || txid;
                statusRaw = liveStatus === 'APPROVED' ? 'APPROVED' : liveStatus || 'PENDING';
              }
            }
          } catch (err) {
            console.warn('[Webhook][MercadoPago] Falha na verificação antifraude via API MP:', err);
          }
        }
      }
    } else if (gatewayParam === 'PAGBANK') {
      const pbkOrderId = String(
        (bodyObj.id && String(bodyObj.id).startsWith('ORDE_'))
          ? bodyObj.id
          : bodyObj.order_id || '',
      ).trim();
      const refId = String(
        req.query.txid ||
          bodyObj.reference_id ||
          firstCharge?.reference_id ||
          bodyObj.txid ||
          '',
      ).trim();

      const matchedCharge = db.pixCharges.find(
        (c) =>
          c.tenantId === tenantId &&
          c.provider === 'PAGBANK' &&
          ((refId && c.txid === refId) ||
            (pbkOrderId && (c.providerReferenceId === pbkOrderId || c.txid === pbkOrderId))),
      );

      const shouldVerifyLive =
        Boolean(gatewayConfig && !gatewayConfig.sandbox) ||
        Boolean(matchedCharge && !matchedCharge.sandbox);

      if (shouldVerifyLive) {
        statusRaw = 'UNVERIFIED';
        const lookupOrderId = pbkOrderId || matchedCharge?.providerReferenceId || '';
        const lookupRef = refId || matchedCharge?.txid || '';

        if (gatewayConfig) {
          try {
            let pbkToken = await ensureFreshGatewayAccessToken(gatewayConfig);
            if (pbkToken) {
              let orderObj: Record<string, unknown> | null = null;
              if (lookupOrderId) {
                let pbkResp = await fetch(
                  `https://api.pagseguro.com/orders/${encodeURIComponent(lookupOrderId)}`,
                  {
                    signal: AbortSignal.timeout(8000),
                    headers: {
                      Authorization: `Bearer ${pbkToken}`,
                      Accept: 'application/json',
                    },
                  },
                );
                if (
                  pbkResp.status === 401 &&
                  (gatewayConfig.oauthConnected || gatewayConfig.oauthRefreshTokenEnc)
                ) {
                  pbkToken = await ensureFreshGatewayAccessToken(gatewayConfig, true);
                  pbkResp = await fetch(
                    `https://api.pagseguro.com/orders/${encodeURIComponent(lookupOrderId)}`,
                    {
                      signal: AbortSignal.timeout(8000),
                      headers: {
                        Authorization: `Bearer ${pbkToken}`,
                        Accept: 'application/json',
                      },
                    },
                  );
                }
                if (pbkResp.ok) {
                  orderObj = (await pbkResp.json().catch(() => null)) as Record<
                    string,
                    unknown
                  > | null;
                }
              } else if (lookupRef) {
                const pbkSearch = await fetch(
                  `https://api.pagseguro.com/orders?reference_id=${encodeURIComponent(lookupRef)}`,
                  {
                    signal: AbortSignal.timeout(8000),
                    headers: {
                      Authorization: `Bearer ${pbkToken}`,
                      Accept: 'application/json',
                    },
                  },
                );
                const searchJson = (await pbkSearch.json().catch(() => null)) as Record<
                  string,
                  unknown
                > | null;
                if (pbkSearch.ok && searchJson) {
                  const list = Array.isArray(searchJson.orders)
                    ? (searchJson.orders as Array<Record<string, unknown>>)
                    : Array.isArray(searchJson)
                      ? (searchJson as unknown as Array<Record<string, unknown>>)
                      : [];
                  orderObj = list[0] || (searchJson.id ? searchJson : null);
                }
              }

              if (orderObj) {
                const orderCharges = Array.isArray(orderObj.charges)
                  ? (orderObj.charges as Array<Record<string, unknown>>)
                  : [];
                const paidCharge = orderCharges.find(
                  (ch) => String(ch?.status || '').trim().toUpperCase() === 'PAID',
                );
                const liveOrderStatus = paidCharge
                  ? 'PAID'
                  : String(orderCharges[0]?.status || orderObj.status || 'PENDING')
                      .trim()
                      .toUpperCase();
                const liveRef = String(orderObj.reference_id || '').trim();
                const liveOrderId = String(orderObj.id || lookupOrderId || '').trim();
                const matchedById = db.pixCharges.find(
                  (c) =>
                    c.tenantId === tenantId &&
                    c.provider === 'PAGBANK' &&
                    ((liveRef && c.txid === liveRef) ||
                      (liveOrderId && (c.providerReferenceId === liveOrderId || c.txid === liveOrderId))),
                );
                txid = matchedById?.txid || liveRef || liveOrderId || txid;
                statusRaw = liveOrderStatus;
              }
            }
          } catch (err) {
            console.warn('[Webhook][PagBank] Falha na verificação antifraude via API PagBank:', err);
          }
        }
      }
    }

    if (!statusRaw) {
      statusRaw = gatewayConfig?.sandbox === false ? 'PENDING' : 'PAID';
    }

    if (!txid) {
      res.status(400).json({ error: 'Identificador da cobrança (txid) obrigatório.' });
      return;
    }

    const customerId = bodyObj.customerId ? String(bodyObj.customerId) : undefined;

    const result = await reconcilePaidPixAndRenew({
      tenantId,
      provider: gatewayParam,
      txid,
      customerId,
      statusRaw,
      sandboxFallback: gatewayConfig?.sandbox ?? true,
    });

    if (!result.matched || !result.charge) {
      res.json({ received: true, reconciled: false });
      return;
    }

    res.json({
      received: true,
      reconciled: result.reconciled,
      chargeId: result.charge.id,
      invoiceId: result.invoice?.id || null,
      status: result.charge.status,
      renewedCustomer: result.renewedCustomerName,
      remoteRenewed: result.remoteRenewed,
      whatsappReceiptSent: result.whatsappReceiptSent,
    });
  };

  // POST /api/webhooks/payments/:gateway/:tenantId
  router.post('/webhooks/payments/:gateway/:tenantId', (req, res) => {
    const gatewayParam = String(req.params.gateway || '').toUpperCase() as PixProvider;
    const tenantId = String(req.params.tenantId || '').trim();
    void handlePaymentWebhook(req, res, gatewayParam, tenantId);
  });

  // ALL /api/webhooks/pix/:tenantId/:provider (supports JSON Webhook v2 POST & IPN POST/GET)
  router.all('/webhooks/pix/:tenantId/:provider', (req, res) => {
    const tenantId = String(req.params.tenantId || '').trim();
    const gatewayParam = String(req.params.provider || '').toUpperCase() as PixProvider;
    void handlePaymentWebhook(req, res, gatewayParam, tenantId);
  });

  // Public gateway webhook aliases (/api/webhook/mercadopago, /api/webhook/pagbank, /api/gateway/pagbank/webhook)
  router.all('/webhook/mercadopago', (req, res) => {
    const tenantId = String(req.query.tenant_id || req.body?.tenant_id || '').trim();
    if (!tenantId) {
      res.status(400).json({ error: 'Parâmetro tenant_id obrigatório no webhook Mercado Pago.' });
      return;
    }
    void handlePaymentWebhook(req, res, 'MERCADO_PAGO', tenantId);
  });

  router.all('/webhook/pagbank', (req, res) => {
    const tenantId = String(req.query.tenant_id || req.body?.tenant_id || '').trim();
    if (!tenantId) {
      res.status(400).json({ error: 'Parâmetro tenant_id obrigatório no webhook PagBank.' });
      return;
    }
    void handlePaymentWebhook(req, res, 'PAGBANK', tenantId);
  });

  router.all('/gateway/pagbank/webhook', (req, res) => {
    const tenantId = String(req.query.tenant_id || req.body?.tenant_id || '').trim();
    if (!tenantId) {
      res.status(400).json({ error: 'Parâmetro tenant_id obrigatório no webhook PagBank.' });
      return;
    }
    void handlePaymentWebhook(req, res, 'PAGBANK', tenantId);
  });

  // POST /api/cron/regua-cobranca (Supports x-cron-secret OR authenticated tenant JWT)
  router.post('/cron/regua-cobranca', async (req, res) => {
    const host = req.get('host');
    const baseHostUrl = host ? `${req.protocol}://${host}` : undefined;
    const cronSecretEnv = (process.env.CRON_SECRET || '').trim();
    const headerSecret = String(req.headers['x-cron-secret'] || '').trim();

    if (cronSecretEnv && headerSecret) {
      const expectedBuf = Buffer.from(cronSecretEnv, 'utf8');
      const providedBuf = Buffer.from(headerSecret, 'utf8');
      if (
        expectedBuf.length === providedBuf.length &&
        crypto.timingSafeEqual(expectedBuf, providedBuf)
      ) {
        const summary = await runBillingCollectionSequence({
          respectAutoToggle: true,
          baseHostUrl,
        });
        res.json(summary);
        return;
      }
      res.status(401).json({ error: 'Segredo de cron inválido.' });
      return;
    }

    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Autenticação obrigatória para executar régua de cobrança.' });
      return;
    }

    const token = authHeader.slice(7).trim();
    const decoded = verifyAccessToken(token);
    if (!decoded) {
      res.status(401).json({ error: 'Sessão expirada ou token inválido.' });
      return;
    }

    const db = getDb();
    const user = db.users.find((u) => u.id === decoded.sub && u.tenantId === decoded.tenantId);
    const tenant = db.tenants.find((t) => t.id === decoded.tenantId);
    if (!user || !tenant) {
      res.status(401).json({ error: 'Usuário ou tenant não encontrado.' });
      return;
    }

    const summary = await runBillingCollectionSequence({
      tenantId: decoded.tenantId,
      respectAutoToggle: false,
      baseHostUrl,
    });
    res.json(summary);
  });

  // =========================================================================
  // PUBLIC PIX CHECKOUT (/api/public/pay/:chargeToken)
  // =========================================================================

  router.get('/public/pay/:chargeToken', (req, res) => {
    const token = String(req.params.chargeToken || '').trim();
    if (!token) {
      res.status(400).json({ error: 'Token de cobrança inválido.' });
      return;
    }

    const db = getDb();
    const charge = db.pixCharges.find((c) => c.chargeToken === token);
    if (!charge) {
      res.status(404).json({ error: 'Cobrança PIX não encontrada ou expirada.' });
      return;
    }

    const tenant = db.tenants.find((t) => t.id === charge.tenantId);
    const customer = charge.customerId
      ? db.customers.find((c) => c.id === charge.customerId && c.tenantId === charge.tenantId)
      : null;
    const invoice = db.invoices.find(
      (inv) => inv.tenantId === charge.tenantId && (inv.pixChargeId === charge.id || inv.txid === charge.txid),
    );
    const storeOrder = charge.storeOrderId
      ? db.storeOrders.find((o) => o.id === charge.storeOrderId && o.tenantId === charge.tenantId)
      : db.storeOrders.find((o) => o.txid === charge.txid && o.tenantId === charge.tenantId);
    const plan = invoice
      ? db.plans.find((p) => p.id === invoice.planId && p.tenantId === charge.tenantId)
      : customer
        ? db.plans.find((p) => p.id === customer.planId && p.tenantId === charge.tenantId)
        : null;

    const rawName = storeOrder?.buyerName || customer?.name || invoice?.customerName || 'Cliente';
    const description =
      charge.description ||
      (storeOrder ? `${storeOrder.itemName} (x${storeOrder.quantity})` : plan?.name || 'Renovação de Assinatura');

    let effectiveStatus = charge.status;
    if (invoice?.status === 'CANCELED') {
      effectiveStatus = 'CANCELED';
    } else if (effectiveStatus === 'PENDING' && new Date(charge.expiresAt).getTime() <= Date.now()) {
      effectiveStatus = 'EXPIRED';
    }

    res.json({
      chargeToken: charge.chargeToken,
      txid: charge.txid,
      status: effectiveStatus,
      amountCents: charge.amountCents,
      brCode: charge.brCode,
      qrCodeDataUrl: charge.qrCodeDataUrl,
      expiresAt: charge.expiresAt,
      paidAt: charge.paidAt,
      customerNameMasked: maskPersonName(rawName),
      description,
      merchantName: tenant?.name || 'PainelSync',
      provider: charge.provider,
      providerName: PIX_PROVIDER_META[charge.provider]?.name || charge.provider,
      sandbox: charge.sandbox,
    });
  });

  // =========================================================================
  // WHATSAPP SELF-SERVICE CHATBOT WEBHOOK (LEGACY / OPTIONAL FALLBACK)
  // =========================================================================

  router.post('/webhooks/evolution/:tenantId', async (req, res) => {
    const startedAt = Date.now();
    const tenantId = String(req.params.tenantId || '').trim();
    const db = getDb();
    const tenant = db.tenants.find((t) => t.id === tenantId);
    if (!tenant) {
      res.status(404).json({ error: 'Tenant não encontrado.' });
      return;
    }

    const wpp = ensureTenantWhatsappConfig(tenantId);
    const configuredToken = decryptSecret(wpp.webhookSecretEnc || '') || decryptSecret(wpp.apiKeyEnc);

    if (configuredToken) {
      const authHeader = String(req.headers.authorization || '').trim();
      const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
      const providedToken = String(
        req.headers['apikey'] ||
          req.headers['x-webhook-secret'] ||
          req.headers['x-evolution-secret'] ||
          bearer ||
          req.query?.token ||
          req.body?.apikey ||
          '',
      ).trim();

      if (!timingSafeSecretEqual(configuredToken, providedToken)) {
        res.status(401).json({ error: 'Token da instância WhatsApp inválido.' });
        return;
      }
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const eventName = String(body.event || 'MESSAGES_UPSERT').toUpperCase().replace(/\./g, '_');
    if (eventName !== 'MESSAGES_UPSERT') {
      res.json({ received: true, ignored: true, reason: `Evento ${eventName} ignorado.` });
      return;
    }

    const dataObj = (body.data && typeof body.data === 'object' ? body.data : body) as Record<string, unknown>;
    const keyObj = (dataObj.key && typeof dataObj.key === 'object' ? dataObj.key : {}) as Record<string, unknown>;
    if (keyObj.fromMe === true) {
      res.json({ received: true, ignored: true, reason: 'Mensagem enviada pela própria instância.' });
      return;
    }

    const remoteJid = String(keyObj.remoteJid || dataObj.remoteJid || body.sender || '').trim();
    const msgObj = (dataObj.message && typeof dataObj.message === 'object'
      ? dataObj.message
      : {}) as Record<string, unknown>;
    const extObj = (msgObj.extendedTextMessage && typeof msgObj.extendedTextMessage === 'object'
      ? msgObj.extendedTextMessage
      : {}) as Record<string, unknown>;
    const incomingText = String(
      msgObj.conversation || extObj.text || dataObj.text || body.text || '',
    ).trim();

    const host = req.get('host');
    const baseHostUrl = host ? `${req.protocol}://${host}` : undefined;

    const result = await processWhatsappChatbotMessage({
      tenantId,
      remoteJid,
      pushName: dataObj.pushName ? String(dataObj.pushName) : undefined,
      incomingText,
      baseHostUrl,
      connectedPhoneNumber: getBaileysSessionStatus(tenantId).phoneNumber,
    });

    if (result.ignored || !result.replyText || !result.whatsappNormalized) {
      res.json({ received: true, ignored: true, reason: result.reason || 'Ignorado.' });
      return;
    }

    const delivery = await sendWhatsappText({
      config: wpp,
      toWhatsapp: result.whatsappNormalized,
      text: result.replyText,
      mediaType: result.mediaType,
      mediaUrl: result.mediaUrl,
      spintax: true,
    });

    logChatbotInteraction({
      tenantId,
      engine: 'WHATSAPP_BAILEYS',
      action: result.action || 'MENU',
      whatsappNormalized: result.whatsappNormalized,
      customerName: result.customerName ?? null,
      delivered: delivery.delivered,
      durationMs: Date.now() - startedAt,
    });

    res.json({
      received: true,
      action: result.action,
      delivered: delivery.delivered,
      replyText: result.replyText,
    });
  });

  // =========================================================================
  // PUBLIC OAUTH CALLBACKS (MERCADO PAGO & PAGBANK - NO BEARER AUTH)
  // =========================================================================

  const handleMercadoPagoOAuthCallback = async (req: Request, res: Response) => {
    const oauthErr = String(req.query.error || '').trim();
    if (oauthErr) {
      res.redirect(`/gateways?mp_error=${encodeURIComponent(oauthErr)}`);
      return;
    }

    const code = String(req.query.code || '').trim();
    const state = String(req.query.state || '').trim();
    const stateEntry = consumeOAuthState(state, 'MERCADO_PAGO');

    if (!stateEntry || !code) {
      res.redirect('/gateways?mp_error=state_expired');
      return;
    }

    const tenantId = stateEntry.tenantId;
    const redirectUri = stateEntry.redirectUri;
    const db = getDb();
    const creds = resolvePlatformCredentials(db);

    try {
      const tokenResp = await fetch('https://api.mercadopago.com/oauth/token', {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          client_id: creds.mpClientId,
          client_secret: creds.mpClientSecret,
          code,
          redirect_uri: redirectUri,
        }),
      });

      const tokenJson = (await tokenResp.json().catch(() => null)) as Record<string, unknown> | null;
      if (!tokenResp.ok || !tokenJson?.access_token) {
        throw new Error(
          String(tokenJson?.message || tokenJson?.error_description || 'Falha ao trocar código OAuth no Mercado Pago.'),
        );
      }

      const accessToken = String(tokenJson.access_token);
      const refreshToken = String(tokenJson.refresh_token || tokenJson.refreshToken || '');
      const expiresIn = Number(tokenJson.expires_in || 183 * 24 * 60 * 60);
      const expiresAtIso = new Date(Date.now() + expiresIn * 1000).toISOString();
      const mpUserId = String(tokenJson.user_id || '');

      let nickname = 'Conta Conectada MP';
      let mpUserEmail: string | undefined;
      try {
        const userResp = await fetch('https://api.mercadopago.com/users/me', {
          signal: AbortSignal.timeout(5000),
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        const userJson = (await userResp.json().catch(() => null)) as Record<string, unknown> | null;
        if (userJson?.nickname || userJson?.first_name) {
          nickname = String(userJson.nickname || userJson.first_name);
        }
        if (userJson?.email) {
          mpUserEmail = String(userJson.email).trim().toLowerCase() || undefined;
        }
      } catch {
        // ignore optional profile lookup failure
      }

      const latestDb = getDb();
      let gateway = latestDb.gateways.find(
        (g) => g.tenantId === tenantId && g.provider === 'MERCADO_PAGO',
      );
      const now = new Date().toISOString();

      if (gateway) {
        gateway.active = true;
        gateway.sandbox = false;
        gateway.modoConexao = 'oauth';
        gateway.apiKeyEnc = '';
        gateway.clientIdEnc = '';
        gateway.clientSecretEnc = '';
        gateway.oauthConnected = true;
        gateway.oauthAccessTokenEnc = encryptSecret(accessToken);
        gateway.oauthRefreshTokenEnc = refreshToken ? encryptSecret(refreshToken) : '';
        gateway.oauthTokenExpiresAt = expiresAtIso;
        gateway.oauthUserNickname = nickname;
        gateway.oauthUserEmail = mpUserEmail || gateway.oauthUserEmail;
        gateway.oauthUserId = mpUserId;
        gateway.updatedAt = now;
      } else {
        gateway = {
          id: newId('gtw'),
          tenantId,
          provider: 'MERCADO_PAGO',
          label: 'Mercado Pago (OAuth)',
          sandbox: false,
          active: true,
          modoConexao: 'oauth',
          apiKeyEnc: '',
          clientIdEnc: '',
          clientSecretEnc: '',
          webhookSecretEnc: '',
          oauthConnected: true,
          oauthAccessTokenEnc: encryptSecret(accessToken),
          oauthRefreshTokenEnc: refreshToken ? encryptSecret(refreshToken) : '',
          oauthTokenExpiresAt: expiresAtIso,
          oauthUserNickname: nickname,
          oauthUserEmail: mpUserEmail,
          oauthUserId: mpUserId,
          createdAt: now,
          updatedAt: now,
        };
        latestDb.gateways.push(gateway);
      }
      persistStore();

      res.redirect('/gateways?mp_connected=1');
    } catch (err) {
      console.error('Mercado Pago OAuth callback error:', err);
      res.redirect('/gateways?mp_error=auth_failed');
    }
  };

  router.get('/gateway/mercadopago/callback', (req, res) => {
    void handleMercadoPagoOAuthCallback(req, res);
  });
  router.get('/gateway/callback/mercadopago', (req, res) => {
    void handleMercadoPagoOAuthCallback(req, res);
  });

  const handlePagBankOAuthCallback = async (req: Request, res: Response) => {
    const oauthErr = String(req.query.error || '').trim();
    if (oauthErr) {
      res.redirect(`/gateways?pagbank_error=${encodeURIComponent(oauthErr)}`);
      return;
    }

    const code = String(req.query.code || '').trim();
    const state = String(req.query.state || '').trim();
    const stateEntry = consumeOAuthState(state, 'PAGBANK');

    if (!stateEntry || !code) {
      res.redirect('/gateways?pagbank_error=state_expired');
      return;
    }

    const tenantId = stateEntry.tenantId;
    const redirectUri = stateEntry.redirectUri;
    const db = getDb();
    const creds = resolvePlatformCredentials(db);

    try {
      const tokenResp = await fetch('https://api.pagseguro.com/oauth2/token', {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: creds.pagbankClientId,
          client_secret: creds.pagbankClientSecret,
          code,
          redirect_uri: redirectUri,
        }),
      });

      const tokenJson = (await tokenResp.json().catch(() => null)) as Record<string, unknown> | null;
      if (!tokenResp.ok || !tokenJson?.access_token) {
        throw new Error(
          String(tokenJson?.message || tokenJson?.error_description || 'Falha ao trocar código OAuth no PagBank.'),
        );
      }

      const accessToken = String(tokenJson.access_token);
      const refreshToken = String(tokenJson.refresh_token || '');
      const expiresIn = Number(tokenJson.expires_in || 183 * 24 * 60 * 60);
      const expiresAtIso = new Date(Date.now() + expiresIn * 1000).toISOString();
      const accountId = String(tokenJson.account_id || '');

      const latestDb = getDb();
      if (!latestDb.pagbankConnections) {
        latestDb.pagbankConnections = [];
      }
      let conn = latestDb.pagbankConnections.find((c) => c.tenantId === tenantId);
      const now = new Date().toISOString();

      if (conn) {
        conn.isConnected = true;
        conn.accessTokenEnc = encryptSecret(accessToken);
        conn.refreshTokenEnc = refreshToken ? encryptSecret(refreshToken) : '';
        conn.expiresAt = expiresAtIso;
        if (accountId) conn.pagbankAccountId = accountId;
        conn.updatedAt = now;
      } else {
        conn = {
          id: newId('pbk'),
          tenantId,
          pagbankAccountId: accountId || `acc_${crypto.randomBytes(4).toString('hex')}`,
          accessTokenEnc: encryptSecret(accessToken),
          refreshTokenEnc: refreshToken ? encryptSecret(refreshToken) : '',
          expiresAt: expiresAtIso,
          isConnected: true,
          createdAt: now,
          updatedAt: now,
        };
        latestDb.pagbankConnections.push(conn);
      }

      let gateway = latestDb.gateways.find(
        (g) => g.tenantId === tenantId && g.provider === 'PAGBANK',
      );
      if (gateway) {
        gateway.active = true;
        gateway.sandbox = false;
        gateway.modoConexao = 'oauth';
        gateway.apiKeyEnc = '';
        gateway.clientIdEnc = '';
        gateway.clientSecretEnc = '';
        gateway.oauthConnected = true;
        gateway.oauthAccessTokenEnc = encryptSecret(accessToken);
        gateway.oauthRefreshTokenEnc = refreshToken ? encryptSecret(refreshToken) : '';
        gateway.oauthTokenExpiresAt = expiresAtIso;
        gateway.oauthUserNickname = accountId ? `PagBank (${accountId})` : 'PagBank Conectado';
        gateway.oauthUserId = accountId || gateway.oauthUserId;
        gateway.updatedAt = now;
      } else {
        gateway = {
          id: newId('gtw'),
          tenantId,
          provider: 'PAGBANK',
          label: 'PagBank (OAuth)',
          sandbox: false,
          active: true,
          modoConexao: 'oauth',
          apiKeyEnc: '',
          clientIdEnc: '',
          clientSecretEnc: '',
          webhookSecretEnc: '',
          oauthConnected: true,
          oauthAccessTokenEnc: encryptSecret(accessToken),
          oauthRefreshTokenEnc: refreshToken ? encryptSecret(refreshToken) : '',
          oauthTokenExpiresAt: expiresAtIso,
          oauthUserNickname: accountId ? `PagBank (${accountId})` : 'PagBank Conectado',
          oauthUserId: accountId || undefined,
          createdAt: now,
          updatedAt: now,
        };
        latestDb.gateways.push(gateway);
      }

      persistStore();
      res.redirect('/gateways?pagbank_connected=1');
    } catch (err) {
      console.error('PagBank OAuth callback error:', err);
      res.redirect('/gateways?pagbank_error=auth_failed');
    }
  };

  router.get('/gateway/pagbank/callback', (req, res) => {
    void handlePagBankOAuthCallback(req, res);
  });
  router.get('/gateway/callback/pagbank', (req, res) => {
    void handlePagBankOAuthCallback(req, res);
  });

  // OPTIONS & POST /api/servers/bridge-connect (CORS aberto para comunicação da Janela Popup Externa)
  router.options('/servers/bridge-connect', (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
    res.status(204).end();
  });

  router.post('/servers/bridge-connect', (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');

    const db = getDb();
    const authHeader = String(req.headers.authorization || '');
    let authenticatedTenantId: string | null = null;
    if (authHeader.startsWith('Bearer ')) {
      const jwt = authHeader.slice(7).trim();
      const decoded = verifyAccessToken(jwt);
      if (!decoded) {
        res.status(401).json({ ok: false, error: 'Sessão expirada ou token inválido.' });
        return;
      }
      const user = db.users.find((u) => u.id === decoded.sub && u.tenantId === decoded.tenantId);
      const tenant = db.tenants.find((t) => t.id === decoded.tenantId);
      if (!user || !tenant) {
        res.status(401).json({ ok: false, error: 'Usuário ou tenant não encontrado.' });
        return;
      }
      authenticatedTenantId = decoded.tenantId;
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const rawPayloadString =
      typeof body.payload === 'string'
        ? body.payload
        : typeof body.bridgePayload === 'string'
          ? body.bridgePayload
          : '';

    let parsedStringPayload: ReturnType<typeof parsePainelSyncBridgePayload> | null = null;
    if (rawPayloadString.trim()) {
      try {
        parsedStringPayload = parsePainelSyncBridgePayload(rawPayloadString);
      } catch (parseErr) {
        res.status(400).json({
          ok: false,
          error:
            parseErr instanceof Error ? parseErr.message : 'Payload PAINELSYNC_BRIDGE:: inválido.',
        });
        return;
      }
    }

    const bridgeToken =
      (typeof body.bridgeToken === 'string' ? body.bridgeToken.trim() : '') ||
      parsedStringPayload?.bridgeToken ||
      '';
    const requestedServerId = typeof body.serverId === 'string' ? body.serverId.trim() : '';

    let tokenRecord: BridgeTokenRecord | null = null;
    if (bridgeToken) {
      tokenRecord = getBridgeTokenRecord(bridgeToken);
      if (tokenRecord && authenticatedTenantId && tokenRecord.tenantId !== authenticatedTenantId) {
        res.status(403).json({ ok: false, error: 'Acesso negado para este servidor/tenant.' });
        return;
      }
    }

    let server: ServerRecord | undefined;
    if (authenticatedTenantId && requestedServerId) {
      server = db.servers.find(
        (s) => s.id === requestedServerId && s.tenantId === authenticatedTenantId,
      );
    } else if (tokenRecord) {
      server = db.servers.find(
        (s) => s.id === tokenRecord!.serverId && s.tenantId === tokenRecord!.tenantId,
      );
    } else if (!authenticatedTenantId && !bridgeToken) {
      res.status(400).json({ ok: false, error: 'Token da ponte (bridgeToken) ou autenticação ausente.' });
      return;
    } else if (!tokenRecord) {
      res.status(400).json({
        ok: false,
        error: 'Token da ponte inválido ou expirado (limite de 15 minutos). Gere um novo no PainelSync.',
      });
      return;
    }

    if (!server) {
      res.status(404).json({ ok: false, error: 'Servidor vinculado à ponte não encontrado.' });
      return;
    }

    try {
      const result = applyBridgeSessionToServer(server, {
        originUrl:
          parsedStringPayload?.originUrl ||
          (typeof body.originUrl === 'string' ? body.originUrl : undefined),
        cookies: parsedStringPayload?.cookies ?? (body.cookies as any),
        cookieHeader:
          parsedStringPayload?.cookieHeader ||
          (typeof body.cookieHeader === 'string' ? body.cookieHeader : undefined),
        localStorage:
          parsedStringPayload?.localStorage ??
          (body.localStorage && typeof body.localStorage === 'object'
            ? (body.localStorage as Record<string, string>)
            : typeof body.localStorage === 'string'
              ? body.localStorage
              : undefined),
        sessionStorage:
          parsedStringPayload?.sessionStorage ??
          (body.sessionStorage && typeof body.sessionStorage === 'object'
            ? (body.sessionStorage as Record<string, string>)
            : typeof body.sessionStorage === 'string'
              ? body.sessionStorage
              : undefined),
        userAgent:
          parsedStringPayload?.userAgent ||
          (typeof body.userAgent === 'string' ? body.userAgent : undefined),
        bearerToken:
          parsedStringPayload?.bearerToken ||
          (typeof body.bearerToken === 'string' ? body.bearerToken : undefined),
      });

      if (tokenRecord) {
        tokenRecord.connected = true;
        tokenRecord.connectedAt = Date.now();
      }

      res.json({
        ok: true,
        success: true,
        message: 'Sessão conectada e criptografada com sucesso no PainelSync!',
        serverId: server.id,
        server: sanitizeServer(server),
        cookiesCount: result.cookiesCount,
        localStorageKeysCount: result.localStorageKeysCount,
        hasToken: Boolean(result.extractedToken),
      });
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Falha ao processar sessão recebida pela ponte.';
      res.status(400).json({ ok: false, error: errorMsg });
    }
  });

  // All routes below require valid Bearer JWT
  router.use(requireAuth);

  // Sandbox-only confirmation helper restricted to authenticated tenant & non-production
  router.post('/public/pay/:chargeToken/simulate', async (req: AuthenticatedRequest, res) => {
    if (process.env.NODE_ENV === 'production') {
      res.status(403).json({
        error: 'Simulação de pagamento bloqueada em ambiente de produção.',
      });
      return;
    }
    const tenantId = req.auth!.tenantId;
    const token = String(req.params.chargeToken || '').trim();
    const db = getDb();
    const charge = db.pixCharges.find(
      (c) => c.chargeToken === token && c.tenantId === tenantId,
    );
    if (!charge) {
      res.status(404).json({ error: 'Cobrança não encontrada.' });
      return;
    }
    if (!charge.sandbox) {
      res.status(403).json({
        error: 'Simulação disponível apenas para cobranças em modo Sandbox.',
      });
      return;
    }
    if (charge.status === 'CANCELED') {
      res.status(400).json({ error: 'Esta cobrança PIX foi cancelada.' });
      return;
    }

    const result = await reconcilePaidPixAndRenew({
      tenantId: charge.tenantId,
      provider: charge.provider,
      txid: charge.txid,
      statusRaw: 'PAID',
      sandboxFallback: true,
    });
    res.json({ ok: result.reconciled, status: result.charge?.status || charge.status });
  });

  // =========================================================================
  // DASHBOARD (2)
  // =========================================================================

  // GET /api/dashboard/kpis
  router.get('/dashboard/kpis', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();

    const tenantServers = db.servers.filter((s) => s.tenantId === tenantId);
    const validServerIds = new Set(tenantServers.map((s) => s.id));
    const tenantCustomers = db.customers.filter(
      (c) => c.tenantId === tenantId && validServerIds.has(c.serverId) && isCustomerNotDeleted(c),
    );
    const tenantPlans = db.plans.filter(
      (p) => p.tenantId === tenantId && validServerIds.has(p.serverId),
    );
    const planMap = new Map(tenantPlans.map((p) => [p.id, p]));

    let activeCustomers = 0;
    let expiringCustomers = 0;
    let expiredCustomers = 0;
    let blockedCustomers = 0;
    let estimatedRevenueCents = 0;
    let activeRevenueCents = 0;
    let overdueAmountCents = 0;

    for (const c of tenantCustomers) {
      const effective = computeEffectiveCustomerStatus(c);
      const priceCents = c.planPriceCents || planMap.get(c.planId)?.priceCents || 0;
      if (effective === 'ACTIVE') {
        activeCustomers += 1;
        estimatedRevenueCents += priceCents;
        activeRevenueCents += priceCents;
      } else if (effective === 'EXPIRING') {
        expiringCustomers += 1;
        estimatedRevenueCents += priceCents;
        activeRevenueCents += priceCents;
      } else if (effective === 'EXPIRED') {
        expiredCustomers += 1;
        overdueAmountCents += priceCents;
      } else if (effective === 'BLOCKED') {
        blockedCustomers += 1;
      }
    }

    const now = new Date();
    const currentMonthPrefix = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    let monthlyIncomeCents = 0;
    let monthlyExpenseCents = 0;

    for (const tr of db.transactions) {
      if (tr.tenantId !== tenantId) continue;
      if (!String(tr.date || tr.createdAt).startsWith(currentMonthPrefix)) continue;
      if (tr.type === 'INCOME') monthlyIncomeCents += tr.amountCents;
      else monthlyExpenseCents += tr.amountCents;
    }

    for (const inv of db.invoices) {
      if (inv.tenantId !== tenantId || inv.status !== 'PAID' || !inv.paidAt) continue;
      if (inv.paidAt.startsWith(currentMonthPrefix)) {
        monthlyIncomeCents += inv.amountCents;
      }
    }

    const monthlyProfitCents = monthlyIncomeCents - monthlyExpenseCents;
    const openSupportAlertsCount = db.supportAlerts.filter(
      (a) => a.tenantId === tenantId && a.status === 'OPEN',
    ).length;

    const totalCreditsRemaining =
      Math.round(tenantServers.reduce((acc, s) => acc + s.creditsRemaining, 0) * 100) / 100;
    const totalCreditsCapacity =
      Math.round(tenantServers.reduce((acc, s) => acc + s.creditsTotal, 0) * 100) / 100;
    const lowCreditServers = tenantServers
      .filter((s) => s.creditsRemaining < 100)
      .map((s) => ({
        id: s.id,
        name: s.name,
        creditsRemaining: s.creditsRemaining,
        creditsTotal: s.creditsTotal,
      }));

    res.json({
      activeCustomers,
      expiringCustomers,
      expiredCustomers,
      blockedCustomers,
      totalCustomers: tenantCustomers.length,
      estimatedRevenueCents,
      activeRevenueCents,
      overdueAmountCents,
      monthlyIncomeCents,
      monthlyExpenseCents,
      monthlyProfitCents,
      openSupportAlertsCount,
      totalCreditsRemaining,
      totalCreditsCapacity,
      serversCount: tenantServers.length,
      lowCreditServers,
      serversSummary: tenantServers.map((s) => ({
        id: s.id,
        name: s.name,
        type: s.type,
        creditsRemaining: s.creditsRemaining,
        creditsTotal: s.creditsTotal,
        status: s.status,
        sandbox: s.sandbox,
      })),
    });
  });

  // GET /api/dashboard/recent-activity
  router.get('/dashboard/recent-activity', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const recent = db.logs.filter((l) => l.tenantId === tenantId).slice(0, 8);
    res.json({ items: recent });
  });

  // =========================================================================
  // SERVERS (7)
  // =========================================================================

  // POST /api/servers/discover
  router.post('/servers/discover', async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const rawUrl = String(req.body?.url || '').trim();
    const start = Date.now();

    try {
      const discovery = await probeServerUrl(rawUrl);
      addIntegrationLog({
        tenantId,
        action: 'AUTO_DISCOVER_SERVER',
        engine: discovery.detectedMode,
        status: 'SUCCESS',
        summary: discovery.summary,
        durationMs: Date.now() - start,
        sandbox: false,
        errorScreenshot: null,
        metadata: {
          url: rawUrl,
          detectedMode: discovery.detectedMode,
          reachable: discovery.reachable,
        },
      });
      res.json(discovery);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao sondar URL.';
      addIntegrationLog({
        tenantId,
        action: 'AUTO_DISCOVER_SERVER',
        engine: 'SSRF_GUARD',
        status: 'ERROR',
        summary: message,
        durationMs: Date.now() - start,
        sandbox: false,
        errorScreenshot: null,
        metadata: { url: rawUrl },
      });
      res.status(400).json({ error: message });
    }
  });

  // GET /api/servers
  router.get('/servers', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const items = db.servers.filter((s) => s.tenantId === tenantId).map(sanitizeServer);
    res.json({ items });
  });

  // GET /api/servers/:id
  router.get('/servers/:id', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const server = db.servers.find((s) => s.id === req.params.id && s.tenantId === tenantId);
    if (!server) {
      res.status(404).json({ error: 'Servidor não encontrado.' });
      return;
    }
    res.json({ item: sanitizeServer(server) });
  });

  // POST /api/servers
  router.post('/servers', async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const tenant = db.tenants.find((t) => t.id === tenantId)!;
    const currentServers = db.servers.filter((s) => s.tenantId === tenantId);

    if (currentServers.length >= tenant.maxServers) {
      res.status(403).json({
        error: `Limite de ${tenant.maxServers} servidores atingido para o plano ${tenant.planType}.`,
      });
      return;
    }

    const name = String(req.body?.name || '').trim();
    const typeRaw = String(req.body?.type || 'CUSTOM').toUpperCase() as ServerType;
    const url = String(req.body?.url || '').trim();
    const modeRaw = String(req.body?.integrationMode || 'REST_API').toUpperCase() as IntegrationMode;
    const connectionModeRaw = String(req.body?.connectionMode || 'STANDARD').toUpperCase();
    const connectionMode: ServerConnectionMode =
      connectionModeRaw === 'ADVANCED_AI' ? 'ADVANCED_AI' : 'STANDARD';
    const sandbox = Boolean(req.body?.sandbox);
    const parsedTotal = Number.parseFloat(String(req.body?.creditsTotal ?? 500).replace(',', '.'));
    const creditsTotal = Math.max(1, Math.round((Number.isFinite(parsedTotal) ? parsedTotal : 500) * 100) / 100);
    const parsedRemaining = Number.parseFloat(
      String(req.body?.creditsRemaining ?? creditsTotal).replace(',', '.'),
    );
    const creditsRemaining = Math.max(
      0,
      Math.round((Number.isFinite(parsedRemaining) ? parsedRemaining : creditsTotal) * 100) / 100,
    );

    if (!name || !url) {
      res.status(400).json({ error: 'Nome e URL HTTPS do servidor são obrigatórios.' });
      return;
    }

    const ssrfCheck = await validatePublicHttpsUrl(url);
    if (!ssrfCheck.valid || !ssrfCheck.normalizedUrl) {
      res.status(400).json({ error: ssrfCheck.error || 'URL inválida.' });
      return;
    }

    const creds = req.body?.credentials || {};
    const clientsPath = normalizeOptionalRoutePath(req.body?.clientsPath);
    const configPath = normalizeOptionalRoutePath(req.body?.configPath);
    const fieldMapping = sanitizeFieldMapping(req.body?.fieldMapping);
    const rpaConfig = sanitizeRpaConfig(req.body?.rpaConfig);

    if (clientsPath && /^https?:\/\//i.test(clientsPath)) {
      const clientsSsrf = await validatePublicHttpsUrl(clientsPath);
      if (!clientsSsrf.valid) {
        res.status(400).json({ error: `Rota de Clientes inválida: ${clientsSsrf.error}` });
        return;
      }
    }
    if (configPath && /^https?:\/\//i.test(configPath)) {
      const configSsrf = await validatePublicHttpsUrl(configPath);
      if (!configSsrf.valid) {
        res.status(400).json({ error: `Rota de Planos/Config inválida: ${configSsrf.error}` });
        return;
      }
    }

    if (rpaConfig?.loginUrl) {
      const loginSsrf = await validatePublicHttpsUrl(rpaConfig.loginUrl);
      if (!loginSsrf.valid || !loginSsrf.normalizedUrl) {
        res.status(400).json({ error: `URL de Login RPA inválida: ${loginSsrf.error}` });
        return;
      }
      rpaConfig.loginUrl = loginSsrf.normalizedUrl;
    }
    if (rpaConfig?.clientsPageUrl) {
      const pageSsrf = await validatePublicHttpsUrl(rpaConfig.clientsPageUrl);
      if (!pageSsrf.valid || !pageSsrf.normalizedUrl) {
        res.status(400).json({ error: `URL de Clientes RPA inválida: ${pageSsrf.error}` });
        return;
      }
      rpaConfig.clientsPageUrl = pageSsrf.normalizedUrl;
    }

    const now = new Date().toISOString();

    const resolvedMode: IntegrationMode =
      connectionMode === 'ADVANCED_AI'
        ? 'WEB_SESSION'
        : VALID_MODES.has(modeRaw) && (req.body?.integrationMode || creds.apiKey)
          ? modeRaw
          : creds.apiKey
            ? 'REST_API'
            : 'WEB_SESSION';

    const resolvedAntiBlock = await resolveAntiBlockCredentialInputs(
      typeof creds === 'object' && creds ? (creds as Record<string, unknown>) : {},
    );
    if (resolvedAntiBlock.ok === false) {
      res.status(400).json({ error: resolvedAntiBlock.error });
      return;
    }

    const isAsyncAdvancedCreate = connectionMode === 'ADVANCED_AI' && !sandbox;
    const server: ServerRecord = {
      id: newId('srv'),
      tenantId,
      name,
      type: VALID_SERVER_TYPES.has(typeRaw) ? typeRaw : 'CUSTOM',
      url: ssrfCheck.normalizedUrl.replace(/\/$/, ''),
      clientsPath,
      configPath,
      integrationMode: resolvedMode,
      connectionMode,
      sandbox,
      creditsTotal,
      creditsRemaining,
      status: sandbox ? 'ONLINE' : isAsyncAdvancedCreate ? 'CONNECTING' : 'UNVERIFIED',
      lastSyncAt: sandbox ? now : null,
      lastStageSummary: isAsyncAdvancedCreate ? 'Conectando via IA (Estágios 1/2)...' : undefined,
      credentials: {
        usernameEnc: encryptSecret(String(creds.username || '').trim()),
        passwordEnc: encryptSecret(String(creds.password || '').trim()),
        apiKeyEnc: encryptSecret(String(creds.apiKey || '').trim().replace(/^bearer\s+/i, '').trim()),
        proxyEnc: resolvedAntiBlock.proxyEnc,
        remoteBrowserWsEnc: resolvedAntiBlock.remoteBrowserWsEnc,
        manualSessionCookieEnc: resolvedAntiBlock.manualSessionCookieEnc,
      },
      customActions: req.body?.customActions || undefined,
      fieldMapping,
      rpaConfig,
      createdAt: now,
      updatedAt: now,
    };

    if (!sandbox && connectionMode === 'STANDARD' && !creds.apiKey) {
      await resolveServerIntegrationMode(server);
    }

    db.servers.push(server);
    persistStore();

    addIntegrationLog({
      tenantId,
      action: 'CREATE_SERVER',
      engine: connectionMode === 'ADVANCED_AI' ? 'ADVANCED_AI' : server.integrationMode,
      status: server.sandbox ? 'SANDBOX' : 'SUCCESS',
      summary: `Servidor "${server.name}" (${connectionMode === 'ADVANCED_AI' ? 'Modo Avançado Zero-Config' : 'Modo Padrão'}) cadastrado com credenciais criptografadas (AES-256-GCM).`,
      durationMs: 18,
      sandbox: server.sandbox,
      errorScreenshot: null,
      metadata: { serverId: server.id, type: server.type, connectionMode },
    });

    if (isAsyncAdvancedCreate) {
      startAdvancedConnectionJob(server, { forceRefresh: true });
    }

    res.status(201).json({ item: sanitizeServer(server), connectingAsync: isAsyncAdvancedCreate });
  });

  // PUT /api/servers/:id
  router.put('/servers/:id', async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const server = db.servers.find((s) => s.id === req.params.id && s.tenantId === tenantId);

    if (!server) {
      res.status(404).json({ error: 'Servidor não encontrado.' });
      return;
    }

    if (req.body?.url) {
      const ssrfCheck = await validatePublicHttpsUrl(String(req.body.url));
      if (!ssrfCheck.valid || !ssrfCheck.normalizedUrl) {
        res.status(400).json({ error: ssrfCheck.error || 'URL inválida.' });
        return;
      }
      const nextUrl = ssrfCheck.normalizedUrl.replace(/\/$/, '');
      if (nextUrl !== server.url) {
        server.advancedSessionEnc = undefined;
        server.learnedRecipeEnc = undefined;
      }
      server.url = nextUrl;
    }

    if (req.body?.name !== undefined) server.name = String(req.body.name).trim() || server.name;
    if (req.body?.connectionMode !== undefined) {
      const nextConnMode = String(req.body.connectionMode).toUpperCase();
      server.connectionMode = nextConnMode === 'ADVANCED_AI' ? 'ADVANCED_AI' : 'STANDARD';
    }
    if (req.body?.clientsPath !== undefined) {
      const normalizedClientsPath = normalizeOptionalRoutePath(req.body.clientsPath);
      if (normalizedClientsPath && /^https?:\/\//i.test(normalizedClientsPath)) {
        const clientsSsrf = await validatePublicHttpsUrl(normalizedClientsPath);
        if (!clientsSsrf.valid) {
          res.status(400).json({ error: `Rota de Clientes inválida: ${clientsSsrf.error}` });
          return;
        }
      }
      server.clientsPath = normalizedClientsPath;
    }
    if (req.body?.configPath !== undefined) {
      const normalizedConfigPath = normalizeOptionalRoutePath(req.body.configPath);
      if (normalizedConfigPath && /^https?:\/\//i.test(normalizedConfigPath)) {
        const configSsrf = await validatePublicHttpsUrl(normalizedConfigPath);
        if (!configSsrf.valid) {
          res.status(400).json({ error: `Rota de Planos/Config inválida: ${configSsrf.error}` });
          return;
        }
      }
      server.configPath = normalizedConfigPath;
    }
    if (req.body?.type && VALID_SERVER_TYPES.has(String(req.body.type).toUpperCase() as ServerType)) {
      server.type = String(req.body.type).toUpperCase() as ServerType;
    }
    if (
      req.body?.integrationMode &&
      VALID_MODES.has(String(req.body.integrationMode).toUpperCase() as IntegrationMode)
    ) {
      server.integrationMode = String(req.body.integrationMode).toUpperCase() as IntegrationMode;
    }
    if (req.body?.sandbox !== undefined) server.sandbox = Boolean(req.body.sandbox);
    if (req.body?.creditsTotal !== undefined) {
      const parsedTotal = Number.parseFloat(String(req.body.creditsTotal).replace(',', '.'));
      if (Number.isFinite(parsedTotal)) {
        server.creditsTotal = Math.max(1, Math.round(parsedTotal * 100) / 100);
      }
    }
    if (req.body?.creditsRemaining !== undefined) {
      const parsedRem = Number.parseFloat(String(req.body.creditsRemaining).replace(',', '.'));
      if (Number.isFinite(parsedRem)) {
        server.creditsRemaining = Math.max(0, Math.round(parsedRem * 100) / 100);
      }
    }

    const creds = req.body?.credentials;
    if (creds) {
      if (creds.username !== undefined) {
        server.credentials.usernameEnc = encryptSecret(String(creds.username).trim());
        server.advancedSessionEnc = undefined;
      }
      if (creds.password && creds.password !== '••••••••') {
        server.credentials.passwordEnc = encryptSecret(String(creds.password).trim());
        server.advancedSessionEnc = undefined;
      }
      if (creds.apiKey && creds.apiKey !== '••••••••') {
        server.credentials.apiKeyEnc = encryptSecret(
          String(creds.apiKey).trim().replace(/^bearer\s+/i, '').trim(),
        );
      }

      const resolvedAntiBlock = await resolveAntiBlockCredentialInputs(
        typeof creds === 'object' ? (creds as Record<string, unknown>) : {},
        {
          proxyEnc: server.credentials.proxyEnc,
          remoteBrowserWsEnc: server.credentials.remoteBrowserWsEnc,
          manualSessionCookieEnc: server.credentials.manualSessionCookieEnc,
        },
      );
      if (resolvedAntiBlock.ok === false) {
        res.status(400).json({ error: resolvedAntiBlock.error });
        return;
      }
      server.credentials.proxyEnc = resolvedAntiBlock.proxyEnc;
      server.credentials.remoteBrowserWsEnc = resolvedAntiBlock.remoteBrowserWsEnc;
      server.credentials.manualSessionCookieEnc = resolvedAntiBlock.manualSessionCookieEnc;
      if (resolvedAntiBlock.sessionInvalidated) {
        server.advancedSessionEnc = undefined;
        server.learnedRecipeEnc = undefined;
      }
    }

    if (req.body?.customActions && typeof req.body.customActions === 'object') {
      const ca = req.body.customActions;
      server.customActions = {
        info: String(ca.info || '').trim() || undefined,
        clients: String(ca.clients || '').trim() || undefined,
        plans: String(ca.plans || '').trim() || undefined,
        quickTest: String(ca.quickTest || '').trim() || undefined,
        renew: String(ca.renew || '').trim() || undefined,
        block: String(ca.block || '').trim() || undefined,
        delete: String(ca.delete || '').trim() || undefined,
      };
    }

    if (req.body?.fieldMapping !== undefined) {
      server.fieldMapping = sanitizeFieldMapping(req.body.fieldMapping);
    }

    if (req.body?.rpaConfig !== undefined) {
      const nextRpa = sanitizeRpaConfig(req.body.rpaConfig);
      if (nextRpa?.loginUrl) {
        const loginSsrf = await validatePublicHttpsUrl(nextRpa.loginUrl);
        if (!loginSsrf.valid || !loginSsrf.normalizedUrl) {
          res.status(400).json({ error: `URL de Login RPA inválida: ${loginSsrf.error}` });
          return;
        }
        nextRpa.loginUrl = loginSsrf.normalizedUrl;
      }
      if (nextRpa?.clientsPageUrl) {
        const pageSsrf = await validatePublicHttpsUrl(nextRpa.clientsPageUrl);
        if (!pageSsrf.valid || !pageSsrf.normalizedUrl) {
          res.status(400).json({ error: `URL de Clientes RPA inválida: ${pageSsrf.error}` });
          return;
        }
        nextRpa.clientsPageUrl = pageSsrf.normalizedUrl;
      }
      server.rpaConfig = nextRpa;
    }

    server.updatedAt = new Date().toISOString();
    clearStealthRpaCache(server.id);

    const shouldAsyncConnect =
      server.connectionMode === 'ADVANCED_AI' && !server.sandbox && Boolean(req.body?.autoConnect);
    if (shouldAsyncConnect) {
      startAdvancedConnectionJob(server, { forceRefresh: true });
    } else {
      persistStore();
    }

    res.json({ item: sanitizeServer(server), connectingAsync: shouldAsyncConnect });
  });

  // DELETE /api/servers/:id
  router.delete('/servers/:id', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const idx = db.servers.findIndex((s) => s.id === req.params.id && s.tenantId === tenantId);
    if (idx === -1) {
      res.status(404).json({ error: 'Servidor não encontrado.' });
      return;
    }
    const [removed] = db.servers.splice(idx, 1);
    db.plans = db.plans.filter((p) => !(p.tenantId === tenantId && p.serverId === removed.id));
    db.customers = db.customers.filter((c) => !(c.tenantId === tenantId && c.serverId === removed.id));
    persistStore();

    addIntegrationLog({
      tenantId,
      action: 'DELETE_SERVER',
      engine: removed.integrationMode,
      status: 'SUCCESS',
      summary: `Servidor "${removed.name}" removido do workspace.`,
      durationMs: 12,
      sandbox: removed.sandbox,
      errorScreenshot: null,
      metadata: { serverId: removed.id },
    });

    res.json({ deleted: true });
  });

  // POST /api/servers/:id/test-connection & /api/servers/:id/test
  router.post(['/servers/:id/test-connection', '/servers/:id/test'], async (req: AuthenticatedRequest, res) => {
    const start = Date.now();
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const server = db.servers.find((s) => s.id === req.params.id && s.tenantId === tenantId);

    if (!server) {
      res.status(404).json({ ok: false, success: false, error: 'Servidor não encontrado.' });
      return;
    }

    const isAdvancedAi = server.connectionMode === 'ADVANCED_AI';

    try {
      if (server.sandbox) {
        const localCount = db.customers.filter(
          (c) => c.tenantId === tenantId && c.serverId === server.id && isCustomerNotDeleted(c),
        ).length;
        server.status = 'ONLINE';
        server.lastSyncAt = new Date().toISOString();
        server.updatedAt = server.lastSyncAt;
        if (isAdvancedAi) {
          server.lastConnectionStage = 'SANDBOX';
          server.lastStageSummary = 'Conectado via Modo Simulação (Preview)';
        }
        persistStore();

        const log = addIntegrationLog({
          tenantId,
          action: 'TEST_CONNECTION',
          engine: isAdvancedAi ? 'ADVANCED_AI' : server.integrationMode,
          status: 'SANDBOX',
          summary: `Teste em Sandbox concluído para "${server.name}" · ${localCount} registro(s) encontrado(s). Saldo: ${server.creditsRemaining} créditos.`,
          durationMs: Math.max(45, Date.now() - start),
          sandbox: true,
          errorScreenshot: null,
          metadata: {
            serverId: server.id,
            creditsRemaining: server.creditsRemaining,
            recordsFound: localCount,
            connectionMode: server.connectionMode || 'STANDARD',
          },
        });

        res.json({
          ok: true,
          success: true,
          server: sanitizeServer(server),
          recordsFound: localCount,
          detectedFields: ['id', 'username', 'name', 'whatsapp', 'expires_at', 'status'],
          stage: isAdvancedAi ? 'SANDBOX' : undefined,
          stageLabel: isAdvancedAi ? 'Conectado via Modo Simulação (Preview)' : undefined,
          log,
        });
        return;
      }

      // Modo Avançado: executa o motor autônomo completo connectAndLearn
      if (isAdvancedAi) {
        clearStealthRpaCache(server.id);
        const result = await connectAndLearn(server, tenantId, { forceRefresh: true });
        if (result.ok) {
          res.json({
            ok: true,
            success: true,
            server: sanitizeServer(server),
            latencyMs: result.latencyMs,
            recordsFound: result.recordsFound,
            detectedFields: result.detectedFields,
            stage: result.stage,
            stageLabel: result.stageLabel,
            usedGemini: result.usedGemini,
            ramStatus: result.ramStatus,
            message: result.message,
          });
          return;
        }

        res.status(400).json({
          ok: false,
          success: false,
          server: sanitizeServer(server),
          latencyMs: result.latencyMs,
          error: result.message,
          message: result.message,
          stage: result.stage,
          stageLabel: result.stageLabel,
          usedGemini: result.usedGemini,
          ramStatus: result.ramStatus,
        });
        return;
      }

      clearStealthRpaCache(server.id);
      if (!decryptSecret(server.credentials.apiKeyEnc)) {
        await resolveServerIntegrationMode(server);
      }
      const adapter = getPanelAdapter(server);
      const result = await adapter.testarConexao(server);
      const advancedMeta = result as {
        stage?: string;
        stageLabel?: string;
        usedGemini?: boolean;
        ramStatus?: { totalGb: number; freeMb: number; allowed: boolean };
      };

      if (result.ok) {
        server.status = 'ONLINE';
        if (result.creditsRemaining !== undefined) {
          const keepExistingFraction =
            result.creditsRemaining % 1 === 0 &&
            server.creditsRemaining % 1 !== 0 &&
            Math.floor(server.creditsRemaining) === result.creditsRemaining;
          if (!keepExistingFraction) {
            server.creditsRemaining = result.creditsRemaining;
          }
          if (server.creditsRemaining > server.creditsTotal) {
            server.creditsTotal = server.creditsRemaining;
          }
        }
        server.lastSyncAt = new Date().toISOString();
        server.updatedAt = server.lastSyncAt;
        persistStore();

        const recordsLabel =
          result.recordsFound !== null
            ? `${result.recordsFound} registro(s) encontrado(s)`
            : 'Conexão validada';
        const log = addIntegrationLog({
          tenantId,
          action: 'TEST_CONNECTION',
          engine: server.integrationMode,
          status: 'SUCCESS',
          summary: `Conexão OK com "${server.name}" (HTTP ${result.httpStatus ?? 200}) · ${recordsLabel}. Saldo: ${server.creditsRemaining} créditos.`,
          durationMs: Date.now() - start,
          sandbox: false,
          errorScreenshot: null,
          metadata: {
            serverId: server.id,
            httpStatus: result.httpStatus ?? null,
            creditsRemaining: server.creditsRemaining,
            recordsFound: result.recordsFound ?? null,
          },
        });
        res.json({
          ok: true,
          success: true,
          server: sanitizeServer(server),
          recordsFound: result.recordsFound,
          detectedFields: result.detectedFields,
          stage: advancedMeta.stage,
          stageLabel: advancedMeta.stageLabel,
          usedGemini: advancedMeta.usedGemini,
          ramStatus: advancedMeta.ramStatus,
          log,
        });
        return;
      }

      server.status = 'OFFLINE';
      server.updatedAt = new Date().toISOString();
      persistStore();

      const screenshot =
        server.integrationMode === 'WEB_SESSION'
          ? createDiagnosticErrorScreenshotSvg(`Falha de Sessão — ${server.name}`, result.message)
          : null;

      const log = addIntegrationLog({
        tenantId,
        action: 'TEST_CONNECTION',
        engine: server.integrationMode,
        status: 'ERROR',
        summary: result.message,
        durationMs: Date.now() - start,
        sandbox: false,
        errorScreenshot: screenshot,
        metadata: {
          serverId: server.id,
          httpStatus: result.httpStatus ?? null,
          recordsFound: result.recordsFound ?? null,
          cloudflare: result.message === CLOUDFLARE_FRIENDLY_MESSAGE,
          stage: advancedMeta.stage ?? null,
        },
      });
      res.status(400).json({
        ok: false,
        success: false,
        error: result.message,
        server: sanitizeServer(server),
        recordsFound: result.recordsFound,
        detectedFields: result.detectedFields,
        stage: advancedMeta.stage,
        stageLabel: advancedMeta.stageLabel,
        ramStatus: advancedMeta.ramStatus,
        log,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao conectar no servidor.';
      server.status = isAdvancedAi ? 'ERROR' : 'OFFLINE';
      if (isAdvancedAi) {
        server.lastConnectionStage = 'FAILED';
        server.lastStageSummary = msg;
      }
      server.updatedAt = new Date().toISOString();
      persistStore();

      const log = addIntegrationLog({
        tenantId,
        action: 'TEST_CONNECTION',
        engine: isAdvancedAi ? 'ADVANCED_AI' : server.integrationMode,
        status: 'ERROR',
        summary: msg,
        durationMs: Date.now() - start,
        sandbox: false,
        errorScreenshot: null,
        metadata: { serverId: server.id },
      });
      res.status(400).json({
        ok: false,
        success: false,
        error: msg,
        server: sanitizeServer(server),
        log,
      });
    }
  });

  // POST /api/servers/:id/bridge-token
  router.post('/servers/:id/bridge-token', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const server = db.servers.find((s) => s.id === req.params.id && s.tenantId === tenantId);
    if (!server) {
      res.status(404).json({ ok: false, error: 'Servidor não encontrado.' });
      return;
    }

    const tokenInfo = createBridgeToken(server.id, tenantId);
    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const host = req.get('host') || 'localhost:3000';
    const bridgeUrl = `${protocol}://${host}/api/servers/bridge-connect`;
    const bookmarkletScript = buildBridgeBookmarkletScript(bridgeUrl, tokenInfo.token);

    res.json({
      ok: true,
      bridgeToken: tokenInfo.token,
      expiresAt: tokenInfo.expiresAt,
      expiresInSeconds: tokenInfo.expiresInSeconds,
      serverUrl: server.url,
      bridgeUrl,
      bookmarkletScript,
    });
  });

  // GET /api/servers/:id/bridge-status
  router.get('/servers/:id/bridge-status', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const server = db.servers.find((s) => s.id === req.params.id && s.tenantId === tenantId);
    if (!server) {
      res.status(404).json({ ok: false, error: 'Servidor não encontrado.' });
      return;
    }

    const tokenParam = String(req.query.bridgeToken || '').trim();
    let isConnected = false;
    if (tokenParam) {
      const tokenRecord = getBridgeTokenRecord(tokenParam);
      if (tokenRecord && tokenRecord.connected) {
        isConnected = true;
      }
    } else {
      const latest = getLatestBridgeTokenForServer(server.id, tenantId);
      if (latest && latest.connected) {
        isConnected = true;
      }
    }

    if (server.status === 'CONNECTED' && Boolean(server.advancedSessionEnc)) {
      isConnected = true;
    }

    res.json({
      ok: true,
      connected: isConnected,
      server: sanitizeServer(server),
      stage: server.lastConnectionStage,
      stageLabel: server.lastStageSummary,
    });
  });

  // POST /api/servers/:id/quick-test
  router.post('/servers/:id/quick-test', async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const server = db.servers.find((s) => s.id === req.params.id && s.tenantId === tenantId);

    if (!server) {
      res.status(404).json({ error: 'Servidor não encontrado.' });
      return;
    }

    const start = Date.now();
    const result = await executeServerQuickTest(server, { allowAiBrowserFallback: false });

    if (!result.ok) {
      const log = addIntegrationLog({
        tenantId,
        action: 'QUICK_TEST_USER',
        engine: server.integrationMode,
        status: 'ERROR',
        summary: `Erro ao gerar teste no painel "${server.name}": ${result.message}`,
        durationMs: Date.now() - start,
        sandbox: false,
        errorScreenshot: null,
        metadata: { serverId: server.id, httpStatus: result.httpStatus ?? null },
      });
      res.status(502).json({ error: result.message, log });
      return;
    }

    const testUser = result.username || `teste_${crypto.randomBytes(3).toString('hex')}`;
    const testPass = result.password || crypto.randomBytes(4).toString('hex');
    const expiresAt = result.expiresAt || new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();

    const log = addIntegrationLog({
      tenantId,
      action: 'QUICK_TEST_USER',
      engine: server.integrationMode,
      status: server.sandbox ? 'SANDBOX' : 'SUCCESS',
      summary: `Usuário de teste rápido "${testUser}" gerado em "${server.name}" (validade 4h).`,
      durationMs: Math.max(38, Date.now() - start),
      sandbox: server.sandbox,
      errorScreenshot: null,
      metadata: {
        serverId: server.id,
        testUser,
        expiresAt,
        usedAiFallback: result.usedAiFallback,
      },
    });

    res.json({
      username: testUser,
      password: testPass,
      serverUrl: server.url,
      expiresAt,
      sandbox: server.sandbox,
      log,
    });
  });

  // POST /api/servers/:id/sync-async (Background Worker)
  router.post('/servers/:id/sync-async', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const server = db.servers.find((s) => s.id === req.params.id && s.tenantId === tenantId);

    if (!server) {
      res.status(404).json({ error: 'Servidor não encontrado.' });
      return;
    }

    clearStealthRpaCache(server.id);
    const { job, alreadyRunning } = startAsyncServerSync(tenantId, server, req.auth?.email);
    res.status(alreadyRunning ? 200 : 202).json({ status: 'syncing', job, alreadyRunning });
  });

  // GET /api/sync/status (Lightweight async progress polling, strictly tenant-scoped)
  router.get('/sync/status', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const jobId = String(req.query.jobId || '').trim();
    const serverId = String(req.query.serverId || '').trim();
    const job = jobId
      ? getSyncJob(tenantId, jobId)
      : getLatestSyncJobForTenant(tenantId, serverId || undefined);

    if (!job) {
      if (jobId) {
        res.status(404).json({ error: 'Job de sincronização não encontrado.' });
        return;
      }
      res.json({ status: 'idle', job: null, server: null });
      return;
    }

    const db = getDb();
    const server = db.servers.find((s) => s.id === job.serverId && s.tenantId === tenantId);
    const status =
      job.status === 'COMPLETED'
        ? 'completed'
        : job.status === 'FAILED'
          ? 'failed'
          : 'syncing';

    res.json({
      status,
      job,
      server: server ? sanitizeServer(server) : null,
    });
  });

  // GET /api/servers/sync-jobs/:jobId
  router.get('/servers/sync-jobs/:jobId', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const job = getSyncJob(tenantId, String(req.params.jobId || ''));
    if (!job) {
      res.status(404).json({ error: 'Job de sincronização não encontrado.' });
      return;
    }
    const db = getDb();
    const server = db.servers.find((s) => s.id === job.serverId && s.tenantId === tenantId);
    res.json({
      job,
      server: server ? sanitizeServer(server) : null,
    });
  });

  // POST /api/servers/:id/sync
  router.post('/servers/:id/sync', async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const server = db.servers.find((s) => s.id === req.params.id && s.tenantId === tenantId);

    if (!server) {
      res.status(404).json({ error: 'Servidor não encontrado.' });
      return;
    }

    const { job, alreadyRunning } = createSyncJob(tenantId, server);
    if (alreadyRunning) {
      res.status(409).json({
        error: 'Já existe uma sincronização em lote em andamento para este servidor.',
        job,
      });
      return;
    }

    clearStealthRpaCache(server.id);
    const completed = await runServerSyncJob(job, req.auth?.email);
    res.json({
      ok: completed.status === 'COMPLETED',
      server: sanitizeServer(server),
      importedPlans: completed.importedPlans,
      importedCustomers: completed.importedCustomers,
      updatedCustomers: completed.updatedCustomers,
      pendingReviewCount: completed.pendingReviewCount,
      batchesProcessed: completed.batchesProcessed,
      summary: completed.summary,
      diagnostics: completed.diagnostics || {
        infoStatus: '—',
        clientsStatus: '—',
        plansStatus: '—',
        rawSamples: {},
      },
    });
  });

  // =========================================================================
  // PLANS (4)
  // =========================================================================

  // GET /api/plans
  router.get('/plans', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const validServerIds = new Set(db.servers.filter((s) => s.tenantId === tenantId).map((s) => s.id));
    const items = db.plans.filter((p) => p.tenantId === tenantId && validServerIds.has(p.serverId));
    res.json({ items });
  });

  // POST /api/plans
  router.post('/plans', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();

    const name = String(req.body?.name || '').trim();
    const serverId = String(req.body?.serverId || '').trim();
    const durationDays = Math.max(1, Number.parseInt(String(req.body?.durationDays || 30), 10) || 30);
    const priceCents = Math.max(100, Math.round(Number(req.body?.priceCents || 0)));
    const externalPlanId = String(req.body?.externalPlanId || '').trim();

    if (!name || !serverId) {
      res.status(400).json({ error: 'Nome do plano e servidor associado são obrigatórios.' });
      return;
    }

    const serverExists = db.servers.some((s) => s.id === serverId && s.tenantId === tenantId);
    if (!serverExists) {
      res.status(404).json({ error: 'Servidor associado não encontrado neste tenant.' });
      return;
    }

    const now = new Date().toISOString();
    const plan: Plan = {
      id: newId('pln'),
      tenantId,
      serverId,
      name,
      durationDays,
      priceCents,
      externalPlanId: externalPlanId || `EXT_${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
      createdAt: now,
      updatedAt: now,
    };

    db.plans.push(plan);
    persistStore();
    res.status(201).json({ item: plan });
  });

  // PUT /api/plans/:id
  router.put('/plans/:id', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const plan = db.plans.find((p) => p.id === req.params.id && p.tenantId === tenantId);

    if (!plan) {
      res.status(404).json({ error: 'Plano não encontrado.' });
      return;
    }

    if (req.body?.serverId) {
      const serverExists = db.servers.some(
        (s) => s.id === String(req.body.serverId) && s.tenantId === tenantId,
      );
      if (!serverExists) {
        res.status(404).json({ error: 'Servidor informado não pertence ao tenant.' });
        return;
      }
      plan.serverId = String(req.body.serverId);
    }

    if (req.body?.name !== undefined) plan.name = String(req.body.name).trim() || plan.name;
    if (req.body?.durationDays !== undefined) {
      plan.durationDays = Math.max(1, Number.parseInt(String(req.body.durationDays), 10) || plan.durationDays);
    }
    if (req.body?.priceCents !== undefined) {
      plan.priceCents = Math.max(100, Math.round(Number(req.body.priceCents)));
    }
    if (req.body?.externalPlanId !== undefined) {
      plan.externalPlanId = String(req.body.externalPlanId).trim();
    }

    plan.updatedAt = new Date().toISOString();
    persistStore();
    res.json({ item: plan });
  });

  // DELETE /api/plans/:id
  router.delete('/plans/:id', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const idx = db.plans.findIndex((p) => p.id === req.params.id && p.tenantId === tenantId);
    if (idx === -1) {
      res.status(404).json({ error: 'Plano não encontrado.' });
      return;
    }
    db.plans.splice(idx, 1);
    persistStore();
    res.json({ deleted: true });
  });

  // =========================================================================
  // CUSTOMERS (7)
  // =========================================================================

  // GET /api/customers
  router.get('/customers', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const search = String(req.query.search || '').trim().toLowerCase();
    const statusFilter = String(req.query.status || 'ALL').toUpperCase();
    const pendingReviewOnly = String(req.query.pendingReview || '').toLowerCase() === 'true';
    const hasPagination = req.query.page !== undefined || req.query.limit !== undefined;
    const rawPage = Number.parseInt(String(req.query.page || '1'), 10);
    const rawLimit = Number.parseInt(String(req.query.limit || '50'), 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, rawLimit)) : 50;

    const db = getDb();
    const validServerIds = new Set(db.servers.filter((s) => s.tenantId === tenantId).map((s) => s.id));

    // Filter raw records first to avoid decrypting passwords on excluded or off-page rows
    let filtered = db.customers.filter(
      (c) => c.tenantId === tenantId && validServerIds.has(c.serverId) && isCustomerNotDeleted(c),
    );

    if (search) {
      filtered = filtered.filter(
        (c) =>
          c.name.toLowerCase().includes(search) ||
          c.username.toLowerCase().includes(search) ||
          c.whatsapp.toLowerCase().includes(search) ||
          c.email.toLowerCase().includes(search) ||
          (c.externalId ? c.externalId.toLowerCase().includes(search) : false),
      );
    }

    if (pendingReviewOnly) {
      filtered = filtered.filter((c) => Boolean(c.pendingReview));
    } else if (statusFilter !== 'ALL') {
      filtered = filtered.filter((c) => computeEffectiveCustomerStatus(c) === statusFilter);
    }

    const total = filtered.length;
    if (!hasPagination) {
      res.json({
        items: filtered.map(sanitizeCustomer),
        total,
        page: 1,
        limit: total || 1,
        totalPages: 1,
      });
      return;
    }

    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Number.isFinite(rawPage) ? Math.min(totalPages, Math.max(1, rawPage)) : 1;
    const startIdx = (page - 1) * limit;
    const pageItems = filtered.slice(startIdx, startIdx + limit).map(sanitizeCustomer);

    res.json({
      items: pageItems,
      total,
      page,
      limit,
      totalPages,
    });
  });

  // POST /api/customers
  router.post('/customers', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const tenant = db.tenants.find((t) => t.id === tenantId)!;
    const validServerIds = new Set(db.servers.filter((s) => s.tenantId === tenantId).map((s) => s.id));
    const currentCount = db.customers.filter(
      (c) => c.tenantId === tenantId && validServerIds.has(c.serverId) && isCustomerNotDeleted(c),
    ).length;

    if (currentCount >= tenant.maxClients) {
      res.status(403).json({
        error: `Limite de ${tenant.maxClients} clientes atingido para o plano ${tenant.planType}.`,
      });
      return;
    }

    const name = String(req.body?.name || '').trim();
    const whatsapp = normalizeBrWhatsapp(String(req.body?.whatsapp || ''));
    const cpfCnpj = String(req.body?.cpfCnpj || '').replace(/\D/g, '').slice(0, 14);
    const rawPlanPriceCents = req.body?.planPriceCents;
    const planPriceCents =
      rawPlanPriceCents !== undefined && rawPlanPriceCents !== null && rawPlanPriceCents !== ''
        ? Math.max(100, Math.round(Number(rawPlanPriceCents)))
        : null;
    const email = String(req.body?.email || '').trim().toLowerCase();
    const serverId = String(req.body?.serverId || '').trim();
    const planId = String(req.body?.planId || '').trim();
    const username =
      String(req.body?.username || '').trim() ||
      `${slugify(name).slice(0, 10)}_${crypto.randomBytes(2).toString('hex')}`;
    const password = String(req.body?.password || '').trim() || crypto.randomBytes(4).toString('hex');
    const notes = String(req.body?.notes || '').trim();

    if (!name || !serverId || !planId) {
      res.status(400).json({ error: 'Nome, servidor e plano são obrigatórios.' });
      return;
    }

    if (!isValidBrWhatsapp(whatsapp)) {
      res.status(400).json({
        error: 'WhatsApp obrigatório no padrão 55 + DDD + Número (ex: 71988887777 ou 5571988887777).',
      });
      return;
    }

    const server = db.servers.find((s) => s.id === serverId && s.tenantId === tenantId);
    const plan = db.plans.find((p) => p.id === planId && p.tenantId === tenantId);
    if (!server || !plan) {
      res.status(404).json({ error: 'Servidor ou plano inválido para este tenant.' });
      return;
    }

    const now = new Date();
    const expiresAt = req.body?.expiresAt
      ? new Date(String(req.body.expiresAt)).toISOString()
      : new Date(now.getTime() + plan.durationDays * 24 * 60 * 60 * 1000).toISOString();

    const customer: Customer = {
      id: newId('cus'),
      tenantId,
      serverId,
      planId,
      externalId: null,
      name,
      manualName: true,
      pendingReview: false,
      syncError: false,
      whatsapp,
      cpfCnpj: cpfCnpj || undefined,
      planPriceCents,
      email,
      username,
      passwordEnc: encryptSecret(password),
      status: 'ACTIVE',
      expiresAt,
      notes,
      rawMetadata: null,
      lastSyncedAt: null,
      deletedAt: null,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };

    db.customers.unshift(customer);
    persistStore();

    addIntegrationLog({
      tenantId,
      action: 'CREATE_CUSTOMER',
      engine: server.integrationMode,
      status: server.sandbox ? 'SANDBOX' : 'SUCCESS',
      summary: `Cliente "${customer.name}" criado no servidor "${server.name}" (${plan.name}).`,
      durationMs: 85,
      sandbox: server.sandbox,
      errorScreenshot: null,
      metadata: {
        customerId: customer.id,
        serverId: server.id,
        planId: plan.id,
        operator: req.auth?.email || null,
      },
    });

    res.status(201).json({ item: sanitizeCustomer(customer) });
  });

  // PUT /api/customers/:id
  router.put('/customers/:id', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const customer = db.customers.find(
      (c) => c.id === req.params.id && c.tenantId === tenantId && isCustomerNotDeleted(c),
    );

    if (!customer) {
      res.status(404).json({ error: 'Cliente não encontrado.' });
      return;
    }

    const payloadBefore = JSON.stringify({
      name: customer.name,
      manualName: Boolean(customer.manualName),
      status: customer.status,
      expiresAt: customer.expiresAt,
      planId: customer.planId,
      serverId: customer.serverId,
    });

    if (req.body?.serverId) {
      const serverOk = db.servers.some(
        (s) => s.id === String(req.body.serverId) && s.tenantId === tenantId,
      );
      if (!serverOk) {
        res.status(404).json({ error: 'Servidor inválido.' });
        return;
      }
      customer.serverId = String(req.body.serverId);
    }

    if (req.body?.planId) {
      const planOk = db.plans.some(
        (p) => p.id === String(req.body.planId) && p.tenantId === tenantId,
      );
      if (!planOk) {
        res.status(404).json({ error: 'Plano inválido.' });
        return;
      }
      customer.planId = String(req.body.planId);
    }

    if (req.body?.name !== undefined) {
      const nextName = String(req.body.name).trim();
      if (nextName && nextName !== customer.name) {
        customer.name = nextName;
        // Editing the name manually protects it from future sync overwrites unless explicitly unchecked
        customer.manualName = req.body?.manualName !== undefined ? Boolean(req.body.manualName) : true;
        customer.pendingReview = false;
      } else if (req.body?.manualName !== undefined) {
        customer.manualName = Boolean(req.body.manualName);
        if (customer.manualName) customer.pendingReview = false;
      }
    } else if (req.body?.manualName !== undefined) {
      customer.manualName = Boolean(req.body.manualName);
      if (customer.manualName) customer.pendingReview = false;
    }

    if (req.body?.whatsapp !== undefined) {
      const normalized = normalizeBrWhatsapp(String(req.body.whatsapp));
      if (!normalized || !isValidBrWhatsapp(normalized)) {
        res.status(400).json({
          error: 'WhatsApp inválido. Use DDD + Número (ex: 71988887777 ou 5571988887777).',
        });
        return;
      }
      customer.whatsapp = normalized;
    }
    if (req.body?.cpfCnpj !== undefined) {
      customer.cpfCnpj = String(req.body.cpfCnpj).replace(/\D/g, '').slice(0, 14);
    }
    if (req.body?.planPriceCents !== undefined) {
      customer.planPriceCents =
        req.body.planPriceCents === null || req.body.planPriceCents === ''
          ? null
          : Math.max(100, Math.round(Number(req.body.planPriceCents)));
    }
    if (req.body?.email !== undefined) customer.email = String(req.body.email).trim().toLowerCase();
    if (req.body?.username !== undefined) customer.username = String(req.body.username).trim() || customer.username;
    if (req.body?.password) customer.passwordEnc = encryptSecret(String(req.body.password));
    if (req.body?.notes !== undefined) customer.notes = String(req.body.notes).trim();
    if (req.body?.expiresAt) customer.expiresAt = new Date(String(req.body.expiresAt)).toISOString();
    if (req.body?.status && ['ACTIVE', 'EXPIRING', 'EXPIRED', 'BLOCKED'].includes(String(req.body.status))) {
      customer.status = req.body.status;
    }

    customer.updatedAt = new Date().toISOString();
    persistStore();

    addIntegrationLog({
      tenantId,
      action: 'UPDATE_CUSTOMER',
      engine: 'LOCAL_ORCHESTRATOR',
      status: 'SUCCESS',
      summary: `Dados de "${customer.name}" atualizados${customer.manualName ? ' (nome manual fixado)' : ''}.`,
      durationMs: 18,
      sandbox: false,
      errorScreenshot: null,
      metadata: {
        customerId: customer.id,
        operator: req.auth?.email || null,
        payloadBefore,
        payloadAfter: JSON.stringify({
          name: customer.name,
          manualName: Boolean(customer.manualName),
          status: customer.status,
          expiresAt: customer.expiresAt,
          planId: customer.planId,
          serverId: customer.serverId,
        }),
      },
    });

    res.json({ item: sanitizeCustomer(customer) });
  });

  // POST /api/customers/:id/renew (External-First + Lock contra cliques duplos e duplicação)
  router.post('/customers/:id/renew', async (req: AuthenticatedRequest, res) => {
    const start = Date.now();
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const customer = db.customers.find(
      (c) => c.id === req.params.id && c.tenantId === tenantId && isCustomerNotDeleted(c),
    );

    if (!customer) {
      res.status(404).json({ error: 'Cliente não encontrado.' });
      return;
    }

    let daysToAdd = 30;
    if (req.body?.days !== undefined && req.body?.days !== null && req.body?.days !== '') {
      const parsedDays = Number(req.body.days);
      if (!Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > 3650) {
        res.status(400).json({
          error: 'Parâmetro "days" inválido. Informe um número inteiro entre 1 e 3650 dias.',
        });
        return;
      }
      daysToAdd = parsedDays;
    }

    if (processingCustomerLocks.has(customer.id)) {
      res.status(409).json({
        error: 'Operação já em andamento para este cliente. Aguarde a conclusão antes de tentar novamente.',
      });
      return;
    }

    const idempotencyKeyHeader = String(
      req.headers['idempotency-key'] || req.body?.idempotencyKey || '',
    ).trim();
    const recent = recentCustomerRenewals.get(customer.id);
    if (recent && Date.now() - recent.timestampMs < RENEWAL_DEDUP_WINDOW_MS) {
      if (idempotencyKeyHeader && recent.idempotencyKey === idempotencyKeyHeader) {
        const dedupLog = addIntegrationLog({
          tenantId,
          action: 'RENEW_CUSTOMER',
          engine: 'IDEMPOTENCY_GUARD',
          status: 'SUCCESS',
          summary: `Renovação idempotente de "${customer.name}" (+${recent.days} dias) já processada.`,
          durationMs: Date.now() - start,
          sandbox: false,
          errorScreenshot: null,
          metadata: { customerId: customer.id, deduplicated: true, operator: req.auth?.email || null },
        });
        res.status(200).json({ item: sanitizeCustomer(customer), deduplicated: true, log: dedupLog });
        return;
      }
      if (recent.days === daysToAdd) {
        res.status(409).json({
          error: `Renovação duplicada bloqueada: "${customer.name}" já foi renovado (+${daysToAdd}d) há poucos segundos.`,
        });
        return;
      }
    }

    processingCustomerLocks.add(customer.id);
    try {
      const server = db.servers.find((s) => s.id === customer.serverId && s.tenantId === tenantId);
      const plan = db.plans.find((p) => p.id === customer.planId && p.tenantId === tenantId);
      const payloadBefore = JSON.stringify({
        status: customer.status,
        expiresAt: customer.expiresAt,
        creditsRemaining: server?.creditsRemaining ?? null,
      });

      if (server && !server.sandbox && server.creditsRemaining <= 0) {
        const log = addIntegrationLog({
          tenantId,
          action: 'RENEW_CUSTOMER',
          engine: server.integrationMode,
          status: 'ERROR',
          summary: `Créditos insuficientes no servidor "${server.name}" para renovar ${customer.name}.`,
          durationMs: Date.now() - start,
          sandbox: false,
          errorScreenshot: createDiagnosticErrorScreenshotSvg(
            'Saldo de Créditos Esgotado',
            `Servidor ${server.name} possui 0 créditos restantes`,
          ),
          metadata: { customerId: customer.id, serverId: server.id, operator: req.auth?.email || null },
        });
        res.status(400).json({ error: 'Créditos insuficientes no servidor.', log });
        return;
      }

      // 1. Execução Externa (External-First): aborta sem alterar vencimento local se o painel externo falhar
      const wasBlockedBeforeRenewal = customer.status === 'BLOCKED';
      let externalExpiresAt: string | undefined;
      let panelReportedCredits = false;
      if (server && !server.sandbox) {
        const adapter = getExternalPanelAdapter(server);
        const result = await adapter.renovarCliente(
          server,
          customer.externalId,
          daysToAdd,
          customer.username,
        );
        if (!result.ok) {
          customer.syncError = true;
          customer.updatedAt = new Date().toISOString();
          persistStore();
          const log = addIntegrationLog({
            tenantId,
            action: 'RENEW_CUSTOMER',
            engine: server.integrationMode,
            status: 'ERROR',
            summary: `External-First abortado ao renovar "${customer.name}" em "${server.name}": ${result.message}`,
            durationMs: Date.now() - start,
            sandbox: false,
            errorScreenshot: null,
            metadata: {
              customerId: customer.id,
              serverId: server.id,
              httpStatus: result.httpStatus ?? null,
              operator: req.auth?.email || null,
              payloadBefore,
            },
          });
          const statusCode =
            result.httpStatus === 400 || result.httpStatus === 422 ? result.httpStatus : 502;
          res.status(statusCode).json({ error: result.message, log });
          return;
        }
        externalExpiresAt = result.newExpiresAt;
        if (result.creditsRemaining !== undefined) {
          panelReportedCredits = true;
          server.creditsRemaining = result.creditsRemaining;
          server.updatedAt = new Date().toISOString();
        }
        if (wasBlockedBeforeRenewal) {
          try {
            await adapter.blockCustomer(server, {
              externalId: customer.externalId,
              username: customer.username,
              unblock: true,
            });
          } catch {
            // non-fatal if panel renew already unblocks or lacks separate unblock
          }
        }
      }

      // 2. Confirmação e Sync local (somente após resposta positiva do painel externo)
      const nowIso = new Date().toISOString();
      const baseDate = Math.max(Date.now(), new Date(customer.expiresAt).getTime());
      customer.expiresAt =
        externalExpiresAt || new Date(baseDate + daysToAdd * 24 * 60 * 60 * 1000).toISOString();
      customer.status = 'ACTIVE';
      customer.syncError = false;
      customer.lastSyncedAt = nowIso;
      customer.updatedAt = nowIso;

      if (server && !server.sandbox && !panelReportedCredits && server.creditsRemaining >= 1) {
        const creditsSpent = Math.max(1, Math.round(daysToAdd / 30));
        server.creditsRemaining = Math.max(
          0,
          Math.round((server.creditsRemaining - creditsSpent) * 100) / 100,
        );
        server.updatedAt = nowIso;
      }

      recentCustomerRenewals.set(customer.id, {
        timestampMs: Date.now(),
        days: daysToAdd,
        idempotencyKey: idempotencyKeyHeader || undefined,
        expiresAt: customer.expiresAt,
      });

      persistStore();

      const log = addIntegrationLog({
        tenantId,
        action: 'RENEW_CUSTOMER',
        engine: server?.integrationMode || 'REST_API',
        status: server?.sandbox ? 'SANDBOX' : 'SUCCESS',
        summary: `Cliente "${customer.name}" renovado (+${daysToAdd} dias) via ${server?.name || 'integração'} (${plan?.name || 'Plano padrão'}).`,
        durationMs: Math.max(64, Date.now() - start),
        sandbox: server?.sandbox ?? true,
        errorScreenshot: null,
        metadata: {
          customerId: customer.id,
          daysAdded: daysToAdd,
          newExpiresAt: customer.expiresAt,
          operator: req.auth?.email || null,
          payloadBefore,
          payloadAfter: JSON.stringify({
            status: customer.status,
            expiresAt: customer.expiresAt,
            creditsRemaining: server?.creditsRemaining ?? null,
          }),
        },
      });

      res.json({ item: sanitizeCustomer(customer), log });
    } finally {
      processingCustomerLocks.delete(customer.id);
    }
  });

  // POST /api/customers/:id/block
  router.post('/customers/:id/block', async (req: AuthenticatedRequest, res) => {
    const start = Date.now();
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const customer = db.customers.find(
      (c) => c.id === req.params.id && c.tenantId === tenantId && isCustomerNotDeleted(c),
    );

    if (!customer) {
      res.status(404).json({ error: 'Cliente não encontrado.' });
      return;
    }

    if (processingCustomerLocks.has(customer.id)) {
      res.status(409).json({
        error: 'Operação já em andamento para este cliente. Aguarde a conclusão.',
      });
      return;
    }

    processingCustomerLocks.add(customer.id);
    try {
      const server = db.servers.find((s) => s.id === customer.serverId && s.tenantId === tenantId);
      const shouldUnblock = customer.status === 'BLOCKED' && req.body?.unblock !== false;
      const actionName = shouldUnblock ? 'UNBLOCK_CUSTOMER' : 'BLOCK_CUSTOMER';

      if (server && !server.sandbox) {
        const adapter = getExternalPanelAdapter(server);
        const result = await adapter.blockCustomer(server, {
          username: customer.username,
          unblock: shouldUnblock,
          externalId: customer.externalId,
        });
        if (!result.ok) {
          customer.syncError = true;
          customer.updatedAt = new Date().toISOString();
          persistStore();
          const log = addIntegrationLog({
            tenantId,
            action: actionName,
            engine: server.integrationMode,
            status: 'ERROR',
            summary: `Falha no painel "${server.name}": ${result.message}`,
            durationMs: Date.now() - start,
            sandbox: false,
            errorScreenshot: null,
            metadata: {
              customerId: customer.id,
              serverId: server.id,
              httpStatus: result.httpStatus ?? null,
              operator: req.auth?.email || null,
            },
          });
          res.status(502).json({ error: result.message, log });
          return;
        }
      }

      const nowIso = new Date().toISOString();
      customer.status = shouldUnblock ? 'ACTIVE' : 'BLOCKED';
      customer.syncError = false;
      customer.lastSyncedAt = nowIso;
      customer.updatedAt = nowIso;
      persistStore();

      const log = addIntegrationLog({
        tenantId,
        action: actionName,
        engine: server?.integrationMode || 'REST_API',
        status: server?.sandbox ? 'SANDBOX' : 'SUCCESS',
        summary: shouldUnblock
          ? `Acesso de "${customer.name}" desbloqueado no painel "${server?.name || 'externo'}".`
          : `Acesso de "${customer.name}" bloqueado no painel "${server?.name || 'externo'}".`,
        durationMs: Math.max(52, Date.now() - start),
        sandbox: server?.sandbox ?? true,
        errorScreenshot: null,
        metadata: {
          customerId: customer.id,
          serverId: server?.id || null,
          operator: req.auth?.email || null,
        },
      });

      res.json({ item: sanitizeCustomer(customer), log });
    } finally {
      processingCustomerLocks.delete(customer.id);
    }
  });

  // DELETE /api/customers/:id (External-First + Soft Delete Local)
  router.delete('/customers/:id', async (req: AuthenticatedRequest, res) => {
    const start = Date.now();
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const customer = db.customers.find(
      (c) => c.id === req.params.id && c.tenantId === tenantId && isCustomerNotDeleted(c),
    );

    if (!customer) {
      res.status(404).json({ error: 'Cliente não encontrado.' });
      return;
    }

    if (processingCustomerLocks.has(customer.id)) {
      res.status(409).json({
        error: 'Operação já em andamento para este cliente. Aguarde a conclusão.',
      });
      return;
    }

    processingCustomerLocks.add(customer.id);
    try {
      const server = db.servers.find((s) => s.id === customer.serverId && s.tenantId === tenantId);
      const forceLocal = String(req.query.forceLocal || '').toLowerCase() === 'true';
      const payloadBefore = JSON.stringify({
        id: customer.id,
        name: customer.name,
        username: customer.username,
        status: customer.status,
        deletedAt: null,
      });

      if (server && !server.sandbox && !forceLocal) {
        const adapter = getExternalPanelAdapter(server);
        const remoteResult = await adapter.excluirCliente(
          server,
          customer.externalId,
          customer.username,
        );
        if (!remoteResult.ok) {
          const log = addIntegrationLog({
            tenantId,
            action: 'DELETE_CUSTOMER',
            engine: server.integrationMode,
            status: 'ERROR',
            summary: `Exclusão remota abortada para "${customer.name}" em "${server.name}": ${remoteResult.message}`,
            durationMs: Date.now() - start,
            sandbox: false,
            errorScreenshot: null,
            metadata: {
              customerId: customer.id,
              serverId: server.id,
              httpStatus: remoteResult.httpStatus ?? null,
              operator: req.auth?.email || null,
              payloadBefore,
            },
          });
          res.status(502).json({
            error: `Painel externo recusou a exclusão (${remoteResult.message}). Nenhuma alteração local foi aplicada.`,
            canForceLocal: true,
            log,
          });
          return;
        }
      }

      const nowIso = new Date().toISOString();
      customer.deletedAt = nowIso;
      customer.updatedAt = nowIso;
      persistStore();

      const log = addIntegrationLog({
        tenantId,
        action: 'DELETE_CUSTOMER',
        engine: server?.integrationMode || 'LOCAL_ORCHESTRATOR',
        status: server?.sandbox ? 'SANDBOX' : 'SUCCESS',
        summary: forceLocal
          ? `Cliente "${customer.name}" arquivado localmente (Soft Delete).`
          : `Cliente "${customer.name}" excluído no painel externo e arquivado via Soft Delete.`,
        durationMs: Math.max(40, Date.now() - start),
        sandbox: server?.sandbox ?? false,
        errorScreenshot: null,
        metadata: {
          customerId: customer.id,
          serverId: server?.id || null,
          forceLocal,
          operator: req.auth?.email || null,
          payloadBefore,
          payloadAfter: JSON.stringify({ id: customer.id, deletedAt: nowIso }),
        },
      });

      res.json({ deleted: true, softDeleted: true, deletedAt: nowIso, log });
    } finally {
      processingCustomerLocks.delete(customer.id);
    }
  });

  // POST /api/customers/:id/sync (Sincronização individual + Extração de Nome)
  router.post('/customers/:id/sync', async (req: AuthenticatedRequest, res) => {
    const start = Date.now();
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const customer = db.customers.find(
      (c) => c.id === req.params.id && c.tenantId === tenantId && isCustomerNotDeleted(c),
    );

    if (!customer) {
      res.status(404).json({ error: 'Cliente não encontrado.' });
      return;
    }

    const server = db.servers.find((s) => s.id === customer.serverId && s.tenantId === tenantId);
    if (!server) {
      res.status(404).json({ error: 'Servidor vinculado não encontrado.' });
      return;
    }

    if (server.sandbox) {
      const reextracted = !customer.manualName
        ? extrairNomePessoa(customer.notes || customer.name, {
            username: customer.username,
            externalId: customer.externalId,
          })
        : null;
      if (reextracted) {
        customer.name = reextracted.extractedName;
        customer.pendingReview = reextracted.pendingReview;
      }
      customer.lastSyncedAt = new Date().toISOString();
      customer.updatedAt = customer.lastSyncedAt;
      persistStore();

      const log = addIntegrationLog({
        tenantId,
        action: 'SYNC_CUSTOMER',
        engine: server.integrationMode,
        status: 'SANDBOX',
        summary: `Dados de "${customer.name}" sincronizados localmente (Sandbox).`,
        durationMs: Math.max(40, Date.now() - start),
        sandbox: true,
        errorScreenshot: null,
        metadata: { customerId: customer.id, serverId: server.id },
      });
      res.json({ item: sanitizeCustomer(customer), log });
      return;
    }

    const adapter = getPanelAdapter(server);
    let matched = null;
    let actionHint: string | undefined;

    for (let page = 1; page <= 15; page += 1) {
      const batch = await adapter.fetchCustomersBatch(server, {
        page,
        limit: 50,
        actionHint,
      });
      if (!batch.ok || batch.customers.length === 0) break;
      actionHint = batch.actionUsed;
      matched =
        batch.customers.find(
          (ext) =>
            (customer.externalId && ext.externalId === customer.externalId) ||
            ext.username.toLowerCase() === customer.username.toLowerCase(),
        ) || null;
      if (matched) break;
      if (batch.totalPages && page >= batch.totalPages) break;
      if (!batch.totalPages && batch.customers.length < 50) break;
    }

    if (!matched) {
      customer.syncError = true;
      customer.updatedAt = new Date().toISOString();
      persistStore();
      const log = addIntegrationLog({
        tenantId,
        action: 'SYNC_CUSTOMER',
        engine: server.integrationMode,
        status: 'ERROR',
        summary: `Cliente "${customer.username}" não localizado no painel externo "${server.name}".`,
        durationMs: Date.now() - start,
        sandbox: false,
        errorScreenshot: null,
        metadata: { customerId: customer.id, serverId: server.id },
      });
      res.status(404).json({ error: 'Registro não localizado no painel externo.', log });
      return;
    }

    const nowIso = new Date().toISOString();
    if (!customer.manualName) {
      customer.name = matched.name;
      customer.pendingReview = matched.pendingReview;
    }
    if (matched.externalId && !customer.externalId) {
      customer.externalId = matched.externalId;
    }
    customer.expiresAt = matched.expiresAt;
    customer.status = matched.status;
    customer.syncError = false;
    customer.rawMetadata = matched.rawMetadata;
    customer.lastSyncedAt = nowIso;
    if (!customer.whatsapp && matched.whatsapp) customer.whatsapp = matched.whatsapp;
    if (matched.password) customer.passwordEnc = encryptSecret(matched.password);
    customer.updatedAt = nowIso;
    persistStore();

    const log = addIntegrationLog({
      tenantId,
      action: 'SYNC_CUSTOMER',
      engine: server.integrationMode,
      status: 'SUCCESS',
      summary: `Cliente "${customer.name}" sincronizado com "${server.name}" (vencimento e nome atualizados).`,
      durationMs: Date.now() - start,
      sandbox: false,
      errorScreenshot: null,
      metadata: {
        customerId: customer.id,
        serverId: server.id,
        manualName: Boolean(customer.manualName),
        pendingReview: Boolean(customer.pendingReview),
      },
    });

    res.json({ item: sanitizeCustomer(customer), log });
  });

  // POST /api/customers/:id/generate-pix
  router.post('/customers/:id/generate-pix', async (req: AuthenticatedRequest, res) => {
    const start = Date.now();
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const tenant = db.tenants.find((t) => t.id === tenantId)!;
    const customer = db.customers.find(
      (c) => c.id === req.params.id && c.tenantId === tenantId && isCustomerNotDeleted(c),
    );

    if (!customer) {
      res.status(404).json({ error: 'Cliente não encontrado.' });
      return;
    }

    const plan = db.plans.find((p) => p.id === customer.planId && p.tenantId === tenantId);
    const requestedGatewayId = req.body?.gatewayId ? String(req.body.gatewayId) : '';
    const gateway =
      (requestedGatewayId
        ? db.gateways.find((g) => g.id === requestedGatewayId && g.tenantId === tenantId)
        : db.gateways.find((g) => g.tenantId === tenantId && g.active)) ||
      db.gateways.find((g) => g.tenantId === tenantId);

    if (!gateway) {
      res.status(400).json({
        error: 'Nenhum gateway Pix configurado. Configure um provedor em Gateways Pix.',
      });
      return;
    }

    const amountCents = customer.planPriceCents || plan?.priceCents || 3500;
    const host = req.get('host');
    const webhookUrl = host
      ? `${req.protocol}://${host}/api/webhooks/pix/${tenantId}/${gateway.provider}`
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
        txidPrefix: 'CUS',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Falha ao gerar cobrança Pix no gateway.';
      addIntegrationLog({
        tenantId,
        action: 'GENERATE_PIX',
        engine: `PIX_${gateway.provider}`,
        status: 'ERROR',
        summary: `Falha ao gerar Pix para "${customer.name}": ${msg}`,
        durationMs: Math.max(50, Date.now() - start),
        sandbox: gateway.sandbox,
        errorScreenshot: null,
        metadata: { customerId: customer.id, gateway: gateway.provider },
      });
      res.status(400).json({ error: msg });
      return;
    }

    const chargeToken = crypto.randomBytes(12).toString('hex');
    const charge: PixCharge = {
      id: newId('pix'),
      tenantId,
      gatewayId: gateway.id,
      provider: gateway.provider,
      customerId: customer.id,
      description: `${plan?.name || 'Renovação'} - ${customer.name}`,
      chargeToken,
      txid: generated.txid,
      providerReferenceId: generated.providerReferenceId,
      amountCents,
      brCode: generated.brCode,
      qrCodeDataUrl: generated.qrCodeDataUrl,
      status: 'PENDING' as const,
      sandbox: gateway.sandbox,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      paidAt: null,
      createdAt: new Date().toISOString(),
    };

    db.pixCharges.unshift(charge);
    upsertInvoiceForCharge({
      tenantId,
      customer,
      planId: customer.planId,
      charge,
      stage: 'MANUAL',
      whatsappSent: false,
    });

    addIntegrationLog({
      tenantId,
      action: 'GENERATE_PIX',
      engine: `PIX_${gateway.provider}`,
      status: gateway.sandbox ? 'SANDBOX' : 'SUCCESS',
      summary: `Cobrança Pix de R$ ${(amountCents / 100).toFixed(2)} gerada para "${customer.name}" via ${PIX_PROVIDER_META[gateway.provider]?.name || gateway.provider}.`,
      durationMs: Math.max(70, Date.now() - start),
      sandbox: gateway.sandbox,
      errorScreenshot: null,
      metadata: {
        customerId: customer.id,
        txid: generated.txid,
        gateway: gateway.provider,
        liveApiCalled: generated.liveApiCalled,
      },
    });

    res.json({ charge, customerName: customer.name, planName: plan?.name || 'Renovação' });
  });

  // POST /api/customers/:id/charge-whatsapp (Gera Pix + envia cobrança via WhatsApp)
  router.post('/customers/:id/charge-whatsapp', async (req: AuthenticatedRequest, res) => {
    const start = Date.now();
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const tenant = db.tenants.find((t) => t.id === tenantId)!;
    const customer = db.customers.find(
      (c) => c.id === req.params.id && c.tenantId === tenantId && isCustomerNotDeleted(c),
    );

    if (!customer) {
      res.status(404).json({ error: 'Cliente não encontrado.' });
      return;
    }

    if (!customer.whatsapp) {
      res.status(400).json({ error: 'Cliente sem WhatsApp cadastrado para receber a cobrança.' });
      return;
    }

    const plan = db.plans.find((p) => p.id === customer.planId && p.tenantId === tenantId);
    const server = db.servers.find((s) => s.id === customer.serverId && s.tenantId === tenantId);
    const gateway =
      db.gateways.find((g) => g.tenantId === tenantId && g.active) ||
      db.gateways.find((g) => g.tenantId === tenantId);

    if (!gateway) {
      res.status(400).json({
        error: 'Nenhum gateway Pix configurado. Configure um provedor em Gateways Pix.',
      });
      return;
    }

    const amountCents = customer.planPriceCents || plan?.priceCents || 3500;
    const host = req.get('host');
    const baseHostUrl = host ? `${req.protocol}://${host}` : undefined;
    const webhookUrl = baseHostUrl
      ? `${baseHostUrl}/api/webhooks/pix/${tenantId}/${gateway.provider}`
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
        txidPrefix: 'CHG',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Falha ao gerar cobrança Pix no gateway.';
      addIntegrationLog({
        tenantId,
        action: 'CHARGE_WHATSAPP',
        engine: `PIX_${gateway.provider}`,
        status: 'ERROR',
        summary: `Falha ao gerar Pix para cobrança WhatsApp de "${customer.name}": ${msg}`,
        durationMs: Math.max(50, Date.now() - start),
        sandbox: gateway.sandbox,
        errorScreenshot: null,
        metadata: { customerId: customer.id, gateway: gateway.provider },
      });
      res.status(400).json({ error: msg });
      return;
    }

    const txid = generated.txid;
    const brCode = generated.brCode;
    const qrCodeDataUrl = generated.qrCodeDataUrl;
    const chargeToken = crypto.randomBytes(12).toString('hex');

    const charge: PixCharge = {
      id: newId('pix'),
      tenantId,
      gatewayId: gateway.id,
      provider: gateway.provider,
      customerId: customer.id,
      description: `${plan?.name || 'Renovação'} - ${customer.name}`,
      chargeToken,
      txid,
      providerReferenceId: generated.providerReferenceId,
      amountCents,
      brCode,
      qrCodeDataUrl,
      status: 'PENDING' as const,
      sandbox: gateway.sandbox,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      paidAt: null,
      createdAt: new Date().toISOString(),
    };

    db.pixCharges.unshift(charge);

    const wpp = ensureTenantWhatsappConfig(tenantId);
    const valorBrl = `R$ ${(amountCents / 100).toFixed(2).replace('.', ',')}`;
    const paymentUrl = buildPublicPayUrl(chargeToken, baseHostUrl);
    const messageText = formatBillingMessage({
      template: wpp.billingMessageTemplate,
      customerName: customer.name,
      username: customer.username,
      password: decryptSecret(customer.passwordEnc),
      serverName: server?.name,
      whatsapp: customer.whatsapp,
      planName: plan?.name || 'Mensal',
      amountCents,
      expiresAtIso: customer.expiresAt,
      durationDays: plan?.durationDays || 30,
      brCode,
      paymentUrl,
      stage: 'MANUAL',
    });

    resetBotSessionForNewCharge(tenantId, customer.whatsapp);

    const preInvoice = upsertInvoiceForCharge({
      tenantId,
      customer,
      planId: customer.planId,
      charge,
      stage: 'MANUAL',
      whatsappSent: isBaileysConnected(tenantId),
    });

    const delivery = await sendWhatsappText({
      config: wpp,
      toWhatsapp: customer.whatsapp,
      text: messageText,
    });
    const deliveredViaLiveApi = delivery.delivered;

    preInvoice.whatsappSent = deliveredViaLiveApi;
    preInvoice.updatedAt = new Date().toISOString();
    persistStore();

    const log = addIntegrationLog({
      tenantId,
      action: 'CHARGE_WHATSAPP',
      engine: `PIX_${gateway.provider}+BAILEYS`,
      status: deliveredViaLiveApi ? 'SUCCESS' : 'SANDBOX',
      summary: deliveredViaLiveApi
        ? `Cobrança Pix (${valorBrl}) enviada via WhatsApp para ${customer.name} (${customer.whatsapp}).`
        : `Cobrança Pix (${valorBrl}) gerada para ${customer.name} e mensagem preparada para ${customer.whatsapp}.`,
      durationMs: Math.max(85, Date.now() - start),
      sandbox: gateway.sandbox || !deliveredViaLiveApi,
      errorScreenshot: null,
      metadata: {
        customerId: customer.id,
        txid,
        amountCents,
        whatsapp: customer.whatsapp,
        deliveredViaLiveApi,
      },
    });

    res.json({
      charge,
      customerName: customer.name,
      planName: plan?.name || 'Renovação',
      recipient: customer.whatsapp,
      previewMessage: messageText,
      whatsappSent: deliveredViaLiveApi,
      log,
    });
  });

  // POST /api/customers/:id/send-whatsapp
  router.post('/customers/:id/send-whatsapp', async (req: AuthenticatedRequest, res) => {
    const start = Date.now();
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const customer = db.customers.find((c) => c.id === req.params.id && c.tenantId === tenantId);

    if (!customer) {
      res.status(404).json({ error: 'Cliente não encontrado.' });
      return;
    }

    if (!customer.whatsapp) {
      res.status(400).json({ error: 'Cliente sem número de WhatsApp cadastrado.' });
      return;
    }

    const wpp = ensureTenantWhatsappConfig(tenantId);
    if (!wpp.active && !isBaileysConnected(tenantId)) {
      res.status(400).json({
        error: 'WhatsApp (Baileys) não conectado. Escaneie o QR Code na aba Conectar WhatsApp.',
      });
      return;
    }

    const plan = db.plans.find((p) => p.id === customer.planId && p.tenantId === tenantId);
    const server = db.servers.find((s) => s.id === customer.serverId && s.tenantId === tenantId);

    const accessTemplate = buildOption2AccessDataMessage({
      wpp,
      customer,
      planName: plan?.name,
      serverName: server?.name,
    });

    const delivery = await sendWhatsappText({
      config: wpp,
      toWhatsapp: customer.whatsapp,
      text: accessTemplate.text,
      mediaType: accessTemplate.mediaType,
      mediaUrl: accessTemplate.mediaUrl,
      spintax: true,
    });
    const deliveredViaLiveApi = delivery.delivered;

    const log = addIntegrationLog({
      tenantId,
      action: 'SEND_WHATSAPP',
      engine: 'WHATSAPP_BAILEYS',
      status: deliveredViaLiveApi ? 'SUCCESS' : 'SANDBOX',
      summary: deliveredViaLiveApi
        ? `Dados de acesso (Opção 2) reenviados via WhatsApp (Baileys) para ${customer.whatsapp}.`
        : `Dados de acesso (Opção 2) preparados para ${customer.name} (${customer.whatsapp}) — ${delivery.reason}`,
      durationMs: Math.max(92, Date.now() - start),
      sandbox: !deliveredViaLiveApi,
      errorScreenshot: null,
      metadata: {
        customerId: customer.id,
        whatsapp: customer.whatsapp,
        instance: wpp.instanceName,
        templateSource: 'BOT_OPTION_2',
        mediaType: accessTemplate.mediaType,
      },
    });

    res.json({
      sent: deliveredViaLiveApi,
      recipient: customer.whatsapp,
      previewMessage: accessTemplate.text,
      log,
    });
  });

  // POST /api/customers/:id/opt-out
  router.post('/customers/:id/opt-out', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const customer = db.customers.find(
      (c) => c.id === req.params.id && c.tenantId === tenantId && isCustomerNotDeleted(c),
    );
    if (!customer) {
      res.status(404).json({ error: 'Cliente não encontrado.' });
      return;
    }

    const optOutBilling = Boolean(req.body?.optOutBilling);
    const nowIso = new Date().toISOString();
    customer.optOutBilling = optOutBilling;
    customer.optOutBillingAt = optOutBilling ? nowIso : null;
    customer.updatedAt = nowIso;

    if (!optOutBilling && customer.whatsapp && Array.isArray(db.contactOptOuts)) {
      db.contactOptOuts = db.contactOptOuts.filter(
        (o) => !(o.tenantId === tenantId && whatsappNumbersMatch(o.telefone, customer.whatsapp)),
      );
    }

    persistStore();
    addIntegrationLog({
      tenantId,
      action: optOutBilling ? 'CUSTOMER_BILLING_OPT_OUT' : 'CUSTOMER_BILLING_OPT_IN',
      engine: 'WHATSAPP_BAILEYS',
      status: 'SUCCESS',
      summary: optOutBilling
        ? `Cliente ${customer.name} marcado como Opt-Out (não receberá cobranças no WhatsApp).`
        : `Notificações da régua reativadas para ${customer.name}.`,
      durationMs: 15,
      sandbox: false,
      errorScreenshot: null,
      metadata: {
        customerId: customer.id,
        optOutBilling,
      },
    });

    res.json({ item: sanitizeCustomer(customer) });
  });

  // GET /api/billing/feedbacks
  router.get('/billing/feedbacks', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const feedbacks = (db.billingFeedbacks || [])
      .filter((f) => f.tenantId === tenantId)
      .slice()
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

    const optOutCustomers = db.customers
      .filter((c) => c.tenantId === tenantId && isCustomerNotDeleted(c) && Boolean(c.optOutBilling))
      .map((c) => ({
        id: c.id,
        name: c.name,
        whatsapp: c.whatsapp,
        optOutBillingAt: c.optOutBillingAt ?? null,
      }));

    const byCategory = {
      SINAL_TRAVANDO: 0,
      FINANCEIRO: 0,
      PRECO: 0,
      ATENDIMENTO: 0,
      OUTRO: 0,
    };
    for (const fb of feedbacks) {
      if (fb.category in byCategory) {
        byCategory[fb.category] += 1;
      }
    }

    res.json({
      feedbacks,
      optOutCustomers,
      stats: {
        totalFeedbacks: feedbacks.length,
        totalOptOuts: optOutCustomers.length,
        byCategory,
      },
    });
  });

  // POST /api/billing/feedbacks/insights
  router.post('/billing/feedbacks/insights', async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const result = await generateBillingFeedbackInsights(tenantId);
    res.json(result);
  });

  // =========================================================================
  // MERCADO PAGO & PAGBANK OAUTH CONNECTED ACCOUNTS (AUTHENTICATED INITIATION)
  // =========================================================================

  const handleMercadoPagoOAuthConnect = (req: AuthenticatedRequest, res: Response) => {
    const tenantId = req.auth!.tenantId;
    const userId = req.auth!.sub;
    const db = getDb();
    const creds = resolvePlatformCredentials(db);
    if (!creds.mpClientId) {
      res.status(400).json({
        error: 'Client ID do Mercado Pago não configurado pelo Super Administrador.',
      });
      return;
    }

    const baseOrigin = resolveRequestOrigin(req.get('host'), req.protocol);
    const redirectUri = `${baseOrigin}/api/gateway/mercadopago/callback`;
    const state = createOAuthState({
      tenantId,
      userId,
      provider: 'MERCADO_PAGO',
      redirectUri,
      baseOrigin,
    });

    const url = buildMercadoPagoAuthorizeUrl({
      clientId: creds.mpClientId,
      redirectUri,
      state,
    });

    res.json({ url, redirectUri, state });
  };

  router.get('/gateway/mercadopago/connect', handleMercadoPagoOAuthConnect);
  router.post('/gateway/mercadopago/connect', handleMercadoPagoOAuthConnect);
  router.get('/gateway/mercadopago/auth-url', handleMercadoPagoOAuthConnect);

  router.post('/gateway/mercadopago/disconnect', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const gateway = db.gateways.find(
      (g) => g.tenantId === tenantId && g.provider === 'MERCADO_PAGO',
    );
    if (!gateway) {
      res.status(404).json({ error: 'Gateway Mercado Pago não encontrado.' });
      return;
    }
    gateway.oauthConnected = false;
    gateway.oauthAccessTokenEnc = '';
    gateway.oauthRefreshTokenEnc = '';
    gateway.oauthTokenExpiresAt = undefined;
    gateway.oauthUserNickname = undefined;
    gateway.oauthUserEmail = undefined;
    gateway.oauthUserId = undefined;
    if (gateway.modoConexao === 'oauth' || !hasManualGatewayCredentials(gateway)) {
      gateway.modoConexao = undefined;
      gateway.active = false;
    }
    gateway.updatedAt = new Date().toISOString();
    persistStore();
    res.json({ ok: true });
  });

  const handlePagBankOAuthConnect = (req: AuthenticatedRequest, res: Response) => {
    const tenantId = req.auth!.tenantId;
    const userId = req.auth!.sub;
    const db = getDb();
    const creds = resolvePlatformCredentials(db);
    if (!creds.pagbankClientId) {
      res.status(400).json({
        error: 'Client ID do PagBank não configurado pelo Super Administrador.',
      });
      return;
    }

    const existingGw = db.gateways.find(
      (g) => g.tenantId === tenantId && g.provider === 'PAGBANK',
    );
    const baseOrigin = resolveRequestOrigin(req.get('host'), req.protocol);
    const redirectUri = `${baseOrigin}/api/gateway/pagbank/callback`;
    const state = createOAuthState({
      tenantId,
      userId,
      provider: 'PAGBANK',
      redirectUri,
      baseOrigin,
    });

    const url = buildPagBankAuthorizeUrl({
      clientId: creds.pagbankClientId,
      redirectUri,
      state,
      sandbox: Boolean(existingGw?.sandbox),
    });

    res.json({ url, redirectUri, state });
  };

  router.get('/gateway/pagbank/connect', handlePagBankOAuthConnect);
  router.post('/gateway/pagbank/connect', handlePagBankOAuthConnect);
  router.get('/gateway/pagbank/auth-url', handlePagBankOAuthConnect);

  router.post('/gateway/pagbank/disconnect', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    if (db.pagbankConnections) {
      const conn = db.pagbankConnections.find((c) => c.tenantId === tenantId);
      if (conn) {
        conn.isConnected = false;
        conn.accessTokenEnc = '';
        conn.refreshTokenEnc = '';
        conn.updatedAt = new Date().toISOString();
      }
    }
    const gateway = db.gateways.find((g) => g.tenantId === tenantId && g.provider === 'PAGBANK');
    if (gateway) {
      gateway.oauthConnected = false;
      gateway.oauthAccessTokenEnc = '';
      gateway.oauthRefreshTokenEnc = '';
      gateway.oauthTokenExpiresAt = undefined;
      gateway.oauthUserNickname = undefined;
      gateway.oauthUserEmail = undefined;
      gateway.oauthUserId = undefined;
      if (gateway.modoConexao === 'oauth' || !hasManualGatewayCredentials(gateway)) {
        gateway.modoConexao = undefined;
        gateway.active = false;
      }
      gateway.updatedAt = new Date().toISOString();
    }
    persistStore();
    res.json({ ok: true });
  });

  // =========================================================================
  // GATEWAYS PIX (4)
  // =========================================================================

  // GET /api/gateways
  router.get('/gateways', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const items = db.gateways.filter((g) => g.tenantId === tenantId).map(sanitizeGateway);
    res.json({
      items,
      supportedProviders: Object.entries(PIX_PROVIDER_META).map(([provider, meta]) => ({
        provider,
        ...meta,
      })),
    });
  });

  // POST /api/gateways
  router.post('/gateways', async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const provider = String(req.body?.provider || '').toUpperCase() as PixProvider;

    if (!VALID_PROVIDERS.has(provider)) {
      res.status(400).json({ error: 'Provedor Pix inválido.' });
      return;
    }

    const existing = db.gateways.find(
      (g) => g.tenantId === tenantId && g.provider === provider,
    );
    const tenantGateways = db.gateways.filter((g) => g.tenantId === tenantId);

    if (!existing && tenantGateways.length >= 8) {
      res.status(400).json({ error: 'Limite máximo de 8 gateways Pix por tenant atingido.' });
      return;
    }

    const label = String(req.body?.label || PIX_PROVIDER_META[provider].name).trim();
    const sandbox = req.body?.sandbox !== undefined ? Boolean(req.body.sandbox) : true;
    const active = req.body?.active !== undefined ? Boolean(req.body.active) : true;
    const apiKey = String(req.body?.apiKey || '');
    const clientId = String(req.body?.clientId || '');
    const clientSecret = String(req.body?.clientSecret || '');
    const webhookSecret = String(req.body?.webhookSecret || '');
    const certificateData = String(req.body?.certificateData || '');
    const certificatePassword = String(req.body?.certificatePassword || '');
    const pixKey = String(req.body?.pixKey || '').trim();
    const customBrCodePath = String(req.body?.customBrCodePath || '').trim();
    const customTxidPath = String(req.body?.customTxidPath || '').trim();

    let customApiUrl = String(req.body?.customApiUrl || '').trim();
    if (customApiUrl) {
      const ssrf = await validatePublicHttpsUrl(customApiUrl);
      if (!ssrf.valid || !ssrf.normalizedUrl) {
        res.status(400).json({ error: `URL de API Pix inválida: ${ssrf.error}` });
        return;
      }
      customApiUrl = ssrf.normalizedUrl;
    }

    const rawFallbackCpf = String(req.body?.fallbackCpfCnpj || '').trim();
    let fallbackCpfCnpj = '';
    if (rawFallbackCpf) {
      fallbackCpfCnpj = normalizeCpfCnpj(rawFallbackCpf);
      if (!fallbackCpfCnpj) {
        res.status(400).json({
          error: 'CPF/CNPJ de contingência inválido. Informe 11 dígitos (CPF) ou 14 dígitos (CNPJ).',
        });
        return;
      }
    }

    const now = new Date().toISOString();
    const isOAuthManagedProvider = provider === 'MERCADO_PAGO' || provider === 'PAGBANK';
    const hasNewManualApiKey = Boolean(apiKey && apiKey !== '••••••••');

    if (existing) {
      const nextApiKeyEnc = hasNewManualApiKey ? encryptSecret(apiKey) : existing.apiKeyEnc;
      const nextClientIdEnc = isOAuthManagedProvider
        ? ''
        : clientId && clientId !== '••••••••'
          ? encryptSecret(clientId)
          : existing.clientIdEnc;
      const nextClientSecretEnc = isOAuthManagedProvider
        ? ''
        : clientSecret && clientSecret !== '••••••••'
          ? encryptSecret(clientSecret)
          : existing.clientSecretEnc;
      const nextCertEnc =
        certificateData && certificateData !== '••••••••'
          ? encryptSecret(certificateData)
          : existing.certificateEnc;

      const switchingToManual = isOAuthManagedProvider && hasNewManualApiKey;
      const nextModoConexao: 'oauth' | 'manual' | undefined = switchingToManual
        ? 'manual'
        : existing.modoConexao ||
          (existing.oauthConnected
            ? 'oauth'
            : isRealGatewaySecret(nextApiKeyEnc)
              ? 'manual'
              : undefined);
      const nextOAuthConnected = switchingToManual ? false : Boolean(existing.oauthConnected);

      if (!sandbox && active) {
        if (provider === 'MERCADO_PAGO') {
          const tokenToValidate =
            nextModoConexao === 'oauth' && nextOAuthConnected
              ? decryptSecret(existing.oauthAccessTokenEnc || '')
              : decryptSecret(nextApiKeyEnc);
          const mpCheck = validateMercadoPagoProductionToken(tokenToValidate);
          if (!mpCheck.valid) {
            res.status(400).json({ error: mpCheck.error });
            return;
          }
        }
        const candidate: GatewayConfig = {
          ...existing,
          sandbox,
          active,
          modoConexao: nextModoConexao,
          oauthConnected: nextOAuthConnected,
          oauthAccessTokenEnc: switchingToManual ? '' : existing.oauthAccessTokenEnc,
          oauthRefreshTokenEnc: switchingToManual ? '' : existing.oauthRefreshTokenEnc,
          apiKeyEnc: nextApiKeyEnc,
          clientIdEnc: nextClientIdEnc,
          clientSecretEnc: nextClientSecretEnc,
          certificateEnc: nextCertEnc,
          customApiUrl: customApiUrl || undefined,
        };
        const sanitizedCandidate = sanitizeGateway(candidate);
        if (sanitizedCandidate.connectionMode === 'NONE') {
          res.status(400).json({
            error:
              'Para ativar o Modo Produção, informe um Token / API Key válido ou conecte via Zero Configuração (OAuth).',
          });
          return;
        }
      }

      if (switchingToManual) {
        existing.oauthConnected = false;
        existing.oauthAccessTokenEnc = '';
        existing.oauthRefreshTokenEnc = '';
        existing.oauthTokenExpiresAt = undefined;
        existing.oauthUserNickname = undefined;
        existing.oauthUserEmail = undefined;
        existing.oauthUserId = undefined;
        if (provider === 'PAGBANK' && db.pagbankConnections) {
          const pbkConn = db.pagbankConnections.find((c) => c.tenantId === tenantId);
          if (pbkConn) {
            pbkConn.isConnected = false;
            pbkConn.accessTokenEnc = '';
            pbkConn.refreshTokenEnc = '';
            pbkConn.updatedAt = now;
          }
        }
      }

      existing.label = label;
      existing.sandbox = sandbox;
      existing.active = active;
      existing.modoConexao = nextModoConexao;
      existing.apiKeyEnc = nextApiKeyEnc;
      existing.clientIdEnc = nextClientIdEnc;
      existing.clientSecretEnc = nextClientSecretEnc;
      if (webhookSecret && webhookSecret !== '••••••••') {
        existing.webhookSecretEnc = encryptSecret(webhookSecret);
      }
      existing.certificateEnc = nextCertEnc;
      if (certificatePassword && certificatePassword !== '••••••••') {
        existing.certificatePasswordEnc = encryptSecret(certificatePassword);
      }
      existing.pixKey = pixKey || undefined;
      existing.customApiUrl = customApiUrl || undefined;
      existing.customBrCodePath = customBrCodePath || undefined;
      existing.customTxidPath = customTxidPath || undefined;
      existing.fallbackCpfCnpj = fallbackCpfCnpj || undefined;
      existing.updatedAt = now;
      persistStore();
      res.json({ item: sanitizeGateway(existing) });
      return;
    }

    const initialApiKeyEnc = encryptSecret(apiKey);
    const created: GatewayConfig = {
      id: newId('gtw'),
      tenantId,
      provider,
      label,
      sandbox,
      active,
      modoConexao: isRealGatewaySecret(initialApiKeyEnc) ? 'manual' : undefined,
      apiKeyEnc: initialApiKeyEnc,
      clientIdEnc: isOAuthManagedProvider ? '' : encryptSecret(clientId),
      clientSecretEnc: isOAuthManagedProvider ? '' : encryptSecret(clientSecret),
      webhookSecretEnc: encryptSecret(webhookSecret),
      certificateEnc: certificateData ? encryptSecret(certificateData) : undefined,
      certificatePasswordEnc: certificatePassword ? encryptSecret(certificatePassword) : undefined,
      pixKey: pixKey || undefined,
      customApiUrl: customApiUrl || undefined,
      customBrCodePath: customBrCodePath || undefined,
      customTxidPath: customTxidPath || undefined,
      fallbackCpfCnpj: fallbackCpfCnpj || undefined,
      createdAt: now,
      updatedAt: now,
    };

    if (!sandbox && active) {
      if (provider === 'MERCADO_PAGO') {
        const mpCheck = validateMercadoPagoProductionToken(apiKey);
        if (!mpCheck.valid) {
          res.status(400).json({ error: mpCheck.error });
          return;
        }
      }
      if (sanitizeGateway(created).connectionMode === 'NONE') {
        res.status(400).json({
          error:
            'Para ativar o Modo Produção, informe um Token / API Key válido ou conecte via Zero Configuração (OAuth).',
        });
        return;
      }
    }

    db.gateways.push(created);
    persistStore();
    res.status(201).json({ item: sanitizeGateway(created) });
  });

  // PUT /api/gateways/:id
  router.put('/gateways/:id', async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const gateway = db.gateways.find((g) => g.id === req.params.id && g.tenantId === tenantId);

    if (!gateway) {
      res.status(404).json({ error: 'Gateway não encontrado.' });
      return;
    }

    let nextCustomApiUrl = gateway.customApiUrl;
    if (req.body?.customApiUrl !== undefined) {
      const nextUrl = String(req.body.customApiUrl || '').trim();
      if (nextUrl) {
        const ssrf = await validatePublicHttpsUrl(nextUrl);
        if (!ssrf.valid || !ssrf.normalizedUrl) {
          res.status(400).json({ error: `URL de API Pix inválida: ${ssrf.error}` });
          return;
        }
        nextCustomApiUrl = ssrf.normalizedUrl;
      } else {
        nextCustomApiUrl = undefined;
      }
    }

    let nextFallbackCpf = gateway.fallbackCpfCnpj;
    if (req.body?.fallbackCpfCnpj !== undefined) {
      const rawCpf = String(req.body.fallbackCpfCnpj || '').trim();
      if (rawCpf) {
        const normalized = normalizeCpfCnpj(rawCpf);
        if (!normalized) {
          res.status(400).json({
            error: 'CPF/CNPJ de contingência inválido. Informe 11 dígitos (CPF) ou 14 dígitos (CNPJ).',
          });
          return;
        }
        nextFallbackCpf = normalized;
      } else {
        nextFallbackCpf = undefined;
      }
    }

    const isOAuthManagedProvider =
      gateway.provider === 'MERCADO_PAGO' || gateway.provider === 'PAGBANK';
    const hasNewManualApiKey = Boolean(req.body?.apiKey && req.body.apiKey !== '••••••••');
    const switchingToManual = isOAuthManagedProvider && hasNewManualApiKey;

    const nextSandbox =
      req.body?.sandbox !== undefined ? Boolean(req.body.sandbox) : gateway.sandbox;
    const nextActive =
      req.body?.active !== undefined ? Boolean(req.body.active) : gateway.active;
    const nextApiKeyEnc = hasNewManualApiKey
      ? encryptSecret(String(req.body.apiKey))
      : gateway.apiKeyEnc;
    const nextClientIdEnc = isOAuthManagedProvider
      ? ''
      : req.body?.clientId && req.body.clientId !== '••••••••'
        ? encryptSecret(String(req.body.clientId))
        : gateway.clientIdEnc;
    const nextClientSecretEnc = isOAuthManagedProvider
      ? ''
      : req.body?.clientSecret && req.body.clientSecret !== '••••••••'
        ? encryptSecret(String(req.body.clientSecret))
        : gateway.clientSecretEnc;
    const nextCertificateEnc =
      req.body?.certificateData && req.body.certificateData !== '••••••••'
        ? encryptSecret(String(req.body.certificateData))
        : gateway.certificateEnc;

    const nextModoConexao: 'oauth' | 'manual' | undefined = switchingToManual
      ? 'manual'
      : gateway.modoConexao ||
        (gateway.oauthConnected
          ? 'oauth'
          : isRealGatewaySecret(nextApiKeyEnc)
            ? 'manual'
            : undefined);
    const nextOAuthConnected = switchingToManual ? false : Boolean(gateway.oauthConnected);

    if (!nextSandbox && nextActive) {
      if (gateway.provider === 'MERCADO_PAGO') {
        const tokenToValidate =
          nextModoConexao === 'oauth' && nextOAuthConnected
            ? decryptSecret(gateway.oauthAccessTokenEnc || '')
            : decryptSecret(nextApiKeyEnc);
        const mpCheck = validateMercadoPagoProductionToken(tokenToValidate);
        if (!mpCheck.valid) {
          res.status(400).json({ error: mpCheck.error });
          return;
        }
      }
      const candidate: GatewayConfig = {
        ...gateway,
        sandbox: nextSandbox,
        active: nextActive,
        modoConexao: nextModoConexao,
        oauthConnected: nextOAuthConnected,
        oauthAccessTokenEnc: switchingToManual ? '' : gateway.oauthAccessTokenEnc,
        oauthRefreshTokenEnc: switchingToManual ? '' : gateway.oauthRefreshTokenEnc,
        apiKeyEnc: nextApiKeyEnc,
        clientIdEnc: nextClientIdEnc,
        clientSecretEnc: nextClientSecretEnc,
        certificateEnc: nextCertificateEnc,
        customApiUrl: nextCustomApiUrl,
      };
      if (sanitizeGateway(candidate).connectionMode === 'NONE') {
        res.status(400).json({
          error:
            'Para ativar o Modo Produção, informe um Token / API Key válido ou conecte via Zero Configuração (OAuth).',
        });
        return;
      }
    }

    const now = new Date().toISOString();
    if (switchingToManual) {
      gateway.oauthConnected = false;
      gateway.oauthAccessTokenEnc = '';
      gateway.oauthRefreshTokenEnc = '';
      gateway.oauthTokenExpiresAt = undefined;
      gateway.oauthUserNickname = undefined;
      gateway.oauthUserEmail = undefined;
      gateway.oauthUserId = undefined;
      if (gateway.provider === 'PAGBANK' && db.pagbankConnections) {
        const pbkConn = db.pagbankConnections.find((c) => c.tenantId === tenantId);
        if (pbkConn) {
          pbkConn.isConnected = false;
          pbkConn.accessTokenEnc = '';
          pbkConn.refreshTokenEnc = '';
          pbkConn.updatedAt = now;
        }
      }
    }

    if (req.body?.label !== undefined) gateway.label = String(req.body.label).trim() || gateway.label;
    gateway.sandbox = nextSandbox;
    gateway.active = nextActive;
    gateway.modoConexao = nextModoConexao;
    gateway.customApiUrl = nextCustomApiUrl;
    gateway.fallbackCpfCnpj = nextFallbackCpf;
    if (req.body?.pixKey !== undefined) gateway.pixKey = String(req.body.pixKey).trim() || undefined;
    if (req.body?.customBrCodePath !== undefined) {
      gateway.customBrCodePath = String(req.body.customBrCodePath).trim() || undefined;
    }
    if (req.body?.customTxidPath !== undefined) {
      gateway.customTxidPath = String(req.body.customTxidPath).trim() || undefined;
    }
    gateway.apiKeyEnc = nextApiKeyEnc;
    gateway.clientIdEnc = nextClientIdEnc;
    gateway.clientSecretEnc = nextClientSecretEnc;
    if (req.body?.webhookSecret && req.body.webhookSecret !== '••••••••') {
      gateway.webhookSecretEnc = encryptSecret(String(req.body.webhookSecret));
    }
    gateway.certificateEnc = nextCertificateEnc;
    if (req.body?.certificatePassword && req.body.certificatePassword !== '••••••••') {
      gateway.certificatePasswordEnc = encryptSecret(String(req.body.certificatePassword));
    }

    gateway.updatedAt = now;
    persistStore();
    res.json({ item: sanitizeGateway(gateway) });
  });

  // POST /api/gateways/:id/verify-connection
  router.post('/gateways/:id/verify-connection', async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const gateway = db.gateways.find((g) => g.id === req.params.id && g.tenantId === tenantId);
    if (!gateway) {
      res.status(404).json({ error: 'Gateway não encontrado.' });
      return;
    }

    const sanitizedBefore = sanitizeGateway(gateway);
    if (gateway.sandbox) {
      res.json({
        ok: true,
        connectionStatus: sanitizedBefore.connectionStatus,
        message: 'Gateway configurado em Modo Sandbox (simulação local).',
        item: sanitizedBefore,
      });
      return;
    }

    if (sanitizedBefore.connectionMode === 'NONE') {
      res.status(400).json({
        error: 'Nenhuma credencial real de Produção ou OAuth encontrada para este gateway.',
      });
      return;
    }

    try {
      if (gateway.provider === 'MERCADO_PAGO') {
        let token = await ensureFreshGatewayAccessToken(gateway, false);
        if (!token) {
          throw new Error('Token do Mercado Pago ausente.');
        }
        let resp = await fetch('https://api.mercadopago.com/users/me', {
          signal: AbortSignal.timeout(8000),
          headers: { Authorization: `Bearer ${token}` },
        });
        if (resp.status === 401 && sanitizedBefore.connectionMode === 'OAUTH' && gateway.oauthRefreshTokenEnc) {
          token = await ensureFreshGatewayAccessToken(gateway, true);
          resp = await fetch('https://api.mercadopago.com/users/me', {
            signal: AbortSignal.timeout(8000),
            headers: { Authorization: `Bearer ${token}` },
          });
        }
        const json = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
        if (!resp.ok || !json?.id) {
          throw new Error(
            String(json?.message || `Mercado Pago recusou a credencial (HTTP ${resp.status}).`),
          );
        }
        if (json.email || (sanitizedBefore.connectionMode === 'OAUTH' && json.nickname)) {
          if (sanitizedBefore.connectionMode === 'OAUTH' && json.nickname) {
            gateway.oauthUserNickname = String(json.nickname);
          }
          if (json.email) {
            gateway.oauthUserEmail = String(json.email).trim().toLowerCase();
          }
          gateway.updatedAt = new Date().toISOString();
          persistStore();
        }
        res.json({
          ok: true,
          connectionStatus: 'PRODUCTION_CONNECTED',
          message: `Conexão validada em Produção (${String(json.nickname || json.id)}).`,
          item: sanitizeGateway(gateway),
        });
        return;
      }

      if (gateway.provider === 'PAGBANK') {
        let token = await ensureFreshGatewayAccessToken(gateway, false);
        if (!token) {
          throw new Error('Token do PagBank ausente.');
        }
        let resp = await fetch('https://api.pagseguro.com/orders?reference_id=__ping__', {
          signal: AbortSignal.timeout(8000),
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        });
        if (resp.status === 401 && sanitizedBefore.hasRefreshToken) {
          token = await ensureFreshGatewayAccessToken(gateway, true);
          resp = await fetch('https://api.pagseguro.com/orders?reference_id=__ping__', {
            signal: AbortSignal.timeout(8000),
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          });
        }
        if (resp.status === 401 || resp.status === 403) {
          throw new Error(`Token PagBank inválido ou expirado (HTTP ${resp.status}).`);
        }
        res.json({
          ok: true,
          connectionStatus: 'PRODUCTION_CONNECTED',
          message: 'Conexão PagBank validada em Modo Produção (Real).',
          item: sanitizeGateway(gateway),
        });
        return;
      }

      res.json({
        ok: true,
        connectionStatus: sanitizedBefore.connectionStatus,
        message: 'Credenciais de Produção armazenadas e prontas para emissão.',
        item: sanitizedBefore,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Falha ao validar conexão com o gateway.',
      });
    }
  });

  // DELETE /api/gateways/:id
  router.delete('/gateways/:id', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const idx = db.gateways.findIndex((g) => g.id === req.params.id && g.tenantId === tenantId);
    if (idx === -1) {
      res.status(404).json({ error: 'Gateway não encontrado.' });
      return;
    }
    db.gateways.splice(idx, 1);
    persistStore();
    res.json({ deleted: true });
  });

  // POST /api/gateways/:id/test-pix
  router.post('/gateways/:id/test-pix', async (req: AuthenticatedRequest, res) => {
    const start = Date.now();
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const tenant = db.tenants.find((t) => t.id === tenantId)!;
    const gateway = db.gateways.find((g) => g.id === req.params.id && g.tenantId === tenantId);

    if (!gateway) {
      res.status(404).json({ error: 'Gateway não encontrado.' });
      return;
    }

    const amountCents = 100; // R$ 1,00
    const host = req.get('host');
    const webhookUrl = host
      ? `${req.protocol}://${host}/api/webhooks/pix/${tenantId}/${gateway.provider}`
      : undefined;

    let generated;
    try {
      generated = await getPaymentGatewayStrategy(gateway.provider).gerarCobranca({
        gateway,
        amountCents,
        merchantName: tenant.name,
        description: `Validação Pix R$ 1,00 - ${gateway.label}`,
        customerName: tenant.name,
        customerId: tenant.id,
        webhookUrl,
        txidPrefix: 'TST',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Falha ao testar geração de Pix.';
      addIntegrationLog({
        tenantId,
        action: 'TEST_PIX_GATEWAY',
        engine: `PIX_${gateway.provider}`,
        status: 'ERROR',
        summary: `Teste Pix R$ 1,00 falhou em ${gateway.label}: ${msg}`,
        durationMs: Date.now() - start,
        sandbox: gateway.sandbox,
        errorScreenshot: null,
        metadata: { gatewayId: gateway.id, provider: gateway.provider },
      });
      res.status(400).json({ error: msg });
      return;
    }

    const charge: PixCharge = {
      id: newId('pix'),
      tenantId,
      gatewayId: gateway.id,
      provider: gateway.provider,
      customerId: null,
      description: `Validação Pix R$ 1,00 - ${gateway.label}`,
      chargeToken: crypto.randomBytes(12).toString('hex'),
      txid: generated.txid,
      providerReferenceId: generated.providerReferenceId,
      amountCents,
      brCode: generated.brCode,
      qrCodeDataUrl: generated.qrCodeDataUrl,
      status: 'PENDING' as const,
      sandbox: gateway.sandbox,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      paidAt: null,
      createdAt: new Date().toISOString(),
    };

    db.pixCharges.unshift(charge);
    persistStore();

    addIntegrationLog({
      tenantId,
      action: 'TEST_PIX_GATEWAY',
      engine: `PIX_${gateway.provider}`,
      status: gateway.sandbox ? 'SANDBOX' : 'SUCCESS',
      summary: `${generated.message} (${generated.txid})`,
      durationMs: Math.max(58, Date.now() - start),
      sandbox: gateway.sandbox,
      errorScreenshot: null,
      metadata: {
        gatewayId: gateway.id,
        provider: gateway.provider,
        txid: generated.txid,
        liveApiCalled: generated.liveApiCalled,
      },
    });

    res.json({ charge, gatewayLabel: gateway.label });
  });

  // =========================================================================
  // WHATSAPP & INVOICES (3)
  // =========================================================================

  // GET /api/invoices
  router.get('/invoices', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const statusFilter = String(req.query.status || 'ALL').toUpperCase();
    const rawPage = Number.parseInt(String(req.query.page || '1'), 10);
    const rawLimit = Number.parseInt(String(req.query.limit || (req.query.page ? '50' : '200')), 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, rawLimit)) : 50;

    const db = getDb();
    const planMap = new Map(db.plans.filter((p) => p.tenantId === tenantId).map((p) => [p.id, p.name]));

    const tenantInvoices = db.invoices.filter((inv) => inv.tenantId === tenantId);
    let paidTotalCents = 0;
    let pendingTotalCents = 0;
    for (const inv of tenantInvoices) {
      if (inv.status === 'PAID') paidTotalCents += inv.amountCents;
      else if (inv.status === 'PENDING') pendingTotalCents += inv.amountCents;
    }

    const filtered =
      statusFilter !== 'ALL'
        ? tenantInvoices.filter((inv) => inv.status === statusFilter)
        : tenantInvoices;

    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Number.isFinite(rawPage) ? Math.min(totalPages, Math.max(1, rawPage)) : 1;
    const startIdx = (page - 1) * limit;

    res.json({
      items: filtered.slice(startIdx, startIdx + limit).map((inv) => ({
        ...inv,
        qrCodeDataUrl: '',
        planName: planMap.get(inv.planId) || 'Mensal',
      })),
      total,
      page,
      limit,
      totalPages,
      paidTotalCents,
      pendingTotalCents,
      totalCount: tenantInvoices.length,
    });
  });

  // POST /api/invoices (Create manual invoice)
  router.post('/invoices', async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const { customerId, planId, amountCents, dueDate, sendWhatsapp, notes } = req.body || {};
    if (!customerId || !String(customerId).trim()) {
      res.status(400).json({ error: 'Informe o cliente para gerar a fatura.' });
      return;
    }

    const host = req.get('host');
    const baseHostUrl = host ? `${req.protocol}://${host}` : undefined;

    try {
      const result = await createManualInvoice({
        tenantId,
        customerId: String(customerId).trim(),
        planId: planId ? String(planId).trim() : undefined,
        amountCents: typeof amountCents === 'number' ? amountCents : undefined,
        dueDate: dueDate ? String(dueDate).trim() : undefined,
        sendWhatsapp: sendWhatsapp !== false,
        notes: notes ? String(notes).trim() : undefined,
        baseHostUrl,
      });

      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Falha ao criar fatura.' });
    }
  });

  // POST /api/invoices/bulk-mark-paid
  router.post('/invoices/bulk-mark-paid', async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const rawIds: unknown[] = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids = rawIds.map((item) => String(item || '').trim()).filter(Boolean);
    const { paymentMethod, renewCustomer, sendWhatsappReceipt, notes } = req.body || {};

    if (ids.length === 0) {
      res.status(400).json({ error: 'Nenhuma fatura selecionada para baixa manual.' });
      return;
    }

    let successCount = 0;
    const results = [];

    for (const invoiceId of ids) {
      const resSingle = await markInvoiceAsPaidManually({
        tenantId,
        invoiceId,
        paymentMethod: paymentMethod ? String(paymentMethod).trim() : undefined,
        renewCustomer: renewCustomer !== false,
        sendWhatsappReceipt: sendWhatsappReceipt !== false,
        notes: notes ? String(notes).trim() : undefined,
      });
      results.push({ id: invoiceId, ...resSingle });
      if (resSingle.ok) successCount += 1;
    }

    res.json({
      ok: true,
      totalCount: ids.length,
      successCount,
      results,
      message: `${successCount} de ${ids.length} fatura(s) marcada(s) como paga(s).`,
    });
  });

  // POST /api/invoices/:id/mark-paid
  router.post('/invoices/:id/mark-paid', async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const invoiceId = String(req.params.id || '').trim();
    const { paymentMethod, renewCustomer, sendWhatsappReceipt, notes } = req.body || {};

    try {
      const result = await markInvoiceAsPaidManually({
        tenantId,
        invoiceId,
        paymentMethod: paymentMethod ? String(paymentMethod).trim() : undefined,
        renewCustomer: renewCustomer !== false,
        sendWhatsappReceipt: sendWhatsappReceipt !== false,
        notes: notes ? String(notes).trim() : undefined,
      });

      if (!result.ok) {
        res.status(400).json({ error: result.message });
        return;
      }

      res.json(result);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Erro ao marcar fatura como paga.',
      });
    }
  });

  // POST /api/invoices/:id/send-whatsapp
  router.post('/invoices/:id/send-whatsapp', async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const invoiceId = String(req.params.id || '').trim();
    const host = req.get('host');
    const baseHostUrl = host ? `${req.protocol}://${host}` : undefined;

    try {
      const result = await sendInvoiceViaWhatsapp({
        tenantId,
        invoiceId,
        baseHostUrl,
      });

      if (!result.ok) {
        res.status(400).json({ error: result.message, whatsappSent: false });
        return;
      }

      res.json(result);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Erro ao enviar fatura pelo WhatsApp.',
        whatsappSent: false,
      });
    }
  });

  // POST /api/invoices/:id/cancel
  router.post('/invoices/:id/cancel', async (req: AuthenticatedRequest, res) => {
    const startedAt = Date.now();
    const tenantId = req.auth!.tenantId;
    const invoiceId = String(req.params.id || '').trim();
    const sendWhatsapp = req.body?.sendWhatsapp !== false;
    const db = getDb();

    const inv = db.invoices.find((item) => item.id === invoiceId && item.tenantId === tenantId);
    if (!inv) {
      res.status(404).json({ error: 'Fatura não encontrada.' });
      return;
    }
    if (inv.status === 'PAID') {
      res.status(400).json({ error: 'Não é possível cancelar uma fatura já paga.' });
      return;
    }
    if (inv.status === 'CANCELED') {
      res.status(400).json({ error: 'Esta fatura já foi cancelada.' });
      return;
    }

    const nowIso = new Date().toISOString();
    inv.status = 'CANCELED';
    inv.updatedAt = nowIso;

    for (const ch of db.pixCharges) {
      if (
        ch.tenantId === tenantId &&
        (ch.id === inv.pixChargeId || (inv.txid && ch.txid === inv.txid)) &&
        ch.status === 'PENDING'
      ) {
        ch.status = 'CANCELED';
      }
    }

    persistStore();

    const plan = db.plans.find((p) => p.id === inv.planId && p.tenantId === tenantId);
    const customer = db.customers.find((c) => c.id === inv.customerId && c.tenantId === tenantId);
    let whatsappDelivered = false;
    let whatsappReason = sendWhatsapp ? 'WhatsApp Baileys não conectado.' : 'Aviso desmarcado pelo operador.';

    if (sendWhatsapp) {
      const rawPhone = String(customer?.whatsapp || '').replace(/\D/g, '');
      const normalizedPhone = normalizeBrWhatsapp(rawPhone) || rawPhone;
      if (!normalizedPhone || normalizedPhone.length < 10) {
        whatsappReason = 'Cliente sem número de WhatsApp válido cadastrado.';
      } else if (isBaileysConnected(tenantId)) {
        const wpp = ensureTenantWhatsappConfig(tenantId);
        const supportInfo = resolvePlatformSupportPublicInfo(db);
        const supportWhatsappSource =
          (wpp.humanAgentWhatsapp || '').trim() ||
          (db.platformSupport?.supportWhatsapp || '').trim() ||
          supportInfo.whatsappDigits;
        const messageText = formatInvoiceCanceledMessage({
          template: wpp.invoiceCanceledTemplate,
          customerName: inv.customerName || customer?.name || 'Cliente',
          planName: plan?.name || 'Mensal',
          amountCents: inv.amountCents,
          dueDateIso: inv.dueDate,
          supportWhatsapp: supportWhatsappSource,
        });
        const delivery = await sendBaileysText(
          tenantId,
          normalizedPhone,
          messageText,
          wpp.antiBanLevel || 'REINFORCED',
        );
        whatsappDelivered = delivery.delivered;
        whatsappReason = delivery.reason;
      }
    }

    addIntegrationLog({
      tenantId,
      action: 'INVOICE_CANCELED',
      engine: 'PIX_BILLING',
      status: 'SUCCESS',
      summary: `Fatura ${inv.txid} (${inv.customerName}) cancelada.${sendWhatsapp ? (whatsappDelivered ? ' Aviso enviado no WhatsApp.' : ` WhatsApp não enviado (${whatsappReason}).`) : ''}`,
      durationMs: Math.max(15, Date.now() - startedAt),
      sandbox: false,
      errorScreenshot: null,
      metadata: {
        invoiceId: inv.id,
        txid: inv.txid,
        sendWhatsapp,
        whatsappDelivered,
      },
    });

    res.json({
      invoice: {
        ...inv,
        planName: plan?.name || 'Mensal',
      },
      whatsappSent: whatsappDelivered,
      whatsappReason,
    });
  });

  // DELETE /api/invoices/bulk (must stay before /invoices/:id)
  router.delete('/invoices/bulk', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const filter = req.body?.filter ? String(req.body.filter).toUpperCase().trim() : '';
    const rawIds: unknown[] = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids = rawIds.map((item) => String(item || '').trim()).filter(Boolean);

    const allowedFilters = ['CANCELED_EXPIRED', 'PENDING', 'PAID', 'TEST'];
    if (ids.length === 0 && !allowedFilters.includes(filter)) {
      res.status(400).json({
        error: 'Informe um filtro de limpeza válido ou selecione as faturas para excluir.',
      });
      return;
    }

    const db = getDb();
    const idSet = new Set(ids);

    const toDelete = db.invoices.filter((inv) => {
      if (inv.tenantId !== tenantId) return false;
      if (idSet.size > 0) return idSet.has(inv.id);
      if (filter === 'CANCELED_EXPIRED') return inv.status === 'CANCELED' || inv.status === 'EXPIRED';
      if (filter === 'PENDING') return inv.status === 'PENDING';
      if (filter === 'PAID') return inv.status === 'PAID';
      if (filter === 'TEST') return inv.customerName.toLowerCase().includes('teste');
      return false;
    });

    if (toDelete.length === 0) {
      res.json({ deletedCount: 0 });
      return;
    }

    const deletedInvoiceIds = new Set(toDelete.map((i) => i.id));
    const candidateChargeIds = new Set(
      toDelete.map((i) => i.pixChargeId).filter((v): v is string => Boolean(v)),
    );
    const candidateTxids = new Set(toDelete.map((i) => i.txid).filter(Boolean));

    db.invoices = db.invoices.filter((inv) => !deletedInvoiceIds.has(inv.id));

    const stillReferencedChargeIds = new Set<string>();
    const stillReferencedTxids = new Set<string>();
    for (const inv of db.invoices) {
      if (inv.tenantId === tenantId) {
        if (inv.pixChargeId) stillReferencedChargeIds.add(inv.pixChargeId);
        if (inv.txid) stillReferencedTxids.add(inv.txid);
      }
    }
    for (const ord of db.storeOrders) {
      if (ord.tenantId === tenantId) {
        if (ord.pixChargeId) stillReferencedChargeIds.add(ord.pixChargeId);
        if (ord.txid) stillReferencedTxids.add(ord.txid);
      }
    }

    db.pixCharges = db.pixCharges.filter((ch) => {
      if (ch.tenantId !== tenantId) return true;
      const matchesDeleted =
        candidateChargeIds.has(ch.id) || (ch.txid && candidateTxids.has(ch.txid));
      if (!matchesDeleted) return true;
      const stillUsed =
        stillReferencedChargeIds.has(ch.id) || (ch.txid && stillReferencedTxids.has(ch.txid));
      return Boolean(stillUsed);
    });

    persistStore();
    addIntegrationLog({
      tenantId,
      action: 'INVOICES_BULK_DELETED',
      engine: 'PIX_BILLING',
      status: 'SUCCESS',
      summary: `${toDelete.length} fatura(s) removida(s) em lote (${idSet.size > 0 ? 'seleção manual' : filter}).`,
      durationMs: 20,
      sandbox: false,
      errorScreenshot: null,
      metadata: {
        deletedCount: toDelete.length,
        filter: idSet.size > 0 ? 'SELECTED_IDS' : filter,
      },
    });

    res.json({ deletedCount: toDelete.length });
  });

  // DELETE /api/invoices/:id
  router.delete('/invoices/:id', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const invoiceId = String(req.params.id || '').trim();
    const db = getDb();

    const targetIndex = db.invoices.findIndex(
      (inv) => inv.id === invoiceId && inv.tenantId === tenantId,
    );
    if (targetIndex === -1) {
      res.status(404).json({ error: 'Fatura não encontrada.' });
      return;
    }

    const [removed] = db.invoices.splice(targetIndex, 1);

    const stillUsedCharge =
      (removed.pixChargeId &&
        (db.invoices.some((i) => i.tenantId === tenantId && i.pixChargeId === removed.pixChargeId) ||
          db.storeOrders.some((o) => o.tenantId === tenantId && o.pixChargeId === removed.pixChargeId))) ||
      (removed.txid &&
        (db.invoices.some((i) => i.tenantId === tenantId && i.txid === removed.txid) ||
          db.storeOrders.some((o) => o.tenantId === tenantId && o.txid === removed.txid)));

    if (!stillUsedCharge) {
      db.pixCharges = db.pixCharges.filter((ch) => {
        if (ch.tenantId !== tenantId) return true;
        if (removed.pixChargeId && ch.id === removed.pixChargeId) return false;
        if (removed.txid && ch.txid === removed.txid) return false;
        return true;
      });
    }

    persistStore();
    addIntegrationLog({
      tenantId,
      action: 'INVOICE_DELETED',
      engine: 'PIX_BILLING',
      status: 'SUCCESS',
      summary: `Fatura ${removed.txid} (${removed.customerName}) excluída individualmente.`,
      durationMs: 12,
      sandbox: false,
      errorScreenshot: null,
      metadata: { invoiceId: removed.id, txid: removed.txid },
    });

    res.json({ deleted: true, id: invoiceId });
  });

  // GET /api/whatsapp/baileys/status
  router.get('/whatsapp/baileys/status', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    res.json({ session: getBaileysSessionStatus(tenantId) });
  });

  // GET /api/whatsapp/baileys/sessions
  router.get('/whatsapp/baileys/sessions', (req: AuthenticatedRequest, res) => {
    const sessions = listBaileysSessionsSnapshot(req.auth!.tenantId, req.auth!.role === 'SUPER_ADMIN');
    res.json({ sessions });
  });

  // POST /api/whatsapp/baileys/connect
  router.post('/whatsapp/baileys/connect', async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const pairingPhone = req.body?.pairingPhone ? String(req.body.pairingPhone) : undefined;
    const forceNew = Boolean(req.body?.forceNew);

    try {
      const session = await connectBaileysSession(tenantId, { pairingPhone, forceNew });
      res.json({ session });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Erro ao iniciar sessão WhatsApp (Baileys).',
      });
    }
  });

  // POST /api/whatsapp/baileys/disconnect
  router.post('/whatsapp/baileys/disconnect', async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const session = await disconnectBaileysSession(tenantId, true);
    addIntegrationLog({
      tenantId,
      action: 'WHATSAPP_DISCONNECTED',
      engine: 'WHATSAPP_BAILEYS',
      status: 'SUCCESS',
      summary: 'Sessão WhatsApp (Baileys) desconectada manualmente.',
      durationMs: 25,
      sandbox: false,
      errorScreenshot: null,
      metadata: {},
    });
    res.json({ session });
  });

  // POST /api/whatsapp/baileys/test-send
  router.post('/whatsapp/baileys/test-send', async (req: AuthenticatedRequest, res) => {
    const start = Date.now();
    const tenantId = req.auth!.tenantId;
    const rawPhone = String(req.body?.phone || '').replace(/\D/g, '');
    const normalizedPhone = normalizeBrWhatsapp(rawPhone) || rawPhone;
    const text = String(req.body?.text || '').trim();

    if (!normalizedPhone || normalizedPhone.length < 10) {
      res.status(400).json({
        error: 'Informe um número de WhatsApp válido com DDI e DDD (ex: 5511999998888).',
      });
      return;
    }
    if (!text) {
      res.status(400).json({ error: 'Digite uma mensagem de teste para enviar.' });
      return;
    }

    const result = await sendBaileysText(tenantId, normalizedPhone, text);
    addIntegrationLog({
      tenantId,
      action: 'TEST_WHATSAPP',
      engine: 'WHATSAPP_BAILEYS',
      status: result.delivered ? 'SUCCESS' : 'ERROR',
      summary: result.delivered
        ? `Mensagem de teste enviada via Baileys para ${normalizedPhone}.`
        : `Falha no envio de teste Baileys para ${normalizedPhone}: ${result.reason}`,
      durationMs: Math.max(40, Date.now() - start),
      sandbox: false,
      errorScreenshot: null,
      metadata: { phone: normalizedPhone, delivered: result.delivered },
    });

    res.json(result);
  });

  const serializeWhatsappConfig = (tenantId: string, config: ReturnType<typeof ensureTenantWhatsappConfig>) => ({
    id: config.id,
    tenantId: config.tenantId,
    apiUrl: config.apiUrl,
    hasApiKey: Boolean(config.apiKeyEnc),
    apiKeyMasked: maskSecret(config.apiKeyEnc),
    hasWebhookSecret: Boolean(config.webhookSecretEnc),
    webhookSecretMasked: maskSecret(config.webhookSecretEnc || ''),
    hasGeminiApiKey: Boolean(config.geminiApiKeyEnc),
    geminiApiKeyMasked: maskSecret(config.geminiApiKeyEnc || ''),
    webhookUrl: `/api/webhooks/evolution/${tenantId}`,
    instanceName: config.instanceName,
    active: config.active,
    botEnabled: config.botEnabled !== false,
    autoCollectionEnabled: config.autoCollectionEnabled !== false,
    botTriggerRule: config.botTriggerRule || 'AFTER_COLLECTION_OR_EXACT_MATCH',
    botExactMatchKeywords: config.botExactMatchKeywords ?? DEFAULT_BOT_EXACT_MATCH_KEYWORDS,
    billingMessageTemplate: config.billingMessageTemplate,
    defaultBillingMessageTemplate: DEFAULT_BILLING_MESSAGE_TEMPLATE,
    renewalReceiptTemplate: config.renewalReceiptTemplate || '',
    invoiceCanceledTemplate: config.invoiceCanceledTemplate ?? DEFAULT_INVOICE_CANCELED_TEMPLATE,
    reminderDaysBefore: config.reminderDaysBefore,
    antiBanLevel: config.antiBanLevel || 'REINFORCED',
    botWelcomeMessage: config.botWelcomeMessage || null,
    botOption1Enabled: config.botOption1Enabled !== false,
    botOption1Renew: config.botOption1Renew || null,
    botOption2Enabled: config.botOption2Enabled !== false,
    botOption2Data: config.botOption2Data || null,
    botOption3Enabled: config.botOption3Enabled !== false,
    botTrialFollowupEnabled: config.botTrialFollowupEnabled !== false,
    botOption3Trial: config.botOption3Trial || null,
    botOption3TrialBlocked: config.botOption3TrialBlocked || null,
    botTrialActionName: config.botTrialActionName || 'create_test',
    botTrialPackageId: config.botTrialPackageId || '',
    botTrialBlockDays: config.botTrialBlockDays ?? 30,
    botOption0Enabled: config.botOption0Enabled !== false,
    botOption0Handoff: config.botOption0Handoff || null,
    humanAgentWhatsapp: config.humanAgentWhatsapp || '',
    humanAgentTemplate: config.humanAgentTemplate || {
      text: DEFAULT_HUMAN_AGENT_TEMPLATE,
      mediaType: 'text',
    },
    botOption9Enabled: config.botOption9Enabled !== false,
    botOption9Close: config.botOption9Close || null,
    botFallback: config.botFallback || null,
    botAiEnabled: Boolean(config.botAiEnabled),
    aiBillingMutationEnabled: Boolean(config.aiBillingMutationEnabled),
    billingFeedbackEnabled: config.billingFeedbackEnabled !== false,
    botAiPrimarySessionTenantId: config.botAiPrimarySessionTenantId || 'CURRENT',
    botAiPrimaryPhoneNumber: config.botAiPrimaryPhoneNumber || '',
    botAiAdminNumbers: config.botAiAdminNumbers || '',
    botAiDailyLimit: config.botAiDailyLimit ?? 30,
    botOption5DeniedMessage: config.botOption5DeniedMessage || {
      text: DEFAULT_OPTION5_DENIED_TEMPLATE,
      mediaType: 'text',
    },
    botAiWelcomeMessage: config.botAiWelcomeMessage || {
      text: DEFAULT_BOT_AI_WELCOME_TEMPLATE,
      mediaType: 'text',
    },
    botAiSystemContext: config.botAiSystemContext || DEFAULT_AI_SYSTEM_CONTEXT,
    botAntiBanAiMutation: Boolean(config.aiBillingMutationEnabled),
    defaultAiSystemContext: DEFAULT_AI_SYSTEM_CONTEXT,
    updatedAt: config.updatedAt,
    baileys: getBaileysSessionStatus(tenantId),
  });

  // GET /api/whatsapp/config
  router.get('/whatsapp/config', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const config = ensureTenantWhatsappConfig(tenantId);
    res.json({
      config: serializeWhatsappConfig(tenantId, config),
    });
  });

  // PUT /api/whatsapp/config
  router.put('/whatsapp/config', async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const config = ensureTenantWhatsappConfig(tenantId);

    const apiUrl = String(req.body?.apiUrl ?? config.apiUrl).trim();
    if (apiUrl) {
      const check = await validatePublicHttpsUrl(apiUrl);
      if (!check.valid || !check.normalizedUrl) {
        res.status(400).json({ error: check.error || 'URL informada é inválida.' });
        return;
      }
      config.apiUrl = check.normalizedUrl.replace(/\/$/, '');
    } else {
      config.apiUrl = '';
    }

    if (req.body?.apiKey && req.body.apiKey !== '••••••••') {
      config.apiKeyEnc = encryptSecret(String(req.body.apiKey));
    }
    if (req.body?.webhookSecret && req.body.webhookSecret !== '••••••••') {
      config.webhookSecretEnc = encryptSecret(String(req.body.webhookSecret));
    }
    if (req.body?.geminiApiKey !== undefined) {
      const incomingGemini = String(req.body.geminiApiKey || '').trim();
      if (incomingGemini && incomingGemini !== '••••••••') {
        config.geminiApiKeyEnc = encryptSecret(incomingGemini);
      } else if (!incomingGemini) {
        config.geminiApiKeyEnc = undefined;
      }
    }
    if (req.body?.instanceName !== undefined) {
      config.instanceName = String(req.body.instanceName).trim() || 'principal';
    }
    if (req.body?.active !== undefined) config.active = Boolean(req.body.active);
    if (req.body?.botEnabled !== undefined) config.botEnabled = Boolean(req.body.botEnabled);
    if (req.body?.autoCollectionEnabled !== undefined) {
      config.autoCollectionEnabled = Boolean(req.body.autoCollectionEnabled);
    }
    if (req.body?.botOption1Enabled !== undefined) {
      config.botOption1Enabled = Boolean(req.body.botOption1Enabled);
    }
    if (req.body?.botOption2Enabled !== undefined) {
      config.botOption2Enabled = Boolean(req.body.botOption2Enabled);
    }
    if (req.body?.botOption3Enabled !== undefined) {
      config.botOption3Enabled = Boolean(req.body.botOption3Enabled);
    }
    if (req.body?.botTrialFollowupEnabled !== undefined) {
      config.botTrialFollowupEnabled = Boolean(req.body.botTrialFollowupEnabled);
    }
    if (req.body?.botOption0Enabled !== undefined) {
      config.botOption0Enabled = Boolean(req.body.botOption0Enabled);
    }
    if (req.body?.botOption9Enabled !== undefined) {
      config.botOption9Enabled = Boolean(req.body.botOption9Enabled);
    }
    if (req.body?.billingFeedbackEnabled !== undefined) {
      config.billingFeedbackEnabled = Boolean(req.body.billingFeedbackEnabled);
    }
    if (req.body?.billingMessageTemplate !== undefined) {
      config.billingMessageTemplate = String(req.body.billingMessageTemplate);
    }
    if (req.body?.renewalReceiptTemplate !== undefined) {
      config.renewalReceiptTemplate = String(req.body.renewalReceiptTemplate);
    }
    if (req.body?.invoiceCanceledTemplate !== undefined) {
      config.invoiceCanceledTemplate = String(req.body.invoiceCanceledTemplate);
    }
    if (req.body?.reminderDaysBefore !== undefined) {
      config.reminderDaysBefore = Math.max(
        1,
        Math.min(15, Number.parseInt(String(req.body.reminderDaysBefore), 10) || 3),
      );
    }

    if (req.body?.antiBanLevel !== undefined) {
      const level = String(req.body.antiBanLevel).toUpperCase();
      if (['MODERATE', 'REINFORCED', 'MAX_SECURITY'].includes(level)) {
        config.antiBanLevel = level as any;
      }
    }
    if (req.body?.botTriggerRule !== undefined) {
      const rule = String(req.body.botTriggerRule).toUpperCase();
      if (['AFTER_COLLECTION_OR_EXACT_MATCH', 'AFTER_COLLECTION_ONLY', 'ALWAYS_ACTIVE'].includes(rule)) {
        config.botTriggerRule = rule as any;
      }
    }
    if (req.body?.botExactMatchKeywords !== undefined) {
      config.botExactMatchKeywords = String(req.body.botExactMatchKeywords).trim();
    }

    const parseBotTpl = (raw: any) => {
      if (!raw || typeof raw !== 'object') return undefined;
      return {
        text: String(raw.text || '').trim(),
        mediaType: ['text', 'image', 'audio'].includes(raw.mediaType) ? raw.mediaType : 'text',
        mediaUrl: String(raw.mediaUrl || '').trim() || undefined,
      };
    };

    if (req.body?.botWelcomeMessage !== undefined) {
      const parsedWelcome = parseBotTpl(req.body.botWelcomeMessage);
      if (parsedWelcome) {
        parsedWelcome.text = parsedWelcome.text.replace(/\n*5\s*✨[^\n]*/gi, '').trim();
      }
      config.botWelcomeMessage = parsedWelcome;
    }
    if (req.body?.botOption1Renew !== undefined) config.botOption1Renew = parseBotTpl(req.body.botOption1Renew);
    if (req.body?.botOption2Data !== undefined) config.botOption2Data = parseBotTpl(req.body.botOption2Data);
    if (req.body?.botOption3Trial !== undefined) config.botOption3Trial = parseBotTpl(req.body.botOption3Trial);
    if (req.body?.botOption3TrialBlocked !== undefined) {
      config.botOption3TrialBlocked = parseBotTpl(req.body.botOption3TrialBlocked);
    }
    if (req.body?.botTrialActionName !== undefined) {
      config.botTrialActionName = String(req.body.botTrialActionName || '').trim() || 'create_test';
    }
    if (req.body?.botTrialPackageId !== undefined) {
      config.botTrialPackageId = String(req.body.botTrialPackageId || '').trim();
    }
    if (req.body?.botTrialBlockDays !== undefined) {
      config.botTrialBlockDays = Math.max(
        1,
        Math.min(365, Number.parseInt(String(req.body.botTrialBlockDays), 10) || 30),
      );
    }
    if (req.body?.botOption0Handoff !== undefined) config.botOption0Handoff = parseBotTpl(req.body.botOption0Handoff);
    if (req.body?.humanAgentWhatsapp !== undefined) {
      config.humanAgentWhatsapp = String(req.body.humanAgentWhatsapp || '').replace(/\D/g, '');
    }
    if (req.body?.humanAgentTemplate !== undefined) {
      config.humanAgentTemplate = parseBotTpl(req.body.humanAgentTemplate) || {
        text: DEFAULT_HUMAN_AGENT_TEMPLATE,
        mediaType: 'text',
      };
    }
    if (req.body?.botOption9Close !== undefined) config.botOption9Close = parseBotTpl(req.body.botOption9Close);
    if (req.body?.botFallback !== undefined) config.botFallback = parseBotTpl(req.body.botFallback);

    if (req.body?.botAiEnabled !== undefined) {
      config.botAiEnabled = Boolean(req.body.botAiEnabled);
    }
    if (req.body?.aiBillingMutationEnabled !== undefined) {
      config.aiBillingMutationEnabled = Boolean(req.body.aiBillingMutationEnabled);
      config.botAntiBanAiMutation = config.aiBillingMutationEnabled;
    } else if (req.body?.botAntiBanAiMutation !== undefined) {
      config.aiBillingMutationEnabled = Boolean(req.body.botAntiBanAiMutation);
      config.botAntiBanAiMutation = config.aiBillingMutationEnabled;
    }
    if (req.body?.botAiPrimarySessionTenantId !== undefined) {
      config.botAiPrimarySessionTenantId =
        String(req.body.botAiPrimarySessionTenantId || '').trim() || 'CURRENT';
    }
    if (req.body?.botAiPrimaryPhoneNumber !== undefined) {
      config.botAiPrimaryPhoneNumber = String(req.body.botAiPrimaryPhoneNumber || '').replace(/\D/g, '');
    }
    if (req.body?.botAiAdminNumbers !== undefined) {
      config.botAiAdminNumbers = String(req.body.botAiAdminNumbers || '').trim();
    }
    if (req.body?.botAiDailyLimit !== undefined) {
      config.botAiDailyLimit = Math.max(
        1,
        Math.min(1000, Number.parseInt(String(req.body.botAiDailyLimit), 10) || 30),
      );
    }
    if (req.body?.botOption5DeniedMessage !== undefined) {
      config.botOption5DeniedMessage = parseBotTpl(req.body.botOption5DeniedMessage) || {
        text: DEFAULT_OPTION5_DENIED_TEMPLATE,
        mediaType: 'text',
      };
    }
    if (req.body?.botAiWelcomeMessage !== undefined) {
      config.botAiWelcomeMessage = parseBotTpl(req.body.botAiWelcomeMessage) || {
        text: DEFAULT_BOT_AI_WELCOME_TEMPLATE,
        mediaType: 'text',
      };
    }
    if (req.body?.botAiSystemContext !== undefined) {
      const ctx = String(req.body.botAiSystemContext || '').trim();
      config.botAiSystemContext = ctx || DEFAULT_AI_SYSTEM_CONTEXT;
    }

    config.updatedAt = new Date().toISOString();
    persistStore();

    addIntegrationLog({
      tenantId,
      action: 'UPDATE_WHATSAPP_CONFIG',
      engine: 'WHATSAPP_BAILEYS',
      status: 'SUCCESS',
      summary: `Configurações e templates do WhatsApp (Baileys) atualizados (Canal: ${config.active ? 'Ativo' : 'Inativo'}, Chatbot: ${config.botEnabled !== false ? 'Ativo' : 'Inativo'}).`,
      durationMs: 22,
      sandbox: false,
      errorScreenshot: null,
      metadata: {
        instanceName: config.instanceName,
        active: config.active,
        botEnabled: config.botEnabled !== false,
        botAiEnabled: Boolean(config.botAiEnabled),
      },
    });

    res.json({
      config: serializeWhatsappConfig(tenantId, config),
    });
  });

  // POST /api/ai/test
  router.post('/ai/test', async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth?.tenantId;
    const incomingKey = req.body?.apiKey !== undefined ? String(req.body.apiKey).trim() : undefined;
    const result = await testGeminiConnection(incomingKey, tenantId);
    if (!result.success) {
      res.status(result.status || 500).json(result);
      return;
    }
    res.json(result);
  });

  // GET /api/whatsapp/support-alerts
  router.get('/whatsapp/support-alerts', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const items = db.supportAlerts.filter((a) => a.tenantId === tenantId);
    res.json({ items });
  });

  // POST /api/whatsapp/support-alerts/:id/resolve
  router.post('/whatsapp/support-alerts/:id/resolve', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const alert = db.supportAlerts.find((a) => a.id === req.params.id && a.tenantId === tenantId);
    if (!alert) {
      res.status(404).json({ error: 'Notificação não encontrada.' });
      return;
    }
    alert.status = 'RESOLVED';
    if (req.body?.resumeBot) {
      for (const session of db.whatsappBotSessions) {
        if (
          session.tenantId === tenantId &&
          whatsappNumbersMatch(session.whatsappNormalized, alert.whatsappNormalized)
        ) {
          session.pausedUntil = null;
          session.humanHandoffUntil = null;
          session.sessionClosedAt = null;
        }
      }
    }
    persistStore();
    res.json({ item: alert });
  });

  // GET /api/whatsapp/bot-diagnostics
  router.get('/whatsapp/bot-diagnostics', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const config = ensureTenantWhatsappConfig(tenantId);
    const baileys = getBaileysSessionStatus(tenantId);
    const nowMs = Date.now();

    const pausedSessions = db.whatsappBotSessions
      .filter((s) => s.tenantId === tenantId)
      .filter((s) => {
        const handoffActive = Boolean(
          s.humanHandoffUntil && new Date(s.humanHandoffUntil).getTime() > nowMs,
        );
        const pausedActive = Boolean(s.pausedUntil && new Date(s.pausedUntil).getTime() > nowMs);
        const closed = Boolean(s.sessionClosedAt);
        return handoffActive || pausedActive || closed;
      })
      .map((s) => {
        const customer = db.customers.find(
          (c) =>
            c.tenantId === tenantId &&
            isCustomerNotDeleted(c) &&
            whatsappNumbersMatch(c.whatsapp, s.whatsappNormalized),
        );
        const handoffActive = Boolean(
          s.humanHandoffUntil && new Date(s.humanHandoffUntil).getTime() > nowMs,
        );
        const pausedActive = Boolean(s.pausedUntil && new Date(s.pausedUntil).getTime() > nowMs);
        const reason = handoffActive
          ? 'Atendimento humano manual (2h)'
          : pausedActive
            ? 'Pausa após Opção 0 (4h)'
            : 'Sessão encerrada (Opção 9)';
        return {
          id: s.id,
          whatsappNormalized: s.whatsappNormalized,
          customerName: customer?.name || s.whatsappNormalized,
          pausedUntil: s.pausedUntil || null,
          humanHandoffUntil: s.humanHandoffUntil || null,
          sessionClosedAt: s.sessionClosedAt || null,
          lastInteractionAt: s.lastInteractionAt,
          reason,
        };
      })
      .sort((a, b) => b.lastInteractionAt.localeCompare(a.lastInteractionAt));

    res.json({
      diagnostics: getBotDiagnostics(tenantId),
      pausedSessions,
      botHealth: {
        baileysStatus: baileys.status,
        active: config.active,
        botEnabled: config.botEnabled !== false,
        botTriggerRule: config.botTriggerRule || 'AFTER_COLLECTION_OR_EXACT_MATCH',
        pausedCount: pausedSessions.length,
      },
    });
  });

  // POST /api/whatsapp/bot-sessions/unpause
  router.post('/whatsapp/bot-sessions/unpause', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const targetPhone = req.body?.whatsappNormalized
      ? String(req.body.whatsappNormalized).trim()
      : '';
    let clearedCount = 0;

    for (const session of db.whatsappBotSessions) {
      if (session.tenantId !== tenantId) continue;
      if (targetPhone && !whatsappNumbersMatch(session.whatsappNormalized, targetPhone)) continue;

      if (session.pausedUntil || session.humanHandoffUntil || session.sessionClosedAt) {
        session.pausedUntil = null;
        session.humanHandoffUntil = null;
        session.sessionClosedAt = null;
        clearedCount += 1;
      }
    }

    if (clearedCount > 0) {
      persistStore();
    }

    res.json({ ok: true, clearedCount });
  });

  // =========================================================================
  // FINANCIAL MODULE (TRANSACTIONS, MONTHLY SUMMARY, QUOTES, COMPANY)
  // =========================================================================

  // GET /api/financial/transactions
  router.get('/financial/transactions', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const typeFilter = String(req.query.type || 'ALL').toUpperCase();
    const db = getDb();
    let items = db.transactions.filter((t) => t.tenantId === tenantId);
    if (typeFilter === 'INCOME' || typeFilter === 'EXPENSE') {
      items = items.filter((t) => t.type === typeFilter);
    }
    items = items.slice().sort((a, b) => (b.date || b.createdAt).localeCompare(a.date || a.createdAt));
    res.json({ items });
  });

  // POST /api/financial/transactions
  router.post('/financial/transactions', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const type = String(req.body?.type || '').toUpperCase();
    if (type !== 'INCOME' && type !== 'EXPENSE') {
      res.status(400).json({ error: 'Tipo deve ser INCOME ou EXPENSE.' });
      return;
    }
    const category = String(req.body?.category || 'Geral').trim();
    const description = String(req.body?.description || '').trim();
    const amountCents = Math.max(1, Math.round(Number(req.body?.amountCents || 0)));
    const date = String(req.body?.date || new Date().toISOString().slice(0, 10)).slice(0, 10);
    const customerId = req.body?.customerId ? String(req.body.customerId) : null;

    if (!description || !Number.isFinite(amountCents) || amountCents <= 0) {
      res.status(400).json({ error: 'Descrição e valor são obrigatórios.' });
      return;
    }

    const tx: FinancialTransaction = {
      id: newId('trn'),
      tenantId,
      type,
      category,
      description,
      amountCents,
      date,
      customerId,
      createdAt: new Date().toISOString(),
    };
    db.transactions.unshift(tx);
    persistStore();
    res.status(201).json({ item: tx });
  });

  // DELETE /api/financial/transactions/:id
  router.delete('/financial/transactions/:id', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const idx = db.transactions.findIndex((t) => t.id === req.params.id && t.tenantId === tenantId);
    if (idx === -1) {
      res.status(404).json({ error: 'Lançamento não encontrado.' });
      return;
    }
    db.transactions.splice(idx, 1);
    persistStore();
    res.json({ deleted: true });
  });

  // GET /api/financial/summary-monthly
  router.get('/financial/summary-monthly', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const yearParam = Number.parseInt(String(req.query.year || new Date().getFullYear()), 10);
    const year = Number.isFinite(yearParam) ? yearParam : new Date().getFullYear();
    const db = getDb();

    const MONTH_LABELS = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
    const points = MONTH_LABELS.map((label, idx) => ({
      month: idx + 1,
      label,
      incomeCents: 0,
      expenseCents: 0,
      profitCents: 0,
    }));

    for (const tr of db.transactions) {
      if (tr.tenantId !== tenantId) continue;
      const d = tr.date || tr.createdAt.slice(0, 10);
      const [yStr, mStr] = d.split('-');
      if (Number.parseInt(yStr, 10) !== year) continue;
      const mIdx = Number.parseInt(mStr, 10) - 1;
      if (mIdx >= 0 && mIdx < 12) {
        if (tr.type === 'INCOME') points[mIdx].incomeCents += tr.amountCents;
        else points[mIdx].expenseCents += tr.amountCents;
      }
    }

    for (const inv of db.invoices) {
      if (inv.tenantId !== tenantId || inv.status !== 'PAID' || !inv.paidAt) continue;
      const d = inv.paidAt.slice(0, 10);
      const [yStr, mStr] = d.split('-');
      if (Number.parseInt(yStr, 10) !== year) continue;
      const mIdx = Number.parseInt(mStr, 10) - 1;
      if (mIdx >= 0 && mIdx < 12) {
        points[mIdx].incomeCents += inv.amountCents;
      }
    }

    for (const pt of points) {
      pt.profitCents = pt.incomeCents - pt.expenseCents;
    }

    res.json({ year, months: points });
  });

  // GET /api/quotes
  router.get('/quotes', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const items = db.quotes.filter((q) => q.tenantId === tenantId);
    res.json({ items });
  });

  // POST /api/quotes
  router.post('/quotes', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const customerName = String(req.body?.customerName || '').trim();
    const customerPhone = normalizeBrWhatsapp(String(req.body?.customerPhone || ''));
    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
    const items: QuoteItem[] = rawItems
      .map((it: Record<string, unknown>) => ({
        description: String(it.description || '').trim(),
        qty: Math.max(1, Number.parseInt(String(it.qty || 1), 10) || 1),
        unitPriceCents: Math.max(100, Math.round(Number(it.unitPriceCents || 0))),
      }))
      .filter((it: QuoteItem) => it.description);

    if (!customerName || items.length === 0) {
      res.status(400).json({ error: 'Nome do cliente e ao menos 1 item são obrigatórios.' });
      return;
    }

    const totalCents = items.reduce((acc, it) => acc + it.qty * it.unitPriceCents, 0);
    const validUntil = req.body?.validUntil
      ? new Date(String(req.body.validUntil)).toISOString()
      : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

    const quote: Quote = {
      id: newId('qte'),
      tenantId,
      customerName,
      customerPhone,
      items,
      totalCents,
      status: 'DRAFT',
      validUntil,
      createdAt: new Date().toISOString(),
    };
    db.quotes.unshift(quote);
    persistStore();
    res.status(201).json({ item: quote });
  });

  // PUT /api/quotes/:id
  router.put('/quotes/:id', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const quote = db.quotes.find((q) => q.id === req.params.id && q.tenantId === tenantId);
    if (!quote) {
      res.status(404).json({ error: 'Orçamento não encontrado.' });
      return;
    }
    if (req.body?.customerName !== undefined) {
      quote.customerName = String(req.body.customerName).trim() || quote.customerName;
    }
    if (req.body?.customerPhone !== undefined) {
      quote.customerPhone = normalizeBrWhatsapp(String(req.body.customerPhone)) || quote.customerPhone;
    }
    if (Array.isArray(req.body?.items)) {
      const nextItems: QuoteItem[] = req.body.items
        .map((it: Record<string, unknown>) => ({
          description: String(it.description || '').trim(),
          qty: Math.max(1, Number.parseInt(String(it.qty || 1), 10) || 1),
          unitPriceCents: Math.max(100, Math.round(Number(it.unitPriceCents || 0))),
        }))
        .filter((it: QuoteItem) => it.description);
      if (nextItems.length > 0) {
        quote.items = nextItems;
        quote.totalCents = nextItems.reduce((acc, it) => acc + it.qty * it.unitPriceCents, 0);
      }
    }
    if (req.body?.status && ['DRAFT', 'SENT', 'APPROVED', 'CONVERTED'].includes(String(req.body.status))) {
      quote.status = req.body.status;
    }
    if (req.body?.validUntil) {
      quote.validUntil = new Date(String(req.body.validUntil)).toISOString();
    }
    persistStore();
    res.json({ item: quote });
  });

  // DELETE /api/quotes/:id
  router.delete('/quotes/:id', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const idx = db.quotes.findIndex((q) => q.id === req.params.id && q.tenantId === tenantId);
    if (idx === -1) {
      res.status(404).json({ error: 'Orçamento não encontrado.' });
      return;
    }
    db.quotes.splice(idx, 1);
    persistStore();
    res.json({ deleted: true });
  });

  // POST /api/quotes/:id/convert-pix
  router.post('/quotes/:id/convert-pix', async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const tenant = db.tenants.find((t) => t.id === tenantId)!;
    const quote = db.quotes.find((q) => q.id === req.params.id && q.tenantId === tenantId);
    if (!quote) {
      res.status(404).json({ error: 'Orçamento não encontrado.' });
      return;
    }

    const gateway =
      db.gateways.find((g) => g.tenantId === tenantId && g.active) ||
      db.gateways.find((g) => g.tenantId === tenantId);
    if (!gateway) {
      res.status(400).json({ error: 'Nenhum gateway Pix configurado.' });
      return;
    }

    const host = req.get('host');
    const baseHostUrl = host ? `${req.protocol}://${host}` : undefined;
    const webhookUrl = baseHostUrl
      ? `${baseHostUrl}/api/webhooks/pix/${tenantId}/${gateway.provider}`
      : undefined;
    const description = quote.items.map((it) => `${it.qty}x ${it.description}`).join(', ').slice(0, 120);

    try {
      const generated = await getPaymentGatewayStrategy(gateway.provider).gerarCobranca({
        gateway,
        amountCents: quote.totalCents,
        merchantName: tenant.name,
        description: `Orçamento - ${description}`,
        customerName: quote.customerName,
        customerPhone: quote.customerPhone || undefined,
        customerId: quote.id,
        webhookUrl,
        txidPrefix: 'QTE',
      });

      const chargeToken = crypto.randomBytes(12).toString('hex');
      const charge: PixCharge = {
        id: newId('pix'),
        tenantId,
        gatewayId: gateway.id,
        provider: gateway.provider,
        customerId: null,
        description: `Orçamento: ${description}`,
        chargeToken,
        txid: generated.txid,
        providerReferenceId: generated.providerReferenceId,
        amountCents: quote.totalCents,
        brCode: generated.brCode,
        qrCodeDataUrl: generated.qrCodeDataUrl,
        status: 'PENDING',
        sandbox: gateway.sandbox,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        paidAt: null,
        createdAt: new Date().toISOString(),
      };
      db.pixCharges.unshift(charge);
      quote.status = 'CONVERTED';
      persistStore();

      res.json({
        quote,
        charge,
        paymentUrl: buildPublicPayUrl(chargeToken, baseHostUrl),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Falha ao gerar PIX do orçamento.' });
    }
  });

  // GET /api/company & PUT /api/company
  router.get('/company', (req: AuthenticatedRequest, res) => {
    const db = getDb();
    const tenant = db.tenants.find((t) => t.id === req.auth!.tenantId);
    if (!tenant) {
      res.status(404).json({ error: 'Empresa não encontrada.' });
      return;
    }
    const { remoteBrowserWsEnc: _ignoredWs, ...safeTenant } = tenant;
    res.json({
      tenant: {
        ...safeTenant,
        hasRemoteBrowserWs: Boolean(tenant.remoteBrowserWsEnc),
        aiSupportEnabled: Boolean(tenant.aiSupportEnabled),
        aiSupportMaxNumbers: Math.max(1, tenant.aiSupportMaxNumbers ?? 1),
        aiSupportNumbers: Array.isArray(tenant.aiSupportNumbers) ? tenant.aiSupportNumbers : [],
      },
    });
  });

  router.put('/company', async (req: AuthenticatedRequest, res) => {
    const db = getDb();
    const tenant = db.tenants.find((t) => t.id === req.auth!.tenantId);
    if (!tenant) {
      res.status(404).json({ error: 'Empresa não encontrada.' });
      return;
    }
    if (req.body?.name !== undefined) {
      tenant.name = String(req.body.name).trim() || tenant.name;
    }
    if (req.body?.autoBlockAfterDays !== undefined) {
      const days = Number.parseInt(String(req.body.autoBlockAfterDays), 10);
      if (Number.isFinite(days) && days >= 0 && days <= 60) {
        tenant.autoBlockAfterDays = days;
      }
    }
    if (req.body?.remoteBrowserWsUrl !== undefined && req.body.remoteBrowserWsUrl !== '••••••••') {
      const rawWs = String(req.body.remoteBrowserWsUrl).trim();
      if (!rawWs) {
        tenant.remoteBrowserWsEnc = undefined;
      } else {
        const wsCheck = await validateRemoteBrowserWsUrl(rawWs);
        if (!wsCheck.valid || !wsCheck.normalizedUrl) {
          res.status(400).json({ error: wsCheck.error || 'WebSocket Browser inválido.' });
          return;
        }
        tenant.remoteBrowserWsEnc = encryptSecret(wsCheck.normalizedUrl);
      }
    }
    persistStore();
    const { remoteBrowserWsEnc: _ignoredWs, ...safeTenant } = tenant;
    res.json({
      tenant: {
        ...safeTenant,
        hasRemoteBrowserWs: Boolean(tenant.remoteBrowserWsEnc),
        aiSupportEnabled: Boolean(tenant.aiSupportEnabled),
        aiSupportMaxNumbers: Math.max(1, tenant.aiSupportMaxNumbers ?? 1),
        aiSupportNumbers: Array.isArray(tenant.aiSupportNumbers) ? tenant.aiSupportNumbers : [],
      },
    });
  });

  // PUT /api/company/ai-support
  router.put('/company/ai-support', (req: AuthenticatedRequest, res) => {
    const db = getDb();
    const tenant = db.tenants.find((t) => t.id === req.auth!.tenantId);
    if (!tenant) {
      res.status(404).json({ error: 'Empresa não encontrada.' });
      return;
    }

    if (!tenant.aiSupportEnabled) {
      res.status(403).json({
        error: 'O Suporte Inteligente via WhatsApp (IA) ainda não foi liberado pelo administrador para esta conta.',
      });
      return;
    }

    const rawList: unknown[] = Array.isArray(req.body?.numbers)
      ? req.body.numbers
      : typeof req.body?.numbers === 'string'
        ? req.body.numbers.split(/[,;\n\r]+/)
        : [];

    const deduped: string[] = [];
    for (const item of rawList) {
      const rawStr = String(item || '').trim();
      if (!rawStr) continue;
      const normalized = normalizeBrWhatsapp(rawStr);
      if (!normalized || normalized.length < 10 || normalized.length > 15) {
        res.status(400).json({
          error: `Número inválido: "${rawStr}". Informe DDD + número com WhatsApp válido (ex: 5571999999999).`,
        });
        return;
      }
      if (!deduped.some((existing) => whatsappNumbersMatch(existing, normalized))) {
        deduped.push(normalized);
      }
    }

    const maxAllowed = Math.max(1, tenant.aiSupportMaxNumbers ?? 1);
    if (deduped.length > maxAllowed) {
      res.status(400).json({
        error: `Limite excedido: você pode cadastrar no máximo ${maxAllowed} número(s) de WhatsApp para o Suporte IA.`,
      });
      return;
    }

    tenant.aiSupportNumbers = deduped;
    persistStore();

    addIntegrationLog({
      tenantId: tenant.id,
      action: 'UPDATE_AI_SUPPORT_NUMBERS',
      engine: 'WHATSAPP_BAILEYS',
      status: 'SUCCESS',
      summary: `Números autorizados no Suporte IA atualizados (${deduped.length}/${maxAllowed}).`,
      durationMs: 12,
      sandbox: false,
      errorScreenshot: null,
      metadata: { numbers: deduped.join(', '), maxAllowed },
    });

    res.json({
      tenant: {
        ...tenant,
        aiSupportEnabled: Boolean(tenant.aiSupportEnabled),
        aiSupportMaxNumbers: maxAllowed,
        aiSupportNumbers: deduped,
      },
    });
  });

  // =========================================================================
  // STORE MODULE (ITEMS & ORDERS)
  // =========================================================================

  const VALID_STORE_CATEGORIES = new Set<StoreItemCategory>([
    'CREDITS',
    'APP_CODE',
    'EXTRA_SCREEN',
    'OTHER',
  ]);

  router.get('/store/items', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const items = db.storeItems.filter((it) => it.tenantId === tenantId);
    res.json({ items });
  });

  router.post('/store/items', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const name = String(req.body?.name || '').trim();
    const description = String(req.body?.description || '').trim();
    const categoryRaw = String(req.body?.category || 'OTHER').toUpperCase() as StoreItemCategory;
    const category: StoreItemCategory = VALID_STORE_CATEGORIES.has(categoryRaw) ? categoryRaw : 'OTHER';
    const priceCents = Math.max(100, Math.round(Number(req.body?.priceCents || 0)));
    const deliveryMode =
      String(req.body?.deliveryMode || 'VOUCHER_STOCK').toUpperCase() === 'DYNAMIC_CODE'
        ? 'DYNAMIC_CODE'
        : 'VOUCHER_STOCK';
    const vouchersRaw = Array.isArray(req.body?.vouchers)
      ? req.body.vouchers
      : String(req.body?.vouchers || '').split(/\r?\n/);
    const vouchers = vouchersRaw.map((v: unknown) => String(v || '').trim()).filter(Boolean);
    const dynamicPrefix = String(req.body?.dynamicPrefix || '').trim() || undefined;
    const active = req.body?.active !== undefined ? Boolean(req.body.active) : true;

    if (!name) {
      res.status(400).json({ error: 'Nome do produto da loja é obrigatório.' });
      return;
    }

    const now = new Date().toISOString();
    const item: StoreItem = {
      id: newId('itm'),
      tenantId,
      name,
      description,
      category,
      priceCents,
      deliveryMode,
      vouchers,
      dynamicPrefix,
      active,
      createdAt: now,
      updatedAt: now,
    };
    db.storeItems.unshift(item);
    persistStore();
    res.status(201).json({ item });
  });

  router.put('/store/items/:id', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const item = db.storeItems.find((it) => it.id === req.params.id && it.tenantId === tenantId);
    if (!item) {
      res.status(404).json({ error: 'Produto da loja não encontrado.' });
      return;
    }

    if (req.body?.name !== undefined) item.name = String(req.body.name).trim() || item.name;
    if (req.body?.description !== undefined) item.description = String(req.body.description).trim();
    if (req.body?.category) {
      const cat = String(req.body.category).toUpperCase() as StoreItemCategory;
      if (VALID_STORE_CATEGORIES.has(cat)) item.category = cat;
    }
    if (req.body?.priceCents !== undefined) {
      item.priceCents = Math.max(100, Math.round(Number(req.body.priceCents)));
    }
    if (req.body?.deliveryMode) {
      item.deliveryMode =
        String(req.body.deliveryMode).toUpperCase() === 'DYNAMIC_CODE'
          ? 'DYNAMIC_CODE'
          : 'VOUCHER_STOCK';
    }
    if (req.body?.vouchers !== undefined) {
      const vouchersRaw = Array.isArray(req.body.vouchers)
        ? req.body.vouchers
        : String(req.body.vouchers || '').split(/\r?\n/);
      item.vouchers = vouchersRaw.map((v: unknown) => String(v || '').trim()).filter(Boolean);
    }
    if (req.body?.dynamicPrefix !== undefined) {
      item.dynamicPrefix = String(req.body.dynamicPrefix).trim() || undefined;
    }
    if (req.body?.active !== undefined) {
      item.active = Boolean(req.body.active);
    }

    item.updatedAt = new Date().toISOString();
    persistStore();
    res.json({ item });
  });

  router.delete('/store/items/:id', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const idx = db.storeItems.findIndex((it) => it.id === req.params.id && it.tenantId === tenantId);
    if (idx === -1) {
      res.status(404).json({ error: 'Produto não encontrado.' });
      return;
    }
    db.storeItems.splice(idx, 1);
    persistStore();
    res.json({ deleted: true });
  });

  router.get('/store/orders', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const chargeMap = new Map(
      db.pixCharges.filter((c) => c.tenantId === tenantId).map((c) => [c.id, c]),
    );
    const items = db.storeOrders
      .filter((o) => o.tenantId === tenantId)
      .map((o) => ({
        ...o,
        sandbox: o.pixChargeId ? Boolean(chargeMap.get(o.pixChargeId)?.sandbox) : false,
      }));
    res.json({ items });
  });

  router.post('/store/orders', async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const tenant = db.tenants.find((t) => t.id === tenantId)!;
    const itemId = String(req.body?.itemId || '').trim();
    const buyerName = String(req.body?.buyerName || '').trim();
    const buyerWhatsapp = normalizeBrWhatsapp(String(req.body?.buyerWhatsapp || ''));
    const quantity = Math.max(1, Number.parseInt(String(req.body?.quantity || 1), 10) || 1);

    const item = db.storeItems.find((it) => it.id === itemId && it.tenantId === tenantId);
    if (!item) {
      res.status(404).json({ error: 'Item da loja não encontrado.' });
      return;
    }
    if (!buyerName) {
      res.status(400).json({ error: 'Nome do comprador é obrigatório.' });
      return;
    }
    if (item.deliveryMode === 'VOUCHER_STOCK' && item.vouchers.length < quantity) {
      res.status(400).json({
        error: `Estoque insuficiente (${item.vouchers.length} voucher(s) disponível(is) para quantidade ${quantity}).`,
      });
      return;
    }

    const gateway =
      db.gateways.find((g) => g.tenantId === tenantId && g.active) ||
      db.gateways.find((g) => g.tenantId === tenantId);
    if (!gateway) {
      res.status(400).json({ error: 'Configure um gateway Pix antes de gerar pedidos da loja.' });
      return;
    }

    const totalCents = item.priceCents * quantity;
    const host = req.get('host');
    const baseHostUrl = host ? `${req.protocol}://${host}` : undefined;
    const webhookUrl = baseHostUrl
      ? `${baseHostUrl}/api/webhooks/pix/${tenantId}/${gateway.provider}`
      : undefined;

    try {
      const generated = await getPaymentGatewayStrategy(gateway.provider).gerarCobranca({
        gateway,
        amountCents: totalCents,
        merchantName: tenant.name,
        description: `${item.name} x${quantity} - ${buyerName}`,
        customerName: buyerName,
        customerPhone: buyerWhatsapp || undefined,
        webhookUrl,
        txidPrefix: 'LOJ',
      });

      const orderId = newId('ord');
      const chargeToken = crypto.randomBytes(12).toString('hex');
      const nowIso = new Date().toISOString();

      const charge: PixCharge = {
        id: newId('pix'),
        tenantId,
        gatewayId: gateway.id,
        provider: gateway.provider,
        customerId: null,
        storeOrderId: orderId,
        description: `${item.name} (x${quantity})`,
        chargeToken,
        txid: generated.txid,
        providerReferenceId: generated.providerReferenceId,
        amountCents: totalCents,
        brCode: generated.brCode,
        qrCodeDataUrl: generated.qrCodeDataUrl,
        status: 'PENDING',
        sandbox: gateway.sandbox,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        paidAt: null,
        createdAt: nowIso,
      };
      db.pixCharges.unshift(charge);

      const order: StoreOrder = {
        id: orderId,
        tenantId,
        itemId: item.id,
        itemName: item.name,
        buyerName,
        buyerWhatsapp,
        quantity,
        unitPriceCents: item.priceCents,
        totalCents,
        pixChargeId: charge.id,
        txid: charge.txid,
        chargeToken,
        status: 'PENDING',
        deliveredVouchers: [],
        whatsappDelivered: false,
        paidAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      db.storeOrders.unshift(order);
      persistStore();

      res.status(201).json({
        order,
        charge,
        paymentUrl: buildPublicPayUrl(chargeToken, baseHostUrl),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erro ao criar pedido da loja.' });
    }
  });

  router.delete('/store/orders/:id', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const idx = db.storeOrders.findIndex((o) => o.id === req.params.id && o.tenantId === tenantId);
    if (idx === -1) {
      res.status(404).json({ error: 'Pedido não encontrado.' });
      return;
    }
    db.storeOrders.splice(idx, 1);
    persistStore();
    res.json({ deleted: true });
  });

  // =========================================================================
  // LOGS (2)
  // =========================================================================

  // GET /api/logs
  router.get('/logs', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const statusFilter = String(req.query.status || 'ALL').toUpperCase();
    const engineFilter = String(req.query.engine || 'ALL').toUpperCase();
    const search = String(req.query.search || '').trim().toLowerCase();
    const rawPage = Number.parseInt(String(req.query.page || '1'), 10);
    const rawLimit = Number.parseInt(String(req.query.limit || (req.query.page ? '50' : '150')), 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(150, Math.max(1, rawLimit)) : 50;

    const db = getDb();
    let items = db.logs.filter((l) => l.tenantId === tenantId);

    if (statusFilter !== 'ALL') {
      items = items.filter((l) => l.status === statusFilter);
    }
    if (engineFilter !== 'ALL') {
      items = items.filter((l) => l.engine.toUpperCase().includes(engineFilter));
    }
    if (search) {
      items = items.filter(
        (l) =>
          l.action.toLowerCase().includes(search) ||
          l.summary.toLowerCase().includes(search) ||
          l.engine.toLowerCase().includes(search),
      );
    }

    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Number.isFinite(rawPage) ? Math.min(totalPages, Math.max(1, rawPage)) : 1;
    const startIdx = (page - 1) * limit;

    res.json({
      items: items.slice(startIdx, startIdx + limit).map((l) => ({
        ...l,
        errorScreenshot: null,
      })),
      total,
      page,
      limit,
      totalPages,
    });
  });

  // GET /api/logs/:id
  router.get('/logs/:id', (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    const item = db.logs.find((l) => l.id === req.params.id && l.tenantId === tenantId);
    if (!item) {
      res.status(404).json({ error: 'Log de integração não encontrado.' });
      return;
    }
    res.json({ item });
  });

  // =========================================================================
  // SUPER ADMIN (2)
  // =========================================================================

  // GET /api/admin/tenants
  router.get('/admin/tenants', requireSuperAdmin, (_req: AuthenticatedRequest, res) => {
    const db = getDb();
    const items = db.tenants.map((t) => {
      const tenantServers = db.servers.filter((s) => s.tenantId === t.id);
      const validServerIds = new Set(tenantServers.map((s) => s.id));
      return {
        ...t,
        aiSupportEnabled: Boolean(t.aiSupportEnabled),
        aiSupportMaxNumbers: Math.max(1, t.aiSupportMaxNumbers ?? 1),
        aiSupportNumbers: Array.isArray(t.aiSupportNumbers) ? t.aiSupportNumbers : [],
        counts: {
          users: db.users.filter((u) => u.tenantId === t.id).length,
          servers: tenantServers.length,
          customers: db.customers.filter(
            (c) => c.tenantId === t.id && validServerIds.has(c.serverId) && isCustomerNotDeleted(c),
          ).length,
        },
      };
    });
    res.json({ items });
  });

  // PUT /api/admin/tenants/:id
  router.put('/admin/tenants/:id', requireSuperAdmin, (req: AuthenticatedRequest, res) => {
    const db = getDb();
    const tenant = db.tenants.find((t) => t.id === req.params.id);
    if (!tenant) {
      res.status(404).json({ error: 'Tenant não encontrado.' });
      return;
    }

    const validPlans = new Set<PlanType>(['TRIAL', 'STARTER', 'PRO', 'ENTERPRISE']);
    const validSubStatuses = new Set<SubscriptionStatus>([
      'ACTIVE',
      'TRIAL',
      'PAST_DUE',
      'SUSPENDED',
    ]);

    if (req.body?.planType && validPlans.has(String(req.body.planType).toUpperCase() as PlanType)) {
      tenant.planType = String(req.body.planType).toUpperCase() as PlanType;
    }
    if (
      req.body?.subscriptionStatus &&
      validSubStatuses.has(String(req.body.subscriptionStatus).toUpperCase() as SubscriptionStatus)
    ) {
      tenant.subscriptionStatus = String(req.body.subscriptionStatus).toUpperCase() as SubscriptionStatus;
    }
    if (req.body?.maxServers !== undefined) {
      tenant.maxServers = Math.max(1, Number.parseInt(String(req.body.maxServers), 10) || tenant.maxServers);
    }
    if (req.body?.maxClients !== undefined) {
      tenant.maxClients = Math.max(1, Number.parseInt(String(req.body.maxClients), 10) || tenant.maxClients);
    }
    if (req.body?.expiresAt) {
      tenant.expiresAt = new Date(String(req.body.expiresAt)).toISOString();
    }
    if (req.body?.aiSupportEnabled !== undefined) {
      tenant.aiSupportEnabled = Boolean(req.body.aiSupportEnabled);
    }
    if (req.body?.aiSupportMaxNumbers !== undefined) {
      tenant.aiSupportMaxNumbers = Math.max(
        1,
        Math.min(50, Number.parseInt(String(req.body.aiSupportMaxNumbers), 10) || 1),
      );
    }

    persistStore();

    const tenantServers = db.servers.filter((s) => s.tenantId === tenant.id);
    const validServerIds = new Set(tenantServers.map((s) => s.id));
    res.json({
      item: {
        ...tenant,
        aiSupportEnabled: Boolean(tenant.aiSupportEnabled),
        aiSupportMaxNumbers: Math.max(1, tenant.aiSupportMaxNumbers ?? 1),
        aiSupportNumbers: Array.isArray(tenant.aiSupportNumbers) ? tenant.aiSupportNumbers : [],
        counts: {
          users: db.users.filter((u) => u.tenantId === tenant.id).length,
          servers: tenantServers.length,
          customers: db.customers.filter(
            (c) => c.tenantId === tenant.id && validServerIds.has(c.serverId) && isCustomerNotDeleted(c),
          ).length,
        },
      },
    });
  });

  // GET /api/support/public-info (Authenticated tenant endpoint, zero sensitive admin data)
  router.get('/support/public-info', (_req: AuthenticatedRequest, res) => {
    const db = getDb();
    res.json(resolvePlatformSupportPublicInfo(db));
  });

  // GET /api/admin/support-settings
  router.get('/admin/support-settings', requireSuperAdmin, (_req: AuthenticatedRequest, res) => {
    const db = getDb();
    const cfg = db.platformSupport;
    const fallback = detectSuperAdminFallbackWhatsapp(db);
    res.json({
      supportWhatsapp: cfg?.supportWhatsapp || '',
      gatewayTutorialUrl: cfg?.gatewayTutorialUrl || '',
      panelTutorialUrl: cfg?.panelTutorialUrl || '',
      geminiApiKeyMasked: cfg?.geminiApiKey ? '••••••••' : '',
      hasGeminiApiKey: Boolean(cfg?.geminiApiKey),
      remoteBrowserWsMasked: cfg?.remoteBrowserWsEnc ? '••••••••' : '',
      hasRemoteBrowserWs: Boolean(cfg?.remoteBrowserWsEnc),
      globalProxyMasked: cfg?.globalProxyEnc ? '••••••••' : '',
      hasGlobalProxy: Boolean(cfg?.globalProxyEnc),
      mpClientId: cfg?.mpClientId || '',
      mpClientSecretMasked: cfg?.mpClientSecretEnc ? '••••••••' : '',
      hasMpClientSecret: Boolean(cfg?.mpClientSecretEnc),
      pagbankClientId: cfg?.pagbankClientId || '',
      pagbankClientSecretMasked: cfg?.pagbankClientSecretEnc ? '••••••••' : '',
      hasPagbankSecret: Boolean(cfg?.pagbankClientSecretEnc),
      detectedWhatsappFormatted: fallback.formatted,
      updatedAt: cfg?.updatedAt || '',
    });
  });

  // PUT /api/admin/support-settings
  router.put('/admin/support-settings', requireSuperAdmin, async (req: AuthenticatedRequest, res) => {
    try {
      const rawWhatsapp = String(req.body?.supportWhatsapp ?? '').trim();
      const phoneCheck = normalizeSupportWhatsapp(rawWhatsapp);
      if (!phoneCheck.valid) {
        res.status(400).json({
          error: 'Número de WhatsApp de suporte inválido. Informe DDD + número (ex: 71999999999).',
        });
        return;
      }

      const gatewayCheck = sanitizeTutorialUrl(req.body?.gatewayTutorialUrl);
      if (!gatewayCheck.ok) {
        res.status(400).json({ error: gatewayCheck.error });
        return;
      }

      const panelCheck = sanitizeTutorialUrl(req.body?.panelTutorialUrl);
      if (!panelCheck.ok) {
        res.status(400).json({ error: panelCheck.error });
        return;
      }

      const db = getDb();
      const updatedAt = new Date().toISOString();

      let geminiApiKey = db.platformSupport?.geminiApiKey || '';
      if (req.body?.geminiApiKey !== undefined) {
        const incomingGemini = String(req.body.geminiApiKey).trim();
        if (incomingGemini === '') {
          geminiApiKey = '';
        } else if (incomingGemini !== '••••••••') {
          geminiApiKey = encryptSecret(incomingGemini);
        }
      }

      let remoteBrowserWsEnc = db.platformSupport?.remoteBrowserWsEnc || '';
      if (req.body?.remoteBrowserWsUrl !== undefined) {
        const incomingWs = String(req.body.remoteBrowserWsUrl).trim();
        if (incomingWs === '') {
          remoteBrowserWsEnc = '';
        } else if (incomingWs !== '••••••••') {
          const wsCheck = await validateRemoteBrowserWsUrl(incomingWs);
          if (!wsCheck.valid || !wsCheck.normalizedUrl) {
            res.status(400).json({ error: wsCheck.error || 'URL WebSocket Browser inválida.' });
            return;
          }
          remoteBrowserWsEnc = encryptSecret(wsCheck.normalizedUrl);
        }
      }

      let globalProxyEnc = db.platformSupport?.globalProxyEnc || '';
      if (req.body?.globalProxyUrl !== undefined) {
        const incomingProxy = String(req.body.globalProxyUrl).trim();
        if (incomingProxy === '') {
          globalProxyEnc = '';
        } else if (incomingProxy !== '••••••••') {
          const proxyCheck = await validateProxyUrl(incomingProxy);
          if (!proxyCheck.valid || !proxyCheck.normalizedUrl) {
            res.status(400).json({ error: proxyCheck.error || 'URL de Proxy Residencial inválida.' });
            return;
          }
          globalProxyEnc = encryptSecret(proxyCheck.normalizedUrl);
        }
      }

      const incomingMpSecret = String(req.body?.mpClientSecret ?? '').trim();
      const mpClientSecretEnc = incomingMpSecret && incomingMpSecret !== '••••••••'
        ? encryptSecret(incomingMpSecret)
        : (db.platformSupport?.mpClientSecretEnc || '');

      const incomingPagbankSecret = String(req.body?.pagbankClientSecret ?? '').trim();
      const pagbankClientSecretEnc = incomingPagbankSecret && incomingPagbankSecret !== '••••••••'
        ? encryptSecret(incomingPagbankSecret)
        : (db.platformSupport?.pagbankClientSecretEnc || '');

      const savedSupport = {
        supportWhatsapp: phoneCheck.waDigits,
        gatewayTutorialUrl: gatewayCheck.url,
        panelTutorialUrl: panelCheck.url,
        geminiApiKey,
        remoteBrowserWsEnc,
        globalProxyEnc,
        mpClientId: String(req.body?.mpClientId ?? db.platformSupport?.mpClientId ?? '').trim(),
        mpClientSecretEnc,
        pagbankClientId: String(req.body?.pagbankClientId ?? db.platformSupport?.pagbankClientId ?? '').trim(),
        pagbankClientSecretEnc,
        updatedAt,
      };
      db.platformSupport = savedSupport;
      persistStore();

      const fallback = detectSuperAdminFallbackWhatsapp(db);
      res.json({
        supportWhatsapp: savedSupport.supportWhatsapp,
        gatewayTutorialUrl: savedSupport.gatewayTutorialUrl,
        panelTutorialUrl: savedSupport.panelTutorialUrl,
        geminiApiKeyMasked: savedSupport.geminiApiKey ? '••••••••' : '',
        hasGeminiApiKey: Boolean(savedSupport.geminiApiKey),
        remoteBrowserWsMasked: savedSupport.remoteBrowserWsEnc ? '••••••••' : '',
        hasRemoteBrowserWs: Boolean(savedSupport.remoteBrowserWsEnc),
        globalProxyMasked: savedSupport.globalProxyEnc ? '••••••••' : '',
        hasGlobalProxy: Boolean(savedSupport.globalProxyEnc),
        mpClientId: savedSupport.mpClientId || '',
        mpClientSecretMasked: savedSupport.mpClientSecretEnc ? '••••••••' : '',
        hasMpClientSecret: Boolean(savedSupport.mpClientSecretEnc),
        pagbankClientId: savedSupport.pagbankClientId || '',
        pagbankClientSecretMasked: savedSupport.pagbankClientSecretEnc ? '••••••••' : '',
        hasPagbankSecret: Boolean(savedSupport.pagbankClientSecretEnc),
        detectedWhatsappFormatted: fallback.formatted,
        updatedAt,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Erro ao atualizar configurações globais.',
      });
    }
  });

  // POST /api/admin/test-remote-browser
  router.post('/admin/test-remote-browser', requireSuperAdmin, async (req: AuthenticatedRequest, res) => {
    try {
      const incomingWs =
        req.body?.remoteBrowserWsUrl !== undefined
          ? String(req.body.remoteBrowserWsUrl)
          : undefined;
      const result = await testRemoteBrowserWsConnection(incomingWs);
      if (!result.ok) {
        res.status(400).json({
          success: false,
          ok: false,
          engine: result.engine,
          latencyMs: result.latencyMs,
          error: result.message,
          message: result.message,
        });
        return;
      }
      res.json({
        success: true,
        ok: true,
        engine: result.engine,
        latencyMs: result.latencyMs,
        browserVersion: result.browserVersion,
        userAgent: result.userAgent,
        message: result.message,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Falha inesperada ao testar navegador remoto.';
      res.status(400).json({
        success: false,
        ok: false,
        error: msg,
        message: msg,
      });
    }
  });

  // GET /api/admin/system/export-backup
  router.get('/admin/system/export-backup', requireSuperAdmin, (_req: AuthenticatedRequest, res) => {
    const backupJson = exportStateJson();
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename=painelsync-backup-${new Date().toISOString().slice(0, 10)}.json`);
    res.send(backupJson);
  });

  // POST /api/admin/system/import-backup
  router.post('/admin/system/import-backup', requireSuperAdmin, (req: AuthenticatedRequest, res) => {
    const jsonStr = typeof req.body?.backupJson === 'string' ? req.body.backupJson : JSON.stringify(req.body);
    const success = importStateJson(jsonStr);
    if (!success) {
      res.status(400).json({ error: 'Arquivo de backup inválido ou sem dados suficientes.' });
      return;
    }
    res.json({ success: true, message: 'Backup restaurado com sucesso!' });
  });

  // POST /api/admin/system/keep-alive
  router.post('/admin/system/keep-alive', requireSuperAdmin, async (_req: AuthenticatedRequest, res) => {
    const result = await pingDatabaseKeepAlive();
    res.json(result);
  });

  // =========================================================================
  // CAMPAIGN & INTELLIGENT DISPATCH MODULE
  // =========================================================================

  router.get('/campaigns', requireAuth, (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const db = getDb();
    if (!db.campaigns) db.campaigns = [];
    if (!db.campaignRecipients) db.campaignRecipients = [];
    if (!db.contactOptOuts) db.contactOptOuts = [];

    const tenantCampaigns = db.campaigns
      .filter((c) => c.tenantId === tenantId)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .map((c) => {
        const recipients = db.campaignRecipients!.filter((r) => r.campanhaId === c.id);
        const total = recipients.length;
        const pendente = recipients.filter((r) => r.status === 'pendente').length;
        const enviado = recipients.filter(
          (r) => r.status === 'enviado' || r.status === 'respondeu',
        ).length;
        const respondeu = recipients.filter((r) => r.status === 'respondeu').length;
        const erro = recipients.filter((r) => r.status === 'erro').length;
        const optOut = recipients.filter((r) => r.status === 'opt_out').length;

        return {
          ...c,
          counts: { total, pendente, enviado, respondeu, erro, optOut },
        };
      });

    const optOutsCount = db.contactOptOuts.filter((o) => o.tenantId === tenantId).length;
    res.json({ items: tenantCampaigns, optOutsCount });
  });

  router.post('/campaigns', requireAuth, async (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const {
      nome,
      tipo,
      mensagemVariacao1,
      mensagemVariacao2,
      imagemUrl,
      palavraChaveResposta,
      mensagemRespostaAutomatica,
      horarioInicio,
      horarioFim,
      limiteDiario,
      delayMinSegundos,
      delayMaxSegundos,
      targetAudience,
      manualPhones,
      sessaoBaileys,
      startImmediately,
    } = req.body || {};

    if (!nome || !mensagemVariacao1) {
      res.status(400).json({ error: 'Nome da campanha e Mensagem Variação 1 são obrigatórios.' });
      return;
    }

    const cleanImageUrl = String(imagemUrl || '').trim();
    if (cleanImageUrl) {
      try {
        await validatePublicHttpsUrl(cleanImageUrl);
      } catch (err) {
        res.status(400).json({
          error:
            err instanceof Error
              ? `URL da imagem inválida: ${err.message}`
              : 'URL da imagem inválida. Use HTTPS público.',
        });
        return;
      }
    }

    const db = getDb();
    if (!db.campaigns) db.campaigns = [];
    if (!db.campaignRecipients) db.campaignRecipients = [];
    if (!db.contactOptOuts) db.contactOptOuts = [];

    const resolvedSessionTenantId =
      req.auth!.role === 'SUPER_ADMIN' && typeof sessaoBaileys === 'string' && sessaoBaileys.trim()
        ? sessaoBaileys.trim()
        : tenantId;

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const campaignId = newId('cmp');
    const minSec = Math.max(10, Number(delayMinSegundos) || 45);
    const maxSec = Math.max(minSec, Number(delayMaxSegundos) || 150);

    const newCamp: CampaignRecord = {
      id: campaignId,
      tenantId,
      nome: String(nome).trim(),
      tipo: (tipo || 'aviso') as CampaignType,
      status: startImmediately ? 'rodando' : 'rascunho',
      mensagemVariacao1: String(mensagemVariacao1).trim(),
      mensagemVariacao2: String(mensagemVariacao2 || '').trim(),
      imagemUrl: cleanImageUrl,
      palavraChaveResposta: String(palavraChaveResposta || '').trim(),
      mensagemRespostaAutomatica: String(mensagemRespostaAutomatica || '').trim(),
      horarioInicio: String(horarioInicio || '09:00').trim(),
      horarioFim: String(horarioFim || '19:00').trim(),
      limiteDiario: Math.max(1, Number(limiteDiario) || 30),
      delayMinSegundos: minSec,
      delayMaxSegundos: maxSec,
      sessaoBaileys: resolvedSessionTenantId,
      createdAt: now,
      updatedAt: now,
    };

    const tenantOptOuts = db.contactOptOuts.filter((o) => o.tenantId === tenantId);
    const isPhoneOptedOut = (phone: string) =>
      tenantOptOuts.some((o) => whatsappNumbersMatch(o.telefone, phone));

    const targetList: Array<{ name: string; whatsapp: string; customerId?: string }> = [];

    if (targetAudience === 'manual' && typeof manualPhones === 'string') {
      const lines = manualPhones.split(/[\n,;]+/);
      for (const line of lines) {
        const raw = line.trim();
        if (!raw) continue;
        // Support "Nome - 5571999999999" or "5571999999999"
        const digits = raw.replace(/\D/g, '');
        if (digits.length >= 8) {
          const namePart = raw.replace(/[\d\s()+-]+/g, ' ').trim();
          targetList.push({ name: namePart || 'Cliente', whatsapp: digits });
        }
      }
    } else {
      const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
      const tenantCustomers = (db.customers || []).filter(
        (c) => c.tenantId === tenantId && isCustomerNotDeleted(c),
      );
      for (const cust of tenantCustomers) {
        const custDigits = cust.whatsapp.replace(/\D/g, '');
        if (custDigits.length < 8) continue;
        if (isPhoneOptedOut(custDigits)) continue;

        const effectiveStatus = computeEffectiveCustomerStatus(cust);
        const expMs = new Date(cust.expiresAt).getTime();

        if (targetAudience === 'active' && effectiveStatus !== 'ACTIVE' && effectiveStatus !== 'EXPIRING') {
          continue;
        }
        if (targetAudience === 'expired') {
          const isExpiredStatus = effectiveStatus === 'EXPIRED' || effectiveStatus === 'BLOCKED';
          const withinLast30Days =
            Number.isFinite(expMs) && expMs <= nowMs && nowMs - expMs <= thirtyDaysMs;
          if (!isExpiredStatus || !withinLast30Days) continue;
        }

        targetList.push({ name: cust.name, whatsapp: cust.whatsapp, customerId: cust.id });
      }
    }

    const addedPhones: string[] = [];
    for (const item of targetList) {
      const clean = item.whatsapp.replace(/\D/g, '');
      if (!clean || clean.length < 8) continue;
      if (isPhoneOptedOut(clean)) continue;
      if (addedPhones.some((existing) => whatsappNumbersMatch(existing, clean))) continue;
      addedPhones.push(clean);

      db.campaignRecipients.push({
        id: newId('cpr'),
        campanhaId: campaignId,
        tenantId,
        clienteId: item.customerId || null,
        nome: item.name,
        telefone: clean,
        status: 'pendente',
        variacaoUsada: '1',
      });
    }

    db.campaigns.push(newCamp);
    persistStore();
    res.json({
      ok: true,
      campaign: {
        ...newCamp,
        counts: {
          total: addedPhones.length,
          pendente: addedPhones.length,
          enviado: 0,
          respondeu: 0,
          erro: 0,
          optOut: 0,
        },
      },
      recipientsCount: addedPhones.length,
    });
  });

  router.post('/campaigns/:id/action', requireAuth, (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const campaignId = req.params.id;
    const action = String(req.body?.action || '').trim();

    const db = getDb();
    if (!db.campaigns) db.campaigns = [];
    const camp = db.campaigns.find((c) => c.id === campaignId && c.tenantId === tenantId);
    if (!camp) {
      res.status(404).json({ error: 'Campanha não encontrada.' });
      return;
    }

    if (action === 'start' || action === 'resume') {
      camp.status = 'rodando';
    } else if (action === 'pause') {
      camp.status = 'pausada';
    } else if (action === 'cancel') {
      camp.status = 'cancelada';
    } else {
      res.status(400).json({ error: 'Ação inválida.' });
      return;
    }

    camp.updatedAt = new Date().toISOString();
    persistStore();
    res.json({ ok: true, campaign: camp });
  });

  router.delete('/campaigns/:id', requireAuth, (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const campaignId = req.params.id;

    const db = getDb();
    if (!db.campaigns) db.campaigns = [];
    if (!db.campaignRecipients) db.campaignRecipients = [];

    const idx = db.campaigns.findIndex((c) => c.id === campaignId && c.tenantId === tenantId);
    if (idx === -1) {
      res.status(404).json({ error: 'Campanha não encontrada.' });
      return;
    }

    db.campaigns.splice(idx, 1);
    db.campaignRecipients = db.campaignRecipients.filter((r) => r.campanhaId !== campaignId);
    persistStore();

    res.json({ ok: true });
  });

  router.get('/campaigns/:id/recipients', requireAuth, (req: AuthenticatedRequest, res) => {
    const tenantId = req.auth!.tenantId;
    const campaignId = req.params.id;

    const db = getDb();
    if (!db.campaignRecipients) db.campaignRecipients = [];
    const recipients = db.campaignRecipients.filter((r) => r.campanhaId === campaignId && r.tenantId === tenantId);

    res.json({ items: recipients });
  });

  return router;
}
