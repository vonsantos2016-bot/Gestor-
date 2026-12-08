import type {
  AdminSupportSettings,
  BaileysSessionStatus,
  BaileysSessionSummary,
  BillingFeedbackSummaryResponse,
  BotDiagnosticsResponse,
  CampaignRecord,
  CampaignRecipientRecord,
  CampaignType,
  CollectionSequenceResult,
  CustomerItem,
  DashboardKpis,
  DiscoveryResponse,
  FinancialTransaction,
  GatewayItem,
  IntegrationLog,
  IntegrationMode,
  InvoiceItem,
  MonthlyFinancialPoint,
  OperatorNotification,
  PixCharge,
  PixProvider,
  PlanItem,
  PlanType,
  PublicPayInfo,
  PublicSupportInfo,
  Quote,
  QuoteItem,
  ServerConnectionMode,
  ServerConnectionStage,
  ServerItem,
  ServerType,
  StoreItem,
  StoreItemCategory,
  StoreOrder,
  SubscriptionStatus,
  SupportedProviderMeta,
  Tenant,
  User,
  WhatsappConfig,
} from '../types';

// Access and refresh tokens remain strictly in JS memory (never localStorage/sessionStorage).
let memoryAccessToken: string | null = null;
let memoryRefreshToken: string | null = null;

export function setSessionTokens(accessToken: string | null, refreshToken: string | null): void {
  memoryAccessToken = accessToken;
  memoryRefreshToken = refreshToken;
}

export function getAccessToken(): string | null {
  return memoryAccessToken;
}

export function clearSessionTokens(): void {
  memoryAccessToken = null;
  memoryRefreshToken = null;
}

async function tryRefreshAccessToken(): Promise<boolean> {
  if (!memoryRefreshToken) return false;
  try {
    const res = await fetch('/api/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: memoryRefreshToken }),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { accessToken: string; refreshToken: string };
    memoryAccessToken = data.accessToken;
    memoryRefreshToken = data.refreshToken;
    return true;
  } catch {
    return false;
  }
}

async function request<T>(path: string, options: RequestInit = {}, retryOn401 = true): Promise<T> {
  const headers = new Headers(options.headers || {});
  if (!headers.has('Content-Type') && options.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (memoryAccessToken) {
    headers.set('Authorization', `Bearer ${memoryAccessToken}`);
  }

  const res = await fetch(path, { ...options, headers });

  if (res.status === 401 && retryOn401 && memoryRefreshToken && !path.startsWith('/api/auth/')) {
    const refreshed = await tryRefreshAccessToken();
    if (refreshed) {
      return request<T>(path, options, false);
    }
  }

  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    canForceLocal?: boolean;
    stage?: ServerConnectionStage;
    stageLabel?: string;
    ramStatus?: { totalGb: number; freeMb: number; allowed: boolean };
  } & T;
  if (!res.ok) {
    const err = new Error(data.error || `Erro na requisição (${res.status})`) as Error & {
      canForceLocal?: boolean;
      stage?: ServerConnectionStage;
      stageLabel?: string;
      ramStatus?: { totalGb: number; freeMb: number; allowed: boolean };
    };
    if (data.canForceLocal) err.canForceLocal = true;
    if (data.stage) err.stage = data.stage;
    if (data.stageLabel) err.stageLabel = data.stageLabel;
    if (data.ramStatus) err.ramStatus = data.ramStatus;
    throw err;
  }
  return data;
}

export interface AuthSessionResponse {
  accessToken: string;
  refreshToken: string;
  user: User;
  tenant: Tenant;
}

export const api = {
  // Auth
  getBootstrapStatus: () => request<{ needsBootstrap: boolean }>('/api/auth/bootstrap-status'),

  bootstrapAdmin: (payload: {
    name: string;
    email: string;
    password: string;
    companyName: string;
  }) =>
    request<AuthSessionResponse>('/api/auth/bootstrap-admin', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  login: (payload: { email: string; password: string }) =>
    request<AuthSessionResponse>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  register: (payload: { name: string; email: string; password: string; companyName: string }) =>
    request<AuthSessionResponse>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  forgotPassword: (email: string) =>
    request<{ ok: boolean; message: string }>('/api/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email }),
    }),

  // Dashboard
  getDashboardKpis: () => request<DashboardKpis>('/api/dashboard/kpis'),
  getRecentActivity: () => request<{ items: IntegrationLog[] }>('/api/dashboard/recent-activity'),

  // Servers
  getServers: () => request<{ items: ServerItem[] }>('/api/servers'),
  getServer: (id: string) => request<{ item: ServerItem }>(`/api/servers/${id}`),
  discoverServer: (url: string) =>
    request<DiscoveryResponse>('/api/servers/discover', {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),
  createServer: (payload: {
    name: string;
    type: ServerType;
    url: string;
    clientsPath?: string;
    configPath?: string;
    integrationMode: IntegrationMode;
    connectionMode?: ServerConnectionMode;
    sandbox: boolean;
    creditsTotal: number;
    creditsRemaining: number;
    credentials: {
      username: string;
      password: string;
      apiKey: string;
      proxy: string;
      antiBlockEndpoint?: string;
      proxyUrl?: string;
      remoteBrowserWsUrl?: string;
      manualSessionCookie?: string;
    };
    customActions?: import('../types').ServerCustomActions;
    fieldMapping?: import('../types').ServerJsonFieldMapping;
    rpaConfig?: import('../types').ServerRpaConfig;
  }) =>
    request<{ item: ServerItem; connectingAsync?: boolean }>('/api/servers', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateServer: (
    id: string,
    payload: {
      name?: string;
      type?: ServerType;
      url?: string;
      clientsPath?: string;
      configPath?: string;
      integrationMode?: IntegrationMode;
      connectionMode?: ServerConnectionMode;
      sandbox?: boolean;
      autoConnect?: boolean;
      creditsTotal?: number;
      creditsRemaining?: number;
      credentials?: {
        username?: string;
        password?: string;
        apiKey?: string;
        proxy?: string;
        antiBlockEndpoint?: string;
        proxyUrl?: string;
        remoteBrowserWsUrl?: string;
        manualSessionCookie?: string;
      };
      customActions?: import('../types').ServerCustomActions;
      fieldMapping?: import('../types').ServerJsonFieldMapping;
      rpaConfig?: import('../types').ServerRpaConfig;
    },
  ) =>
    request<{ item: ServerItem; connectingAsync?: boolean }>(`/api/servers/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  deleteServer: (id: string) =>
    request<{ deleted: boolean }>(`/api/servers/${id}`, { method: 'DELETE' }),
  createBridgeToken: (id: string) =>
    request<{
      ok: boolean;
      bridgeToken: string;
      expiresAt: string;
      expiresInSeconds: number;
      serverUrl: string;
      bridgeUrl: string;
      bookmarkletScript: string;
    }>(`/api/servers/${id}/bridge-token`, { method: 'POST' }),
  getBridgeStatus: (id: string, bridgeToken?: string) => {
    const qs = bridgeToken ? `?bridgeToken=${encodeURIComponent(bridgeToken)}` : '';
    return request<{
      ok: boolean;
      connected: boolean;
      server: ServerItem;
      stage?: ServerConnectionStage;
      stageLabel?: string;
    }>(`/api/servers/${id}/bridge-status${qs}`);
  },
  connectBridgeSession: (payload: {
    serverId: string;
    bridgeToken?: string;
    payload: string;
  }) =>
    request<{
      ok: boolean;
      success?: boolean;
      message?: string;
      serverId: string;
      server?: ServerItem;
      cookiesCount: number;
      localStorageKeysCount?: number;
      hasToken: boolean;
    }>('/api/servers/bridge-connect', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  testServerConnection: (id: string) =>
    request<{
      ok: boolean;
      success?: boolean;
      async?: boolean;
      error?: string;
      server: ServerItem;
      recordsFound?: number | null;
      detectedFields?: string[];
      stage?: ServerConnectionStage;
      stageLabel?: string;
      usedGemini?: boolean;
      ramStatus?: { totalGb: number; freeMb: number; allowed: boolean };
      log?: IntegrationLog;
    }>(`/api/servers/${id}/test-connection`, { method: 'POST' }),
  syncServer: (id: string) =>
    request<import('../types').ServerSyncResult>(`/api/servers/${id}/sync`, { method: 'POST' }),
  syncServerAsync: (id: string) =>
    request<{ status?: string; job: import('../types').SyncJobProgress; alreadyRunning: boolean }>(
      `/api/servers/${id}/sync-async`,
      { method: 'POST' },
    ),
  getSyncJobStatus: (jobId: string) =>
    request<{ job: import('../types').SyncJobProgress; server: ServerItem | null }>(
      `/api/servers/sync-jobs/${jobId}`,
    ),
  getSyncStatus: (params?: { jobId?: string; serverId?: string }) => {
    const qs = new URLSearchParams();
    if (params?.jobId) qs.set('jobId', params.jobId);
    if (params?.serverId) qs.set('serverId', params.serverId);
    const query = qs.toString();
    return request<{
      status: 'idle' | 'syncing' | 'completed' | 'failed';
      job: import('../types').SyncJobProgress | null;
      server: ServerItem | null;
    }>(`/api/sync/status${query ? `?${query}` : ''}`);
  },
  quickTestServer: (id: string) =>
    request<{
      username: string;
      password: string;
      serverUrl: string;
      expiresAt: string;
      sandbox: boolean;
      log: IntegrationLog;
    }>(`/api/servers/${id}/quick-test`, { method: 'POST' }),

  // Customers
  getCustomers: (params?: {
    search?: string;
    status?: string;
    pendingReview?: boolean;
    page?: number;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.search) qs.set('search', params.search);
    if (params?.status && params.status !== 'ALL') qs.set('status', params.status);
    if (params?.pendingReview) qs.set('pendingReview', 'true');
    if (params?.page !== undefined) qs.set('page', String(params.page));
    if (params?.limit !== undefined) qs.set('limit', String(params.limit));
    const query = qs.toString();
    return request<{
      items: CustomerItem[];
      total?: number;
      page?: number;
      limit?: number;
      totalPages?: number;
    }>(`/api/customers${query ? `?${query}` : ''}`);
  },
  createCustomer: (payload: {
    name: string;
    whatsapp: string;
    cpfCnpj?: string;
    planPriceCents?: number | null;
    email: string;
    serverId: string;
    planId: string;
    username?: string;
    password?: string;
    notes?: string;
  }) =>
    request<{ item: CustomerItem }>('/api/customers', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateCustomer: (
    id: string,
    payload: Partial<{
      name: string;
      manualName: boolean;
      whatsapp: string;
      cpfCnpj: string;
      planPriceCents: number | null;
      email: string;
      serverId: string;
      planId: string;
      username: string;
      password: string;
      expiresAt: string;
      status: string;
      notes: string;
    }>,
  ) =>
    request<{ item: CustomerItem }>(`/api/customers/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  syncCustomer: (id: string) =>
    request<{ item: CustomerItem; log: IntegrationLog }>(`/api/customers/${id}/sync`, {
      method: 'POST',
    }),
  renewCustomer: (id: string, days = 30) =>
    request<{ item: CustomerItem; log: IntegrationLog }>(`/api/customers/${id}/renew`, {
      method: 'POST',
      body: JSON.stringify({ days }),
    }),
  blockCustomer: (id: string, unblock?: boolean) =>
    request<{ item: CustomerItem; log: IntegrationLog }>(`/api/customers/${id}/block`, {
      method: 'POST',
      body: JSON.stringify({ unblock }),
    }),
  deleteCustomer: (id: string, forceLocal = false) =>
    request<{ deleted: boolean; softDeleted: boolean; deletedAt: string; log: IntegrationLog }>(
      `/api/customers/${id}${forceLocal ? '?forceLocal=true' : ''}`,
      { method: 'DELETE' },
    ),
  generateCustomerPix: (id: string, gatewayId?: string) =>
    request<{ charge: PixCharge; customerName: string; planName: string }>(
      `/api/customers/${id}/generate-pix`,
      {
        method: 'POST',
        body: JSON.stringify({ gatewayId }),
      },
    ),
  chargeCustomerWhatsapp: (id: string) =>
    request<{
      charge: PixCharge;
      customerName: string;
      planName: string;
      recipient: string;
      previewMessage: string;
      whatsappSent: boolean;
      log: IntegrationLog;
    }>(`/api/customers/${id}/charge-whatsapp`, {
      method: 'POST',
    }),
  sendCustomerWhatsapp: (id: string) =>
    request<{ sent: boolean; recipient: string; previewMessage: string; log: IntegrationLog }>(
      `/api/customers/${id}/send-whatsapp`,
      { method: 'POST' },
    ),

  // Plans
  getPlans: () => request<{ items: PlanItem[] }>('/api/plans'),
  createPlan: (payload: {
    name: string;
    serverId: string;
    durationDays: number;
    priceCents: number;
    externalPlanId: string;
  }) =>
    request<{ item: PlanItem }>('/api/plans', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updatePlan: (
    id: string,
    payload: Partial<{
      name: string;
      serverId: string;
      durationDays: number;
      priceCents: number;
      externalPlanId: string;
    }>,
  ) =>
    request<{ item: PlanItem }>(`/api/plans/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  deletePlan: (id: string) =>
    request<{ deleted: boolean }>(`/api/plans/${id}`, { method: 'DELETE' }),

  // Gateways
  getGateways: () =>
    request<{ items: GatewayItem[]; supportedProviders: SupportedProviderMeta[] }>('/api/gateways'),
  saveGateway: (payload: {
    provider: PixProvider;
    label: string;
    sandbox: boolean;
    active: boolean;
    apiKey?: string;
    clientId?: string;
    clientSecret?: string;
    webhookSecret?: string;
    certificateData?: string;
    certificatePassword?: string;
    pixKey?: string;
    customApiUrl?: string;
    customBrCodePath?: string;
    customTxidPath?: string;
    fallbackCpfCnpj?: string;
  }) =>
    request<{ item: GatewayItem }>('/api/gateways', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateGateway: (
    id: string,
    payload: Partial<{
      label: string;
      sandbox: boolean;
      active: boolean;
      apiKey: string;
      clientId: string;
      clientSecret: string;
      webhookSecret: string;
      certificateData: string;
      certificatePassword: string;
      pixKey: string;
      customApiUrl: string;
      customBrCodePath: string;
      customTxidPath: string;
      fallbackCpfCnpj: string;
    }>,
  ) =>
    request<{ item: GatewayItem }>(`/api/gateways/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  deleteGateway: (id: string) =>
    request<{ deleted: boolean }>(`/api/gateways/${id}`, { method: 'DELETE' }),
  testGatewayPix: (id: string) =>
    request<{ charge: PixCharge; gatewayLabel: string }>(`/api/gateways/${id}/test-pix`, {
      method: 'POST',
    }),
  verifyGatewayConnection: (id: string) =>
    request<{
      ok: boolean;
      connectionStatus: string;
      message: string;
      item: GatewayItem;
    }>(`/api/gateways/${id}/verify-connection`, {
      method: 'POST',
    }),
  getMercadoPagoOAuthUrl: () =>
    request<{ url: string; redirectUri: string; state: string }>('/api/gateway/mercadopago/connect'),
  getPagBankOAuthUrl: () =>
    request<{ url: string; redirectUri: string; state: string }>('/api/gateway/pagbank/connect'),
  disconnectMercadoPagoOAuth: () =>
    request<{ ok: boolean }>('/api/gateway/mercadopago/disconnect', { method: 'POST' }),
  disconnectPagBankOAuth: () =>
    request<{ ok: boolean }>('/api/gateway/pagbank/disconnect', { method: 'POST' }),

  // Webhook simulation helper for Pix modal
  triggerPaymentWebhook: (gateway: PixProvider, tenantId: string, txid: string) =>
    request<{ received: boolean; reconciled: boolean; status?: string; renewedCustomer?: string }>(
      `/api/webhooks/payments/${gateway}/${tenantId}`,
      {
        method: 'POST',
        body: JSON.stringify({ txid, status: 'PAID' }),
      },
    ),

  // WhatsApp (Baileys) & Invoices
  getBaileysStatus: () => request<{ session: BaileysSessionStatus }>('/api/whatsapp/baileys/status'),
  getBaileysSessions: () =>
    request<{ sessions: BaileysSessionSummary[] }>('/api/whatsapp/baileys/sessions'),
  connectBaileys: (payload?: { pairingPhone?: string; forceNew?: boolean }) =>
    request<{ session: BaileysSessionStatus }>('/api/whatsapp/baileys/connect', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),
  disconnectBaileys: () =>
    request<{ session: BaileysSessionStatus }>('/api/whatsapp/baileys/disconnect', {
      method: 'POST',
    }),
  testBaileysSend: (payload: { phone: string; text: string }) =>
    request<{ delivered: boolean; reason: string }>('/api/whatsapp/baileys/test-send', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getWhatsappConfig: () => request<{ config: WhatsappConfig }>('/api/whatsapp/config'),
  updateWhatsappConfig: (
    payload: Partial<{
      apiUrl: string;
      apiKey: string;
      webhookSecret: string;
      instanceName: string;
      active: boolean;
      botEnabled: boolean;
      autoCollectionEnabled: boolean;
      botTriggerRule: import('../types').BotTriggerRule;
      botExactMatchKeywords: string;
      billingMessageTemplate: string;
      renewalReceiptTemplate: string;
      invoiceCanceledTemplate: string;
      reminderDaysBefore: number;
      antiBanLevel: 'MODERATE' | 'REINFORCED' | 'MAX_SECURITY';
      botWelcomeMessage: { text: string; mediaType: 'text' | 'image' | 'audio'; mediaUrl?: string };
      botOption1Enabled: boolean;
      botOption1Renew: { text: string; mediaType: 'text' | 'image' | 'audio'; mediaUrl?: string };
      botOption2Enabled: boolean;
      botOption2Data: { text: string; mediaType: 'text' | 'image' | 'audio'; mediaUrl?: string };
      botOption3Enabled: boolean;
      botTrialFollowupEnabled: boolean;
      botOption3Trial: { text: string; mediaType: 'text' | 'image' | 'audio'; mediaUrl?: string };
      botOption3TrialBlocked: { text: string; mediaType: 'text' | 'image' | 'audio'; mediaUrl?: string };
      botTrialActionName: string;
      botTrialPackageId: string;
      botTrialBlockDays: number;
      botOption0Enabled: boolean;
      botOption0Handoff: { text: string; mediaType: 'text' | 'image' | 'audio'; mediaUrl?: string };
      humanAgentWhatsapp: string;
      humanAgentTemplate: { text: string; mediaType: 'text' | 'image' | 'audio'; mediaUrl?: string };
      botOption9Enabled: boolean;
      botOption9Close: { text: string; mediaType: 'text' | 'image' | 'audio'; mediaUrl?: string };
      botFallback: { text: string; mediaType: 'text' | 'image' | 'audio'; mediaUrl?: string };
      botAiEnabled: boolean;
      aiBillingMutationEnabled: boolean;
      billingFeedbackEnabled: boolean;
      botAiPrimarySessionTenantId: string;
      botAiPrimaryPhoneNumber: string;
      botAiAdminNumbers: string;
      botAiDailyLimit: number;
      geminiApiKey: string;
      botOption5DeniedMessage: { text: string; mediaType: 'text' | 'image' | 'audio'; mediaUrl?: string };
      botAiWelcomeMessage: { text: string; mediaType: 'text' | 'image' | 'audio'; mediaUrl?: string };
      botAiSystemContext: string;
      botAntiBanAiMutation: boolean;
    }>,
  ) =>
    request<{ config: WhatsappConfig }>('/api/whatsapp/config', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  testAiConnection: (apiKey?: string) =>
    request<{
      success: boolean;
      model: string;
      latencyMs?: number;
      reply?: string;
      error?: string;
      status?: number;
    }>('/api/ai/test', {
      method: 'POST',
      body: JSON.stringify(apiKey !== undefined ? { apiKey } : {}),
    }),
  getSupportAlerts: () => request<{ items: OperatorNotification[] }>('/api/whatsapp/support-alerts'),
  resolveSupportAlert: (id: string, resumeBot = true) =>
    request<{ item: OperatorNotification }>(`/api/whatsapp/support-alerts/${id}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ resumeBot }),
    }),
  getBotDiagnostics: () => request<BotDiagnosticsResponse>('/api/whatsapp/bot-diagnostics'),
  unpauseBotSessions: (whatsappNormalized?: string) =>
    request<{ ok: boolean; clearedCount: number }>('/api/whatsapp/bot-sessions/unpause', {
      method: 'POST',
      body: JSON.stringify(whatsappNormalized ? { whatsappNormalized } : {}),
    }),
  getInvoices: (status = 'ALL', params?: { page?: number; limit?: number }) => {
    const qs = new URLSearchParams();
    if (status && status !== 'ALL') qs.set('status', status);
    if (params?.page !== undefined) qs.set('page', String(params.page));
    if (params?.limit !== undefined) qs.set('limit', String(params.limit));
    const query = qs.toString();
    return request<{
      items: InvoiceItem[];
      total?: number;
      page?: number;
      limit?: number;
      totalPages?: number;
      paidTotalCents?: number;
      pendingTotalCents?: number;
      totalCount?: number;
    }>(`/api/invoices${query ? `?${query}` : ''}`);
  },
  createInvoice: (payload: {
    customerId: string;
    planId?: string;
    amountCents?: number;
    dueDate?: string;
    sendWhatsapp?: boolean;
    notes?: string;
  }) =>
    request<{
      ok: boolean;
      invoice: InvoiceItem;
      whatsappSent: boolean;
      whatsappReason?: string;
      message: string;
    }>('/api/invoices', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  markInvoicePaid: (
    id: string,
    payload?: {
      paymentMethod?: string;
      renewCustomer?: boolean;
      sendWhatsappReceipt?: boolean;
      notes?: string;
    },
  ) =>
    request<{
      ok: boolean;
      invoice: InvoiceItem;
      remoteRenewed: boolean;
      whatsappReceiptSent: boolean;
      message: string;
    }>(`/api/invoices/${encodeURIComponent(id)}/mark-paid`, {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),
  bulkMarkInvoicesPaid: (payload: {
    ids: string[];
    paymentMethod?: string;
    renewCustomer?: boolean;
    sendWhatsappReceipt?: boolean;
    notes?: string;
  }) =>
    request<{
      ok: boolean;
      totalCount: number;
      successCount: number;
      message: string;
    }>('/api/invoices/bulk-mark-paid', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  sendInvoiceWhatsapp: (id: string) =>
    request<{ ok: boolean; whatsappSent: boolean; message: string }>(
      `/api/invoices/${encodeURIComponent(id)}/send-whatsapp`,
      {
        method: 'POST',
      },
    ),
  cancelInvoice: (id: string, sendWhatsapp = true) =>
    request<{ invoice: InvoiceItem; whatsappSent: boolean; whatsappReason: string }>(
      `/api/invoices/${encodeURIComponent(id)}/cancel`,
      {
        method: 'POST',
        body: JSON.stringify({ sendWhatsapp }),
      },
    ),
  bulkDeleteInvoices: (payload: {
    filter?: 'CANCELED_EXPIRED' | 'PENDING' | 'PAID' | 'TEST';
    ids?: string[];
  }) =>
    request<{ deletedCount: number }>('/api/invoices/bulk', {
      method: 'DELETE',
      body: JSON.stringify(payload),
    }),
  deleteInvoice: (id: string) =>
    request<{ deleted: boolean; id: string }>(`/api/invoices/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  runCollectionSequence: () =>
    request<CollectionSequenceResult>('/api/cron/regua-cobranca', {
      method: 'POST',
    }),
  getBillingFeedbacks: () =>
    request<BillingFeedbackSummaryResponse>('/api/billing/feedbacks'),
  generateBillingFeedbackInsights: () =>
    request<{ summary: string; suggestions: string[]; generatedByAi: boolean }>(
      '/api/billing/feedbacks/insights',
      { method: 'POST' },
    ),
  setCustomerBillingOptOut: (customerId: string, optOutBilling: boolean) =>
    request<{ item: CustomerItem }>(`/api/customers/${encodeURIComponent(customerId)}/opt-out`, {
      method: 'POST',
      body: JSON.stringify({ optOutBilling }),
    }),

  // Public PIX Checkout
  getPublicPayInfo: (chargeToken: string) =>
    request<PublicPayInfo>(`/api/public/pay/${encodeURIComponent(chargeToken)}`),
  simulatePublicPay: (chargeToken: string) =>
    request<{ ok: boolean; status: string }>(`/api/public/pay/${encodeURIComponent(chargeToken)}/simulate`, {
      method: 'POST',
    }),

  // Financial & Quotes
  getFinancialTransactions: (type: 'ALL' | 'INCOME' | 'EXPENSE' = 'ALL') =>
    request<{ items: FinancialTransaction[] }>(
      `/api/financial/transactions${type !== 'ALL' ? `?type=${type}` : ''}`,
    ),
  createFinancialTransaction: (payload: {
    type: 'INCOME' | 'EXPENSE';
    category: string;
    description: string;
    amountCents: number;
    date: string;
    customerId?: string | null;
  }) =>
    request<{ item: FinancialTransaction }>('/api/financial/transactions', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteFinancialTransaction: (id: string) =>
    request<{ deleted: boolean }>(`/api/financial/transactions/${id}`, { method: 'DELETE' }),
  getMonthlyFinancialSummary: (year?: number) =>
    request<{ year: number; months: MonthlyFinancialPoint[] }>(
      `/api/financial/summary-monthly${year ? `?year=${year}` : ''}`,
    ),

  getQuotes: () => request<{ items: Quote[] }>('/api/quotes'),
  createQuote: (payload: {
    customerName: string;
    customerPhone: string;
    items: QuoteItem[];
    validUntil?: string;
  }) =>
    request<{ item: Quote }>('/api/quotes', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateQuote: (
    id: string,
    payload: Partial<{
      customerName: string;
      customerPhone: string;
      items: QuoteItem[];
      status: Quote['status'];
      validUntil: string;
    }>,
  ) =>
    request<{ item: Quote }>(`/api/quotes/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  deleteQuote: (id: string) =>
    request<{ deleted: boolean }>(`/api/quotes/${id}`, { method: 'DELETE' }),
  convertQuoteToPix: (id: string) =>
    request<{ quote: Quote; charge: PixCharge; paymentUrl: string }>(`/api/quotes/${id}/convert-pix`, {
      method: 'POST',
    }),

  // Company Settings
  getCompanySettings: () => request<{ tenant: Tenant }>('/api/company'),
  updateCompanySettings: (payload: { name?: string; autoBlockAfterDays?: number }) =>
    request<{ tenant: Tenant }>('/api/company', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  updateCompanyAiSupportNumbers: (numbers: string[]) =>
    request<{ tenant: Tenant }>('/api/company/ai-support', {
      method: 'PUT',
      body: JSON.stringify({ numbers }),
    }),

  // Store Items & Orders
  getStoreItems: () => request<{ items: StoreItem[] }>('/api/store/items'),
  createStoreItem: (payload: {
    name: string;
    description: string;
    category: StoreItemCategory;
    priceCents: number;
    deliveryMode: 'VOUCHER_STOCK' | 'DYNAMIC_CODE';
    vouchers: string[];
    dynamicPrefix?: string;
    active: boolean;
  }) =>
    request<{ item: StoreItem }>('/api/store/items', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateStoreItem: (
    id: string,
    payload: Partial<{
      name: string;
      description: string;
      category: StoreItemCategory;
      priceCents: number;
      deliveryMode: 'VOUCHER_STOCK' | 'DYNAMIC_CODE';
      vouchers: string[];
      dynamicPrefix: string;
      active: boolean;
    }>,
  ) =>
    request<{ item: StoreItem }>(`/api/store/items/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  deleteStoreItem: (id: string) =>
    request<{ deleted: boolean }>(`/api/store/items/${id}`, { method: 'DELETE' }),

  getStoreOrders: () => request<{ items: StoreOrder[] }>('/api/store/orders'),
  createStoreOrder: (payload: {
    itemId: string;
    buyerName: string;
    buyerWhatsapp: string;
    quantity: number;
  }) =>
    request<{ order: StoreOrder; charge: PixCharge; paymentUrl: string }>('/api/store/orders', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteStoreOrder: (id: string) =>
    request<{ deleted: boolean }>(`/api/store/orders/${id}`, { method: 'DELETE' }),

  // Logs
  getLogs: (params?: {
    status?: string;
    engine?: string;
    search?: string;
    page?: number;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.status && params.status !== 'ALL') qs.set('status', params.status);
    if (params?.engine && params.engine !== 'ALL') qs.set('engine', params.engine);
    if (params?.search) qs.set('search', params.search);
    if (params?.page !== undefined) qs.set('page', String(params.page));
    if (params?.limit !== undefined) qs.set('limit', String(params.limit));
    const query = qs.toString();
    return request<{
      items: IntegrationLog[];
      total?: number;
      page?: number;
      limit?: number;
      totalPages?: number;
    }>(`/api/logs${query ? `?${query}` : ''}`);
  },
  getLogDetail: (id: string) => request<{ item: IntegrationLog }>(`/api/logs/${id}`),

  // Admin
  getAdminTenants: () => request<{ items: Tenant[] }>('/api/admin/tenants'),
  updateAdminTenant: (
    id: string,
    payload: {
      planType?: PlanType;
      maxServers?: number;
      maxClients?: number;
      subscriptionStatus?: SubscriptionStatus;
      expiresAt?: string;
      aiSupportEnabled?: boolean;
      aiSupportMaxNumbers?: number;
    },
  ) =>
    request<{ item: Tenant }>(`/api/admin/tenants/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  // Dynamic Support Banner & Admin Global Support Config
  getSupportInfo: () => request<PublicSupportInfo>('/api/support/public-info'),
  getAdminSupportSettings: () => request<AdminSupportSettings>('/api/admin/support-settings'),
  updateAdminSupportSettings: (payload: {
    supportWhatsapp: string;
    gatewayTutorialUrl: string;
    panelTutorialUrl: string;
    geminiApiKey?: string;
    remoteBrowserWsUrl?: string;
    globalProxyUrl?: string;
    mpClientId?: string;
    mpClientSecret?: string;
    pagbankClientId?: string;
    pagbankClientSecret?: string;
  }) =>
    request<AdminSupportSettings>('/api/admin/support-settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  testRemoteBrowser: (remoteBrowserWsUrl?: string) =>
    request<{
      success: boolean;
      ok: boolean;
      engine?: 'playwright' | 'puppeteer' | 'cdp_ws';
      latencyMs?: number;
      browserVersion?: string;
      userAgent?: string;
      message: string;
      error?: string;
    }>('/api/admin/test-remote-browser', {
      method: 'POST',
      body: JSON.stringify(remoteBrowserWsUrl !== undefined ? { remoteBrowserWsUrl } : {}),
    }),

  // Campaigns & Intelligent Dispatch
  getCampaigns: () =>
    request<{ items: CampaignRecord[]; optOutsCount?: number }>('/api/campaigns'),
  createCampaign: (payload: {
    nome: string;
    tipo: CampaignType;
    mensagemVariacao1: string;
    mensagemVariacao2?: string;
    imagemUrl?: string;
    palavraChaveResposta?: string;
    mensagemRespostaAutomatica?: string;
    horarioInicio: string;
    horarioFim: string;
    limiteDiario: number;
    delayMinSegundos: number;
    delayMaxSegundos: number;
    targetAudience: 'all' | 'active' | 'expired' | 'manual';
    manualPhones?: string;
    startImmediately?: boolean;
  }) =>
    request<{ ok: boolean; campaign: CampaignRecord; recipientsCount: number }>('/api/campaigns', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  campaignAction: (id: string, action: 'start' | 'pause' | 'resume' | 'cancel') =>
    request<{ ok: boolean; campaign: CampaignRecord }>(`/api/campaigns/${id}/action`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),
  deleteCampaign: (id: string) =>
    request<{ ok: boolean }>(`/api/campaigns/${id}`, {
      method: 'DELETE',
    }),
  getCampaignRecipients: (id: string) =>
    request<{ items: CampaignRecipientRecord[] }>(`/api/campaigns/${id}/recipients`),
};
