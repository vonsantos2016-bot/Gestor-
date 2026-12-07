export type UserRole = 'SUPER_ADMIN' | 'TENANT_ADMIN' | 'OPERATOR';
export type PlanType = 'TRIAL' | 'STARTER' | 'PRO' | 'ENTERPRISE';
export type SubscriptionStatus = 'ACTIVE' | 'TRIAL' | 'PAST_DUE' | 'SUSPENDED';
export type IntegrationMode = 'REST_API' | 'WEB_SESSION' | 'CUSTOM_WEBHOOK';
export type ServerConnectionMode = 'STANDARD' | 'ADVANCED_AI';
export type ServerConnectionStage =
  | 'STAGE_1_HTTP'
  | 'STAGE_1_5_FETCH_AI'
  | 'STAGE_2_BROWSER_AI'
  | 'STAGE_3_CACHED'
  | 'MANUAL_SESSION'
  | 'RAM_GUARD'
  | 'SANDBOX'
  | 'FAILED';
export type ServerType = 'XTREAM_UI' | 'XUI_ONE' | 'UNIPLAY' | 'SIGMA' | 'CUSTOM';
export type CustomerStatus = 'ACTIVE' | 'EXPIRING' | 'EXPIRED' | 'BLOCKED';
export type LogStatus = 'SUCCESS' | 'ERROR' | 'SANDBOX';

export type PixProvider =
  | 'MERCADO_PAGO'
  | 'ASAAS'
  | 'EFI_GERENCIANET'
  | 'PAGSEGURO'
  | 'PAGBANK'
  | 'OPENPIX'
  | 'STRIPE_PIX'
  | 'PUSHINPAY'
  | 'CUSTOM_API';

export type AppRoute =
  | '/dashboard'
  | '/servers'
  | '/customers'
  | '/plans'
  | '/financial'
  | '/financial-extra'
  | '/quotes'
  | '/store-items'
  | '/store-sales'
  | '/gateways'
  | '/whatsappsettings'
  | '/messages'
  | '/tools'
  | '/company'
  | '/my-plan'
  | '/logs'
  | '/about'
  | '/adminpanel'
  | '/campaigns';

export interface User {
  id: string;
  tenantId: string;
  name: string;
  email: string;
  role: UserRole;
  createdAt: string;
}

export interface Tenant {
  id: string;
  name: string;
  slug: string;
  planType: PlanType;
  maxServers: number;
  maxClients: number;
  subscriptionStatus: SubscriptionStatus;
  autoBlockAfterDays?: number;
  aiSupportEnabled?: boolean;
  aiSupportMaxNumbers?: number;
  aiSupportNumbers?: string[];
  geminiApiKeyEnc?: string;
  expiresAt: string;
  createdAt: string;
  counts?: {
    users: number;
    servers: number;
    customers: number;
  };
}

export interface ServerCustomActions {
  info?: string;
  clients?: string;
  plans?: string;
  quickTest?: string;
  renew?: string;
  block?: string;
  delete?: string;
}

export interface ServerJsonFieldMapping {
  listRootPath?: string;
  idField?: string;
  usernameField?: string;
  nameField?: string;
  expiresAtField?: string;
  whatsappField?: string;
  statusField?: string;
}

export interface ServerRpaConfig {
  loginUrl?: string;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
  clientsPageUrl?: string;
  searchInputSelector?: string;
  renewButtonSelector?: string;
  deleteButtonSelector?: string;
}

export interface ServerItem {
  id: string;
  tenantId: string;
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
  status: 'ONLINE' | 'OFFLINE' | 'UNVERIFIED' | 'CONNECTING' | 'CONNECTED' | 'ERROR';
  lastSyncAt: string | null;
  hasAdvancedSession?: boolean;
  hasLearnedRecipe?: boolean;
  lastConnectionStage?: ServerConnectionStage;
  lastStageSummary?: string;
  lastLatencyMs?: number;
  customActions?: ServerCustomActions;
  fieldMapping?: ServerJsonFieldMapping;
  rpaConfig?: ServerRpaConfig;
  credentials: {
    username: string;
    passwordMasked: string;
    hasPassword: boolean;
    apiKeyMasked: string;
    hasApiKey: boolean;
    proxyMasked: string;
    hasProxy: boolean;
    remoteBrowserWsMasked?: string;
    hasRemoteBrowserWs?: boolean;
    hasManualSessionCookie?: boolean;
  };
  createdAt: string;
  updatedAt: string;
}

export interface ServerSyncResult {
  ok: boolean;
  server: ServerItem;
  importedPlans: number;
  importedCustomers: number;
  summary: string;
  diagnostics: {
    infoStatus: string;
    clientsStatus: string;
    plansStatus: string;
    rawSamples: Record<string, unknown>;
  };
}

export interface DiscoveryResponse {
  reachable: boolean;
  detectedMode: IntegrationMode;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  httpStatus: number | null;
  contentType: string | null;
  resolvedIp: string | null;
  latencyMs: number;
  summary: string;
}

export interface PlanItem {
  id: string;
  tenantId: string;
  serverId: string;
  name: string;
  durationDays: number;
  priceCents: number;
  externalPlanId: string;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerItem {
  id: string;
  tenantId: string;
  serverId: string;
  planId: string;
  externalId: string | null;
  name: string;
  manualName: boolean;
  pendingReview: boolean;
  syncError: boolean;
  whatsapp: string;
  cpfCnpj: string;
  planPriceCents: number | null;
  email: string;
  username: string;
  password: string;
  status: CustomerStatus;
  rawStatus: CustomerStatus;
  expiresAt: string;
  notes: string;
  lastSyncedAt: string | null;
  optOutBilling?: boolean;
  optOutBillingAt?: string | null;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SyncJobProgress {
  jobId: string;
  tenantId: string;
  serverId: string;
  serverName: string;
  status: 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED';
  batchesProcessed: number;
  totalPages?: number;
  customersProcessed: number;
  totalCustomers?: number;
  progressPercent?: number;
  importedPlans: number;
  importedCustomers: number;
  updatedCustomers: number;
  pendingReviewCount: number;
  summary: string;
  error: string | null;
  diagnostics?: {
    infoStatus: string;
    clientsStatus: string;
    plansStatus: string;
    rawSamples: Record<string, unknown>;
  };
  startedAt: string;
  finishedAt: string | null;
}

export interface GatewayItem {
  id: string;
  tenantId: string;
  provider: PixProvider;
  providerName: string;
  providerDescription: string;
  label: string;
  sandbox: boolean;
  active: boolean;
  hasApiKey: boolean;
  apiKeyMasked: string;
  hasClientId: boolean;
  clientIdMasked: string;
  hasClientSecret: boolean;
  clientSecretMasked: string;
  hasWebhookSecret: boolean;
  webhookSecretMasked: string;
  hasCertificate: boolean;
  certificateMasked: string;
  hasCertificatePassword: boolean;
  pixKey: string;
  customApiUrl: string;
  customBrCodePath: string;
  customTxidPath: string;
  fallbackCpfCnpj: string;
  webhookPath: string;
  oauthConnected: boolean;
  modoConexao?: 'oauth' | 'manual';
  oauthUserNickname?: string;
  oauthTokenExpiresAt?: string;
  connectionMode?: 'OAUTH' | 'MANUAL' | 'NONE';
  connectionStatus?: 'PRODUCTION_CONNECTED' | 'SANDBOX' | 'TOKEN_EXPIRED' | 'DISCONNECTED';
  isTokenExpired?: boolean;
  hasRefreshToken?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SupportedProviderMeta {
  provider: PixProvider;
  name: string;
  description: string;
}

export interface PixCharge {
  id: string;
  tenantId: string;
  gatewayId: string;
  provider: PixProvider;
  customerId: string | null;
  storeOrderId?: string | null;
  description?: string;
  chargeToken?: string;
  txid: string;
  amountCents: number;
  brCode: string;
  qrCodeDataUrl: string;
  status: 'PENDING' | 'PAID' | 'EXPIRED' | 'CANCELED';
  sandbox: boolean;
  expiresAt: string;
  paidAt: string | null;
  createdAt: string;
}

export type InvoiceStage = 'D_MINUS_3' | 'D_MINUS_1' | 'D_ZERO' | 'D_PLUS_1' | 'D_PLUS_3' | 'MANUAL' | 'WEBHOOK';
export type InvoiceStatus = 'PENDING' | 'PAID' | 'EXPIRED' | 'CANCELED';

export interface InvoiceItem {
  id: string;
  tenantId: string;
  customerId: string;
  customerName: string;
  planName?: string;
  serverId: string;
  planId: string;
  pixChargeId: string | null;
  txid: string;
  amountCents: number;
  status: InvoiceStatus;
  stage: InvoiceStage;
  dueDate: string;
  brCode: string;
  qrCodeDataUrl: string;
  paidAt: string | null;
  remoteRenewed: boolean;
  remoteRenewMessage: string | null;
  whatsappSent: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CollectionSequenceResult {
  ok: boolean;
  dispatchDateKey: string;
  evaluated: number;
  sentCount: number;
  dMinus3Sent: number;
  dMinus1Sent: number;
  dZeroSent: number;
  dPlus1Sent: number;
  dPlus3Sent: number;
  skippedDuplicate: number;
  skippedNoGateway: number;
  skippedOptOut?: number;
  errors: number;
  invoices: InvoiceItem[];
}

export type BaileysConnectionStatus =
  | 'DISCONNECTED'
  | 'CONNECTING'
  | 'QR_READY'
  | 'CONNECTED'
  | 'ERROR';

export interface BaileysSessionStatus {
  tenantId: string;
  status: BaileysConnectionStatus;
  qrCodeDataUrl: string | null;
  pairingCode: string | null;
  phoneNumber: string | null;
  pushName: string | null;
  lastError: string | null;
  updatedAt: string;
}

export interface BotMessageTemplate {
  text: string;
  mediaType: 'text' | 'image' | 'audio';
  mediaUrl?: string;
}

export interface BaileysSessionSummary {
  tenantId: string;
  instanceName: string;
  status: BaileysConnectionStatus;
  phoneNumber: string | null;
  pushName: string | null;
}

export type BotTriggerRule =
  | 'AFTER_COLLECTION_OR_EXACT_MATCH'
  | 'AFTER_COLLECTION_ONLY'
  | 'ALWAYS_ACTIVE';

export interface BotDiagnosticEntry {
  id: string;
  at: string;
  remoteJid: string;
  resolvedPhone: string;
  textPreview: string;
  outcome: 'REPLIED' | 'IGNORED' | 'ERROR' | 'HANDOFF_PAUSE';
  reason: string;
}

export interface PausedBotSessionSummary {
  id: string;
  whatsappNormalized: string;
  customerName: string;
  pausedUntil: string | null;
  humanHandoffUntil: string | null;
  sessionClosedAt: string | null;
  lastInteractionAt: string;
  reason: string;
}

export interface BotDiagnosticsResponse {
  diagnostics: BotDiagnosticEntry[];
  pausedSessions: PausedBotSessionSummary[];
  botHealth: {
    baileysStatus: BaileysConnectionStatus;
    active: boolean;
    botEnabled: boolean;
    botTriggerRule: BotTriggerRule;
    pausedCount: number;
  };
}

export interface WhatsappConfig {
  id: string;
  tenantId: string;
  apiUrl?: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  hasWebhookSecret?: boolean;
  webhookSecretMasked?: string;
  webhookUrl?: string;
  instanceName: string;
  active: boolean;
  botEnabled?: boolean;
  autoCollectionEnabled: boolean;
  botTriggerRule?: BotTriggerRule;
  botExactMatchKeywords?: string;
  billingMessageTemplate: string;
  defaultBillingMessageTemplate?: string;
  renewalReceiptTemplate: string;
  invoiceCanceledTemplate?: string;
  reminderDaysBefore: number;
  antiBanLevel?: 'MODERATE' | 'REINFORCED' | 'MAX_SECURITY';
  botWelcomeMessage?: BotMessageTemplate;
  botOption1Enabled?: boolean;
  botOption1Renew?: BotMessageTemplate;
  botOption2Enabled?: boolean;
  botOption2Data?: BotMessageTemplate;
  botOption3Enabled?: boolean;
  botTrialFollowupEnabled?: boolean;
  botOption3Trial?: BotMessageTemplate;
  botOption3TrialBlocked?: BotMessageTemplate;
  botTrialActionName?: string;
  botTrialPackageId?: string;
  botTrialBlockDays?: number;
  botOption0Enabled?: boolean;
  botOption0Handoff?: BotMessageTemplate;
  humanAgentWhatsapp?: string;
  humanAgentTemplate?: BotMessageTemplate;
  botOption9Enabled?: boolean;
  botOption9Close?: BotMessageTemplate;
  botFallback?: BotMessageTemplate;
  botAiEnabled?: boolean;
  aiBillingMutationEnabled?: boolean;
  billingFeedbackEnabled?: boolean;
  botAiPrimarySessionTenantId?: string;
  botAiPrimaryPhoneNumber?: string;
  botAiAdminNumbers?: string;
  botAiDailyLimit?: number;
  geminiApiKeyEnc?: string;
  geminiApiKeyMasked?: string;
  hasGeminiApiKey?: boolean;
  botOption5DeniedMessage?: BotMessageTemplate;
  botAiWelcomeMessage?: BotMessageTemplate;
  botAiSystemContext?: string;
  defaultAiSystemContext?: string;
  botAntiBanAiMutation?: boolean;
  updatedAt: string;
  baileys?: BaileysSessionStatus;
}

export type BillingFeedbackCategory =
  | 'SINAL_TRAVANDO'
  | 'FINANCEIRO'
  | 'PRECO'
  | 'ATENDIMENTO'
  | 'OUTRO';

export interface BillingFeedbackItem {
  id: string;
  tenantId: string;
  customerId?: string | null;
  customerName: string;
  whatsappNormalized: string;
  stage?: InvoiceStage | null;
  category: BillingFeedbackCategory;
  message: string;
  aiReply?: string;
  createdAt: string;
}

export interface BillingFeedbackSummaryResponse {
  feedbacks: BillingFeedbackItem[];
  optOutCustomers: Array<{
    id: string;
    name: string;
    whatsapp: string;
    optOutBillingAt: string | null;
  }>;
  stats: {
    totalFeedbacks: number;
    totalOptOuts: number;
    byCategory: Record<BillingFeedbackCategory, number>;
  };
}

export interface OperatorNotification {
  id: string;
  tenantId: string;
  customerId?: string | null;
  customerName: string;
  whatsappNormalized: string;
  message: string;
  status: 'OPEN' | 'RESOLVED';
  createdAt: string;
}

export type StoreItemCategory = 'CREDITS' | 'APP_CODE' | 'EXTRA_SCREEN' | 'OTHER';

export interface StoreItem {
  id: string;
  tenantId: string;
  name: string;
  description: string;
  category: StoreItemCategory;
  priceCents: number;
  deliveryMode: 'VOUCHER_STOCK' | 'DYNAMIC_CODE';
  vouchers: string[];
  dynamicPrefix?: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StoreOrder {
  id: string;
  tenantId: string;
  itemId: string;
  itemName: string;
  buyerName: string;
  buyerWhatsapp: string;
  quantity: number;
  unitPriceCents: number;
  totalCents: number;
  pixChargeId: string | null;
  txid: string;
  chargeToken: string;
  status: 'PENDING' | 'PAID' | 'DELIVERED' | 'CANCELED';
  deliveredVouchers: string[];
  whatsappDelivered: boolean;
  sandbox?: boolean;
  paidAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicPayInfo {
  chargeToken: string;
  txid: string;
  status: 'PENDING' | 'PAID' | 'EXPIRED' | 'CANCELED';
  amountCents: number;
  brCode: string;
  qrCodeDataUrl: string;
  expiresAt: string;
  paidAt: string | null;
  customerNameMasked: string;
  description: string;
  merchantName: string;
  provider: PixProvider;
  providerName: string;
  sandbox: boolean;
}

export interface IntegrationLog {
  id: string;
  tenantId: string;
  action: string;
  engine: string;
  status: LogStatus;
  summary: string;
  durationMs: number;
  sandbox: boolean;
  errorScreenshot: string | null;
  metadata: Record<string, string | number | boolean | null>;
  createdAt: string;
}

export interface FinancialTransaction {
  id: string;
  tenantId: string;
  type: 'INCOME' | 'EXPENSE';
  category: string;
  description: string;
  amountCents: number;
  date: string;
  customerId?: string | null;
  createdAt: string;
}

export interface MonthlyFinancialPoint {
  month: number;
  label: string;
  incomeCents: number;
  expenseCents: number;
  profitCents: number;
}

export interface QuoteItem {
  description: string;
  qty: number;
  unitPriceCents: number;
}

export interface Quote {
  id: string;
  tenantId: string;
  customerName: string;
  customerPhone: string;
  items: QuoteItem[];
  totalCents: number;
  status: 'DRAFT' | 'SENT' | 'APPROVED' | 'CONVERTED';
  validUntil: string;
  createdAt: string;
}

export interface DashboardKpis {
  activeCustomers: number;
  expiringCustomers: number;
  expiredCustomers: number;
  blockedCustomers: number;
  totalCustomers: number;
  estimatedRevenueCents: number;
  activeRevenueCents: number;
  overdueAmountCents: number;
  monthlyIncomeCents: number;
  monthlyExpenseCents: number;
  monthlyProfitCents: number;
  openSupportAlertsCount: number;
  totalCreditsRemaining: number;
  totalCreditsCapacity: number;
  serversCount: number;
  lowCreditServers: Array<{
    id: string;
    name: string;
    creditsRemaining: number;
    creditsTotal: number;
  }>;
  serversSummary: Array<{
    id: string;
    name: string;
    type: ServerType;
    creditsRemaining: number;
    creditsTotal: number;
    status: 'ONLINE' | 'OFFLINE' | 'UNVERIFIED';
    sandbox: boolean;
  }>;
}

export interface PublicSupportInfo {
  whatsappFormatted: string;
  whatsappDigits: string;
  gatewayTutorialUrl: string;
  panelTutorialUrl: string;
  globalAntiBlockActive?: boolean;
}

export interface AdminSupportSettings {
  supportWhatsapp: string;
  gatewayTutorialUrl: string;
  panelTutorialUrl: string;
  geminiApiKeyMasked?: string;
  hasGeminiApiKey?: boolean;
  remoteBrowserWsMasked?: string;
  hasRemoteBrowserWs?: boolean;
  globalProxyMasked?: string;
  hasGlobalProxy?: boolean;
  mpClientId?: string;
  mpClientSecretMasked?: string;
  hasMpClientSecret?: boolean;
  pagbankClientId?: string;
  pagbankClientSecretMasked?: string;
  hasPagbankSecret?: boolean;
  detectedWhatsappFormatted: string;
  updatedAt: string;
}

export type CampaignType = 'indique_ganhe' | 'responde_ganhe' | 'aviso';
export type CampaignStatus = 'rascunho' | 'rodando' | 'pausada' | 'concluida' | 'cancelada';
export type RecipientStatus = 'pendente' | 'enviado' | 'respondeu' | 'erro' | 'opt_out';

export interface CampaignRecord {
  id: string;
  tenantId: string;
  nome: string;
  tipo: CampaignType;
  status: CampaignStatus;
  mensagemVariacao1: string;
  mensagemVariacao2: string;
  imagemUrl?: string;
  palavraChaveResposta: string;
  mensagemRespostaAutomatica: string;
  horarioInicio: string;
  horarioFim: string;
  limiteDiario: number;
  delayMinSegundos: number;
  delayMaxSegundos: number;
  sessaoBaileys?: string;
  createdAt: string;
  updatedAt: string;
  counts?: {
    total: number;
    pendente: number;
    enviado: number;
    respondeu: number;
    erro: number;
    optOut: number;
  };
}

export interface CampaignRecipientRecord {
  id: string;
  campanhaId: string;
  tenantId: string;
  clienteId?: string | null;
  nome: string;
  telefone: string;
  status: RecipientStatus;
  variacaoUsada: '1' | '2';
  enviadoEm?: string | null;
  respondeuEm?: string | null;
}

export interface ContactOptOutRecord {
  id?: string;
  tenantId: string;
  telefone: string;
  createdAt: string;
}
