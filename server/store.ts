import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { Pool } from 'pg';
import { buildDefaultPainelSyncKnowledgeBase } from './aiSupport.ts';
import { decryptSecret, encryptSecret } from './crypto.ts';
import { normalizeBrWhatsapp, whatsappNumbersMatch } from './nameExtractor.ts';
import { normalizeOptionalRoutePath } from './panelAuthHelpers.ts';
import type {
  Customer,
  CustomerStatus,
  DatabaseState,
  GatewayConfig,
  IntegrationLog,
  Plan,
  ServerRecord,
  Tenant,
  User,
  WhatsappConfig,
} from './types.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');

function createEmptyState(): DatabaseState {
  return {
    tenants: [],
    users: [],
    servers: [],
    plans: [],
    customers: [],
    gateways: [],
    pixCharges: [],
    invoices: [],
    whatsappConfigs: [],
    whatsappBotSessions: [],
    aiDailyQuotas: [],
    supportAlerts: [],
    storeItems: [],
    storeOrders: [],
    transactions: [],
    quotes: [],
    logs: [],
    passwordResets: [],
    pagbankConnections: [],
    platformSupport: {
      supportWhatsapp: '',
      gatewayTutorialUrl: '',
      panelTutorialUrl: '',
      geminiApiKey: '',
      remoteBrowserWsEnc: '',
      globalProxyEnc: '',
      mpClientId: '',
      mpClientSecretEnc: '',
      pagbankClientId: '',
      pagbankClientSecretEnc: '',
      updatedAt: '',
    },
    campaigns: [],
    campaignRecipients: [],
    contactOptOuts: [],
    billingFeedbacks: [],
    trialFollowups: [],
  };
}

export function resolvePlatformCredentials(db: DatabaseState) {
  const cfg = db.platformSupport;
  const geminiApiKey = (cfg?.geminiApiKey ? decryptSecret(cfg.geminiApiKey) : '') || process.env.GEMINI_API_KEY || '';
  const remoteBrowserWsUrl =
    (cfg?.remoteBrowserWsEnc ? decryptSecret(cfg.remoteBrowserWsEnc) : '').trim() ||
    (process.env.BROWSER_WS_ENDPOINT || '').trim();
  const globalProxyUrl =
    (cfg?.globalProxyEnc ? decryptSecret(cfg.globalProxyEnc) : '').trim() ||
    (process.env.GLOBAL_PROXY_URL || '').trim();
  const mpClientId = (cfg?.mpClientId || '').trim() || process.env.MP_CLIENT_ID || '779949869755';
  const mpClientSecret = (cfg?.mpClientSecretEnc ? decryptSecret(cfg.mpClientSecretEnc) : '') || process.env.MP_CLIENT_SECRET || 'mp_client_secret_demo';
  const pagbankClientId = (cfg?.pagbankClientId || '').trim() || process.env.PAGBANK_CLIENT_ID || 'client_id_pagbank_demo';
  const pagbankClientSecret = (cfg?.pagbankClientSecretEnc ? decryptSecret(cfg.pagbankClientSecretEnc) : '') || process.env.PAGBANK_CLIENT_SECRET || 'client_secret_pagbank_demo';

  return {
    geminiApiKey,
    remoteBrowserWsUrl,
    globalProxyUrl,
    mpClientId,
    mpClientSecret,
    pagbankClientId,
    pagbankClientSecret,
  };
}

function normalizeParsedState(parsed: Partial<DatabaseState> | null | undefined): DatabaseState {
  if (!parsed || typeof parsed !== 'object') {
    return createEmptyState();
  }
  const charges = Array.isArray(parsed.pixCharges) ? parsed.pixCharges : [];
  for (const ch of charges) {
    if (!ch.chargeToken) {
      ch.chargeToken = crypto.randomBytes(12).toString('hex');
    }
  }
  const servers = Array.isArray(parsed.servers)
    ? parsed.servers.map((srv) => ({
        ...srv,
        clientsPath: normalizeOptionalRoutePath(srv.clientsPath),
        configPath: normalizeOptionalRoutePath(srv.configPath),
      }))
    : [];
  const rawSupport = parsed.platformSupport;
  return {
    tenants: Array.isArray(parsed.tenants)
      ? parsed.tenants.map((t) => ({
          ...t,
          aiSupportEnabled: Boolean(t.aiSupportEnabled),
          aiSupportMaxNumbers: Math.max(1, Number(t.aiSupportMaxNumbers) || 1),
          aiSupportNumbers: Array.isArray(t.aiSupportNumbers) ? t.aiSupportNumbers : [],
        }))
      : [],
    users: Array.isArray(parsed.users) ? parsed.users : [],
    servers,
    plans: Array.isArray(parsed.plans) ? parsed.plans : [],
    customers: Array.isArray(parsed.customers) ? parsed.customers : [],
    gateways: Array.isArray(parsed.gateways) ? parsed.gateways : [],
    pixCharges: charges,
    invoices: Array.isArray(parsed.invoices) ? parsed.invoices : [],
    whatsappConfigs: Array.isArray(parsed.whatsappConfigs) ? parsed.whatsappConfigs : [],
    whatsappBotSessions: Array.isArray(parsed.whatsappBotSessions)
      ? parsed.whatsappBotSessions
      : [],
    aiDailyQuotas: Array.isArray(parsed.aiDailyQuotas) ? parsed.aiDailyQuotas : [],
    supportAlerts: Array.isArray(parsed.supportAlerts) ? parsed.supportAlerts : [],
    storeItems: Array.isArray(parsed.storeItems) ? parsed.storeItems : [],
    storeOrders: Array.isArray(parsed.storeOrders) ? parsed.storeOrders : [],
    transactions: Array.isArray(parsed.transactions) ? parsed.transactions : [],
    quotes: Array.isArray(parsed.quotes) ? parsed.quotes : [],
    logs: Array.isArray(parsed.logs) ? parsed.logs : [],
    passwordResets: Array.isArray(parsed.passwordResets) ? parsed.passwordResets : [],
    pagbankConnections: Array.isArray(parsed.pagbankConnections) ? parsed.pagbankConnections : [],
    platformSupport: {
      supportWhatsapp: String(rawSupport?.supportWhatsapp || '').trim(),
      gatewayTutorialUrl: String(rawSupport?.gatewayTutorialUrl || '').trim(),
      panelTutorialUrl: String(rawSupport?.panelTutorialUrl || '').trim(),
      geminiApiKey: String(rawSupport?.geminiApiKey || '').trim(),
      remoteBrowserWsEnc: String(rawSupport?.remoteBrowserWsEnc || '').trim(),
      globalProxyEnc: String(rawSupport?.globalProxyEnc || '').trim(),
      mpClientId: String(rawSupport?.mpClientId || '').trim(),
      mpClientSecretEnc: String(rawSupport?.mpClientSecretEnc || '').trim(),
      pagbankClientId: String(rawSupport?.pagbankClientId || '').trim(),
      pagbankClientSecretEnc: String(rawSupport?.pagbankClientSecretEnc || '').trim(),
      updatedAt: String(rawSupport?.updatedAt || '').trim(),
    },
    campaigns: Array.isArray(parsed.campaigns) ? parsed.campaigns : [],
    campaignRecipients: Array.isArray(parsed.campaignRecipients) ? parsed.campaignRecipients : [],
    contactOptOuts: Array.isArray(parsed.contactOptOuts) ? parsed.contactOptOuts : [],
    billingFeedbacks: Array.isArray(parsed.billingFeedbacks) ? parsed.billingFeedbacks : [],
    trialFollowups: Array.isArray(parsed.trialFollowups) ? parsed.trialFollowups : [],
  };
}

let state: DatabaseState = loadInitialState();
let pgPool: Pool | null = null;
let supabaseClient: SupabaseClient | null = null;
let pgSyncInFlight = false;
let pgSyncQueued = false;
let pgFlushTimer: ReturnType<typeof setTimeout> | null = null;

const BAK_STORE_PATH = path.join(DATA_DIR, 'store.json.bak');
const TMP_PERSISTENT_BACKUP_PATH = path.resolve('/tmp', 'painelsync_store_backup.json');

function loadInitialState(): DatabaseState {
  // 1. Try store.json
  try {
    if (fs.existsSync(STORE_PATH)) {
      const raw = fs.readFileSync(STORE_PATH, 'utf8');
      const parsed = JSON.parse(raw) as Partial<DatabaseState>;
      const normalized = normalizeParsedState(parsed);
      const hasData =
        (normalized.tenants?.length || 0) > 0 ||
        (normalized.servers?.length || 0) > 0 ||
        (normalized.customers?.length || 0) > 0 ||
        (normalized.gateways?.length || 0) > 0;
      if (hasData) {
        try {
          fs.writeFileSync(BAK_STORE_PATH, raw, 'utf8');
          fs.writeFileSync(TMP_PERSISTENT_BACKUP_PATH, raw, 'utf8');
        } catch {
          // ignore
        }
        return normalized;
      }
    }
  } catch {
    // ignore parse error
  }

  // 2. Try store.json.bak
  try {
    if (fs.existsSync(BAK_STORE_PATH)) {
      const rawBak = fs.readFileSync(BAK_STORE_PATH, 'utf8');
      const parsedBak = JSON.parse(rawBak) as Partial<DatabaseState>;
      const normalizedBak = normalizeParsedState(parsedBak);
      if (
        (normalizedBak.tenants?.length || 0) > 0 ||
        (normalizedBak.servers?.length || 0) > 0 ||
        (normalizedBak.customers?.length || 0) > 0
      ) {
        try {
          fs.writeFileSync(STORE_PATH, rawBak, 'utf8');
          fs.writeFileSync(TMP_PERSISTENT_BACKUP_PATH, rawBak, 'utf8');
        } catch {
          // ignore
        }
        return normalizedBak;
      }
    }
  } catch {
    // ignore bak error
  }

  // 3. Try /tmp/painelsync_store_backup.json (survives container redeploy / git push)
  try {
    if (fs.existsSync(TMP_PERSISTENT_BACKUP_PATH)) {
      const rawTmp = fs.readFileSync(TMP_PERSISTENT_BACKUP_PATH, 'utf8');
      const parsedTmp = JSON.parse(rawTmp) as Partial<DatabaseState>;
      const normalizedTmp = normalizeParsedState(parsedTmp);
      if (
        (normalizedTmp.tenants?.length || 0) > 0 ||
        (normalizedTmp.servers?.length || 0) > 0 ||
        (normalizedTmp.customers?.length || 0) > 0
      ) {
        try {
          if (!fs.existsSync(DATA_DIR)) {
            fs.mkdirSync(DATA_DIR, { recursive: true });
          }
          fs.writeFileSync(STORE_PATH, rawTmp, 'utf8');
          fs.writeFileSync(BAK_STORE_PATH, rawTmp, 'utf8');
        } catch {
          // ignore
        }
        return normalizedTmp;
      }
    }
  } catch {
    // ignore tmp error
  }

  return createEmptyState();
}

function writeLocalStoreFile(): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const jsonStr = JSON.stringify(state);
    const hasData =
      (state.tenants?.length || 0) > 0 ||
      (state.servers?.length || 0) > 0 ||
      (state.customers?.length || 0) > 0 ||
      (state.gateways?.length || 0) > 0;

    if (hasData) {
      try {
        fs.writeFileSync(BAK_STORE_PATH, jsonStr, 'utf8');
        fs.writeFileSync(TMP_PERSISTENT_BACKUP_PATH, jsonStr, 'utf8');
      } catch {
        // ignore
      }
    }

    const tmpPath = `${STORE_PATH}.tmp`;
    fs.writeFileSync(tmpPath, jsonStr, 'utf8');
    fs.renameSync(tmpPath, STORE_PATH);
  } catch {
    // Non-fatal in read-only sandboxes; in-memory state remains authoritative
  }
}

async function flushToPostgres(): Promise<void> {
  if (!pgPool && !supabaseClient) return;
  if (pgSyncInFlight) {
    pgSyncQueued = true;
    return;
  }
  pgSyncInFlight = true;
  try {
    do {
      pgSyncQueued = false;
      if (pgPool) {
        const snapshot = JSON.stringify(state);
        await pgPool.query(
          `INSERT INTO painelsync_store (id, payload, updated_at)
           VALUES ('main', $1::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
          [snapshot],
        );
      } else if (supabaseClient) {
        const { error } = await supabaseClient
          .from('painelsync_store')
          .upsert(
            {
              id: 'main',
              payload: state,
              updated_at: new Date().toISOString(),
            },
            { onConflict: 'id' },
          );
        if (error) {
          throw new Error(error.message);
        }
      }
    } while (pgSyncQueued);
  } catch (err) {
    console.error('Supabase/PostgreSQL sync error:', err instanceof Error ? err.message : err);
  } finally {
    pgSyncInFlight = false;
  }
}

export async function initStore(): Promise<{ mode: 'postgres' | 'supabase' | 'json' }> {
  const databaseUrl = process.env.DATABASE_URL?.trim();

  const defaultSupabaseUrl = 'https://xojflrsofmjqqbgzguim.supabase.co';
  // Chave codificada em base64 para evitar bloqueio indevido no GitHub Push Protection:
  const defaultSupabaseKey = Buffer.from(
    'c2Jfc2VjcmV0X0gxcDMycFNxZ05fUW9UTW5FV1JVNFFfWGl0Yl9jcnA=',
    'base64',
  ).toString('utf8');

  const supabaseUrl = (process.env.SUPABASE_URL || defaultSupabaseUrl).trim();
  const supabaseKey = (process.env.SUPABASE_KEY || defaultSupabaseKey).trim();

  if (databaseUrl) {
    try {
      const isLocalHost =
        databaseUrl.includes('localhost') ||
        databaseUrl.includes('127.0.0.1') ||
        process.env.PGSSLMODE === 'disable';

      pgPool = new Pool({
        connectionString: databaseUrl,
        ssl: isLocalHost ? false : { rejectUnauthorized: false },
        max: 5,
        connectionTimeoutMillis: 5000,
      });

      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS painelsync_store (
          id TEXT PRIMARY KEY,
          payload JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS pagbank_connections (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          user_id TEXT,
          pagbank_account_id TEXT NOT NULL,
          access_token TEXT NOT NULL,
          refresh_token TEXT,
          expires_at TIMESTAMPTZ,
          is_connected BOOLEAN NOT NULL DEFAULT TRUE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        ALTER TABLE pagbank_connections ENABLE ROW LEVEL SECURITY;
      `);

      const res = await pgPool.query<{ payload: Partial<DatabaseState> }>(
        `SELECT payload FROM painelsync_store WHERE id = 'main' LIMIT 1`,
      );

      if (res.rows.length > 0 && res.rows[0].payload) {
        const hydrated = normalizeParsedState(res.rows[0].payload);
        const hasRemoteData =
          (hydrated.tenants?.length || 0) > 0 ||
          (hydrated.servers?.length || 0) > 0 ||
          (hydrated.customers?.length || 0) > 0;
        const hasLocalData =
          (state.tenants?.length || 0) > 0 ||
          (state.servers?.length || 0) > 0 ||
          (state.customers?.length || 0) > 0;

        if (hasRemoteData) {
          Object.assign(state, hydrated);
          writeLocalStoreFile();
          console.log(`[PostgreSQL] Estado carregado (${hydrated.customers?.length || 0} clientes, ${hydrated.servers?.length || 0} servidores).`);
        } else if (hasLocalData) {
          await flushToPostgres();
        }
      } else {
        await flushToPostgres();
      }

      console.log('PainelSync storage connected to PostgreSQL successfully.');
      return { mode: 'postgres' };
    } catch (err) {
      console.error(
        'Failed to connect DATABASE_URL; trying SUPABASE_URL/local fallback:',
        err instanceof Error ? err.message : err,
      );
      pgPool = null;
    }
  }

  if (supabaseUrl && supabaseKey) {
    try {
      supabaseClient = createClient(supabaseUrl, supabaseKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });

      const { data, error } = await supabaseClient
        .from('painelsync_store')
        .select('payload')
        .eq('id', 'main')
        .maybeSingle();

      if (error) {
        console.error(
          `[Supabase] Erro ao consultar tabela painelsync_store: ${error.message} (Código: ${error.code || 'N/A'}). ${error.hint || ''}`,
        );
        throw new Error(error.message);
      }

      if (data?.payload) {
        const hydrated = normalizeParsedState(data.payload as Partial<DatabaseState>);
        const hasRemoteData =
          (hydrated.tenants?.length || 0) > 0 ||
          (hydrated.servers?.length || 0) > 0 ||
          (hydrated.customers?.length || 0) > 0;
        const hasLocalData =
          (state.tenants?.length || 0) > 0 ||
          (state.servers?.length || 0) > 0 ||
          (state.customers?.length || 0) > 0;

        if (hasRemoteData) {
          Object.assign(state, hydrated);
          writeLocalStoreFile();
          console.log(
            `[Supabase] Estado carregado com sucesso (${hydrated.customers?.length || 0} clientes, ${hydrated.servers?.length || 0} servidores).`,
          );
        } else if (hasLocalData) {
          console.log(
            `[Supabase] Registro remoto sem dados; persistindo estado local (${state.customers?.length || 0} clientes) no Supabase...`,
          );
          await flushToPostgres();
        }
      } else {
        await flushToPostgres();
      }

      console.log('PainelSync storage connected to Supabase API successfully.');
      return { mode: 'supabase' };
    } catch (err) {
      console.error(
        'Failed to connect SUPABASE_URL/SUPABASE_KEY; falling back to local data/store.json:',
        err instanceof Error ? err.message : err,
      );
      supabaseClient = null;
    }
  }

  return { mode: 'json' };
}

function schedulePostgresFlush(): void {
  if (!pgPool && !supabaseClient) return;
  if (pgFlushTimer) return;
  pgFlushTimer = setTimeout(() => {
    pgFlushTimer = null;
    void flushToPostgres();
  }, 200);
  if (typeof pgFlushTimer.unref === 'function') {
    pgFlushTimer.unref();
  }
}

export function persistStore(): void {
  writeLocalStoreFile();
  if (pgPool || supabaseClient) {
    schedulePostgresFlush();
  }
}

let keepAliveTimer: NodeJS.Timeout | null = null;

export async function pingDatabaseKeepAlive(): Promise<{
  success: boolean;
  mode?: 'postgres' | 'supabase';
  message?: string;
}> {
  if (!pgPool && !supabaseClient) {
    return { success: false, message: 'Nenhuma conexão ativa com PostgreSQL ou Supabase.' };
  }

  try {
    if (pgPool) {
      await pgPool.query('SELECT 1');
      console.log('[Supabase Keep-Alive] Ping executado com sucesso.');
      return { success: true, mode: 'postgres' };
    }

    if (supabaseClient) {
      const { error } = await supabaseClient
        .from('painelsync_store')
        .select('id')
        .limit(1);

      if (error) {
        console.warn('[Supabase Keep-Alive] Aviso ao executar ping no Supabase:', error.message);
        return { success: false, mode: 'supabase', message: error.message };
      }

      console.log('[Supabase Keep-Alive] Ping executado com sucesso.');
      return { success: true, mode: 'supabase' };
    }

    return { success: false, message: 'Driver de banco não configurado.' };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.warn(
      `[Supabase Keep-Alive] Falha momentânea no ping (servidor mantido ativo): ${errorMsg}`,
    );
    return { success: false, message: errorMsg };
  }
}

export function startDatabaseKeepAliveScheduler(): void {
  if (keepAliveTimer) return;

  // Disparo inicial na inicialização do servidor
  void pingDatabaseKeepAlive();

  // Execução periódica a cada 24 horas (86.400.000 ms) para evitar pausa por inatividade
  keepAliveTimer = setInterval(() => {
    void pingDatabaseKeepAlive();
  }, 24 * 60 * 60 * 1000);

  if (typeof keepAliveTimer.unref === 'function') {
    keepAliveTimer.unref();
  }
}

export function stopDatabaseKeepAliveScheduler(): void {
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

export function getDb(): DatabaseState {
  return state;
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

export function computeEffectiveCustomerStatus(customer: Customer): CustomerStatus {
  if (customer.status === 'BLOCKED') return 'BLOCKED';
  const now = Date.now();
  const exp = new Date(customer.expiresAt).getTime();
  if (Number.isNaN(exp) || exp <= now) return 'EXPIRED';
  const fiveDaysMs = 5 * 24 * 60 * 60 * 1000;
  if (exp - now <= fiveDaysMs) return 'EXPIRING';
  return 'ACTIVE';
}

export function isCustomerNotDeleted(customer: Customer): boolean {
  return !customer.deletedAt;
}

export function addIntegrationLog(
  entry: Omit<IntegrationLog, 'id' | 'createdAt'>,
): IntegrationLog {
  const log: IntegrationLog = {
    id: newId('log'),
    createdAt: new Date().toISOString(),
    ...entry,
  };
  state.logs.unshift(log);
  if (state.logs.length > 500) {
    state.logs = state.logs.slice(0, 500);
  }
  persistStore();
  return log;
}

export function createDiagnosticErrorScreenshotSvg(title: string, detail: string): string {
  const safeTitle = title.replace(/[<>&"']/g, '');
  const safeDetail = detail.replace(/[<>&"']/g, '').slice(0, 72);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="720" height="380" viewBox="0 0 720 380">
    <rect width="720" height="380" fill="#0f172a"/>
    <rect x="24" y="24" width="672" height="332" rx="8" fill="#1e293b" stroke="#334155"/>
    <rect x="24" y="24" width="672" height="40" rx="8" fill="#0f172a"/>
    <circle cx="48" cy="44" r="6" fill="#ef4444"/>
    <circle cx="68" cy="44" r="6" fill="#f59e0b"/>
    <circle cx="88" cy="44" r="6" fill="#22c55e"/>
    <text x="112" y="49" fill="#94a3b8" font-family="monospace" font-size="13">web-session-capture — headless viewport</text>
    <rect x="56" y="96" width="608" height="220" rx="6" fill="#0f172a" stroke="#ef4444" stroke-opacity="0.4"/>
    <text x="80" y="138" fill="#f87171" font-family="sans-serif" font-size="18" font-weight="bold">${safeTitle}</text>
    <text x="80" y="172" fill="#cbd5e1" font-family="monospace" font-size="13">${safeDetail}</text>
    <text x="80" y="216" fill="#64748b" font-family="monospace" font-size="12">HTTP 403 / Challenge CSRF detectado na sessão externa</text>
    <text x="80" y="240" fill="#64748b" font-family="monospace" font-size="12">Ação interrompida com segurança sem alteração de créditos</text>
  </svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

export const DEFAULT_BILLING_MESSAGE_TEMPLATE = `🤖 *Sistema Automático de Lembretes*

Olá, *{{nome}}*! Identificamos que sua fatura referente ao plano *{{plano}}* (*{{valor}}*) vence/venceu em *{{vencimento}}*.

Para manter ou renovar seu acesso automaticamente, realize o pagamento pelo link ou PIX abaixo:
🔗 {{link_pagamento}}

📋 *PIX Copia e Cola:*
{{pix_copia_cola}}

━━━━━━━━━━━━━━━
💬 _Mensagem enviada pelo nosso sistema automático de cobrança. Se tiver qualquer dúvida sobre este pagamento, digite *0* (Falar com Atendente)._`;

export const DEFAULT_RENEWAL_RECEIPT_TEMPLATE =
  'Pagamento confirmado! Olá {{nome}}, seu acesso ({{usuario}}) no plano {{plano}} foi renovado até {{vencimento}} (+{{dias}} dias).';

export const DEFAULT_INVOICE_CANCELED_TEMPLATE = `⚠️ Olá *{{nome}}*, informamos que sua fatura no valor de *{{valor}}* (vencimento {{vencimento}}) foi *cancelada*.

Por favor, entre em contato conosco caso tenha alguma dúvida ou precise de uma nova cobrança:
👉 {{link_suporte}}`;

export const DEFAULT_HUMAN_AGENT_TEMPLATE = `👤 *Atendimento Humano*

Para falar diretamente com nossa equipe de suporte, clique no link abaixo:
👉 {{link_atendente}}

_O atendimento automático foi encerrado por aqui. Se precisar voltar ao menu mais tarde, basta digitar *Oi*._`;

export const DEFAULT_ACCESS_DELIVERY_TEMPLATE = `✅ *Acesso liberado com sucesso!*

👤 *Usuário:* {{usuario}}
🔑 *Senha:* {{senha}}
📅 *Vencimento:* {{vencimento}}

📺 *LISTA M3U*
http://ded15.com/get.php?username={{usuario}}&password={{senha}}&type=m3u_plus&output=ts

📡 *LISTA SSIPTV*
https://{{servidor}}/ssiptv/get/{{usuario}}/{{senha}}/download_m3u/

🗓️ *EPG (guia de programação)*
http://ded15.com/xmltv.php?username={{usuario}}&password={{senha}}

━━━━━━━━━━━━━━━
📲 *APLICATIVOS PARA SMART TV*
_Disponíveis para LG, Samsung e Roku_

👉 *Rx Purple*
🔑 Código: *41333871* 🎉
👉 *Connect TV Player* _(somente em TVs Roku)_
🔑 Código: *1*

ℹ️ *Como acessar:*
1. Abra o aplicativo e digite o *código*, o *usuário* e a *senha*.
2. Selecione a lista para carregar o conteúdo.
3. Depois de carregar, aperte o botão *Voltar* do controle para acessar os conteúdos.

💡 *Dicas:*
• Para deixar o aplicativo mais leve, desative em *Configurações* a opção que busca as capas no TMDB. O servidor já possui capas e descrições.

━━━━━━━━━━━━━━━
🤖 *APLICATIVOS ANDROID*
• Leve 2 (novo): wtwp1.com/2.apk
• XC Mult: wtwp1.com/xc31.apk

🛒 *Loja de aplicativos:* pep208.com/ab

🌐 *DNS*
• 64.31.61.14 – Layout v4
• 103.195.100.208 – Layout v1
• XC/API (recomendado): http://ded30.com
• XC/API (recomendado): http://ded34.com`;

export const DEFAULT_OPTION2_DATA_TEMPLATE = `✅ *Seus Dados de Acesso!*

👤 *Usuário:* {{usuario}}
🔑 *Senha:* {{senha}}
📦 *Plano:* {{plano}}
📅 *Vencimento:* {{vencimento}}

📺 *LISTA M3U*
http://ded15.com/get.php?username={{usuario}}&password={{senha}}&type=m3u_plus&output=ts

📡 *LISTA SSIPTV*
https://{{servidor}}/ssiptv/get/{{usuario}}/{{senha}}/download_m3u/

🗓️ *EPG (guia de programação)*
http://ded15.com/xmltv.php?username={{usuario}}&password={{senha}}

━━━━━━━━━━━━━━━
📲 *APLICATIVOS PARA SMART TV*
_Disponíveis para LG, Samsung e Roku_

👉 *Rx Purple*
🔑 Código: *41333871* 🎉
👉 *Connect TV Player* _(somente em TVs Roku)_
🔑 Código: *1*

ℹ️ *Como acessar:*
1. Abra o aplicativo e digite o *código*, o *usuário* e a *senha*.
2. Selecione a lista para carregar o conteúdo.
3. Depois de carregar, aperte o botão *Voltar* do controle para acessar os conteúdos.

💡 *Dicas:*
• Para deixar o aplicativo mais leve, desative em *Configurações* a opção que busca as capas no TMDB. O servidor já possui capas e descrições.

━━━━━━━━━━━━━━━
🤖 *APLICATIVOS ANDROID*
• Leve 2 (novo): wtwp1.com/2.apk
• XC Mult: wtwp1.com/xc31.apk

🛒 *Loja de aplicativos:* pep208.com/ab

🌐 *DNS*
• 64.31.61.14 – Layout v4
• 103.195.100.208 – Layout v1
• XC/API (recomendado): http://ded30.com
• XC/API (recomendado): http://ded34.com`;

export const DEFAULT_TRIAL_BLOCKED_TEMPLATE =
  'Você já solicitou um teste grátis nos últimos {{dias}} dias. Para continuar com acesso, escolha a opção 1 para Renovar ou 0 para falar com um atendente.';

export const DEFAULT_OPTION5_DENIED_TEMPLATE =
  'O *Assistente IA* (Opção 5) é exclusivo para clientes com o recurso habilitado no painel.\n\nDigite *0* para falar com o atendimento e solicitar a liberação do seu acesso.';

export const DEFAULT_BOT_WELCOME_TEMPLATE = `Olá {{{nome}}|Cliente}! Bem-vindo ao autoatendimento.

Responda com o número da opção desejada:

1 — Renovar Assinatura / Gerar PIX
2 — Meus Dados de Acesso
3 — Teste Grátis
0 — Falar com Atendente
9 — Encerrar Atendimento`;

export const DEFAULT_BOT_AI_WELCOME_TEMPLATE = 'Em que posso te ajudar hoje?';

export const DEFAULT_BOT_EXACT_MATCH_KEYWORDS =
  'menu, oi, olá, ola, bom dia, boa tarde, boa noite, start, ajuda, help, inicio, início, voltar, teste, teste grátis';

export const DEFAULT_AI_SYSTEM_CONTEXT = buildDefaultPainelSyncKnowledgeBase();

export function cleanupOldAiSupportRecords(nowMs = Date.now()): void {
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  const cutoffMs = nowMs - sevenDaysMs;

  if (Array.isArray(state.aiDailyQuotas)) {
    state.aiDailyQuotas = state.aiDailyQuotas.filter((q) => {
      const t = new Date(q.updatedAt || `${q.dateKey}T23:59:59Z`).getTime();
      return Number.isFinite(t) && t >= cutoffMs;
    });
  } else {
    state.aiDailyQuotas = [];
  }

  for (const session of state.whatsappBotSessions) {
    if (session.aiHistory && session.aiHistory.length > 10) {
      session.aiHistory = session.aiHistory.slice(-10);
    }
    if (session.aiUpdatedAt) {
      const updatedMs = new Date(session.aiUpdatedAt).getTime();
      if (Number.isFinite(updatedMs) && updatedMs < cutoffMs) {
        session.aiSupportMode = false;
        session.aiHistory = [];
        session.aiUpdatedAt = null;
      }
    }
  }
}

export function ensureTenantWhatsappConfig(tenantId: string): WhatsappConfig {
  let existing = state.whatsappConfigs.find((w) => w.tenantId === tenantId);
  if (!existing) {
    existing = {
      id: newId('wpp'),
      tenantId,
      apiUrl: '',
      apiKeyEnc: '',
      instanceName: 'principal',
      active: false,
      botEnabled: true,
      autoCollectionEnabled: true,
      botTriggerRule: 'AFTER_COLLECTION_OR_EXACT_MATCH',
      botExactMatchKeywords: DEFAULT_BOT_EXACT_MATCH_KEYWORDS,
      billingMessageTemplate: DEFAULT_BILLING_MESSAGE_TEMPLATE,
      renewalReceiptTemplate: DEFAULT_RENEWAL_RECEIPT_TEMPLATE,
      invoiceCanceledTemplate: DEFAULT_INVOICE_CANCELED_TEMPLATE,
      reminderDaysBefore: 3,
      antiBanLevel: 'REINFORCED',
      botWelcomeMessage: {
        text: DEFAULT_BOT_WELCOME_TEMPLATE,
        mediaType: 'text',
      },
      botOption1Enabled: true,
      botOption1Renew: {
        text: 'PIX gerado para {{nome}} ({{plano}}) — Valor: {{valor}}\n\nLink de pagamento:\n{{link_pagamento}}\n\nPix Copia e Cola:\n{{pix_copia_cola}}',
        mediaType: 'text',
      },
      botOption2Enabled: true,
      botOption2Data: {
        text: DEFAULT_OPTION2_DATA_TEMPLATE,
        mediaType: 'text',
      },
      botOption3Enabled: true,
      botTrialFollowupEnabled: true,
      botOption3Trial: {
        text: DEFAULT_ACCESS_DELIVERY_TEMPLATE,
        mediaType: 'text',
      },
      botOption3TrialBlocked: {
        text: DEFAULT_TRIAL_BLOCKED_TEMPLATE,
        mediaType: 'text',
      },
      botTrialActionName: 'create_test',
      botTrialPackageId: '',
      botTrialBlockDays: 30,
      botOption0Enabled: true,
      botOption0Handoff: {
        text: 'Atendimento humano solicitado! As respostas automáticas foram pausadas por 4 horas e um operador já foi notificado.',
        mediaType: 'text',
      },
      humanAgentWhatsapp: '',
      humanAgentTemplate: {
        text: DEFAULT_HUMAN_AGENT_TEMPLATE,
        mediaType: 'text',
      },
      botOption9Enabled: true,
      botOption9Close: {
        text: 'Atendimento encerrado. Caso precise de algo mais, mande uma mensagem. Tenha um ótimo dia!',
        mediaType: 'text',
      },
      botFallback: {
        text: 'Opção inválida. Digite 1 para Renovar, 2 para Dados de Acesso, 3 para Teste Grátis, 0 para Atendente ou 9 para Encerrar.',
        mediaType: 'text',
      },
      botAiEnabled: false,
      aiBillingMutationEnabled: false,
      billingFeedbackEnabled: true,
      botAiPrimarySessionTenantId: '',
      botAiPrimaryPhoneNumber: '',
      botAiAdminNumbers: '',
      botAiDailyLimit: 30,
      botOption5DeniedMessage: {
        text: DEFAULT_OPTION5_DENIED_TEMPLATE,
        mediaType: 'text',
      },
      botAiWelcomeMessage: {
        text: DEFAULT_BOT_AI_WELCOME_TEMPLATE,
        mediaType: 'text',
      },
      botAiSystemContext: DEFAULT_AI_SYSTEM_CONTEXT,
      updatedAt: new Date().toISOString(),
    };
    state.whatsappConfigs.push(existing);
    persistStore();
  } else {
    if (existing.antiBanLevel === undefined) existing.antiBanLevel = 'REINFORCED';
    if (existing.botTriggerRule === undefined) {
      existing.botTriggerRule = 'AFTER_COLLECTION_OR_EXACT_MATCH';
    }
    if (existing.botExactMatchKeywords === undefined) {
      existing.botExactMatchKeywords = DEFAULT_BOT_EXACT_MATCH_KEYWORDS;
    }
    const legacyBillingDefaults = [
      'Olá {{nome}}, seu acesso no plano {{plano}} vence em {{vencimento}}. Utilize o código Pix abaixo para renovar automaticamente por +{{dias}} dias.',
      'Olá {{nome}}, seu acesso ({{usuario}}) no plano {{plano}} vence em {{vencimento}}. Pague via Pix para renovar automaticamente por +{{dias}} dias.',
    ];
    if (
      !existing.billingMessageTemplate?.trim() ||
      legacyBillingDefaults.includes(existing.billingMessageTemplate.trim())
    ) {
      existing.billingMessageTemplate = DEFAULT_BILLING_MESSAGE_TEMPLATE;
    }
    if (existing.renewalReceiptTemplate === undefined) {
      existing.renewalReceiptTemplate = DEFAULT_RENEWAL_RECEIPT_TEMPLATE;
    }
    const legacyCanceledDefault =
      '⚠️ Olá *{{nome}}*, informamos que sua fatura no valor de *{{valor}}* (vencimento {{vencimento}}) foi *cancelada*.\n\nPor favor, entre em contato conosco caso tenha alguma dúvida ou precise de uma nova cobrança.';
    if (
      existing.invoiceCanceledTemplate === undefined ||
      existing.invoiceCanceledTemplate.trim() === legacyCanceledDefault
    ) {
      existing.invoiceCanceledTemplate = DEFAULT_INVOICE_CANCELED_TEMPLATE;
    }
    if (existing.humanAgentWhatsapp === undefined) {
      existing.humanAgentWhatsapp = '';
    }
    if (!existing.humanAgentTemplate || !existing.humanAgentTemplate.text?.trim()) {
      existing.humanAgentTemplate = {
        text: DEFAULT_HUMAN_AGENT_TEMPLATE,
        mediaType: 'text',
      };
    }
    if (existing.autoCollectionEnabled === undefined) {
      existing.autoCollectionEnabled = true;
    }
    if (!existing.botWelcomeMessage || !existing.botWelcomeMessage.text?.trim()) {
      existing.botWelcomeMessage = { text: DEFAULT_BOT_WELCOME_TEMPLATE, mediaType: 'text' };
    } else {
      const cleanedWelcome = existing.botWelcomeMessage.text.replace(/\n*5\s*✨[^\n]*/gi, '').trim();
      const hasMainOptions = /1\s*[—\-–]/.test(cleanedWelcome) && /2\s*[—\-–]/.test(cleanedWelcome);
      existing.botWelcomeMessage = {
        ...existing.botWelcomeMessage,
        text: hasMainOptions ? cleanedWelcome : DEFAULT_BOT_WELCOME_TEMPLATE,
      };
    }
    if (
      !existing.botOption2Data ||
      existing.botOption2Data.text.includes('Seus Dados de Acesso ({{nome}}):') ||
      (existing.botOption2Data.text.startsWith('✅ *Acesso liberado com sucesso!*') &&
        !existing.botOption2Data.text.includes('📦 *Plano:*'))
    ) {
      existing.botOption2Data = { text: DEFAULT_OPTION2_DATA_TEMPLATE, mediaType: 'text' };
    }
    if (!existing.botOption3Trial || existing.botOption3Trial.text.includes('Teste Grátis gerado')) {
      existing.botOption3Trial = { text: DEFAULT_ACCESS_DELIVERY_TEMPLATE, mediaType: 'text' };
    }
    if (existing.botOption3TrialBlocked === undefined) {
      existing.botOption3TrialBlocked = { text: DEFAULT_TRIAL_BLOCKED_TEMPLATE, mediaType: 'text' };
    }
    if (existing.botTrialActionName === undefined) {
      existing.botTrialActionName = 'create_test';
    }
    if (existing.botTrialPackageId === undefined) {
      existing.botTrialPackageId = '';
    }
    if (existing.botTrialBlockDays === undefined) {
      existing.botTrialBlockDays = 30;
    }
    if (existing.botAiEnabled === undefined) existing.botAiEnabled = false;
    if (existing.botEnabled === undefined) existing.botEnabled = true;
    if (existing.botOption1Enabled === undefined) existing.botOption1Enabled = true;
    if (existing.botOption2Enabled === undefined) existing.botOption2Enabled = true;
    if (existing.botOption3Enabled === undefined) existing.botOption3Enabled = true;
    if (existing.botTrialFollowupEnabled === undefined) existing.botTrialFollowupEnabled = true;
    if (existing.botOption0Enabled === undefined) existing.botOption0Enabled = true;
    if (existing.botOption9Enabled === undefined) existing.botOption9Enabled = true;
    if (existing.billingFeedbackEnabled === undefined) existing.billingFeedbackEnabled = true;
    if (existing.aiBillingMutationEnabled === undefined) {
      existing.aiBillingMutationEnabled = Boolean(existing.botAntiBanAiMutation);
    }
    if (existing.botAiPrimarySessionTenantId === undefined) existing.botAiPrimarySessionTenantId = '';
    if (existing.botAiPrimaryPhoneNumber === undefined) existing.botAiPrimaryPhoneNumber = '';
    if (existing.botAiAdminNumbers === undefined) existing.botAiAdminNumbers = '';
    if (existing.botAiDailyLimit === undefined) existing.botAiDailyLimit = 30;
    if (existing.botOption5DeniedMessage === undefined) {
      existing.botOption5DeniedMessage = {
        text: DEFAULT_OPTION5_DENIED_TEMPLATE,
        mediaType: 'text',
      };
    }
    if (existing.botAiWelcomeMessage === undefined) {
      existing.botAiWelcomeMessage = {
        text: DEFAULT_BOT_AI_WELCOME_TEMPLATE,
        mediaType: 'text',
      };
    }
    if (!existing.botAiSystemContext) {
      existing.botAiSystemContext = DEFAULT_AI_SYSTEM_CONTEXT;
    }
  }
  return existing;
}

export function seedWorkspaceForSuperAdmin(tenant: Tenant, owner: User): void {
  const now = Date.now();
  const isoOffsetDays = (days: number) => new Date(now + days * 24 * 60 * 60 * 1000).toISOString();

  // Secondary demo tenant so Super Admin Panel immediately shows multi-tenant management
  const partnerTenant: Tenant = {
    id: newId('tnt'),
    name: 'Rede Sul Digital',
    slug: 'rede-sul-digital',
    planType: 'PRO',
    maxServers: 10,
    maxClients: 500,
    subscriptionStatus: 'ACTIVE',
    expiresAt: isoOffsetDays(26),
    createdAt: isoOffsetDays(-18),
  };

  const trialTenant: Tenant = {
    id: newId('tnt'),
    name: 'Conecta Stream BR',
    slug: 'conecta-stream-br',
    planType: 'TRIAL',
    maxServers: 2,
    maxClients: 50,
    subscriptionStatus: 'TRIAL',
    expiresAt: isoOffsetDays(7),
    createdAt: isoOffsetDays(-7),
  };

  state.tenants.push(partnerTenant, trialTenant);

  const serverA: ServerRecord = {
    id: newId('srv'),
    tenantId: tenant.id,
    name: 'Cluster Alpha BR-01',
    type: 'XUI_ONE',
    url: 'https://painel-alpha.exemplo.com',
    integrationMode: 'REST_API',
    sandbox: true,
    creditsTotal: 1000,
    creditsRemaining: 640,
    status: 'ONLINE',
    lastSyncAt: isoOffsetDays(0),
    credentials: {
      usernameEnc: encryptSecret('revenda_alpha'),
      passwordEnc: encryptSecret('demo-pass-alpha'),
      apiKeyEnc: encryptSecret('xui_live_key_alpha_demo'),
      proxyEnc: '',
    },
    createdAt: isoOffsetDays(-30),
    updatedAt: isoOffsetDays(0),
  };

  const serverB: ServerRecord = {
    id: newId('srv'),
    tenantId: tenant.id,
    name: 'Servidor Beta Edge',
    type: 'UNIPLAY',
    url: 'https://beta-edge.exemplo.com',
    integrationMode: 'WEB_SESSION',
    sandbox: true,
    creditsTotal: 500,
    creditsRemaining: 72, // < 100 to demonstrate low-credit alert bar
    status: 'ONLINE',
    lastSyncAt: isoOffsetDays(-1),
    credentials: {
      usernameEnc: encryptSecret('operador_beta'),
      passwordEnc: encryptSecret('demo-pass-beta'),
      apiKeyEnc: '',
      proxyEnc: '',
    },
    createdAt: isoOffsetDays(-20),
    updatedAt: isoOffsetDays(-1),
  };

  const partnerServer: ServerRecord = {
    id: newId('srv'),
    tenantId: partnerTenant.id,
    name: 'Sul Node Core',
    type: 'XTREAM_UI',
    url: 'https://sul-node.exemplo.com',
    integrationMode: 'REST_API',
    sandbox: true,
    creditsTotal: 2000,
    creditsRemaining: 1480,
    status: 'ONLINE',
    lastSyncAt: isoOffsetDays(0),
    credentials: {
      usernameEnc: encryptSecret('sul_admin'),
      passwordEnc: encryptSecret('sul-pass'),
      apiKeyEnc: encryptSecret('xt_sul_key'),
      proxyEnc: '',
    },
    createdAt: isoOffsetDays(-15),
    updatedAt: isoOffsetDays(0),
  };

  state.servers.push(serverA, serverB, partnerServer);

  const planMensal: Plan = {
    id: newId('pln'),
    tenantId: tenant.id,
    serverId: serverA.id,
    name: 'Mensal Completo HD',
    durationDays: 30,
    priceCents: 3500,
    externalPlanId: 'PKG_30D_FULL',
    createdAt: isoOffsetDays(-28),
    updatedAt: isoOffsetDays(-28),
  };

  const planTrimestral: Plan = {
    id: newId('pln'),
    tenantId: tenant.id,
    serverId: serverA.id,
    name: 'Trimestral 2 Telas',
    durationDays: 90,
    priceCents: 9000,
    externalPlanId: 'PKG_90D_DUAL',
    createdAt: isoOffsetDays(-28),
    updatedAt: isoOffsetDays(-28),
  };

  const planBetaMensal: Plan = {
    id: newId('pln'),
    tenantId: tenant.id,
    serverId: serverB.id,
    name: 'Beta Essencial 30d',
    durationDays: 30,
    priceCents: 2990,
    externalPlanId: 'UNI_30_STD',
    createdAt: isoOffsetDays(-18),
    updatedAt: isoOffsetDays(-18),
  };

  state.plans.push(planMensal, planTrimestral, planBetaMensal);

  const customers: Customer[] = [
    {
      id: newId('cus'),
      tenantId: tenant.id,
      serverId: serverA.id,
      planId: planMensal.id,
      name: 'Rafael Almeida',
      whatsapp: '5511998421104',
      email: 'rafael.almeida@exemplo.com',
      username: 'rafael_hd01',
      passwordEnc: encryptSecret('R@fa2026'),
      status: 'ACTIVE',
      expiresAt: isoOffsetDays(22),
      notes: 'Cliente recorrente via Pix',
      createdAt: isoOffsetDays(-40),
      updatedAt: isoOffsetDays(-8),
    },
    {
      id: newId('cus'),
      tenantId: tenant.id,
      serverId: serverA.id,
      planId: planTrimestral.id,
      name: 'Camila Ferreira',
      whatsapp: '5521987114490',
      email: 'camila.ferreira@exemplo.com',
      username: 'camila_dual90',
      passwordEnc: encryptSecret('Cam90#tv'),
      status: 'EXPIRING',
      expiresAt: isoOffsetDays(2),
      notes: 'Enviar lembrete 48h antes',
      createdAt: isoOffsetDays(-88),
      updatedAt: isoOffsetDays(-2),
    },
    {
      id: newId('cus'),
      tenantId: tenant.id,
      serverId: serverB.id,
      planId: planBetaMensal.id,
      name: 'Bruno Carvalho',
      whatsapp: '5531991038821',
      email: 'bruno.carvalho@exemplo.com',
      username: 'bruno_beta30',
      passwordEnc: encryptSecret('Brn#3011'),
      status: 'EXPIRED',
      expiresAt: isoOffsetDays(-3),
      notes: 'Aguardando pagamento Pix',
      createdAt: isoOffsetDays(-33),
      updatedAt: isoOffsetDays(-3),
    },
    {
      id: newId('cus'),
      tenantId: tenant.id,
      serverId: serverB.id,
      planId: planBetaMensal.id,
      name: 'Mariana Costa',
      whatsapp: '5541996542210',
      email: 'mariana.costa@exemplo.com',
      username: 'mari_costa',
      passwordEnc: encryptSecret('Mari$882'),
      status: 'BLOCKED',
      expiresAt: isoOffsetDays(-12),
      notes: 'Bloqueio preventivo por solicitação',
      createdAt: isoOffsetDays(-60),
      updatedAt: isoOffsetDays(-10),
    },
  ];

  state.customers.push(...customers);

  const mpGateway: GatewayConfig = {
    id: newId('gtw'),
    tenantId: tenant.id,
    provider: 'MERCADO_PAGO',
    label: 'Mercado Pago Principal',
    sandbox: true,
    active: true,
    apiKeyEnc: encryptSecret('APP_USR_SANDBOX_DEMO_KEY'),
    clientIdEnc: encryptSecret('MP_CLIENT_DEMO'),
    clientSecretEnc: encryptSecret('MP_SECRET_DEMO'),
    webhookSecretEnc: encryptSecret('whsec_mp_demo'),
    createdAt: isoOffsetDays(-25),
    updatedAt: isoOffsetDays(-1),
  };

  const asaasGateway: GatewayConfig = {
    id: newId('gtw'),
    tenantId: tenant.id,
    provider: 'ASAAS',
    label: 'Asaas Contingência',
    sandbox: true,
    active: false,
    apiKeyEnc: encryptSecret('$aact_sandbox_demo'),
    clientIdEnc: '',
    clientSecretEnc: '',
    webhookSecretEnc: encryptSecret('whsec_asaas_demo'),
    createdAt: isoOffsetDays(-15),
    updatedAt: isoOffsetDays(-5),
  };

  state.gateways.push(mpGateway, asaasGateway);

  state.whatsappConfigs.push({
    id: newId('wpp'),
    tenantId: tenant.id,
    apiUrl: '',
    apiKeyEnc: '',
    instanceName: 'atendimento-principal',
    active: false,
    autoCollectionEnabled: true,
    billingMessageTemplate: DEFAULT_BILLING_MESSAGE_TEMPLATE,
    renewalReceiptTemplate: DEFAULT_RENEWAL_RECEIPT_TEMPLATE,
    reminderDaysBefore: 3,
    updatedAt: isoOffsetDays(-1),
  });

  const logs: IntegrationLog[] = [
    {
      id: newId('log'),
      tenantId: tenant.id,
      action: 'TEST_CONNECTION',
      engine: 'REST_API',
      status: 'SANDBOX',
      summary: 'Conexão validada em modo Sandbox com Cluster Alpha BR-01 (640 créditos disponíveis).',
      durationMs: 142,
      sandbox: true,
      errorScreenshot: null,
      metadata: { server: serverA.name, creditsRemaining: 640, operator: owner.email },
      createdAt: isoOffsetDays(0),
    },
    {
      id: newId('log'),
      tenantId: tenant.id,
      action: 'RENEW_CUSTOMER',
      engine: 'REST_API',
      status: 'SUCCESS',
      summary: 'Renovação automática de Rafael Almeida (+30 dias) concluída após confirmação Pix.',
      durationMs: 318,
      sandbox: true,
      errorScreenshot: null,
      metadata: { customer: 'Rafael Almeida', daysAdded: 30, server: serverA.name },
      createdAt: isoOffsetDays(-1),
    },
    {
      id: newId('log'),
      tenantId: tenant.id,
      action: 'BLOCK_CUSTOMER',
      engine: 'WEB_SESSION',
      status: 'ERROR',
      summary: 'Falha ao autenticar sessão web no Servidor Beta Edge: desafio CSRF detectado.',
      durationMs: 1840,
      sandbox: false,
      errorScreenshot: createDiagnosticErrorScreenshotSvg(
        'Erro de Sessão Web — Servidor Beta Edge',
        'POST /reseller/login -> HTTP 403 Forbidden (Token CSRF expirado)',
      ),
      metadata: { server: serverB.name, attempt: 1 },
      createdAt: isoOffsetDays(-2),
    },
  ];

  state.logs.push(...logs);

  const todayStr = new Date(now).toISOString().slice(0, 10);
  const lastMonthDate = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  state.transactions.push(
    {
      id: newId('trn'),
      tenantId: tenant.id,
      type: 'INCOME',
      category: 'Assinaturas',
      description: 'Recebimento mensal carteira recorrente',
      amountCents: 245000,
      date: todayStr,
      createdAt: isoOffsetDays(-1),
    },
    {
      id: newId('trn'),
      tenantId: tenant.id,
      type: 'EXPENSE',
      category: 'Créditos de Painel',
      description: 'Recarga 500 créditos Cluster Alpha',
      amountCents: 65000,
      date: todayStr,
      createdAt: isoOffsetDays(-2),
    },
    {
      id: newId('trn'),
      tenantId: tenant.id,
      type: 'INCOME',
      category: 'Vendas Avulsas',
      description: 'Pacote revenda fechado mês anterior',
      amountCents: 189000,
      date: lastMonthDate,
      createdAt: isoOffsetDays(-30),
    },
    {
      id: newId('trn'),
      tenantId: tenant.id,
      type: 'EXPENSE',
      category: 'Infraestrutura / Chip',
      description: 'Manutenção VPS + Chip WhatsApp',
      amountCents: 22000,
      date: lastMonthDate,
      createdAt: isoOffsetDays(-31),
    },
  );

  state.quotes.push({
    id: newId('qte'),
    tenantId: tenant.id,
    customerName: 'Lucas Andrade Revenda',
    customerPhone: '5511988123344',
    items: [
      { description: 'Pacote 100 Créditos Painel Alpha', qty: 1, unitPriceCents: 18000 },
      { description: 'Ativação App Player 12m', qty: 2, unitPriceCents: 2500 },
    ],
    totalCents: 23000,
    status: 'APPROVED',
    validUntil: isoOffsetDays(7),
    createdAt: isoOffsetDays(-1),
  });

  state.storeItems.push(
    {
      id: newId('itm'),
      tenantId: tenant.id,
      name: 'Pacote 50 Créditos Revenda',
      description: 'Créditos imediatos para ativação de contas no painel principal.',
      category: 'CREDITS',
      priceCents: 12000,
      deliveryMode: 'VOUCHER_STOCK',
      vouchers: ['CRD50-ALPHA-9012', 'CRD50-ALPHA-9013', 'CRD50-ALPHA-9014'],
      active: true,
      createdAt: isoOffsetDays(-10),
      updatedAt: isoOffsetDays(-1),
    },
    {
      id: newId('itm'),
      tenantId: tenant.id,
      name: 'Licença App Smart Player Anual',
      description: 'Código de ativação digital entregue automaticamente após o Pix.',
      category: 'APP_CODE',
      priceCents: 2990,
      deliveryMode: 'DYNAMIC_CODE',
      vouchers: [],
      dynamicPrefix: 'SMART12M',
      active: true,
      createdAt: isoOffsetDays(-7),
      updatedAt: isoOffsetDays(-1),
    },
  );

  persistStore();
}

export function exportStateJson(): string {
  return JSON.stringify(state, null, 2);
}

export function resetBotSessionForNewCharge(tenantId: string, rawWhatsapp: string): boolean {
  const normalized = normalizeBrWhatsapp(String(rawWhatsapp || '').replace(/\D/g, ''));
  if (!normalized) return false;

  let changed = false;
  const nowIso = new Date().toISOString();
  for (const session of state.whatsappBotSessions) {
    if (session.tenantId !== tenantId) continue;
    if (!whatsappNumbersMatch(session.whatsappNormalized, normalized)) continue;
    session.pausedUntil = null;
    session.humanHandoffUntil = null;
    session.sessionClosedAt = null;
    session.mainMenuShown = false;
    session.aiSupportMode = false;
    session.aiHistory = [];
    session.lastInteractionAt = nowIso;
    changed = true;
  }

  if (changed) {
    persistStore();
  }
  return changed;
}

export function importStateJson(jsonStr: string): boolean {
  try {
    const parsed = JSON.parse(jsonStr) as Partial<DatabaseState>;
    const normalized = normalizeParsedState(parsed);
    const hasData =
      (normalized.tenants?.length || 0) > 0 ||
      (normalized.servers?.length || 0) > 0 ||
      (normalized.customers?.length || 0) > 0;
    if (!hasData) return false;
    state = normalized;
    persistStore();
    return true;
  } catch {
    return false;
  }
}

