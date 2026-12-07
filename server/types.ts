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

export type LogStatus = 'SUCCESS' | 'ERROR' | 'SANDBOX';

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
  remoteBrowserWsEnc?: string;
  expiresAt: string;
  createdAt: string;
}

export interface User {
  id: string;
  tenantId: string;
  name: string;
  email: string;
  passwordHash: string;
  role: UserRole;
  createdAt: string;
}

export interface ServerCredentialsEncrypted {
  usernameEnc: string;
  passwordEnc: string;
  apiKeyEnc: string;
  proxyEnc: string;
  remoteBrowserWsEnc?: string;
  manualSessionCookieEnc?: string;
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
  notesField?: string;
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

export interface ServerRecord {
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
  advancedSessionEnc?: string;
  learnedRecipeEnc?: string;
  lastConnectionStage?: ServerConnectionStage;
  lastStageSummary?: string;
  lastLatencyMs?: number;
  credentials: ServerCredentialsEncrypted;
  sessionCookie?: string;
  customActions?: ServerCustomActions;
  fieldMapping?: ServerJsonFieldMapping;
  rpaConfig?: ServerRpaConfig;
  createdAt: string;
  updatedAt: string;
}

export interface Plan {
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

export interface Customer {
  id: string;
  tenantId: string;
  serverId: string;
  planId: string;
  externalId?: string | null;
  name: string;
  manualName?: boolean;
  pendingReview?: boolean;
  syncError?: boolean;
  whatsapp: string;
  cpfCnpj?: string;
  planPriceCents?: number | null;
  email: string;
  username: string;
  passwordEnc: string;
  status: CustomerStatus;
  expiresAt: string;
  notes: string;
  rawMetadata?: Record<string, unknown> | null;
  lastSyncedAt?: string | null;
  optOutBilling?: boolean;
  optOutBillingAt?: string | null;
  deletedAt?: string | null;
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

export interface GatewayConfig {
  id: string;
  tenantId: string;
  provider: PixProvider;
  label: string;
  sandbox: boolean;
  active: boolean;
  apiKeyEnc: string;
  clientIdEnc: string;
  clientSecretEnc: string;
  webhookSecretEnc: string;
  certificateEnc?: string;
  certificatePasswordEnc?: string;
  pixKey?: string;
  customApiUrl?: string;
  customBrCodePath?: string;
  customTxidPath?: string;
  fallbackCpfCnpj?: string;
  modoConexao?: 'oauth' | 'manual';
  oauthConnected?: boolean;
  oauthAccessTokenEnc?: string;
  oauthRefreshTokenEnc?: string;
  oauthTokenExpiresAt?: string;
  oauthUserNickname?: string;
  oauthUserEmail?: string;
  oauthUserId?: string;
  createdAt: string;
  updatedAt: string;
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
  providerReferenceId?: string;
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

export interface Invoice {
  id: string;
  tenantId: string;
  customerId: string;
  customerName: string;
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
  dispatchDateKey?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BotMessageTemplate {
  text: string;
  mediaType: 'text' | 'image' | 'audio';
  mediaUrl?: string;
}

export type BotTriggerRule =
  | 'AFTER_COLLECTION_OR_EXACT_MATCH'
  | 'AFTER_COLLECTION_ONLY'
  | 'ALWAYS_ACTIVE';

export interface WhatsappConfig {
  id: string;
  tenantId: string;
  apiUrl: string;
  apiKeyEnc: string;
  webhookSecretEnc?: string;
  instanceName: string;
  active: boolean;
  botEnabled?: boolean;
  autoCollectionEnabled?: boolean;
  botTriggerRule?: BotTriggerRule;
  botExactMatchKeywords?: string;
  billingMessageTemplate: string;
  renewalReceiptTemplate?: string;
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
  geminiApiKeyEnc?: string;
  botAiPrimarySessionTenantId?: string;
  botAiPrimaryPhoneNumber?: string;
  botAiAdminNumbers?: string;
  botAiDailyLimit?: number;
  botOption5DeniedMessage?: BotMessageTemplate;
  botAiWelcomeMessage?: BotMessageTemplate;
  botAiSystemContext?: string;
  botAntiBanAiMutation?: boolean;
  updatedAt: string;
}

export type BillingFeedbackCategory =
  | 'SINAL_TRAVANDO'
  | 'FINANCEIRO'
  | 'PRECO'
  | 'ATENDIMENTO'
  | 'OUTRO';

export interface BillingFeedbackRecord {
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

export interface AiChatHistoryEntry {
  role: 'user' | 'model';
  text: string;
  createdAt: string;
}

export interface AiDailyQuotaRecord {
  tenantId: string;
  dateKey: string;
  count: number;
  updatedAt: string;
}

export interface WhatsappBotSession {
  id: string;
  tenantId: string;
  whatsappNormalized: string;
  pausedUntil: string | null;
  humanHandoffUntil?: string | null;
  lastTestCreatedAt: string | null;
  sessionClosedAt?: string | null;
  lastInteractionAt: string;
  mainMenuShown?: boolean;
  aiSupportMode?: boolean;
  aiMatchedTenantId?: string | null;
  aiIsAdminOwner?: boolean;
  aiHistory?: AiChatHistoryEntry[];
  aiUpdatedAt?: string | null;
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
  paidAt: string | null;
  createdAt: string;
  updatedAt: string;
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

export interface PasswordResetRequest {
  id: string;
  email: string;
  tokenHash: string;
  expiresAt: string;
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

export interface PagbankConnection {
  id: string;
  tenantId: string;
  userId?: string;
  pagbankAccountId: string;
  accessTokenEnc: string;
  refreshTokenEnc?: string;
  expiresAt?: string;
  isConnected: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PlatformSupportConfig {
  supportWhatsapp: string;
  gatewayTutorialUrl: string;
  panelTutorialUrl: string;
  geminiApiKey?: string;
  remoteBrowserWsEnc?: string;
  globalProxyEnc?: string;
  mpClientId?: string;
  mpClientSecretEnc?: string;
  pagbankClientId?: string;
  pagbankClientSecretEnc?: string;
  updatedAt: string;
}

export interface TrialFollowupRecord {
  id: string;
  tenantId: string;
  whatsappNormalized: string;
  customerName?: string | null;
  serverId?: string | null;
  trialUsername: string;
  scheduledFor: string;
  status: 'PENDING' | 'SENT' | 'SKIPPED' | 'FAILED';
  attempts: number;
  sentAt?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DatabaseState {
  tenants: Tenant[];
  users: User[];
  servers: ServerRecord[];
  plans: Plan[];
  customers: Customer[];
  gateways: GatewayConfig[];
  pixCharges: PixCharge[];
  invoices: Invoice[];
  whatsappConfigs: WhatsappConfig[];
  whatsappBotSessions: WhatsappBotSession[];
  aiDailyQuotas?: AiDailyQuotaRecord[];
  supportAlerts: OperatorNotification[];
  storeItems: StoreItem[];
  storeOrders: StoreOrder[];
  transactions: FinancialTransaction[];
  quotes: Quote[];
  logs: IntegrationLog[];
  passwordResets: PasswordResetRequest[];
  pagbankConnections?: PagbankConnection[];
  platformSupport?: PlatformSupportConfig;
  campaigns?: CampaignRecord[];
  campaignRecipients?: CampaignRecipientRecord[];
  contactOptOuts?: ContactOptOutRecord[];
  billingFeedbacks?: BillingFeedbackRecord[];
  trialFollowups?: TrialFollowupRecord[];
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
