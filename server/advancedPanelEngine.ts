import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import { GoogleGenAI, Type } from '@google/genai';
import * as cheerio from 'cheerio';
import puppeteerCore from 'puppeteer-core';
import { CookieJar } from 'tough-cookie';
import { resolveGeminiApiKey } from './aiSupport.ts';
import { decryptSecret, encryptSecret } from './crypto.ts';
import {
  extractTokenFromLoginResponse,
  maskUrlForDiagnostic,
  normalizeTokenValue,
  resolveCandidateEndpoint,
} from './panelAuthHelpers.ts';
import { validateProxyUrl, validatePublicHttpsUrl, validateRemoteBrowserWsUrl } from './ssrf.ts';
import { addIntegrationLog, getDb, persistStore, resolvePlatformCredentials } from './store.ts';
import type { ServerConnectionStage, ServerRecord } from './types.ts';
import {
  extractArrayFromJson,
  extractCreditsFromHtml,
  extractCreditsFromJson,
  parseFlexibleExpiry,
  parseHtmlCustomers,
  parseHtmlPlans,
  parsePlans,
  scrubPayloadForDiagnostic,
  scrubRawMetadata,
} from './adapters/xuiParser.ts';
import type {
  CustomersBatchResult,
  ExternalClientsFullResult,
  ExternalParsedCustomer,
  PanelAdapter,
  PanelCallResult,
  PanelTestConnectionResult,
  PlansFetchResult,
} from './adapters/PanelAdapter.ts';

const GEMINI_SELECTOR_MODEL = 'gemini-3.1-flash-lite';
const IPTV_SPECIALIST_SYSTEM_INSTRUCTION =
  'Você é um engenheiro especialista em engenharia reversa de painéis de gerenciamento IPTV/Streaming (XUI.One, Xtream UI, Uniplay, Sigma, Office, Krator, painéis React/Laravel Sanctum). Analise o HTML fornecido, identifique a tecnologia/arquitetura do painel, forneça os seletores CSS exatos do formulário de login (input de usuário, input de senha e botão de envio) e sugira os possíveis endpoints de API para listar clientes, criar testes e renovar acessos.';
const MIN_TOTAL_RAM_BYTES = 1.5 * 1024 * 1024 * 1024; // 1.5 GB
const MIN_FREE_RAM_BYTES = 160 * 1024 * 1024; // 160 MB safety floor
const MAX_ATTEMPTS_PER_TEST = 2;
const HTTP_TIMEOUT_MS = 15_000;
const STAGE_TIMEOUT_MS = 15_000;
const STAGE_2_TIMEOUT_MS = 45_000;
const BROWSER_NAV_TIMEOUT_MS = 25_000;

const CHROME_STEALTH_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const CLOUDFLARE_403_GUIDANCE =
  'Bloqueio Cloudflare (403) detectado. Configure um WebSocket Browser/Proxy nas opções anti-Cloudflare ou cole o Cookie/cURL da sua sessão.';

export interface RamGuardStatus {
  allowed: boolean;
  totalBytes: number;
  freeBytes: number;
  totalGb: number;
  freeMb: number;
  minRequiredGb: number;
  reason?: string;
}

export interface StoredCookieEntry {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
}

export interface AdvancedSessionData {
  cookies: StoredCookieEntry[];
  cookieHeader: string;
  bearerToken?: string;
  extraHeaders?: Record<string, string>;
  localStorageData?: Record<string, string>;
  sessionStorageData?: Record<string, string>;
  userAgent: string;
  origin: string;
  updatedAt: string;
}

export interface LoginFormSelectors {
  usernameInput: string;
  passwordInput: string;
  submitButton: string;
}

export interface LearnedRecipeData {
  stageSource: 'STAGE_1_HTTP' | 'STAGE_1_5_FETCH_AI' | 'STAGE_2_BROWSER_AI' | 'MANUAL_SESSION';
  authMethod: 'JWT_BEARER' | 'COOKIE_SESSION' | 'MANAGER_API' | 'HTML_FORM';
  architecture?: string;
  loginUrl?: string;
  loginMethod?: 'POST' | 'GET';
  loginSelectors?: LoginFormSelectors;
  listClientsEndpoint?: string;
  listClientsMethod?: 'GET' | 'POST';
  plansEndpoint?: string;
  createTestEndpoint?: string;
  createTestMethod?: 'GET' | 'POST';
  renewEndpoint?: string;
  renewMethod?: 'GET' | 'POST';
  blockEndpoint?: string;
  deleteEndpoint?: string;
  usedGemini?: boolean;
  updatedAt: string;
}

export interface AdvancedConnectionTestResult extends PanelTestConnectionResult {
  stage: ServerConnectionStage;
  stageLabel: string;
  architecture?: string;
  usedGemini?: boolean;
  ramStatus?: RamGuardStatus;
}

export interface RemoteBrowserTestResult {
  ok: boolean;
  engine?: 'playwright' | 'puppeteer' | 'cdp_ws';
  latencyMs?: number;
  browserVersion?: string;
  userAgent?: string;
  message: string;
}

export const BROWSERLESS_AUTH_ERROR_MESSAGE =
  'Token inválido/revogado ou endpoint exclusivo de plano Enterprise (use wss://production-sfo.browserless.io/chromium?token=SEU_TOKEN)';

export function buildRemoteBrowserVersionCheckUrls(normalizedUrl: string): string[] {
  const parsed = new URL(normalizedUrl);
  parsed.protocol = 'https:';
  const search = parsed.search || '';
  const primary = `${parsed.origin}/json/version${search}`;
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const urls = [primary];

  if (
    cleanPath &&
    cleanPath !== '/' &&
    !cleanPath.endsWith('/json/version') &&
    !cleanPath.startsWith('/devtools/')
  ) {
    const fallback = `${parsed.origin}${cleanPath}/json/version${search}`;
    if (!urls.includes(fallback)) {
      urls.push(fallback);
    }
  }
  return urls;
}

export function buildRemoteBrowserWsCandidates(normalizedUrl: string): string[] {
  const parsed = new URL(normalizedUrl);
  if (parsed.protocol === 'https:') {
    parsed.protocol = 'wss:';
  }
  const primary = parsed.toString();
  const candidates: string[] = [];
  const lowerPath = parsed.pathname.toLowerCase();
  const isBrowserless = parsed.hostname.toLowerCase().includes('browserless.io');

  if (
    isBrowserless &&
    !lowerPath.includes('/chromium') &&
    !lowerPath.includes('/chrome') &&
    !lowerPath.includes('/devtools/')
  ) {
    const bParsed = new URL(primary);
    const cleanPath = bParsed.pathname.replace(/\/+$/, '');
    bParsed.pathname = `${cleanPath}/chromium`;
    candidates.push(bParsed.toString());
  }

  if (!candidates.includes(primary)) {
    candidates.push(primary);
  }

  if (
    !lowerPath.includes('/chromium') &&
    !lowerPath.includes('/playwright') &&
    !lowerPath.includes('/devtools/')
  ) {
    const fallbackParsed = new URL(primary);
    const cleanPath = fallbackParsed.pathname.replace(/\/+$/, '');
    fallbackParsed.pathname = `${cleanPath}/chromium`;
    const fallback = fallbackParsed.toString();
    if (!candidates.includes(fallback)) {
      candidates.push(fallback);
    }
  }

  return candidates;
}

interface HttpProbeResponse {
  ok: boolean;
  status: number;
  url: string;
  contentType: string;
  text: string;
  json: unknown;
  headers: Headers;
}

// Global mutex: guarantees at most 1 headless browser instance runs at any time.
let browserMutexTail: Promise<void> = Promise.resolve();

async function runWithBrowserMutex<T>(task: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const previous = browserMutexTail;
  browserMutexTail = previous.then(() => gate, () => gate);
  await previous;
  try {
    return await task();
  } finally {
    release();
  }
}

function humanPause(minMs = 1000, maxMs = 2000): Promise<void> {
  const jitter = minMs + Math.floor(Math.random() * Math.max(1, maxMs - minMs));
  return new Promise((resolve) => setTimeout(resolve, jitter));
}

async function withStageTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function checkRamForHeadlessBrowser(): RamGuardStatus {
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const totalGb = Math.round((totalBytes / (1024 * 1024 * 1024)) * 100) / 100;
  const freeMb = Math.round(freeBytes / (1024 * 1024));

  if (totalBytes < MIN_TOTAL_RAM_BYTES) {
    return {
      allowed: false,
      totalBytes,
      freeBytes,
      totalGb,
      freeMb,
      minRequiredGb: 1.5,
      reason: `O Estágio 1 (HTTP Stealth) não conseguiu contornar o painel, e a trava de proteção de RAM (${totalGb.toFixed(2)} GB total < 1.5 GB) impediu a abertura do navegador invisível para evitar queda por OOM. O Estágio 2 (Navegador + Gemini 3.1) será liberado automaticamente quando o servidor tiver 2 GB+ de RAM.`,
    };
  }

  if (freeBytes < MIN_FREE_RAM_BYTES) {
    return {
      allowed: false,
      totalBytes,
      freeBytes,
      totalGb,
      freeMb,
      minRequiredGb: 1.5,
      reason: `Memória livre insuficiente no momento (${freeMb} MB livres) para iniciar o Estágio 2 (Navegador + Gemini 3.1) com segurança. Tente novamente em instantes ou utilize um plano com mais RAM.`,
    };
  }

  return {
    allowed: true,
    totalBytes,
    freeBytes,
    totalGb,
    freeMb,
    minRequiredGb: 1.5,
  };
}

function buildChromeStealthHeaders(
  origin: string,
  referer?: string,
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    'User-Agent': CHROME_STEALTH_UA,
    Accept: 'application/json, text/html, application/xhtml+xml, application/xml;q=0.9, */*;q=0.8',
    'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
    'Cache-Control': 'no-cache',
    Pragma: 'no-cache',
    'Sec-CH-UA': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    'Sec-CH-UA-Mobile': '?0',
    'Sec-CH-UA-Platform': '"Windows"',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
    Origin: origin,
    Referer: referer || `${origin}/`,
    ...extra,
  };
}

function isCloudflareOrWafChallenge(status: number, bodyText: string, headers?: Headers): boolean {
  if (status === 502 || status === 503 || status === 520 || status === 521 || status === 522 || status === 524) {
    return true;
  }
  const serverHeader = (headers?.get('server') || '').toLowerCase();
  const cfRay = headers?.get('cf-ray');
  const lower = bodyText.toLowerCase();
  if (status === 403 && (serverHeader.includes('cloudflare') || Boolean(cfRay))) {
    return true;
  }
  return (
    lower.includes('cf-browser-verification') ||
    lower.includes('just a moment...') ||
    lower.includes('checking your browser before accessing') ||
    lower.includes('attention required! | cloudflare') ||
    lower.includes('__cf_chl_') ||
    lower.includes('challenge-platform')
  );
}

function isLikelyJsonSuccess(json: unknown): boolean {
  if (!json || typeof json !== 'object') return false;
  if (Array.isArray(json)) return true;
  const obj = json as Record<string, unknown>;
  if (obj.ok === false || obj.success === false || obj.status === false || obj.error) {
    return false;
  }
  if (
    obj.ok === true ||
    obj.success === true ||
    obj.authenticated === true ||
    obj.status === 'ok' ||
    obj.status === 'success' ||
    obj.status === 1
  ) {
    return true;
  }
  if (extractTokenFromLoginResponse(json, new Headers())) return true;
  if (extractArrayFromJson(json, ['clients', 'customers', 'users', 'lines', 'list', 'rows']).length > 0) {
    return true;
  }
  if (obj.user || obj.reseller || obj.account || obj.data || obj.credits !== undefined) {
    return true;
  }
  return false;
}

function isInvalidCredentialsMessage(status: number, bodyText: string, json: unknown): boolean {
  const lower = bodyText.toLowerCase();
  const msg =
    json && typeof json === 'object'
      ? String(
          (json as Record<string, unknown>).message ||
            (json as Record<string, unknown>).error ||
            (json as Record<string, unknown>).msg ||
            '',
        ).toLowerCase()
      : '';
  const combined = `${msg} ${lower.slice(0, 600)}`;
  const explicitAuthError =
    combined.includes('invalid credentials') ||
    combined.includes('invalid username') ||
    combined.includes('invalid password') ||
    combined.includes('wrong password') ||
    combined.includes('incorrect password') ||
    combined.includes('usuário ou senha') ||
    combined.includes('usuario ou senha') ||
    combined.includes('senha incorreta') ||
    combined.includes('credenciais inválidas') ||
    combined.includes('credenciais invalidas');

  if (status === 401 && !isCloudflareOrWafChallenge(status, bodyText)) {
    return true;
  }
  return explicitAuthError && (status === 400 || status === 401 || status === 422 || status === 200);
}

export function encryptAdvancedSession(server: ServerRecord, session: AdvancedSessionData): void {
  server.advancedSessionEnc = encryptSecret(JSON.stringify(session));
}

export function decryptAdvancedSession(server: ServerRecord): AdvancedSessionData | null {
  if (!server.advancedSessionEnc) return null;
  const raw = decryptSecret(server.advancedSessionEnc);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as AdvancedSessionData;
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function encryptLearnedRecipe(server: ServerRecord, recipe: LearnedRecipeData): void {
  server.learnedRecipeEnc = encryptSecret(JSON.stringify(recipe));
}

export function decryptLearnedRecipe(server: ServerRecord): LearnedRecipeData | null {
  if (!server.learnedRecipeEnc) return null;
  const raw = decryptSecret(server.learnedRecipeEnc);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as LearnedRecipeData;
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

async function restoreCookieJar(session: AdvancedSessionData | null, baseUrl: string): Promise<CookieJar> {
  const jar = new CookieJar();
  if (!session) return jar;
  const origin = session.origin || baseUrl;
  for (const c of session.cookies || []) {
    if (!c?.name) continue;
    try {
      const cookieStr = `${c.name}=${c.value}; Path=${c.path || '/'}`;
      await jar.setCookie(cookieStr, origin);
    } catch {
      // ignore invalid cookie attributes
    }
  }
  if ((!session.cookies || session.cookies.length === 0) && session.cookieHeader) {
    for (const part of session.cookieHeader.split(';')) {
      const trimmed = part.trim();
      if (!trimmed || !trimmed.includes('=')) continue;
      try {
        await jar.setCookie(trimmed, origin);
      } catch {
        // ignore
      }
    }
  }
  return jar;
}

async function serializeJarForUrl(jar: CookieJar, url: string): Promise<{
  cookieHeader: string;
  cookies: StoredCookieEntry[];
}> {
  const cookieHeader = await jar.getCookieString(url).catch(() => '');
  const list = await jar.getCookies(url).catch(() => []);
  const cookies: StoredCookieEntry[] = list.map((c) => ({
    name: c.key,
    value: c.value,
    domain: c.domain || undefined,
    path: c.path || '/',
    httpOnly: c.httpOnly,
    secure: c.secure,
  }));
  return { cookieHeader, cookies };
}

export function resolveServerProxyUrl(server: ServerRecord): string | undefined {
  const perServer = decryptSecret(server.credentials.proxyEnc).trim();
  if (perServer) return perServer;
  const globalCreds = resolvePlatformCredentials(getDb());
  return globalCreds.globalProxyUrl.trim() || undefined;
}

export function resolveRemoteBrowserWsEndpoint(server: ServerRecord): string | undefined {
  const direct = (server as any).remoteBrowserWsUrl;
  if (typeof direct === 'string' && direct.trim()) {
    return direct.trim();
  }
  const perServer = decryptSecret(server.credentials.remoteBrowserWsEnc || '').trim();
  if (perServer) return perServer;
  const db = getDb();
  const tenant = db.tenants.find((t) => t.id === server.tenantId);
  const perTenant = tenant?.remoteBrowserWsEnc ? decryptSecret(tenant.remoteBrowserWsEnc).trim() : '';
  if (perTenant) return perTenant;
  const globalCreds = resolvePlatformCredentials(db);
  const globalWs = globalCreds.remoteBrowserWsUrl.trim();
  if (globalWs) return globalWs;
  const envWs = (process.env.BROWSER_WS_ENDPOINT || '').trim();
  return envWs || undefined;
}

export interface ParsedManualSessionInput {
  cookies: StoredCookieEntry[];
  cookieHeader: string;
  bearerToken?: string;
  userAgent?: string;
  extraHeaders?: Record<string, string>;
}

function parseRawCookieHeaderPairs(cookieStr: string): StoredCookieEntry[] {
  const cleaned = cookieStr.trim().replace(/^cookie:\s*/i, '').replace(/^['"]|['"]$/g, '');
  const IGNORED_ATTRS = new Set(['path', 'domain', 'expires', 'max-age', 'samesite', 'secure', 'httponly']);
  const entries: StoredCookieEntry[] = [];
  for (const part of cleaned.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (!name || IGNORED_ATTRS.has(name.toLowerCase())) continue;
    entries.push({ name, value, path: '/' });
  }
  return entries;
}

export function parseManualSessionInput(rawInput: string): ParsedManualSessionInput {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { cookies: [], cookieHeader: '' };
  }

  let cookieRaw = '';
  let bearerToken: string | undefined;
  let userAgent: string | undefined;
  const extraHeaders: Record<string, string> = {};

  if (/^\s*curl\b/i.test(trimmed) || /\s-(?:H|b|--header|--cookie)\s+['"]/i.test(trimmed)) {
    const normalizedCurl = trimmed.replace(/\\\r?\n/g, ' ');
    const cookieMatches = [
      ...normalizedCurl.matchAll(/(?:^|\s)(?:-b|--cookie)\s+(['"])([\s\S]*?)\1/gi),
    ];
    for (const m of cookieMatches) {
      if (m[2]) cookieRaw = cookieRaw ? `${cookieRaw}; ${m[2]}` : m[2];
    }

    const headerMatches = [
      ...normalizedCurl.matchAll(/(?:^|\s)(?:-H|--header)\s+(['"])([\s\S]*?)\1/gi),
    ];
    for (const m of headerMatches) {
      const hdrLine = m[2] || '';
      const colonIdx = hdrLine.indexOf(':');
      if (colonIdx <= 0) continue;
      const key = hdrLine.slice(0, colonIdx).trim();
      const val = hdrLine.slice(colonIdx + 1).trim();
      const lowerKey = key.toLowerCase();
      if (lowerKey === 'cookie') {
        cookieRaw = cookieRaw ? `${cookieRaw}; ${val}` : val;
      } else if (lowerKey === 'authorization') {
        const tok = normalizeTokenValue(val);
        if (tok) bearerToken = tok;
      } else if (lowerKey === 'user-agent') {
        userAgent = val;
      } else if (lowerKey === 'x-csrf-token' || lowerKey === 'x-xsrf-token') {
        extraHeaders[key] = val;
      }
    }

    const uaFlag = normalizedCurl.match(/(?:^|\s)(?:-A|--user-agent)\s+(['"])([\s\S]*?)\1/i);
    if (uaFlag?.[2] && !userAgent) {
      userAgent = uaFlag[2].trim();
    }
  } else {
    cookieRaw = trimmed;
  }

  const cookies = cookieRaw ? parseRawCookieHeaderPairs(cookieRaw) : [];
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');

  return {
    cookies,
    cookieHeader,
    bearerToken,
    userAgent,
    extraHeaders: Object.keys(extraHeaders).length > 0 ? extraHeaders : undefined,
  };
}

export interface BridgeTokenRecord {
  token: string;
  serverId: string;
  tenantId: string;
  createdAt: number;
  expiresAt: number;
  connected: boolean;
  connectedAt?: number;
}

const bridgeTokens = new Map<string, BridgeTokenRecord>();

export function createBridgeToken(serverId: string, tenantId: string): {
  token: string;
  expiresAt: string;
  expiresInSeconds: number;
} {
  const now = Date.now();
  for (const [t, entry] of bridgeTokens.entries()) {
    if (entry.expiresAt < now) {
      bridgeTokens.delete(t);
    }
  }

  const token = `brg_${crypto.randomBytes(24).toString('hex')}`;
  const expiresInMs = 15 * 60 * 1000; // 15 minutes
  const expiresAt = now + expiresInMs;

  bridgeTokens.set(token, {
    token,
    serverId,
    tenantId,
    createdAt: now,
    expiresAt,
    connected: false,
  });

  return {
    token,
    expiresAt: new Date(expiresAt).toISOString(),
    expiresInSeconds: 900,
  };
}

export function getBridgeTokenRecord(token: string): BridgeTokenRecord | null {
  const entry = bridgeTokens.get(token);
  if (!entry) return null;
  if (entry.expiresAt < Date.now()) {
    bridgeTokens.delete(token);
    return null;
  }
  return entry;
}

export function getLatestBridgeTokenForServer(serverId: string, tenantId: string): BridgeTokenRecord | null {
  let latest: BridgeTokenRecord | null = null;
  const now = Date.now();
  for (const entry of bridgeTokens.values()) {
    if (entry.serverId === serverId && entry.tenantId === tenantId && entry.expiresAt >= now) {
      if (!latest || entry.createdAt > latest.createdAt) {
        latest = entry;
      }
    }
  }
  return latest;
}

export function buildBridgeBookmarkletScript(_bridgeUrl: string, bridgeToken: string): string {
  const safeToken = String(bridgeToken || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return `javascript:(function(){try{var payload='PAINELSYNC_BRIDGE::'+JSON.stringify({bridgeToken:'${safeToken}',originUrl:location.href,cookies:document.cookie||'',localStorage:JSON.stringify(localStorage),sessionStorage:JSON.stringify(sessionStorage),userAgent:navigator.userAgent});var done=function(){alert('Sess\\u00e3o capturada! Volte agora para o PainelSync.');};var fallback=function(){try{var ta=document.createElement('textarea');ta.value=payload;ta.setAttribute('readonly','');ta.style.position='fixed';ta.style.left='-9999px';ta.style.top='0';document.body.appendChild(ta);ta.focus();ta.select();var ok=document.execCommand('copy');document.body.removeChild(ta);if(ok){done();return;}}catch(e){}window.prompt('Copie o c\\u00f3digo abaixo (Ctrl+C) e cole no PainelSync:',payload);};if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(payload).then(done,fallback);}else{fallback();}}catch(err){alert('PainelSync erro: '+err.message);}})();`;
}

export interface ParsedBridgePayload {
  bridgeToken?: string;
  originUrl?: string;
  cookies?: string | StoredCookieEntry[];
  cookieHeader?: string;
  localStorage?: Record<string, string>;
  sessionStorage?: Record<string, string>;
  userAgent?: string;
  bearerToken?: string;
}

function coerceStorageRecord(val: unknown): Record<string, string> | undefined {
  if (!val) return undefined;
  let obj: unknown = val;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return undefined;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof v === 'string') {
      out[k] = v;
    } else if (v !== null && v !== undefined) {
      out[k] = String(v);
    }
  }
  return out;
}

export function parsePainelSyncBridgePayload(rawInput: string): ParsedBridgePayload {
  let text = String(rawInput || '').trim();
  if (!text) {
    throw new Error('Conteúdo da sessão vazio. Cole o código capturado PAINELSYNC_BRIDGE::...');
  }

  const lower = text.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('(function(') ||
    text.includes("payload='PAINELSYNC_BRIDGE::'") ||
    text.includes('JSON.stringify({bridgeToken:')
  ) {
    throw new Error(
      'Você colou o script do favorito (javascript:...), e não a sessão capturada. Primeiro execute esse favorito dentro da aba logada do painel externo até aparecer o alerta "Sessão capturada! Volte agora para o PainelSync.".',
    );
  }

  const marker = 'PAINELSYNC_BRIDGE::';
  const markerIdx = text.indexOf(marker);
  if (markerIdx >= 0) {
    text = text.slice(markerIdx + marker.length).trim();
  }

  // Caso o usuário tenha copiado string JSON encapsulada entre aspas
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    try {
      const unwrapped = JSON.parse(text);
      if (typeof unwrapped === 'string') {
        text = unwrapped.trim();
        const innerIdx = text.indexOf(marker);
        if (innerIdx >= 0) {
          text = text.slice(innerIdx + marker.length).trim();
        }
      }
    } catch {
      // keep raw text
    }
  }

  let parsed: Record<string, unknown>;
  try {
    const obj = JSON.parse(text);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('JSON inválido');
    }
    parsed = obj as Record<string, unknown>;
  } catch {
    throw new Error(
      'Formato inválido. Clique no favorito no painel externo até aparecer "Sessão capturada!" e cole o texto PAINELSYNC_BRIDGE::...',
    );
  }

  return {
    bridgeToken: typeof parsed.bridgeToken === 'string' ? parsed.bridgeToken.trim() : undefined,
    originUrl: typeof parsed.originUrl === 'string' ? parsed.originUrl.trim() : undefined,
    cookies:
      typeof parsed.cookies === 'string' || Array.isArray(parsed.cookies)
        ? (parsed.cookies as string | StoredCookieEntry[])
        : undefined,
    cookieHeader: typeof parsed.cookieHeader === 'string' ? parsed.cookieHeader : undefined,
    localStorage: coerceStorageRecord(parsed.localStorage),
    sessionStorage: coerceStorageRecord(parsed.sessionStorage),
    userAgent: typeof parsed.userAgent === 'string' ? parsed.userAgent : undefined,
    bearerToken: typeof parsed.bearerToken === 'string' ? parsed.bearerToken : undefined,
  };
}

export function applyBridgeSessionToServer(
  server: ServerRecord,
  payload: {
    originUrl?: string;
    cookies?: string | StoredCookieEntry[];
    cookieHeader?: string;
    localStorage?: Record<string, string> | string;
    sessionStorage?: Record<string, string> | string;
    userAgent?: string;
    bearerToken?: string;
  },
): {
  ok: boolean;
  extractedToken?: string;
  cookiesCount: number;
  localStorageKeysCount: number;
  message: string;
} {
  let origin = server.url;
  if (payload.originUrl) {
    try {
      origin = new URL(payload.originUrl).origin;
    } catch {
      origin = server.url;
    }
  }

  // Process cookies
  let rawCookieHeader = payload.cookieHeader || '';
  let storedCookies: StoredCookieEntry[] = [];
  if (typeof payload.cookies === 'string') {
    rawCookieHeader = rawCookieHeader ? `${rawCookieHeader}; ${payload.cookies}` : payload.cookies;
  } else if (Array.isArray(payload.cookies)) {
    storedCookies = payload.cookies.filter((c) => c && c.name);
    if (!rawCookieHeader && storedCookies.length > 0) {
      rawCookieHeader = storedCookies.map((c) => `${c.name}=${c.value}`).join('; ');
    }
  }

  if (rawCookieHeader && storedCookies.length === 0) {
    storedCookies = parseRawCookieHeaderPairs(rawCookieHeader);
  }

  // Process localStorage & sessionStorage (aceita string JSON ou objeto)
  const cleanLocalStorage: Record<string, string> = coerceStorageRecord(payload.localStorage) || {};
  const cleanSessionStorage: Record<string, string> =
    coerceStorageRecord(payload.sessionStorage) || {};

  // Extract tokens automatically (token, access_token, jwt, auth_token, etc.)
  let extractedToken = payload.bearerToken ? normalizeTokenValue(payload.bearerToken) : undefined;
  const TOKEN_KEY_REGEX =
    /^(?:access_?token|jwt|token|auth_?token|bearer_?token|id_?token|session_?token|admin_?token)$/i;

  const extractTokenFromStorage = (storageMap: Record<string, string>): string | undefined => {
    for (const [key, value] of Object.entries(storageMap)) {
      if (TOKEN_KEY_REGEX.test(key) && typeof value === 'string' && value.length > 8) {
        const tok = normalizeTokenValue(value);
        if (tok) return tok;
      }
      if (typeof value === 'string' && (value.startsWith('{') || value.startsWith('['))) {
        try {
          const parsed = JSON.parse(value);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            for (const [subKey, subVal] of Object.entries(parsed as Record<string, unknown>)) {
              if (TOKEN_KEY_REGEX.test(subKey) && typeof subVal === 'string' && subVal.length > 8) {
                const tok = normalizeTokenValue(subVal);
                if (tok) return tok;
              }
            }
          }
        } catch {
          // ignore
        }
      }
    }
    return undefined;
  };

  if (!extractedToken) {
    extractedToken = extractTokenFromStorage(cleanLocalStorage);
  }
  if (!extractedToken) {
    extractedToken = extractTokenFromStorage(cleanSessionStorage);
  }
  if (!extractedToken) {
    for (const c of storedCookies) {
      if (/^(?:access_?token|jwt|token|auth_?token|session)$/i.test(c.name) && c.value.length > 16) {
        extractedToken = normalizeTokenValue(c.value);
        if (extractedToken) break;
      }
    }
  }

  const localStorageKeysCount = Object.keys(cleanLocalStorage).length;
  const sessionStorageKeysCount = Object.keys(cleanSessionStorage).length;
  if (
    storedCookies.length === 0 &&
    localStorageKeysCount === 0 &&
    sessionStorageKeysCount === 0 &&
    !extractedToken
  ) {
    throw new Error(
      'Nenhuma credencial (cookie ou token de storage) encontrada na sessão capturada. Faça login no painel externo antes de executar o gatilho.',
    );
  }

  const session: AdvancedSessionData = {
    cookies: storedCookies,
    cookieHeader: rawCookieHeader,
    bearerToken: extractedToken,
    localStorageData: localStorageKeysCount > 0 ? cleanLocalStorage : undefined,
    sessionStorageData: sessionStorageKeysCount > 0 ? cleanSessionStorage : undefined,
    userAgent: payload.userAgent || CHROME_STEALTH_UA,
    origin,
    updatedAt: new Date().toISOString(),
  };

  const recipe: LearnedRecipeData = {
    stageSource: 'MANUAL_SESSION',
    authMethod: extractedToken ? 'JWT_BEARER' : 'COOKIE_SESSION',
    architecture: 'Painel Conectado (Ponte Anti-CSP)',
    loginUrl: payload.originUrl || server.url,
    loginMethod: 'POST',
    updatedAt: new Date().toISOString(),
  };

  encryptAdvancedSession(server, session);
  encryptLearnedRecipe(server, recipe);

  server.status = 'CONNECTED';
  server.lastConnectionStage = 'STAGE_2_BROWSER_AI';
  server.lastStageSummary = 'Conectado via Ponte Anti-CSP (Cookies/Token AES-256)';
  server.lastSyncAt = new Date().toISOString();
  server.updatedAt = server.lastSyncAt;
  server.lastLatencyMs = 80;
  persistStore();

  addIntegrationLog({
    tenantId: server.tenantId,
    action: 'TEST_CONNECTION',
    engine: 'ADVANCED_AI',
    status: 'SUCCESS',
    summary: `Conexão via Janela de Login Conectada sincronizada com sucesso para "${server.name}". ${storedCookies.length} cookie(s), ${Object.keys(cleanLocalStorage).length} chave(s) de storage.`,
    durationMs: 80,
    sandbox: server.sandbox,
    errorScreenshot: null,
    metadata: {
      serverId: server.id,
      stage: 'BRIDGE_CONNECT',
      cookiesCount: storedCookies.length,
      hasToken: Boolean(extractedToken),
      localStorageKeys: Object.keys(cleanLocalStorage).length,
    },
  });

  return {
    ok: true,
    extractedToken,
    cookiesCount: storedCookies.length,
    localStorageKeysCount: Object.keys(cleanLocalStorage).length,
    message: 'Sessão conectada e criptografada com sucesso no PainelSync!',
  };
}

function readExactBytes(socket: net.Socket, length: number, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onErr);
      socket.off('close', onClose);
    };

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timeout na negociação do túnel proxy.'));
    }, timeoutMs);

    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };

    const onClose = () => {
      cleanup();
      reject(new Error('Conexão proxy encerrada inesperadamente.'));
    };

    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= length) {
        const buf = Buffer.concat(chunks);
        const head = buf.subarray(0, length);
        const rest = buf.subarray(length);
        cleanup();
        if (rest.length > 0) socket.unshift(rest);
        resolve(head);
      }
    };

    socket.on('data', onData);
    socket.on('error', onErr);
    socket.on('close', onClose);
  });
}

async function openProxyTunnelSocket(
  proxyUrl: string,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<net.Socket> {
  const parsed = new URL(proxyUrl);
  const proxyHost = parsed.hostname.replace(/^\[|\]$/g, '');
  const isSocks = parsed.protocol.startsWith('socks');
  const isHttpsProxy = parsed.protocol === 'https:';
  const defaultPort = isSocks ? 1080 : isHttpsProxy ? 443 : 8080;
  const proxyPort = parsed.port ? Number.parseInt(parsed.port, 10) : defaultPort;
  const proxyUser = decodeURIComponent(parsed.username || '');
  const proxyPass = decodeURIComponent(parsed.password || '');

  const baseSocket: net.Socket = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`Timeout ao conectar ao proxy (${proxyHost}:${proxyPort}).`));
    }, timeoutMs);

    const sock = isHttpsProxy
      ? tls.connect({ host: proxyHost, port: proxyPort, servername: proxyHost })
      : net.connect({ host: proxyHost, port: proxyPort });

    const onConnect = () => {
      clearTimeout(timer);
      sock.off('error', onErr);
      resolve(sock);
    };
    const onErr = (err: Error) => {
      clearTimeout(timer);
      sock.destroy();
      reject(new Error(`Falha ao conectar ao proxy: ${err.message}`));
    };

    sock.once(isHttpsProxy ? 'secureConnect' : 'connect', onConnect);
    sock.once('error', onErr);
  });

  if (isSocks) {
    // SOCKS5 handshake (RFC 1928 / RFC 1929)
    const hasAuth = Boolean(proxyUser || proxyPass);
    const methods = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
    baseSocket.write(methods);
    const methodReply = await readExactBytes(baseSocket, 2, timeoutMs);
    if (methodReply[0] !== 0x05 || methodReply[1] === 0xff) {
      baseSocket.destroy();
      throw new Error('Proxy SOCKS5 rejeitou os métodos de autenticação.');
    }

    if (methodReply[1] === 0x02) {
      const uBuf = Buffer.from(proxyUser, 'utf8');
      const pBuf = Buffer.from(proxyPass, 'utf8');
      const authReq = Buffer.concat([
        Buffer.from([0x01, uBuf.length]),
        uBuf,
        Buffer.from([pBuf.length]),
        pBuf,
      ]);
      baseSocket.write(authReq);
      const authReply = await readExactBytes(baseSocket, 2, timeoutMs);
      if (authReply[1] !== 0x00) {
        baseSocket.destroy();
        throw new Error('Credenciais inválidas no proxy SOCKS5.');
      }
    }

    const hostBuf = Buffer.from(targetHost, 'utf8');
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    const connectReq = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
      hostBuf,
      portBuf,
    ]);
    baseSocket.write(connectReq);

    const head = await readExactBytes(baseSocket, 4, timeoutMs);
    if (head[1] !== 0x00) {
      baseSocket.destroy();
      throw new Error(`Proxy SOCKS5 falhou ao tunelar conexão (código ${head[1]}).`);
    }
    if (head[3] === 0x01) {
      await readExactBytes(baseSocket, 6, timeoutMs);
    } else if (head[3] === 0x03) {
      const lenBuf = await readExactBytes(baseSocket, 1, timeoutMs);
      await readExactBytes(baseSocket, lenBuf[0] + 2, timeoutMs);
    } else if (head[3] === 0x04) {
      await readExactBytes(baseSocket, 18, timeoutMs);
    }
    return baseSocket;
  }

  // HTTP / HTTPS CONNECT tunnel
  const connectLines = [
    `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
    `Host: ${targetHost}:${targetPort}`,
  ];
  if (proxyUser || proxyPass) {
    const basic = Buffer.from(`${proxyUser}:${proxyPass}`).toString('base64');
    connectLines.push(`Proxy-Authorization: Basic ${basic}`);
  }
  connectLines.push('Proxy-Connection: keep-alive', '', '');
  baseSocket.write(connectLines.join('\r\n'));

  const headerStatusLine: string = await new Promise((resolve, reject) => {
    let buffered = '';
    const cleanup = () => {
      clearTimeout(timer);
      baseSocket.off('data', onData);
      baseSocket.off('error', onErr);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timeout aguardando HTTP CONNECT do proxy.'));
    }, timeoutMs);
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString('latin1');
      const endIdx = buffered.indexOf('\r\n\r\n');
      if (endIdx !== -1) {
        const rest = buffered.slice(endIdx + 4);
        cleanup();
        if (rest.length > 0) baseSocket.unshift(Buffer.from(rest, 'latin1'));
        resolve(buffered.slice(0, endIdx));
      }
    };
    baseSocket.on('data', onData);
    baseSocket.on('error', onErr);
  });

  if (!/^HTTP\/1\.[01]\s+200\b/i.test(headerStatusLine)) {
    baseSocket.destroy();
    const firstLine = headerStatusLine.split('\r\n')[0] || 'Proxy CONNECT falhou';
    throw new Error(`Proxy rejeitou túnel HTTPS (${firstLine}).`);
  }

  return baseSocket;
}

async function executeProxiedHttpsRequest(params: {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  proxyUrl: string;
  timeoutMs: number;
}): Promise<{ status: number; headers: Headers; text: string }> {
  const target = new URL(params.url);
  const targetPort = target.port ? Number.parseInt(target.port, 10) : 443;
  const tunnelSocket = await openProxyTunnelSocket(
    params.proxyUrl,
    target.hostname,
    targetPort,
    params.timeoutMs,
  );

  const tlsSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('Timeout no handshake TLS através do proxy.'));
    }, params.timeoutMs);
    const sock = tls.connect(
      {
        socket: tunnelSocket,
        servername: target.hostname,
        rejectUnauthorized: true,
      },
      () => {
        clearTimeout(timer);
        resolve(sock);
      },
    );
    sock.once('error', (err) => {
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    });
  });

  const reqHeaders: Record<string, string> = { ...params.headers };
  if (params.body && !reqHeaders['Content-Length']) {
    reqHeaders['Content-Length'] = String(Buffer.byteLength(params.body, 'utf8'));
  }

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: target.hostname,
        port: targetPort,
        path: `${target.pathname}${target.search}`,
        method: params.method,
        headers: reqHeaders,
        createConnection: () => tlsSocket,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) headers.append(k, item);
            } else if (typeof v === 'string') {
              headers.set(k, v);
            }
          }
          resolve({
            status: res.statusCode || 0,
            headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', (err) => reject(err));
      },
    );
    req.setTimeout(params.timeoutMs, () => {
      req.destroy(new Error('Timeout na requisição HTTPS via proxy.'));
    });
    req.on('error', (err) => reject(err));
    if (params.method === 'POST' && params.body) {
      req.write(params.body);
    }
    req.end();
  });
}

async function fetchWithJarAndSsrf(params: {
  url: string;
  method?: 'GET' | 'POST';
  jar: CookieJar;
  origin: string;
  headers?: Record<string, string>;
  body?: string;
  maxRedirects?: number;
  timeoutMs?: number;
  proxyUrl?: string;
  userAgent?: string;
}): Promise<HttpProbeResponse> {
  const { jar, origin, maxRedirects = 4, timeoutMs = HTTP_TIMEOUT_MS, proxyUrl, userAgent } = params;
  let currentUrl = params.url;
  let currentMethod: 'GET' | 'POST' = params.method || 'GET';
  let currentBody = params.body;

  let validatedProxyUrl: string | undefined;
  if (proxyUrl?.trim()) {
    const proxyCheck = await validateProxyUrl(proxyUrl);
    if (!proxyCheck.valid || !proxyCheck.normalizedUrl) {
      throw new Error(proxyCheck.error || 'Proxy bloqueado pela proteção SSRF.');
    }
    validatedProxyUrl = proxyCheck.normalizedUrl;
  }

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const ssrf = await validatePublicHttpsUrl(currentUrl);
    if (!ssrf.valid || !ssrf.normalizedUrl) {
      throw new Error(ssrf.error || 'URL bloqueada pela proteção SSRF.');
    }
    currentUrl = ssrf.normalizedUrl;

    const cookieHeader = await jar.getCookieString(currentUrl).catch(() => '');
    const reqHeaders: Record<string, string> = {
      ...buildChromeStealthHeaders(origin, currentUrl),
      ...(userAgent ? { 'User-Agent': userAgent } : {}),
      ...(params.headers || {}),
    };
    if (cookieHeader) {
      reqHeaders.Cookie = cookieHeader;
    }

    let resStatus: number;
    let resHeaders: Headers;
    let text: string;

    if (validatedProxyUrl) {
      const proxied = await executeProxiedHttpsRequest({
        url: currentUrl,
        method: currentMethod,
        headers: reqHeaders,
        body: currentMethod === 'POST' ? currentBody : undefined,
        proxyUrl: validatedProxyUrl,
        timeoutMs,
      });
      resStatus = proxied.status;
      resHeaders = proxied.headers;
      text = proxied.text;
    } else {
      const res = await fetch(currentUrl, {
        method: currentMethod,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        headers: reqHeaders,
        body: currentMethod === 'POST' ? currentBody : undefined,
      });
      resStatus = res.status;
      resHeaders = res.headers;
      text = await res.text();
    }

    const rawSetCookies =
      typeof resHeaders.getSetCookie === 'function'
        ? resHeaders.getSetCookie()
        : resHeaders.get('set-cookie')
          ? [resHeaders.get('set-cookie') as string]
          : [];

    for (const sc of rawSetCookies) {
      if (sc) {
        await jar.setCookie(sc, currentUrl).catch(() => undefined);
      }
    }

    if (resStatus >= 300 && resStatus < 400) {
      const loc = resHeaders.get('location');
      if (loc && hop < maxRedirects) {
        const nextResolved = new URL(loc, currentUrl).toString();
        currentUrl = nextResolved;
        if (resStatus === 301 || resStatus === 302 || resStatus === 303) {
          currentMethod = 'GET';
          currentBody = undefined;
        }
        continue;
      }
    }

    const contentType = resHeaders.get('content-type') || '';
    let json: unknown = null;
    if (contentType.includes('application/json') || text.trim().startsWith('{') || text.trim().startsWith('[')) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }

    return {
      ok: resStatus >= 200 && resStatus < 300,
      status: resStatus,
      url: currentUrl,
      contentType,
      text,
      json,
      headers: resHeaders,
    };
  }

  throw new Error('Excesso de redirecionamentos HTTP ao acessar o painel.');
}

function extractFormHintsFromHtml(html: string, currentUrl: string): {
  actionUrl: string;
  method: 'POST' | 'GET';
  usernameField: string;
  passwordField: string;
  hiddenFields: Record<string, string>;
  csrfToken: string | null;
} | null {
  const $ = cheerio.load(html);
  const csrfMeta =
    $('meta[name="csrf-token"]').attr('content') ||
    $('meta[name="_token"]').attr('content') ||
    null;

  const passwordInput = $('input[type="password"]').first();
  if (passwordInput.length === 0) return null;

  const form = passwordInput.closest('form');
  const scope = form.length > 0 ? form : $.root();
  const rawAction = form.attr('action') || '';
  let actionUrl = currentUrl;
  try {
    if (rawAction.trim()) {
      actionUrl = new URL(rawAction.trim(), currentUrl).toString();
    }
  } catch {
    actionUrl = currentUrl;
  }

  const method = String(form.attr('method') || 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST';
  const passwordField = passwordInput.attr('name') || 'password';

  let usernameField = 'username';
  scope.find('input').each((_, el) => {
    const type = String($(el).attr('type') || 'text').toLowerCase();
    const name = $(el).attr('name') || '';
    if (!name || type === 'password' || type === 'hidden' || type === 'submit' || type === 'checkbox') {
      return;
    }
    if (
      type === 'text' ||
      type === 'email' ||
      /user|login|email|conta|admin|reseller/i.test(name)
    ) {
      usernameField = name;
      return false;
    }
    return undefined;
  });

  const hiddenFields: Record<string, string> = {};
  scope.find('input[type="hidden"]').each((_, el) => {
    const n = $(el).attr('name');
    if (n) {
      hiddenFields[n] = $(el).attr('value') || '';
    }
  });

  const csrfToken =
    hiddenFields._token || hiddenFields.csrf_token || hiddenFields.csrf || csrfMeta || null;

  return {
    actionUrl,
    method,
    usernameField,
    passwordField,
    hiddenFields,
    csrfToken,
  };
}

function buildSimplifiedFormHtml(rawHtml: string): string {
  const $ = cheerio.load(rawHtml);
  $('script, style, svg, path, noscript, iframe, img, video, link').remove();

  const fragments: string[] = [];
  $('form').each((_, formEl) => {
    const clone = $(formEl).clone();
    fragments.push($.html(clone));
  });

  if (fragments.length === 0) {
    $('input, button, select, textarea, label').each((_, el) => {
      fragments.push($.html(el));
    });
  }

  const joined = fragments.join('\n').replace(/\s{2,}/g, ' ').trim();
  return joined.slice(0, 12_000);
}

interface IptvBrainLoginAnalysis {
  architecture: string;
  selectors: LoginFormSelectors | null;
  listClientsRoutes: string[];
  createTestRoutes: string[];
  renewRoutes: string[];
}

function sanitizeRouteList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item.length > 0 && item.length <= 250)
    .slice(0, 6);
}

async function askGeminiIptvBrainForLogin(
  tenantId: string,
  simplifiedHtml: string,
  currentUrl: string,
): Promise<IptvBrainLoginAnalysis | null> {
  const apiKey = resolveGeminiApiKey(tenantId);
  if (!apiKey || !simplifiedHtml.trim()) {
    return null;
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const prompt = [
    `URL de login: ${currentUrl}`,
    'Analise o HTML simplificado do painel IPTV/Streaming abaixo e retorne em JSON estrito:',
    '1. architecture: nome da arquitetura identificada (ex: XUI.One, Xtream UI, Uniplay, Sigma, Office, Krator, React/Laravel Sanctum ou Proprietário)',
    '2. usernameInput, passwordInput, submitButton: seletores CSS exatos do formulário de login (prefira #id, [name="..."], [type="password"] ou button[type="submit"])',
    '3. listClientsRoutes, createTestRoutes, renewRoutes: listas de possíveis rotas/endpoints internos de API prováveis para essa arquitetura.',
    '',
    'HTML:',
    simplifiedHtml,
  ].join('\n');

  try {
    const response = await withStageTimeout(
      ai.models.generateContent({
        model: GEMINI_SELECTOR_MODEL,
        contents: prompt,
        config: {
          systemInstruction: IPTV_SPECIALIST_SYSTEM_INSTRUCTION,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              architecture: {
                type: Type.STRING,
                description:
                  'Arquitetura identificada (XUI.One, Xtream UI, Uniplay, Sigma, Office, Krator, React/Laravel Sanctum, Proprietário)',
              },
              usernameInput: {
                type: Type.STRING,
                description: 'Seletor CSS do campo de usuário ou e-mail',
              },
              passwordInput: {
                type: Type.STRING,
                description: 'Seletor CSS do campo de senha',
              },
              submitButton: {
                type: Type.STRING,
                description: 'Seletor CSS do botão de enviar login',
              },
              listClientsRoutes: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Possíveis endpoints de API para listar clientes',
              },
              createTestRoutes: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Possíveis endpoints de API para criar testes',
              },
              renewRoutes: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Possíveis endpoints de API para renovar acessos',
              },
            },
            required: [
              'architecture',
              'usernameInput',
              'passwordInput',
              'submitButton',
              'listClientsRoutes',
              'createTestRoutes',
              'renewRoutes',
            ],
          },
        },
      }),
      9_000,
      'Timeout ao consultar Cérebro IPTV Gemini 3.1 para análise do login.',
    );

    const text = (response.text || '').trim();
    if (!text) return null;
    const parsed = JSON.parse(text) as {
      architecture?: unknown;
      usernameInput?: unknown;
      passwordInput?: unknown;
      submitButton?: unknown;
      listClientsRoutes?: unknown;
      createTestRoutes?: unknown;
      renewRoutes?: unknown;
    };

    const hasSelectors =
      typeof parsed.usernameInput === 'string' &&
      parsed.usernameInput.trim().length > 0 &&
      typeof parsed.passwordInput === 'string' &&
      parsed.passwordInput.trim().length > 0 &&
      typeof parsed.submitButton === 'string' &&
      parsed.submitButton.trim().length > 0;

    return {
      architecture:
        typeof parsed.architecture === 'string' && parsed.architecture.trim()
          ? parsed.architecture.trim().slice(0, 80)
          : 'Proprietário',
      selectors: hasSelectors
        ? {
            usernameInput: String(parsed.usernameInput).trim(),
            passwordInput: String(parsed.passwordInput).trim(),
            submitButton: String(parsed.submitButton).trim(),
          }
        : null,
      listClientsRoutes: sanitizeRouteList(parsed.listClientsRoutes),
      createTestRoutes: sanitizeRouteList(parsed.createTestRoutes),
      renewRoutes: sanitizeRouteList(parsed.renewRoutes),
    };
  } catch {
    return null;
  }
}

async function askGeminiToBuildLearnedRecipe(params: {
  tenantId: string;
  baseUrl: string;
  architecture?: string;
  interceptedEndpoints: Array<{ url: string; method: string; status: number }>;
  suggestedListRoutes?: string[];
  suggestedCreateTestRoutes?: string[];
  suggestedRenewRoutes?: string[];
}): Promise<Partial<LearnedRecipeData> | null> {
  const apiKey = resolveGeminiApiKey(params.tenantId);
  if (!apiKey) return null;
  if (
    params.interceptedEndpoints.length === 0 &&
    !params.suggestedListRoutes?.length &&
    !params.suggestedCreateTestRoutes?.length &&
    !params.suggestedRenewRoutes?.length
  ) {
    return null;
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const prompt = [
    `Painel base: ${params.baseUrl}`,
    `Arquitetura preliminar: ${params.architecture || 'Desconhecida'}`,
    `Endpoints XHR/Fetch interceptados após login: ${JSON.stringify(params.interceptedEndpoints.slice(0, 25))}`,
    `Sugestões de rotas da tela de login: ${JSON.stringify({
      listClientsRoutes: params.suggestedListRoutes || [],
      createTestRoutes: params.suggestedCreateTestRoutes || [],
      renewRoutes: params.suggestedRenewRoutes || [],
    })}`,
    'Monte a receita operacional completa (LearnedRecipe) em JSON estrito identificando o melhor endpoint/método para listar clientes, listar planos, criar teste rápido, renovar cliente, bloquear e excluir.',
  ].join('\n');

  try {
    const response = await withStageTimeout(
      ai.models.generateContent({
        model: GEMINI_SELECTOR_MODEL,
        contents: prompt,
        config: {
          systemInstruction: IPTV_SPECIALIST_SYSTEM_INSTRUCTION,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              architecture: { type: Type.STRING },
              listClientsEndpoint: { type: Type.STRING },
              listClientsMethod: { type: Type.STRING },
              plansEndpoint: { type: Type.STRING },
              createTestEndpoint: { type: Type.STRING },
              createTestMethod: { type: Type.STRING },
              renewEndpoint: { type: Type.STRING },
              renewMethod: { type: Type.STRING },
              blockEndpoint: { type: Type.STRING },
              deleteEndpoint: { type: Type.STRING },
            },
            required: ['architecture', 'listClientsEndpoint'],
          },
        },
      }),
      7_000,
      'Timeout ao montar LearnedRecipe com Gemini 3.1.',
    );

    const text = (response.text || '').trim();
    if (!text) return null;
    const parsed = JSON.parse(text) as Record<string, unknown>;

    const resolveSafeEp = (raw: unknown): string | undefined => {
      if (typeof raw !== 'string') return undefined;
      const trimmed = raw.trim();
      if (!trimmed) return undefined;
      try {
        const resolved = resolveCandidateEndpoint(params.baseUrl, trimmed);
        const targetOrigin = new URL(params.baseUrl).origin;
        if (new URL(resolved).origin !== targetOrigin) return undefined;
        return resolved;
      } catch {
        return undefined;
      }
    };

    const normMethod = (raw: unknown, fallback: 'GET' | 'POST'): 'GET' | 'POST' => {
      const up = String(raw || '').toUpperCase().trim();
      if (up === 'GET' || up === 'POST') return up;
      return fallback;
    };

    return {
      architecture:
        typeof parsed.architecture === 'string' && parsed.architecture.trim()
          ? parsed.architecture.trim().slice(0, 80)
          : params.architecture,
      listClientsEndpoint: resolveSafeEp(parsed.listClientsEndpoint),
      listClientsMethod: normMethod(parsed.listClientsMethod, 'GET'),
      plansEndpoint: resolveSafeEp(parsed.plansEndpoint),
      createTestEndpoint: resolveSafeEp(parsed.createTestEndpoint),
      createTestMethod: normMethod(parsed.createTestMethod, 'POST'),
      renewEndpoint: resolveSafeEp(parsed.renewEndpoint),
      renewMethod: normMethod(parsed.renewMethod, 'POST'),
      blockEndpoint: resolveSafeEp(parsed.blockEndpoint),
      deleteEndpoint: resolveSafeEp(parsed.deleteEndpoint),
    };
  } catch {
    return null;
  }
}

interface AiFormSubmissionPlan {
  actionPathOrUrl: string;
  method: 'POST' | 'GET';
  contentType: 'form' | 'json';
  usernameField: string;
  passwordField: string;
  extraFieldsJson?: string;
}

async function askGeminiForFormSubmission(
  tenantId: string,
  simplifiedHtml: string,
  currentUrl: string,
): Promise<AiFormSubmissionPlan | null> {
  const apiKey = resolveGeminiApiKey(tenantId);
  if (!apiKey || !simplifiedHtml.trim()) {
    return null;
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const prompt = [
    `URL atual da página de login: ${currentUrl}`,
    'Analise o HTML simplificado do formulário abaixo e identifique exatamente como fazer o envio HTTP direto do login (POST/GET):',
    '- actionPathOrUrl: atributo action do <form> ou URL/rota de login mais provável se action estiver vazio',
    '- method: POST ou GET',
    '- contentType: "form" (application/x-www-form-urlencoded) ou "json"',
    '- usernameField: atributo name exato do campo de usuário/e-mail',
    '- passwordField: atributo name exato do campo de senha',
    '- extraFieldsJson: JSON string de pares chave/valor de inputs ocultos/CSRF encontrados (ex: {"_token":"abc"}) ou "{}"',
    '',
    'HTML:',
    simplifiedHtml,
  ].join('\n');

  try {
    const response = await withStageTimeout(
      ai.models.generateContent({
        model: GEMINI_SELECTOR_MODEL,
        contents: prompt,
        config: {
          systemInstruction:
            'Você é um especialista em scraping HTTP e formulários HTML. Responda apenas JSON válido seguindo o schema.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              actionPathOrUrl: { type: Type.STRING },
              method: { type: Type.STRING },
              contentType: { type: Type.STRING },
              usernameField: { type: Type.STRING },
              passwordField: { type: Type.STRING },
              extraFieldsJson: { type: Type.STRING },
            },
            required: ['actionPathOrUrl', 'method', 'contentType', 'usernameField', 'passwordField'],
          },
        },
      }),
      8_000,
      'Timeout ao consultar Gemini 3.1 para análise do formulário.',
    );

    const text = (response.text || '').trim();
    if (!text) return null;
    const parsed = JSON.parse(text) as Partial<AiFormSubmissionPlan>;
    if (
      typeof parsed.usernameField === 'string' &&
      parsed.usernameField.trim() &&
      typeof parsed.passwordField === 'string' &&
      parsed.passwordField.trim()
    ) {
      return {
        actionPathOrUrl: String(parsed.actionPathOrUrl || currentUrl).trim() || currentUrl,
        method: String(parsed.method || 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST',
        contentType: String(parsed.contentType || 'form').toLowerCase() === 'json' ? 'json' : 'form',
        usernameField: parsed.usernameField.trim(),
        passwordField: parsed.passwordField.trim(),
        extraFieldsJson: typeof parsed.extraFieldsJson === 'string' ? parsed.extraFieldsJson : '{}',
      };
    }
  } catch {
    return null;
  }
  return null;
}

function mapRawCustomers(
  rawList: unknown[],
  fallbackPlanId = '',
): { customers: ExternalParsedCustomer[]; detectedFields: string[] } {
  const fieldsSet = new Set<string>();
  const mapped: ExternalParsedCustomer[] = [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    for (const k of Object.keys(obj)) {
      if (fieldsSet.size < 16) fieldsSet.add(k);
    }
    const username = String(
      obj.username ?? obj.user ?? obj.login ?? obj.usuario ?? obj.email ?? '',
    ).trim();
    const externalId = obj.id !== undefined ? String(obj.id) : obj._id !== undefined ? String(obj._id) : null;
    if (!username && !externalId) continue;

    const rawName = String(
      obj.name ?? obj.nome ?? obj.full_name ?? obj.customer_name ?? username ?? 'Cliente',
    ).trim();
    const whatsapp = String(
      obj.whatsapp ?? obj.phone ?? obj.telefone ?? obj.celular ?? '',
    ).replace(/\D/g, '');
    const email = String(obj.email ?? '').trim();
    const rawExpiry =
      obj.expiresAt ??
      obj.expires_at ??
      obj.exp_date ??
      obj.expiration ??
      obj.vencimento ??
      obj.valid_until;
    const expiresAt = parseFlexibleExpiry(rawExpiry);
    const rawStatus = String(obj.status ?? obj.state ?? '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toUpperCase();
    const statusSaysUnblockedOrActive =
      /\b(UNBLOCK(?:ED)?|DESBLOQUEAD[OA]|DESBLOQUEAR|ENABLED|ACTIVE|ATIV[OA]|LIBERAD[OA])\b/i.test(
        rawStatus,
      );
    const isExplicitlyBlocked =
      obj.enabled === false ||
      obj.enabled === 0 ||
      (!statusSaysUnblockedOrActive &&
        /\b(BLOCK(?:ED)?|BLOQ(?:UEAD[OA])?|SUSP(?:END(?:ED)?|ENS[OA])?|DISABLED|DESATIVAD[OA]|BANNED|BANID[OA]|INACTIVE|INATIV[OA])\b/i.test(
          rawStatus,
        ));
    const status: ExternalParsedCustomer['status'] = isExplicitlyBlocked
      ? 'BLOCKED'
      : new Date(expiresAt).getTime() <= Date.now()
        ? 'EXPIRED'
        : 'ACTIVE';

    mapped.push({
      externalId,
      name: rawName || username || 'Cliente',
      pendingReview: !rawName || rawName === username,
      username: username || externalId || 'user',
      password: String(obj.password ?? obj.pass ?? obj.senha ?? '').trim(),
      whatsapp,
      email,
      expiresAt,
      status,
      planExternalId: String(obj.package_id ?? obj.plan_id ?? fallbackPlanId ?? '').trim() || undefined,
      planName: String(obj.package_name ?? obj.plan_name ?? obj.plano ?? '').trim() || undefined,
      notes: String(obj.notes ?? obj.admin_notes ?? obj.obs ?? '').trim(),
      rawMetadata: scrubRawMetadata(obj),
    });
  }

  return { customers: mapped, detectedFields: Array.from(fieldsSet) };
}

async function discoverClientEndpointWithSession(params: {
  baseUrl: string;
  origin: string;
  jar: CookieJar;
  bearerToken?: string;
  preferredEndpoint?: string;
  username: string;
  password: string;
  proxyUrl?: string;
  userAgent?: string;
  extraHeaders?: Record<string, string>;
}): Promise<{
  endpoint?: string;
  method?: 'GET' | 'POST';
  customers: ExternalParsedCustomer[];
  detectedFields: string[];
  creditsRemaining?: number;
  rawSample?: unknown;
}> {
  const {
    baseUrl,
    origin,
    jar,
    bearerToken,
    preferredEndpoint,
    username,
    password,
    proxyUrl,
    userAgent,
    extraHeaders,
  } = params;
  const authHeaders: Record<string, string> = {
    ...(extraHeaders || {}),
    ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
  };

  const candidates: Array<{ url: string; method: 'GET' | 'POST'; body?: string }> = [];

  if (preferredEndpoint) {
    candidates.push({ url: resolveCandidateEndpoint(baseUrl, preferredEndpoint), method: 'GET' });
  }

  if (baseUrl.toLowerCase().includes('/manager-api')) {
    const u = new URL(baseUrl);
    u.searchParams.set('action', 'clients');
    u.searchParams.set('username', username);
    u.searchParams.set('password', password);
    candidates.push({ url: u.toString(), method: 'GET' });
  }

  candidates.push(
    { url: `${baseUrl}/api/clients`, method: 'GET' },
    { url: `${baseUrl}/api/customers`, method: 'GET' },
    { url: `${baseUrl}/api/users`, method: 'GET' },
    { url: `${baseUrl}/api/v1/clients`, method: 'GET' },
    { url: `${baseUrl}/api/v1/users`, method: 'GET' },
    { url: `${baseUrl}/api/lines`, method: 'GET' },
    { url: `${baseUrl}/iptv/clients`, method: 'GET' },
    { url: `${baseUrl}/clients`, method: 'GET' },
  );

  const visited = new Set<string>();
  for (const cand of candidates) {
    if (visited.has(cand.url)) continue;
    visited.add(cand.url);
    try {
      const res = await fetchWithJarAndSsrf({
        url: cand.url,
        method: cand.method,
        jar,
        origin,
        headers: authHeaders,
        body: cand.body,
        proxyUrl,
        userAgent,
      });
      if (!res.ok) continue;

      if (res.json !== null) {
        const arr = extractArrayFromJson(res.json, ['clients', 'customers', 'users', 'lines', 'list', 'rows']);
        const credits = extractCreditsFromJson(res.json);
        if (arr.length > 0 || isLikelyJsonSuccess(res.json)) {
          const parsed = mapRawCustomers(arr);
          return {
            endpoint: cand.url,
            method: cand.method,
            customers: parsed.customers,
            detectedFields: parsed.detectedFields,
            creditsRemaining: credits ?? undefined,
            rawSample: scrubPayloadForDiagnostic(res.json),
          };
        }
      } else if (res.text && !res.text.toLowerCase().includes('type="password"')) {
        const htmlParsed = parseHtmlCustomers(res.text);
        const credits = extractCreditsFromHtml(res.text);
        if (htmlParsed.customers.length > 0) {
          return {
            endpoint: cand.url,
            method: cand.method,
            customers: htmlParsed.customers.map((c) => ({
              ...c,
              pendingReview: false,
              rawMetadata: scrubRawMetadata(c.rawMetadata),
            })),
            detectedFields:
              htmlParsed.detectedFields.length > 0
                ? htmlParsed.detectedFields
                : ['id', 'username', 'name', 'whatsapp', 'expiresAt', 'status'],
            creditsRemaining: credits ?? undefined,
            rawSample: { htmlTableRows: htmlParsed.customers.length },
          };
        }
      }
    } catch {
      // try next candidate
    }
  }

  return { customers: [], detectedFields: [] };
}

/**
 * Stage 1: Multi-Architecture Smart HTTP Probe (Zero RAM)
 * Covers SPA/Laravel Sanctum/Node REST (/api/auth/login, /api/login, /api/v1/login, /auth/login)
 * and Legacy/XUI.One/Xtream/PHP (/manager-api, /login.php, /login) with CSRF extraction & CookieJar.
 */
async function runStage1HttpProbe(
  server: ServerRecord,
): Promise<{
  ok: boolean;
  escalateToStage2: boolean;
  sawCloudflare403?: boolean;
  httpStatus: number | null;
  message: string;
  architecture?: string;
  creditsRemaining?: number;
  recordsFound?: number | null;
  detectedFields?: string[];
  session?: AdvancedSessionData;
  recipe?: LearnedRecipeData;
}> {
  const baseUrl = server.url.trim().replace(/\/+$/, '');
  const ssrf = await validatePublicHttpsUrl(baseUrl);
  if (!ssrf.valid || !ssrf.normalizedUrl) {
    return {
      ok: false,
      escalateToStage2: false,
      httpStatus: null,
      message: ssrf.error || 'URL bloqueada pela proteção SSRF.',
    };
  }

  const parsedOrigin = new URL(ssrf.normalizedUrl).origin;
  const username = decryptSecret(server.credentials.usernameEnc).trim();
  const password = decryptSecret(server.credentials.passwordEnc).trim();
  const proxyUrl = resolveServerProxyUrl(server);

  if (!username || !password) {
    return {
      ok: false,
      escalateToStage2: false,
      httpStatus: 400,
      message: 'Usuário e senha do painel são obrigatórios no Modo Avançado.',
    };
  }

  const jar = new CookieJar();
  let lastStatus: number | null = null;
  let lastError = 'Nenhuma rota HTTP autenticou com sucesso.';
  let sawChallengeOrBlocked = false;
  let sawCloudflare403 = false;

  // Step 1A: Initial GET to gather cookies, CSRF token, and inspect WAF/Cloudflare
  let formHint: ReturnType<typeof extractFormHintsFromHtml> = null;
  try {
    const landing = await fetchWithJarAndSsrf({
      url: baseUrl,
      method: 'GET',
      jar,
      origin: parsedOrigin,
      proxyUrl,
    });
    lastStatus = landing.status;

    if (isCloudflareOrWafChallenge(landing.status, landing.text, landing.headers)) {
      sawChallengeOrBlocked = true;
      if (landing.status === 403 || landing.status === 503) {
        sawCloudflare403 = true;
      }
      lastError = `Bloqueio/WAF detectado na entrada (HTTP ${landing.status}).`;
    } else if (landing.status === 403) {
      sawChallengeOrBlocked = true;
      sawCloudflare403 = true;
      lastError = 'Acesso bloqueado (HTTP 403) na entrada do painel.';
    } else if (landing.ok && landing.json !== null && isLikelyJsonSuccess(landing.json)) {
      const token = normalizeTokenValue(
        extractTokenFromLoginResponse(landing.json, landing.headers) || '',
      );
      const { cookieHeader, cookies } = await serializeJarForUrl(jar, baseUrl);
      const credits = extractCreditsFromJson(landing.json);
      const architecture = baseUrl.includes('/manager-api') ? 'XUI.One / Manager API' : 'REST / JSON';
      const session: AdvancedSessionData = {
        cookies,
        cookieHeader,
        bearerToken: token || undefined,
        userAgent: CHROME_STEALTH_UA,
        origin: parsedOrigin,
        updatedAt: new Date().toISOString(),
      };
      const recipe: LearnedRecipeData = {
        stageSource: 'STAGE_1_HTTP',
        authMethod: baseUrl.includes('/manager-api') ? 'MANAGER_API' : 'JWT_BEARER',
        architecture,
        loginUrl: baseUrl,
        loginMethod: 'GET',
        updatedAt: new Date().toISOString(),
      };
      return {
        ok: true,
        escalateToStage2: false,
        httpStatus: landing.status,
        message: 'Conectado via Estágio 1: HTTP Stealth',
        architecture,
        creditsRemaining: credits ?? undefined,
        recordsFound: null,
        detectedFields: ['status', 'credits'],
        session,
        recipe,
      };
    } else if (landing.text) {
      formHint = extractFormHintsFromHtml(landing.text, landing.url);
    }
  } catch (err) {
    sawChallengeOrBlocked = true;
    lastError = err instanceof Error ? err.message : 'Erro de rede no probe inicial.';
  }

  // Never hammer WAF/Cloudflare if the landing probe was already blocked
  if (sawCloudflare403 || sawChallengeOrBlocked) {
    return {
      ok: false,
      escalateToStage2: true,
      sawCloudflare403,
      httpStatus: lastStatus,
      message: lastError,
    };
  }

  // Step 1B: Multi-architecture prioritized endpoints
  const candidateTargets: Array<{
    url: string;
    method: 'POST' | 'GET';
    contentType: 'json' | 'form';
    body?: string;
    headers?: Record<string, string>;
    authMethod: LearnedRecipeData['authMethod'];
    architecture: string;
    isSpaJson?: boolean;
    csrfProbeUrl?: string;
  }> = [];

  if (formHint) {
    const formParams = new URLSearchParams();
    for (const [k, v] of Object.entries(formHint.hiddenFields)) {
      formParams.set(k, v);
    }
    formParams.set(formHint.usernameField, username);
    formParams.set(formHint.passwordField, password);
    candidateTargets.push({
      url: formHint.actionUrl,
      method: formHint.method,
      contentType: 'form',
      body: formParams.toString(),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        ...(formHint.csrfToken ? { 'X-CSRF-TOKEN': formHint.csrfToken } : {}),
      },
      authMethod: 'HTML_FORM',
      architecture: formHint.csrfToken ? 'Laravel / PHP Form + CSRF' : 'HTML Form',
    });
  }

  candidateTargets.push(
    // SPA / Laravel Sanctum / Node REST
    {
      url: `${baseUrl}/api/auth/login`,
      method: 'POST',
      contentType: 'json',
      body: JSON.stringify({ username, email: username, password }),
      headers: { 'Content-Type': 'application/json' },
      authMethod: 'JWT_BEARER',
      architecture: 'SPA / Laravel Sanctum / Node REST',
      isSpaJson: true,
    },
    {
      url: `${baseUrl}/api/login`,
      method: 'POST',
      contentType: 'json',
      body: JSON.stringify({ username, email: username, password }),
      headers: { 'Content-Type': 'application/json' },
      authMethod: 'JWT_BEARER',
      architecture: 'SPA / Laravel Sanctum / Node REST',
      isSpaJson: true,
    },
    {
      url: `${baseUrl}/api/v1/login`,
      method: 'POST',
      contentType: 'json',
      body: JSON.stringify({ username, email: username, password }),
      headers: { 'Content-Type': 'application/json' },
      authMethod: 'JWT_BEARER',
      architecture: 'SPA / API v1 REST',
      isSpaJson: true,
    },
    {
      url: `${baseUrl}/auth/login`,
      method: 'POST',
      contentType: 'json',
      body: JSON.stringify({ username, email: username, password }),
      headers: { 'Content-Type': 'application/json' },
      authMethod: 'JWT_BEARER',
      architecture: 'SPA / Node Auth',
      isSpaJson: true,
    },
    // Legacy / XUI.One / Xtream UI / PHP
    {
      url: baseUrl.includes('/manager-api') ? baseUrl : `${baseUrl}/manager-api`,
      method: 'POST',
      contentType: 'json',
      body: JSON.stringify({ action: 'info', username, password }),
      headers: { 'Content-Type': 'application/json' },
      authMethod: 'MANAGER_API',
      architecture: 'XUI.One / Manager API',
    },
    {
      url: `${baseUrl}/login.php`,
      method: 'POST',
      contentType: 'form',
      body: new URLSearchParams({ username, password }).toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      authMethod: 'HTML_FORM',
      architecture: 'Xtream UI / Legacy PHP',
      csrfProbeUrl: `${baseUrl}/login.php`,
    },
    {
      url: `${baseUrl}/login`,
      method: 'POST',
      contentType: 'form',
      body: new URLSearchParams({ username, password }).toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      authMethod: 'HTML_FORM',
      architecture: 'PHP / Laravel Web Form',
    },
  );

  // Anti-block guard: cap live auth rejections at MAX_ATTEMPTS_PER_TEST (2),
  // while cleanly skipping missing 404/405 routes across architectures.
  let liveAuthAttempts = 0;
  for (const target of candidateTargets) {
    if (sawChallengeOrBlocked || sawCloudflare403) break;
    if (liveAuthAttempts >= MAX_ATTEMPTS_PER_TEST) break;

    if (liveAuthAttempts > 0) {
      await humanPause(900, 1500);
    }

    try {
      let postUrl = target.url;
      let postBody = target.body;
      let postHeaders: Record<string, string> = { ...(target.headers || {}) };

      // For PHP legacy endpoints like /login.php, fetch CSRF hidden tokens if available
      if (target.csrfProbeUrl) {
        const phpGet = await fetchWithJarAndSsrf({
          url: target.csrfProbeUrl,
          method: 'GET',
          jar,
          origin: parsedOrigin,
          proxyUrl,
        }).catch(() => null);

        if (phpGet && (isCloudflareOrWafChallenge(phpGet.status, phpGet.text, phpGet.headers) || phpGet.status === 403)) {
          sawChallengeOrBlocked = true;
          if (phpGet.status === 403 || phpGet.status === 503) sawCloudflare403 = true;
          lastStatus = phpGet.status;
          lastError = `Bloqueio/Cloudflare/HTTP ${phpGet.status} em ${maskUrlForDiagnostic(target.csrfProbeUrl)}.`;
          break;
        }
        if (phpGet && phpGet.status === 404) {
          lastStatus = 404;
          continue;
        }
        if (phpGet?.text) {
          const phpHint = extractFormHintsFromHtml(phpGet.text, phpGet.url);
          if (phpHint) {
            const fp = new URLSearchParams();
            for (const [k, v] of Object.entries(phpHint.hiddenFields)) fp.set(k, v);
            fp.set(phpHint.usernameField, username);
            fp.set(phpHint.passwordField, password);
            postUrl = phpHint.actionUrl;
            postBody = fp.toString();
            if (phpHint.csrfToken) postHeaders['X-CSRF-TOKEN'] = phpHint.csrfToken;
          }
        }
      }

      let res = await fetchWithJarAndSsrf({
        url: postUrl,
        method: target.method,
        jar,
        origin: parsedOrigin,
        headers: postHeaders,
        body: postBody,
        proxyUrl,
      });

      // Fallback payload { email, password } if a strict SPA validator rejects dual username+email fields
      if (target.isSpaJson && (res.status === 400 || res.status === 422) && !isInvalidCredentialsMessage(res.status, res.text, res.json)) {
        liveAuthAttempts += 1;
        if (liveAuthAttempts < MAX_ATTEMPTS_PER_TEST) {
          await humanPause(700, 1100);
          res = await fetchWithJarAndSsrf({
            url: postUrl,
            method: 'POST',
            jar,
            origin: parsedOrigin,
            headers: postHeaders,
            body: JSON.stringify({ email: username, password }),
            proxyUrl,
          });
        }
      }

      lastStatus = res.status;

      if (isCloudflareOrWafChallenge(res.status, res.text, res.headers) || res.status === 403 || res.status === 429) {
        sawChallengeOrBlocked = true;
        if (res.status === 403 || res.status === 503) {
          sawCloudflare403 = true;
        }
        lastError = `Bloqueio/Cloudflare/HTTP ${res.status} em ${maskUrlForDiagnostic(postUrl)}.`;
        break;
      }

      if (res.status === 404 || res.status === 405) {
        lastError = `Rota ${maskUrlForDiagnostic(postUrl)} retornou HTTP ${res.status}.`;
        continue;
      }

      liveAuthAttempts += 1;

      if (isInvalidCredentialsMessage(res.status, res.text, res.json)) {
        return {
          ok: false,
          escalateToStage2: false,
          httpStatus: res.status,
          message: 'Usuário ou senha rejeitados pelo painel externo.',
        };
      }

      const token = normalizeTokenValue(
        extractTokenFromLoginResponse(res.json, res.headers) || '',
      );
      const { cookieHeader, cookies } = await serializeJarForUrl(jar, baseUrl);
      const gotSessionCookie = cookies.length > 0 && res.ok && !res.text.toLowerCase().includes('type="password"');
      const jsonOk = res.ok && res.json !== null && isLikelyJsonSuccess(res.json);

      if (token || jsonOk || gotSessionCookie) {
        const discovered = await discoverClientEndpointWithSession({
          baseUrl,
          origin: parsedOrigin,
          jar,
          bearerToken: token || undefined,
          username,
          password,
          proxyUrl,
        });

        const credits =
          discovered.creditsRemaining ??
          (res.json !== null ? extractCreditsFromJson(res.json) : null) ??
          undefined;

        const session: AdvancedSessionData = {
          cookies,
          cookieHeader,
          bearerToken: token || undefined,
          userAgent: CHROME_STEALTH_UA,
          origin: parsedOrigin,
          updatedAt: new Date().toISOString(),
        };

        const recipe: LearnedRecipeData = {
          stageSource: 'STAGE_1_HTTP',
          authMethod: token ? 'JWT_BEARER' : target.authMethod,
          architecture: target.architecture,
          loginUrl: postUrl,
          loginMethod: target.method,
          listClientsEndpoint: discovered.endpoint,
          listClientsMethod: discovered.method,
          createTestEndpoint:
            target.authMethod === 'MANAGER_API'
              ? postUrl
              : discovered.endpoint
                ? `${baseUrl}/api/tests`
                : undefined,
          updatedAt: new Date().toISOString(),
        };

        return {
          ok: true,
          escalateToStage2: false,
          httpStatus: res.status,
          message: 'Conectado via Estágio 1: HTTP Stealth',
          architecture: target.architecture,
          creditsRemaining: credits,
          recordsFound: discovered.endpoint ? discovered.customers.length : null,
          detectedFields: discovered.detectedFields.length > 0 ? discovered.detectedFields : ['session', 'auth'],
          session,
          recipe,
        };
      }

      lastError = `Rota ${maskUrlForDiagnostic(postUrl)} retornou HTTP ${res.status}.`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : 'Erro ao sondar rota HTTP.';
    }
  }

  return {
    ok: false,
    escalateToStage2:
      sawChallengeOrBlocked ||
      sawCloudflare403 ||
      lastStatus === 403 ||
      lastStatus === 502 ||
      lastStatus === 404 ||
      lastStatus === 405 ||
      lastStatus === null,
    sawCloudflare403,
    httpStatus: lastStatus,
    message: lastError,
  };
}

interface DynamicPageLike {
  goto(url: string, opts?: Record<string, unknown>): Promise<unknown>;
  url(): string;
  content(): Promise<string>;
  evaluate<R>(fn: (...args: any[]) => R, ...args: any[]): Promise<R>;
  fill?(selector: string, value: string): Promise<void>;
  type?(selector: string, value: string, opts?: Record<string, unknown>): Promise<void>;
  click(selector: string): Promise<void>;
  waitForLoadState?(state: string, opts?: Record<string, unknown>): Promise<void>;
  waitForNetworkIdle?(opts?: Record<string, unknown>): Promise<void>;
  on?(event: string, listener: (...args: any[]) => void): void;
  route?(pattern: string, handler: (route: any) => Promise<void> | void): Promise<void>;
  setRequestInterception?(enabled: boolean): Promise<void>;
  setUserAgent?(ua: string): Promise<void>;
  cookies?(...urls: string[]): Promise<StoredCookieEntry[]>;
  close?(): Promise<void>;
}

interface DynamicContextLike {
  cookies(): Promise<StoredCookieEntry[]>;
  newPage(): Promise<DynamicPageLike>;
  close?(): Promise<void>;
}

interface DynamicBrowserLike {
  newContext?(opts?: Record<string, unknown>): Promise<DynamicContextLike>;
  newPage?(): Promise<DynamicPageLike>;
  cookies?(): Promise<StoredCookieEntry[]>;
  disconnect?(): Promise<void> | void;
  close(): Promise<void>;
}

async function connectViaNativeCdpWebSocket(rawWsOrHttpUrl: string): Promise<DynamicBrowserLike> {
  const wsCheck = await validateRemoteBrowserWsUrl(rawWsOrHttpUrl);
  if (!wsCheck.valid || !wsCheck.normalizedUrl) {
    throw new Error(wsCheck.error || 'URL do navegador remoto inválida ou bloqueada por SSRF.');
  }

  let wsEndpoint = wsCheck.normalizedUrl;
  if (wsEndpoint.startsWith('https://')) {
    const versionUrl = `${wsEndpoint.replace(/\/+$/, '')}/json/version`;
    const metaRes = await fetch(versionUrl, { signal: AbortSignal.timeout(8_000) });
    if (!metaRes.ok) {
      throw new Error(`Endpoint CDP HTTPS retornou HTTP ${metaRes.status}.`);
    }
    const metaJson = (await metaRes.json()) as { webSocketDebuggerUrl?: string };
    if (!metaJson?.webSocketDebuggerUrl) {
      throw new Error('Endpoint CDP não retornou webSocketDebuggerUrl.');
    }
    const resolvedCheck = await validateRemoteBrowserWsUrl(metaJson.webSocketDebuggerUrl);
    if (!resolvedCheck.valid || !resolvedCheck.normalizedUrl) {
      throw new Error(resolvedCheck.error || 'webSocketDebuggerUrl bloqueado por SSRF.');
    }
    wsEndpoint = resolvedCheck.normalizedUrl;
  }

  if (typeof WebSocket === 'undefined') {
    throw new Error('WebSocket nativo indisponível nesta versão do Node.js.');
  }

  const ws = await new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(wsEndpoint);
    const timer = setTimeout(() => {
      try {
        socket.close();
      } catch {
        // ignore
      }
      reject(new Error('Timeout ao conectar no WebSocket Browser remoto (CDP).'));
    }, BROWSER_NAV_TIMEOUT_MS);

    socket.addEventListener('open', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('Falha ao abrir conexão WebSocket com o navegador remoto.'));
    });
  });

  let nextCmdId = 1;
  const pending = new Map<
    number,
    { resolve: (val: any) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  const eventListeners = new Set<(method: string, params: any, sessionId?: string) => void>();

  ws.addEventListener('message', (evt) => {
    try {
      const raw = typeof evt.data === 'string' ? evt.data : String(evt.data);
      const msg = JSON.parse(raw) as {
        id?: number;
        result?: any;
        error?: { message?: string };
        method?: string;
        params?: any;
        sessionId?: string;
      };
      if (typeof msg.id === 'number') {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || 'Erro CDP remoto'));
          } else {
            entry.resolve(msg.result);
          }
        }
      } else if (msg.method) {
        for (const listener of eventListeners) {
          listener(msg.method, msg.params, msg.sessionId);
        }
      }
    } catch {
      // ignore malformed CDP packet
    }
  });

  ws.addEventListener('close', () => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Conexão CDP remota encerrada.'));
      pending.delete(id);
    }
  });

  const sendCdp = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> => {
    const id = nextCmdId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout CDP no comando ${method}.`));
      }, BROWSER_NAV_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  };

  const createCdpPage = async (): Promise<{ page: DynamicPageLike; sessionId: string }> => {
    const created = (await sendCdp('Target.createTarget', { url: 'about:blank' })) as { targetId: string };
    const attached = (await sendCdp('Target.attachToTarget', {
      targetId: created.targetId,
      flatten: true,
    })) as { sessionId: string };
    const sessionId = attached.sessionId;

    await sendCdp('Page.enable', {}, sessionId);
    await sendCdp('Network.enable', {}, sessionId);
    await sendCdp('Runtime.enable', {}, sessionId);
    await sendCdp('Network.setUserAgentOverride', { userAgent: CHROME_STEALTH_UA }, sessionId).catch(
      () => undefined,
    );
    await sendCdp(
      'Network.setBlockedURLs',
      {
        urls: [
          '*.png',
          '*.jpg',
          '*.jpeg',
          '*.gif',
          '*.webp',
          '*.woff',
          '*.woff2',
          '*.ttf',
          '*.mp4',
          '*.webm',
        ],
      },
      sessionId,
    ).catch(() => undefined);

    let currentUrl = 'about:blank';
    const responseHandlers: Array<(res: any) => void> = [];
    const loadWaiters: Array<() => void> = [];
    const requestMethods = new Map<string, string>();

    const onEvent = (method: string, params: any, evSession?: string) => {
      if (evSession && evSession !== sessionId) return;
      if (method === 'Page.loadEventFired' || method === 'Page.domContentEventFired') {
        while (loadWaiters.length > 0) {
          const w = loadWaiters.shift();
          w?.();
        }
      } else if (method === 'Page.frameNavigated' && params?.frame && !params.frame.parentId && params.frame.url) {
        currentUrl = String(params.frame.url);
      } else if (method === 'Network.requestWillBeSent' && params?.requestId) {
        requestMethods.set(String(params.requestId), String(params.request?.method || 'GET').toUpperCase());
        if (requestMethods.size > 200) {
          const oldest = requestMethods.keys().next().value;
          if (oldest) requestMethods.delete(oldest);
        }
      } else if (method === 'Network.responseReceived' && params?.response) {
        const reqId = String(params.requestId || '');
        const httpMethod = requestMethods.get(reqId) || 'GET';
        const resp = params.response as { url?: string; status?: number; headers?: Record<string, string> };
        const syntheticRes = {
          url: () => String(resp.url || ''),
          status: () => Number(resp.status || 0),
          headers: () => resp.headers || {},
          request: () => ({ method: httpMethod }),
          json: async () => {
            if (!reqId) return null;
            const bodyRes = (await sendCdp('Network.getResponseBody', { requestId: reqId }, sessionId).catch(
              () => null,
            )) as { body?: string; base64Encoded?: boolean } | null;
            if (!bodyRes?.body) return null;
            const text = bodyRes.base64Encoded
              ? Buffer.from(bodyRes.body, 'base64').toString('utf8')
              : bodyRes.body;
            return JSON.parse(text);
          },
        };
        for (const h of responseHandlers) {
          h(syntheticRes);
        }
      }
    };
    eventListeners.add(onEvent);

    const evalExpr = async <R>(expression: string): Promise<R> => {
      const res = (await sendCdp(
        'Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true },
        sessionId,
      )) as { result?: { value?: R }; exceptionDetails?: { text?: string } };
      if (res?.exceptionDetails) {
        throw new Error(res.exceptionDetails.text || 'Erro ao avaliar expressão no browser remoto.');
      }
      return res?.result?.value as R;
    };

    const page: DynamicPageLike = {
      async goto(url: string) {
        currentUrl = url;
        const loadPromise = new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 6_000);
          loadWaiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
        await sendCdp('Page.navigate', { url }, sessionId);
        await loadPromise;
        currentUrl = (await evalExpr<string>('window.location.href').catch(() => url)) || url;
      },
      url() {
        return currentUrl;
      },
      async content() {
        return (await evalExpr<string>('document.documentElement ? document.documentElement.outerHTML : ""')) || '';
      },
      async evaluate<R>(fn: (...args: any[]) => R, ...args: any[]): Promise<R> {
        const serializedArgs = args.map((a) => JSON.stringify(a)).join(',');
        return evalExpr<R>(`(${fn.toString()})(${serializedArgs})`);
      },
      async fill(selector: string, value: string) {
        const ok = await evalExpr<boolean>(
          `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return false;
            el.focus();
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
            if (setter && el instanceof HTMLInputElement) setter.call(el, ${JSON.stringify(value)});
            else el.value = ${JSON.stringify(value)};
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          })()`,
        );
        if (!ok) throw new Error(`Campo "${selector}" não encontrado no DOM remoto.`);
      },
      async click(selector: string) {
        const ok = await evalExpr<boolean>(
          `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return false;
            el.click();
            return true;
          })()`,
        );
        if (!ok) throw new Error(`Botão "${selector}" não encontrado no DOM remoto.`);
      },
      async waitForLoadState() {
        await new Promise((resolve) => setTimeout(resolve, 1400));
      },
      on(event: string, listener: (...args: any[]) => void) {
        if (event === 'response') responseHandlers.push(listener);
      },
      async close() {
        eventListeners.delete(onEvent);
        await sendCdp('Target.closeTarget', { targetId: created.targetId }).catch(() => undefined);
      },
    };

    return { page, sessionId };
  };

  let activeSessionId: string | undefined;

  return {
    async newContext() {
      return {
        async newPage() {
          const created = await createCdpPage();
          activeSessionId = created.sessionId;
          return created.page;
        },
        async cookies(): Promise<StoredCookieEntry[]> {
          const res = (await sendCdp('Network.getAllCookies', {}, activeSessionId).catch(() => ({
            cookies: [],
          }))) as { cookies?: StoredCookieEntry[] };
          return Array.isArray(res?.cookies) ? res.cookies : [];
        },
        async close() {
          // target pages close individually
        },
      };
    },
    async close() {
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
  };
}

async function connectWithPuppeteerRemoteCandidates(
  wsCandidates: string[],
): Promise<DynamicBrowserLike> {
  let lastError: unknown = null;

  for (const candidateUrl of wsCandidates) {
    const check = await validateRemoteBrowserWsUrl(candidateUrl);
    if (!check.valid || !check.normalizedUrl) {
      lastError = new Error(check.error || 'Endpoint WebSocket bloqueado pela proteção SSRF.');
      continue;
    }
    try {
      const browser = await withStageTimeout(
        puppeteerCore.connect({
          browserWSEndpoint: check.normalizedUrl,
          defaultViewport: { width: 1280, height: 720 },
          protocolTimeout: STAGE_2_TIMEOUT_MS,
        }),
        12_000,
        'Timeout ao conectar no navegador remoto via puppeteer-core.',
      );
      return browser as unknown as DynamicBrowserLike;
    } catch (err) {
      lastError = err;
    }
  }

  const errMsg = lastError instanceof Error ? lastError.message : String(lastError || '');
  if (/\b(401|403)\b|unauthorized|forbidden/i.test(errMsg)) {
    throw new Error(BROWSERLESS_AUTH_ERROR_MESSAGE);
  }
  throw lastError instanceof Error
    ? lastError
    : new Error('Falha ao conectar no navegador remoto via puppeteer-core.');
}

async function loadOptionalBrowserRuntime(remoteWsUrl?: string): Promise<{
  engine: 'playwright' | 'puppeteer' | 'cdp_ws';
  isRemote: boolean;
  launch: () => Promise<DynamicBrowserLike>;
} | null> {
  const require = createRequire(import.meta.url);

  if (remoteWsUrl?.trim()) {
    const wsCheck = await validateRemoteBrowserWsUrl(remoteWsUrl);
    if (!wsCheck.valid || !wsCheck.normalizedUrl) {
      throw new Error(wsCheck.error || 'Endpoint WebSocket do navegador remoto bloqueado pela proteção SSRF.');
    }
    const wsCandidates = buildRemoteBrowserWsCandidates(wsCheck.normalizedUrl);

    return {
      engine: 'puppeteer',
      isRemote: true,
      launch: () => connectWithPuppeteerRemoteCandidates(wsCandidates),
    };
  }

  try {
    const pwModName = 'playwright';
    const pw = require(pwModName) as {
      chromium?: { launch: (opts: Record<string, unknown>) => Promise<DynamicBrowserLike> };
    };
    if (pw?.chromium?.launch) {
      return {
        engine: 'playwright',
        isRemote: false,
        launch: () =>
          pw.chromium!.launch({
            headless: true,
            timeout: BROWSER_NAV_TIMEOUT_MS,
            args: [
              '--no-sandbox',
              '--disable-setuid-sandbox',
              '--disable-dev-shm-usage',
              '--disable-gpu',
              '--disable-extensions',
              '--single-process',
            ],
          }),
      };
    }
  } catch {
    // playwright not installed
  }

  try {
    const ppModName = 'puppeteer';
    const pp = require(ppModName) as {
      launch?: (opts: Record<string, unknown>) => Promise<DynamicBrowserLike>;
      default?: { launch?: (opts: Record<string, unknown>) => Promise<DynamicBrowserLike> };
    };
    const launcher = pp?.launch || pp?.default?.launch;
    if (launcher) {
      return {
        engine: 'puppeteer',
        isRemote: false,
        launch: () =>
          launcher({
            headless: true,
            timeout: BROWSER_NAV_TIMEOUT_MS,
            args: [
              '--no-sandbox',
              '--disable-setuid-sandbox',
              '--disable-dev-shm-usage',
              '--disable-gpu',
              '--disable-extensions',
            ],
          }),
      };
    }
  } catch {
    // puppeteer not installed
  }

  return null;
}

function isMissingChromiumError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  return (
    msg.includes("executable doesn't exist") ||
    msg.includes('executable does not exist') ||
    msg.includes('failed to launch') ||
    msg.includes('browsertype.launch') ||
    msg.includes('could not find chrome') ||
    msg.includes('cannot open shared object file') ||
    msg.includes('no usable sandbox') ||
    msg.includes('enoent')
  );
}

/**
 * Stage 1.5: Advanced Fetch + HTML Form Scraping + CSRF + Gemini 3.1 Flash Lite (+ optional Anti-WAF Proxy)
 * Executes without Chromium/Playwright when container has no browser binary or hits RAM guard.
 */
async function runStage15FetchAiProbe(server: ServerRecord): Promise<{
  ok: boolean;
  stage: ServerConnectionStage;
  stageLabel: string;
  usedGemini: boolean;
  sawCloudflare403?: boolean;
  httpStatus: number | null;
  message: string;
  creditsRemaining?: number;
  recordsFound?: number | null;
  detectedFields?: string[];
  session?: AdvancedSessionData;
  recipe?: LearnedRecipeData;
}> {
  const baseUrl = server.url.trim().replace(/\/+$/, '');
  const ssrf = await validatePublicHttpsUrl(baseUrl);
  if (!ssrf.valid || !ssrf.normalizedUrl) {
    return {
      ok: false,
      stage: 'FAILED',
      stageLabel: 'Falha no Estágio 1.5 (SSRF)',
      usedGemini: false,
      httpStatus: null,
      message: ssrf.error || 'URL bloqueada pela proteção SSRF.',
    };
  }

  const origin = new URL(ssrf.normalizedUrl).origin;
  const username = decryptSecret(server.credentials.usernameEnc).trim();
  const password = decryptSecret(server.credentials.passwordEnc).trim();
  const proxyUrl = resolveServerProxyUrl(server);
  const jar = new CookieJar();

  const candidatePages = [ssrf.normalizedUrl];
  if (!/\/login/i.test(ssrf.normalizedUrl)) {
    candidatePages.push(`${baseUrl}/login`);
  }

  let landingRes: HttpProbeResponse | null = null;
  let lastError = 'Não foi possível baixar o formulário HTML de login no Estágio 1.5.';
  let lastStatus: number | null = null;
  let sawCloudflare403 = false;

  for (const pageUrl of candidatePages.slice(0, MAX_ATTEMPTS_PER_TEST)) {
    try {
      const res = await fetchWithJarAndSsrf({
        url: pageUrl,
        method: 'GET',
        jar,
        origin,
        headers: {
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
          'Upgrade-Insecure-Requests': '1',
        },
        proxyUrl,
      });
      lastStatus = res.status;
      if (isCloudflareOrWafChallenge(res.status, res.text, res.headers) || res.status === 403) {
        if (res.status === 403 || res.status === 503) sawCloudflare403 = true;
        lastError = `Painel protegido por Cloudflare/WAF (HTTP ${res.status}) impediu coleta do HTML no Estágio 1.5.`;
        continue;
      }
      if (res.text && (res.text.includes('<form') || res.text.includes('type="password"'))) {
        landingRes = res;
        break;
      }
      if (!landingRes && res.ok && res.text) {
        landingRes = res;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : 'Erro HTTP ao baixar página de login.';
    }
  }

  if (!landingRes || !landingRes.text) {
    return {
      ok: false,
      stage: 'FAILED',
      stageLabel: sawCloudflare403
        ? 'Bloqueio Cloudflare (403) no Estágio 1.5'
        : 'Falha no Estágio 1.5 (Fetch Avançado)',
      usedGemini: false,
      sawCloudflare403,
      httpStatus: lastStatus,
      message: sawCloudflare403 ? CLOUDFLARE_403_GUIDANCE : lastError,
    };
  }

  if (isCloudflareOrWafChallenge(landingRes.status, landingRes.text, landingRes.headers)) {
    return {
      ok: false,
      stage: 'FAILED',
      stageLabel: 'Bloqueio Cloudflare/WAF no Estágio 1.5',
      usedGemini: false,
      sawCloudflare403: true,
      httpStatus: landingRes.status,
      message: CLOUDFLARE_403_GUIDANCE,
    };
  }

  const deterministicHints = extractFormHintsFromHtml(landingRes.text, landingRes.url);
  const simplifiedHtml = buildSimplifiedFormHtml(landingRes.text);
  const aiPlan = simplifiedHtml
    ? await askGeminiForFormSubmission(server.tenantId, simplifiedHtml, landingRes.url)
    : null;
  const usedGemini = Boolean(aiPlan);

  if (!deterministicHints && !aiPlan) {
    return {
      ok: false,
      stage: 'FAILED',
      stageLabel: 'Falha no Estágio 1.5 (Formulário não detectado)',
      usedGemini: false,
      sawCloudflare403,
      httpStatus: landingRes.status,
      message:
        'A página respondeu sem formulário HTML identificável (nem via DOM nem via Gemini 3.1).',
    };
  }

  const rawAction = aiPlan?.actionPathOrUrl || deterministicHints?.actionUrl || landingRes.url;
  let resolvedActionUrl = landingRes.url;
  try {
    resolvedActionUrl = new URL(rawAction, landingRes.url).toString();
  } catch {
    resolvedActionUrl = deterministicHints?.actionUrl || landingRes.url;
  }

  const actionSsrf = await validatePublicHttpsUrl(resolvedActionUrl);
  if (!actionSsrf.valid || !actionSsrf.normalizedUrl) {
    return {
      ok: false,
      stage: 'FAILED',
      stageLabel: 'Bloqueio SSRF no Estágio 1.5',
      usedGemini,
      httpStatus: 400,
      message: actionSsrf.error || 'URL de envio do formulário bloqueada pela proteção SSRF.',
    };
  }
  resolvedActionUrl = actionSsrf.normalizedUrl;

  const hiddenFields: Record<string, string> = { ...(deterministicHints?.hiddenFields || {}) };
  if (aiPlan?.extraFieldsJson) {
    try {
      const parsedExtra = JSON.parse(aiPlan.extraFieldsJson) as Record<string, unknown>;
      if (parsedExtra && typeof parsedExtra === 'object') {
        for (const [k, v] of Object.entries(parsedExtra)) {
          if (k && !(k in hiddenFields) && (typeof v === 'string' || typeof v === 'number')) {
            hiddenFields[k] = String(v);
          }
        }
      }
    } catch {
      // ignore invalid extraFieldsJson
    }
  }

  const usernameField = aiPlan?.usernameField || deterministicHints?.usernameField || 'username';
  const passwordField = aiPlan?.passwordField || deterministicHints?.passwordField || 'password';
  const method = aiPlan?.method || deterministicHints?.method || 'POST';
  const useJson = aiPlan?.contentType === 'json' || /\/api\//i.test(resolvedActionUrl);

  const mergedPayload: Record<string, string> = {
    ...hiddenFields,
    [usernameField]: username,
    [passwordField]: password,
  };

  let submitUrl = resolvedActionUrl;
  let body: string | undefined;
  const submitHeaders: Record<string, string> = {
    Referer: landingRes.url,
    Origin: origin,
  };
  if (deterministicHints?.csrfToken) {
    submitHeaders['X-CSRF-TOKEN'] = deterministicHints.csrfToken;
  }

  if (method === 'GET') {
    const u = new URL(resolvedActionUrl);
    for (const [k, v] of Object.entries(mergedPayload)) {
      u.searchParams.set(k, v);
    }
    submitUrl = u.toString();
  } else if (useJson) {
    submitHeaders['Content-Type'] = 'application/json';
    body = JSON.stringify(mergedPayload);
  } else {
    submitHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(mergedPayload).toString();
  }

  try {
    const submitRes = await fetchWithJarAndSsrf({
      url: submitUrl,
      method,
      jar,
      origin,
      headers: submitHeaders,
      body,
      proxyUrl,
    });

    if (isCloudflareOrWafChallenge(submitRes.status, submitRes.text, submitRes.headers) || submitRes.status === 403) {
      return {
        ok: false,
        stage: 'FAILED',
        stageLabel: 'Bloqueio Cloudflare/WAF no Estágio 1.5',
        usedGemini,
        sawCloudflare403: true,
        httpStatus: submitRes.status,
        message: CLOUDFLARE_403_GUIDANCE,
      };
    }

    if (isInvalidCredentialsMessage(submitRes.status, submitRes.text, submitRes.json)) {
      return {
        ok: false,
        stage: 'FAILED',
        stageLabel: 'Credenciais rejeitadas (Estágio 1.5)',
        usedGemini,
        httpStatus: submitRes.status,
        message: 'Usuário ou senha rejeitados pelo painel externo.',
      };
    }

    const token = normalizeTokenValue(
      extractTokenFromLoginResponse(submitRes.json, submitRes.headers) || '',
    );
    const { cookieHeader, cookies } = await serializeJarForUrl(jar, baseUrl);
    const hasPasswordInput = submitRes.text.toLowerCase().includes('type="password"');
    const gotCookieAuth = cookies.length > 0 && submitRes.ok && !hasPasswordInput;
    const jsonOk = submitRes.ok && submitRes.json !== null && isLikelyJsonSuccess(submitRes.json);

    if (token || gotCookieAuth || jsonOk) {
      const discovered = await discoverClientEndpointWithSession({
        baseUrl,
        origin,
        jar,
        bearerToken: token || undefined,
        username,
        password,
        proxyUrl,
      });

      const credits =
        discovered.creditsRemaining ??
        (submitRes.json !== null ? extractCreditsFromJson(submitRes.json) : null) ??
        undefined;

      const session: AdvancedSessionData = {
        cookies,
        cookieHeader,
        bearerToken: token || undefined,
        userAgent: CHROME_STEALTH_UA,
        origin,
        updatedAt: new Date().toISOString(),
      };

      const recipe: LearnedRecipeData = {
        stageSource: 'STAGE_1_5_FETCH_AI',
        authMethod: token ? 'JWT_BEARER' : 'HTML_FORM',
        loginUrl: resolvedActionUrl,
        loginMethod: method,
        listClientsEndpoint: discovered.endpoint,
        listClientsMethod: discovered.method,
        usedGemini,
        updatedAt: new Date().toISOString(),
      };

      const proxyTag = proxyUrl ? ' + Proxy Anti-WAF' : '';
      const stageLabel = usedGemini
        ? `Conectado via Estágio 1.5: Fetch Avançado${proxyTag} + Gemini 3.1`
        : `Conectado via Estágio 1.5: Fetch Avançado${proxyTag} + CSRF`;

      return {
        ok: true,
        stage: 'STAGE_1_5_FETCH_AI',
        stageLabel,
        usedGemini,
        httpStatus: submitRes.status,
        message: `${stageLabel} (${maskUrlForDiagnostic(resolvedActionUrl)}).`,
        creditsRemaining: credits,
        recordsFound: discovered.endpoint ? discovered.customers.length : null,
        detectedFields:
          discovered.detectedFields.length > 0 ? discovered.detectedFields : ['cookies', 'csrf'],
        session,
        recipe,
      };
    }

    return {
      ok: false,
      stage: 'FAILED',
      stageLabel: 'Falha no Estágio 1.5 (Login não confirmado)',
      usedGemini,
      httpStatus: submitRes.status,
      message: `Formulário submetido para ${maskUrlForDiagnostic(resolvedActionUrl)} (HTTP ${submitRes.status}), mas o painel não retornou sessão autenticada.`,
    };
  } catch (err) {
    return {
      ok: false,
      stage: 'FAILED',
      stageLabel: 'Erro no Estágio 1.5',
      usedGemini,
      httpStatus: null,
      message: err instanceof Error ? err.message : 'Erro ao submeter formulário no Estágio 1.5.',
    };
  }
}

export async function testRemoteBrowserWsConnection(
  wsUrlOverride?: string,
): Promise<RemoteBrowserTestResult> {
  const trimmedOverride = typeof wsUrlOverride === 'string' ? wsUrlOverride.trim() : '';
  const targetWs =
    trimmedOverride && trimmedOverride !== '••••••••'
      ? trimmedOverride
      : resolvePlatformCredentials(getDb()).remoteBrowserWsUrl.trim();

  if (!targetWs) {
    return {
      ok: false,
      message:
        'Informe a URL do WebSocket Browser (wss://...) ou salve uma configuração global antes de testar.',
    };
  }

  const ssrf = await validateRemoteBrowserWsUrl(targetWs);
  if (!ssrf.valid || !ssrf.normalizedUrl) {
    return {
      ok: false,
      message: ssrf.error || 'Endpoint WebSocket bloqueado pela proteção SSRF.',
    };
  }

  const versionUrls = buildRemoteBrowserVersionCheckUrls(ssrf.normalizedUrl);
  const startedAt = Date.now();

  try {
    let lastStatus = 0;
    let lastDetail = '';

    for (let idx = 0; idx < versionUrls.length; idx += 1) {
      const checkUrl = versionUrls[idx];
      const checkSsrf = await validatePublicHttpsUrl(checkUrl);
      if (!checkSsrf.valid || !checkSsrf.normalizedUrl) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          message: checkSsrf.error || 'Endpoint WebSocket bloqueado pela proteção SSRF.',
        };
      }

      const res = await fetch(checkSsrf.normalizedUrl, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(10_000),
      });

      const latencyMs = Date.now() - startedAt;
      lastStatus = res.status;

      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          latencyMs,
          message: BROWSERLESS_AUTH_ERROR_MESSAGE,
        };
      }

      if (res.status === 404 && idx < versionUrls.length - 1) {
        continue;
      }

      if (!res.ok) {
        const rawErr = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim();
        lastDetail = rawErr.slice(0, 200);
        return {
          ok: false,
          latencyMs,
          message: lastDetail
            ? `Endpoint remoto respondeu HTTP ${res.status}: ${lastDetail}`
            : `Endpoint remoto respondeu HTTP ${res.status}.`,
        };
      }

      const payload = (await res.json().catch(() => null)) as {
        Browser?: unknown;
        webSocketDebuggerUrl?: unknown;
        'User-Agent'?: unknown;
      } | null;

      const browserVersion =
        typeof payload?.Browser === 'string' && payload.Browser.trim()
          ? payload.Browser.trim()
          : undefined;
      const wsDebuggerUrl =
        typeof payload?.webSocketDebuggerUrl === 'string' && payload.webSocketDebuggerUrl.trim()
          ? payload.webSocketDebuggerUrl.trim()
          : undefined;

      if (!browserVersion && !wsDebuggerUrl) {
        return {
          ok: false,
          latencyMs,
          message:
            'Endpoint remoto respondeu HTTP 200, porém sem metadados válidos (Browser / webSocketDebuggerUrl).',
        };
      }

      const userAgent =
        typeof payload?.['User-Agent'] === 'string' && payload['User-Agent'].trim()
          ? payload['User-Agent'].trim()
          : undefined;

      return {
        ok: true,
        engine: 'puppeteer',
        latencyMs,
        browserVersion,
        userAgent,
        message: browserVersion
          ? `Navegador Remoto Operacional · ${browserVersion} (${latencyMs}ms)`
          : `Navegador Remoto Operacional (${latencyMs}ms)`,
      };
    }

    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      message: `Endpoint remoto retornou HTTP ${lastStatus || 404}.`,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const isTimeout =
      err instanceof Error &&
      (err.name === 'TimeoutError' ||
        err.name === 'AbortError' ||
        err.message.toLowerCase().includes('timeout'));
    return {
      ok: false,
      latencyMs,
      message: isTimeout
        ? 'Timeout (10s) ao consultar /json/version no navegador remoto.'
        : err instanceof Error
          ? err.message
          : 'Falha ao consultar o Navegador Remoto WebSocket.',
    };
  }
}

function extractTokenFromStorageMap(
  localData: Record<string, string>,
  sessionData: Record<string, string>,
): string | undefined {
  const combined = { ...sessionData, ...localData };
  const preferredKeys = [
    'token',
    'access_token',
    'auth_token',
    'jwt',
    'painel_token',
    'sanctum_token',
    'api_token',
    'authToken',
    'accessToken',
  ];

  for (const key of preferredKeys) {
    const direct = combined[key];
    if (direct && direct.length > 10) {
      return normalizeTokenValue(direct);
    }
  }

  for (const [, rawVal] of Object.entries(combined)) {
    if (!rawVal || rawVal.length < 16) continue;
    const trimmed = rawVal.trim();
    if (/^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}/.test(trimmed)) {
      return normalizeTokenValue(trimmed);
    }
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const found = extractTokenFromLoginResponse(parsed, new Headers());
        if (found) return found;
      } catch {
        // ignore non-JSON
      }
    }
  }
  return undefined;
}

/**
 * Stage 2: Remote Browser / Headless Stealth + Gemini 3.1 IPTV Specialist Brain
 * Inherits Remote Browser WebSocket/CDP from server -> tenant -> SUPER_ADMIN global -> env.
 * Waits up to 10s for Cloudflare automatic JS verification, captures cookies + full localStorage/sessionStorage,
 * and intercepts post-login XHR/Fetch calls to build a complete LearnedRecipe via Gemini 3.1 Flash Lite.
 * Never captures or persists screenshots.
 */
async function runStage2BrowserWithAi(server: ServerRecord): Promise<{
  ok: boolean;
  stage: ServerConnectionStage;
  stageLabel: string;
  architecture?: string;
  usedGemini: boolean;
  ramStatus: RamGuardStatus;
  httpStatus: number | null;
  message: string;
  missingBrowserBinary?: boolean;
  sawCloudflare403?: boolean;
  creditsRemaining?: number;
  recordsFound?: number | null;
  detectedFields?: string[];
  session?: AdvancedSessionData;
  recipe?: LearnedRecipeData;
}> {
  const ramStatus = checkRamForHeadlessBrowser();
  const remoteWsUrl = resolveRemoteBrowserWsEndpoint(server);

  if (!remoteWsUrl && !ramStatus.allowed) {
    return {
      ok: false,
      stage: 'RAM_GUARD',
      stageLabel: 'Bloqueio Preventivo de RAM (Estágio 2 adiado)',
      usedGemini: false,
      ramStatus,
      httpStatus: 503,
      missingBrowserBinary: false,
      message:
        ramStatus.reason ||
        'Memória RAM insuficiente para abrir o navegador invisível com segurança.',
    };
  }

  let runtime: Awaited<ReturnType<typeof loadOptionalBrowserRuntime>> = null;
  try {
    runtime = await loadOptionalBrowserRuntime(remoteWsUrl);
  } catch (err) {
    return {
      ok: false,
      stage: 'FAILED',
      stageLabel: 'Erro no WebSocket Browser remoto (Estágio 2)',
      usedGemini: false,
      ramStatus,
      httpStatus: 400,
      missingBrowserBinary: false,
      message: err instanceof Error ? err.message : 'Endpoint WebSocket do navegador remoto inválido.',
    };
  }

  if (!runtime) {
    return {
      ok: false,
      stage: 'FAILED',
      stageLabel: 'Estágio 2 indisponível (Chromium/Playwright ausente)',
      usedGemini: false,
      ramStatus,
      httpStatus: 501,
      missingBrowserBinary: true,
      message:
        'Binário Chromium/Playwright não encontrado neste container e nenhum BROWSER_WS_ENDPOINT remoto configurado; acionando Estágio 1.5.',
    };
  }

  const baseUrl = server.url.trim().replace(/\/+$/, '');
  const ssrf = await validatePublicHttpsUrl(baseUrl);
  if (!ssrf.valid || !ssrf.normalizedUrl) {
    return {
      ok: false,
      stage: 'FAILED',
      stageLabel: 'Bloqueio SSRF',
      usedGemini: false,
      ramStatus,
      httpStatus: 400,
      message: ssrf.error || 'URL bloqueada pela proteção SSRF.',
    };
  }

  const origin = new URL(ssrf.normalizedUrl).origin;
  const username = decryptSecret(server.credentials.usernameEnc).trim();
  const password = decryptSecret(server.credentials.passwordEnc).trim();

  return runWithBrowserMutex(async () => {
    let browser: DynamicBrowserLike | null = null;
    let context: DynamicContextLike | null = null;
    let page: DynamicPageLike | null = null;

    try {
      browser = await runtime!.launch();

      const interceptedApiEndpoints: Array<{ url: string; method: string; status: number }> = [];
      let capturedBearerToken: string | undefined;

      if ((runtime!.engine === 'playwright' || runtime!.engine === 'cdp_ws') && browser.newContext) {
        context = await browser.newContext({
          userAgent: CHROME_STEALTH_UA,
          locale: 'pt-BR',
          viewport: { width: 1280, height: 720 },
          ignoreHTTPSErrors: false,
        });
        page = await context.newPage();

        if (page.route) {
          await page.route('**/*', async (route) => {
            try {
              const req = route.request();
              const reqUrl = String(req.url());
              const resourceType = String(req.resourceType());

              if (
                resourceType === 'image' ||
                resourceType === 'media'
              ) {
                await route.abort();
                return;
              }

              const reqSsrf = await validatePublicHttpsUrl(reqUrl);
              if (!reqSsrf.valid) {
                await route.abort();
                return;
              }

              await route.continue();
            } catch {
              await route.abort().catch(() => undefined);
            }
          });
        }
      } else if (browser.newPage) {
        page = await browser.newPage();
        if (page.setUserAgent) {
          await page.setUserAgent(CHROME_STEALTH_UA);
        }
        if (page.setRequestInterception && page.on) {
          await page.setRequestInterception(true);
          page.on('request', async (req: any) => {
            try {
              const rt = String(req.resourceType?.() || '');
              const reqUrl = String(req.url?.() || '');
              if (rt === 'image' || rt === 'media') {
                await req.abort();
                return;
              }
              const reqSsrf = await validatePublicHttpsUrl(reqUrl);
              if (!reqSsrf.valid) {
                await req.abort();
                return;
              }
              await req.continue();
            } catch {
              await req.abort().catch(() => undefined);
            }
          });
        }
      }

      if (!page) {
        throw new Error('Não foi possível inicializar uma aba no navegador.');
      }

      if (page.on) {
        page.on('response', async (res: any) => {
          try {
            const url = String(res.url?.() || '');
            const status = Number(res.status?.() || 0);
            const headers = typeof res.headers === 'function' ? res.headers() : {};
            const ct = String(headers['content-type'] || headers['Content-Type'] || '').toLowerCase();
            if (url.startsWith(origin) && (ct.includes('application/json') || url.includes('/api/') || url.includes('manager-api'))) {
              const method = String(res.request?.()?.method?.() || 'GET').toUpperCase();
              if (interceptedApiEndpoints.length < 40) {
                interceptedApiEndpoints.push({ url, method, status });
              }
              if (status >= 200 && status < 300 && ct.includes('application/json')) {
                const body = await res.json().catch(() => null);
                const hdrs = new Headers(
                  Object.entries(headers || {}).reduce<Record<string, string>>((acc, [k, v]) => {
                    if (typeof v === 'string') acc[k] = v;
                    return acc;
                  }, {}),
                );
                const tok = normalizeTokenValue(extractTokenFromLoginResponse(body, hdrs) || '');
                if (tok) capturedBearerToken = tok;
              }
            }
          } catch {
            // ignore non-JSON responses
          }
        });
      }

      await page.goto(ssrf.normalizedUrl!, {
        waitUntil: 'domcontentloaded',
        timeout: 25_000,
      });
      // Aguarde 6 segundos para que desafios automáticos da Cloudflare (Turnstile/Managed Challenge) resolvam silenciosamente no navegador remoto real
      await humanPause(6000, 6000);

      // Verificação complementar caso o desafio demande tempo adicional
      for (let cfWait = 0; cfWait < 3; cfWait += 1) {
        const currentHtml = await page.content().catch(() => '');
        if (!isCloudflareOrWafChallenge(200, currentHtml)) break;
        await humanPause(2000, 2500);
      }

      const postChallengeHtml = await page.content().catch(() => '');
      if (isCloudflareOrWafChallenge(200, postChallengeHtml)) {
        return {
          ok: false,
          stage: 'FAILED',
          stageLabel: 'Bloqueio Cloudflare no Estágio 2',
          usedGemini: false,
          ramStatus,
          sawCloudflare403: true,
          httpStatus: 403,
          message: CLOUDFLARE_403_GUIDANCE,
        };
      }

      // Step 2A: Deterministic DOM detection + IPTV Specialist Gemini 3.1 Brain on simplified HTML (no screenshots)
      const domSelectors: LoginFormSelectors | null = await page.evaluate(() => {
        const pwd = document.querySelector<HTMLInputElement>('input[type="password"]');
        if (!pwd) return null;
        const form = pwd.closest('form') || document;
        const userCandidates = Array.from(
          form.querySelectorAll<HTMLInputElement>(
            'input[type="text"], input[type="email"], input[name*="user"], input[name*="login"], input[name*="email"], input:not([type])',
          ),
        ).filter((el) => el !== pwd && el.type !== 'hidden' && el.type !== 'checkbox');

        const userEl = userCandidates[0];
        const submitEl = form.querySelector<HTMLElement>(
          'button[type="submit"], input[type="submit"], button:not([type="button"])',
        );

        const buildSel = (el: Element | null | undefined): string | null => {
          if (!el) return null;
          if (el.id) return `#${CSS.escape(el.id)}`;
          const name = el.getAttribute('name');
          if (name) return `${el.tagName.toLowerCase()}[name="${name.replace(/"/g, '\\"')}"]`;
          const type = el.getAttribute('type');
          if (type) return `${el.tagName.toLowerCase()}[type="${type}"]`;
          return el.tagName.toLowerCase();
        };

        const uSel = buildSel(userEl);
        const pSel = buildSel(pwd);
        const sSel = buildSel(submitEl);
        if (!uSel || !pSel || !sSel) return null;
        return { usernameInput: uSel, passwordInput: pSel, submitButton: sSel };
      });

      const simplifiedHtml = buildSimplifiedFormHtml(postChallengeHtml);
      const aiLoginBrain = simplifiedHtml
        ? await askGeminiIptvBrainForLogin(server.tenantId, simplifiedHtml, page.url())
        : null;

      let usedGemini = Boolean(aiLoginBrain);
      let architecture = aiLoginBrain?.architecture;
      let selectors: LoginFormSelectors | null = domSelectors;

      if (aiLoginBrain?.selectors) {
        const aiValid = await page
          .evaluate(
            (uSel: string, pSel: string, sSel: string) =>
              Boolean(
                document.querySelector(uSel) &&
                  document.querySelector(pSel) &&
                  document.querySelector(sSel),
              ),
            aiLoginBrain.selectors.usernameInput,
            aiLoginBrain.selectors.passwordInput,
            aiLoginBrain.selectors.submitButton,
          )
          .catch(() => false);

        if (aiValid) {
          selectors = aiLoginBrain.selectors;
          usedGemini = true;
        }
      }

      if (!selectors) {
        return {
          ok: false,
          stage: 'FAILED',
          stageLabel: 'Falha no Estágio 2: Formulário de login não identificado',
          architecture,
          usedGemini,
          ramStatus,
          httpStatus: 422,
          message:
            'O navegador abriu o painel, mas não foi possível localizar campos de usuário, senha e botão de envio (nem via DOM nem via Gemini 3.1).',
        };
      }

      // Fill & submit with human pause
      if (page.fill) {
        await page.fill(selectors.usernameInput, username);
        await humanPause(350, 700);
        await page.fill(selectors.passwordInput, password);
      } else if (page.type) {
        await page.type(selectors.usernameInput, username, { delay: 30 });
        await humanPause(350, 700);
        await page.type(selectors.passwordInput, password, { delay: 30 });
      }

      await humanPause(800, 1300);
      await page.click(selectors.submitButton);
      if (page.waitForLoadState) {
        await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => undefined);
      } else if (page.waitForNetworkIdle) {
        await page.waitForNetworkIdle({ timeout: 8_000 }).catch(() => undefined);
      }
      await humanPause(1400, 2000);

      // Extract ALL localStorage & sessionStorage + cookies
      const storageDump = await page
        .evaluate(() => {
          const readStore = (store: Storage | undefined): Record<string, string> => {
            const out: Record<string, string> = {};
            if (!store) return out;
            let count = 0;
            for (let i = 0; i < store.length && count < 50; i += 1) {
              const key = store.key(i);
              if (!key) continue;
              const val = store.getItem(key);
              if (typeof val === 'string' && val.length <= 4096) {
                out[key] = val;
                count += 1;
              }
            }
            return out;
          };
          return {
            localStorageData: readStore(window.localStorage),
            sessionStorageData: readStore(window.sessionStorage),
          };
        })
        .catch(() => ({ localStorageData: {}, sessionStorageData: {} }));

      if (!capturedBearerToken) {
        capturedBearerToken = extractTokenFromStorageMap(
          storageDump.localStorageData,
          storageDump.sessionStorageData,
        );
      }

      const rawCookies: StoredCookieEntry[] = context
        ? await context.cookies()
        : page.cookies
          ? await page.cookies()
          : browser.cookies
            ? await browser.cookies()
            : await page.evaluate(() =>
                document.cookie
                  .split(';')
                  .map((c) => c.trim())
                  .filter(Boolean)
                  .map((pair) => {
                    const idx = pair.indexOf('=');
                    return {
                      name: idx > 0 ? pair.slice(0, idx) : pair,
                      value: idx > 0 ? pair.slice(idx + 1) : '',
                    };
                  }),
              );

      const cookieHeader = rawCookies.map((c) => `${c.name}=${c.value}`).join('; ');
      const stillOnPasswordPage = await page.evaluate(
        () => Boolean(document.querySelector('input[type="password"]')),
      );

      if (stillOnPasswordPage && !capturedBearerToken && rawCookies.length === 0) {
        return {
          ok: false,
          stage: 'FAILED',
          stageLabel: 'Falha no Estágio 2: Login não confirmado',
          architecture,
          usedGemini,
          ramStatus,
          httpStatus: 401,
          message:
            'O formulário foi submetido via navegador, mas o painel permaneceu na tela de login sem emitir cookies ou token de sessão.',
        };
      }

      // Stage 3 auto-mapping: feed post-login intercepted XHR/Fetch endpoints to Gemini 3.1 Flash Lite
      const aiRecipe = await askGeminiToBuildLearnedRecipe({
        tenantId: server.tenantId,
        baseUrl,
        architecture,
        interceptedEndpoints: interceptedApiEndpoints,
        suggestedListRoutes: aiLoginBrain?.listClientsRoutes,
        suggestedCreateTestRoutes: aiLoginBrain?.createTestRoutes,
        suggestedRenewRoutes: aiLoginBrain?.renewRoutes,
      });

      if (aiRecipe) {
        usedGemini = true;
        if (aiRecipe.architecture) architecture = aiRecipe.architecture;
      }

      const clientsEp = interceptedApiEndpoints.find(
        (ep) =>
          ep.status >= 200 &&
          ep.status < 300 &&
          /client|customer|user|iptv|line/i.test(ep.url),
      );
      const fallbackAiListEp = aiLoginBrain?.listClientsRoutes?.[0]
        ? resolveCandidateEndpoint(baseUrl, aiLoginBrain.listClientsRoutes[0])
        : undefined;
      const fallbackAiCreateTestEp = aiLoginBrain?.createTestRoutes?.[0]
        ? resolveCandidateEndpoint(baseUrl, aiLoginBrain.createTestRoutes[0])
        : undefined;
      const fallbackAiRenewEp = aiLoginBrain?.renewRoutes?.[0]
        ? resolveCandidateEndpoint(baseUrl, aiLoginBrain.renewRoutes[0])
        : undefined;

      const session: AdvancedSessionData = {
        cookies: rawCookies,
        cookieHeader,
        bearerToken: capturedBearerToken,
        localStorageData:
          Object.keys(storageDump.localStorageData).length > 0
            ? storageDump.localStorageData
            : undefined,
        sessionStorageData:
          Object.keys(storageDump.sessionStorageData).length > 0
            ? storageDump.sessionStorageData
            : undefined,
        userAgent: CHROME_STEALTH_UA,
        origin,
        updatedAt: new Date().toISOString(),
      };

      const recipe: LearnedRecipeData = {
        stageSource: 'STAGE_2_BROWSER_AI',
        authMethod: capturedBearerToken ? 'JWT_BEARER' : 'COOKIE_SESSION',
        architecture: architecture || 'Painel Web',
        loginUrl: ssrf.normalizedUrl!,
        loginMethod: 'POST',
        loginSelectors: selectors,
        listClientsEndpoint: aiRecipe?.listClientsEndpoint || clientsEp?.url || fallbackAiListEp,
        listClientsMethod:
          aiRecipe?.listClientsMethod || (clientsEp?.method === 'POST' ? 'POST' : 'GET'),
        plansEndpoint: aiRecipe?.plansEndpoint,
        createTestEndpoint: aiRecipe?.createTestEndpoint || fallbackAiCreateTestEp,
        createTestMethod: aiRecipe?.createTestMethod || 'POST',
        renewEndpoint: aiRecipe?.renewEndpoint || fallbackAiRenewEp,
        renewMethod: aiRecipe?.renewMethod || 'POST',
        blockEndpoint: aiRecipe?.blockEndpoint,
        deleteEndpoint: aiRecipe?.deleteEndpoint,
        usedGemini,
        updatedAt: new Date().toISOString(),
      };

      const browserModeLabel = runtime!.isRemote ? 'Browser Remoto' : 'Navegador';
      const archSuffix = architecture ? ` (${architecture})` : '';
      const stageLabel = usedGemini
        ? `Conectado via Estágio 2: ${browserModeLabel} + Gemini 3.1${archSuffix}`
        : `Conectado via Estágio 2: ${browserModeLabel} Stealth${archSuffix}`;

      return {
        ok: true,
        stage: 'STAGE_2_BROWSER_AI',
        stageLabel,
        architecture,
        usedGemini,
        ramStatus,
        httpStatus: 200,
        message: usedGemini
          ? `${stageLabel} (seletores, storage e receita XHR criptografados).`
          : `${stageLabel} (sessão, cookies e storage criptografados).`,
        recordsFound: null,
        detectedFields: [
          'cookies',
          ...(Object.keys(storageDump.localStorageData).length > 0 ? ['localStorage'] : []),
          ...(Object.keys(storageDump.sessionStorageData).length > 0 ? ['sessionStorage'] : []),
          ...(capturedBearerToken ? ['bearerToken'] : []),
        ],
        session,
        recipe,
      };
    } catch (err) {
      const missingBinary = !runtime?.isRemote && isMissingChromiumError(err);
      return {
        ok: false,
        stage: 'FAILED',
        stageLabel: missingBinary
          ? 'Estágio 2 indisponível (Chromium ausente no container)'
          : runtime?.isRemote
            ? 'Erro no Browser Remoto WebSocket (Estágio 2)'
            : 'Erro no Estágio 2 (Navegador + IA)',
        usedGemini: false,
        ramStatus,
        httpStatus: 500,
        missingBrowserBinary: missingBinary,
        message: missingBinary
          ? 'Binário do Chromium não está instalado no container (Executable doesn\'t exist).'
          : err instanceof Error
            ? err.message
            : 'Falha inesperada no navegador.',
      };
    } finally {
      if (page?.close) await page.close().catch(() => undefined);
      if (context?.close) await context.close().catch(() => undefined);
      if (browser?.close) {
        await browser.close().catch(() => {
          if (browser?.disconnect) return browser.disconnect();
          return undefined;
        });
      }
    }
  });
}

async function tryManualSessionFallback(
  server: ServerRecord,
  proxyUrl?: string,
): Promise<{
  ok: boolean;
  sawCloudflare403?: boolean;
  httpStatus: number | null;
  creditsRemaining?: number;
  recordsFound?: number | null;
  detectedFields?: string[];
  message: string;
  session?: AdvancedSessionData;
  recipe?: LearnedRecipeData;
} | null> {
  const rawManual = server.credentials.manualSessionCookieEnc
    ? decryptSecret(server.credentials.manualSessionCookieEnc).trim()
    : '';
  if (!rawManual) return null;

  const parsed = parseManualSessionInput(rawManual);
  if (parsed.cookies.length === 0 && !parsed.bearerToken) {
    return {
      ok: false,
      httpStatus: 400,
      message: 'Cookie de sessão / cURL manual inválido ou sem pares chave=valor.',
    };
  }

  const baseUrl = server.url.trim().replace(/\/+$/, '');
  const ssrf = await validatePublicHttpsUrl(baseUrl);
  if (!ssrf.valid || !ssrf.normalizedUrl) {
    return {
      ok: false,
      httpStatus: 400,
      message: ssrf.error || 'URL bloqueada pela proteção SSRF.',
    };
  }

  const origin = new URL(ssrf.normalizedUrl).origin;
  const username = decryptSecret(server.credentials.usernameEnc).trim();
  const password = decryptSecret(server.credentials.passwordEnc).trim();
  const userAgent = parsed.userAgent || CHROME_STEALTH_UA;

  const seedSession: AdvancedSessionData = {
    cookies: parsed.cookies,
    cookieHeader: parsed.cookieHeader,
    bearerToken: parsed.bearerToken,
    extraHeaders: parsed.extraHeaders,
    userAgent,
    origin,
    updatedAt: new Date().toISOString(),
  };
  const jar = await restoreCookieJar(seedSession, baseUrl);

  const discovered = await discoverClientEndpointWithSession({
    baseUrl,
    origin,
    jar,
    bearerToken: parsed.bearerToken,
    username,
    password,
    proxyUrl,
    userAgent,
    extraHeaders: parsed.extraHeaders,
  });

  if (discovered.endpoint) {
    const serialized = await serializeJarForUrl(jar, baseUrl);
    const mergedSession: AdvancedSessionData = {
      cookies: serialized.cookies.length > 0 ? serialized.cookies : parsed.cookies,
      cookieHeader: serialized.cookieHeader || parsed.cookieHeader,
      bearerToken: parsed.bearerToken,
      extraHeaders: parsed.extraHeaders,
      userAgent,
      origin,
      updatedAt: new Date().toISOString(),
    };
    const recipe: LearnedRecipeData = {
      stageSource: 'MANUAL_SESSION',
      authMethod: parsed.bearerToken ? 'JWT_BEARER' : 'COOKIE_SESSION',
      loginUrl: baseUrl,
      listClientsEndpoint: discovered.endpoint,
      listClientsMethod: discovered.method,
      updatedAt: new Date().toISOString(),
    };
    return {
      ok: true,
      httpStatus: 200,
      creditsRemaining: discovered.creditsRemaining,
      recordsFound: discovered.customers.length,
      detectedFields:
        discovered.detectedFields.length > 0 ? discovered.detectedFields : ['cookies', 'manualSession'],
      message: `Conectado via Sessão Manual (Cookie / cURL — ${discovered.customers.length} registro(s)).`,
      session: mergedSession,
      recipe,
    };
  }

  try {
    const landing = await fetchWithJarAndSsrf({
      url: ssrf.normalizedUrl,
      method: 'GET',
      jar,
      origin,
      headers: {
        ...(parsed.extraHeaders || {}),
        ...(parsed.bearerToken ? { Authorization: `Bearer ${parsed.bearerToken}` } : {}),
      },
      proxyUrl,
      userAgent,
    });

    const isCf403 =
      landing.status === 403 || isCloudflareOrWafChallenge(landing.status, landing.text, landing.headers);
    const hasPasswordInput = landing.text.toLowerCase().includes('type="password"');

    if (landing.ok && !isCf403 && !hasPasswordInput) {
      const serialized = await serializeJarForUrl(jar, baseUrl);
      const credits =
        (landing.json !== null ? extractCreditsFromJson(landing.json) : extractCreditsFromHtml(landing.text)) ??
        undefined;
      const mergedSession: AdvancedSessionData = {
        cookies: serialized.cookies.length > 0 ? serialized.cookies : parsed.cookies,
        cookieHeader: serialized.cookieHeader || parsed.cookieHeader,
        bearerToken: parsed.bearerToken,
        extraHeaders: parsed.extraHeaders,
        userAgent,
        origin,
        updatedAt: new Date().toISOString(),
      };
      const recipe: LearnedRecipeData = {
        stageSource: 'MANUAL_SESSION',
        authMethod: parsed.bearerToken ? 'JWT_BEARER' : 'COOKIE_SESSION',
        loginUrl: ssrf.normalizedUrl,
        updatedAt: new Date().toISOString(),
      };
      return {
        ok: true,
        httpStatus: landing.status,
        creditsRemaining: credits,
        recordsFound: null,
        detectedFields: ['cookies', 'manualSession'],
        message: 'Conectado via Sessão Manual (Cookie / cURL validado).',
        session: mergedSession,
        recipe,
      };
    }

    return {
      ok: false,
      sawCloudflare403: isCf403,
      httpStatus: landing.status,
      message: isCf403
        ? 'Cookie/cURL manual bloqueado ou expirado pelo Cloudflare (HTTP 403). Gere um novo cURL autenticado com o mesmo User-Agent/IP.'
        : 'Cookie/cURL manual não confirmou sessão autenticada (o painel ainda exibe tela de login).',
    };
  } catch (err) {
    return {
      ok: false,
      httpStatus: null,
      message: err instanceof Error ? err.message : 'Erro ao validar Cookie/cURL manual.',
    };
  }
}

async function tryStage3CachedSession(server: ServerRecord): Promise<{
  ok: boolean;
  httpStatus: number | null;
  creditsRemaining?: number;
  recordsFound: number | null;
  detectedFields: string[];
  message: string;
} | null> {
  const session = decryptAdvancedSession(server);
  const recipe = decryptLearnedRecipe(server);
  if (!session || !recipe) return null;

  const baseUrl = server.url.trim().replace(/\/+$/, '');
  const jar = await restoreCookieJar(session, baseUrl);
  const username = decryptSecret(server.credentials.usernameEnc).trim();
  const password = decryptSecret(server.credentials.passwordEnc).trim();
  const proxyUrl = resolveServerProxyUrl(server);

  const discovered = await discoverClientEndpointWithSession({
    baseUrl,
    origin: session.origin || new URL(baseUrl).origin,
    jar,
    bearerToken: session.bearerToken,
    preferredEndpoint: recipe.listClientsEndpoint,
    username,
    password,
    proxyUrl,
    userAgent: session.userAgent,
    extraHeaders: session.extraHeaders,
  });

  if (discovered.endpoint) {
    if (discovered.endpoint !== recipe.listClientsEndpoint) {
      recipe.listClientsEndpoint = discovered.endpoint;
      recipe.listClientsMethod = discovered.method;
      recipe.updatedAt = new Date().toISOString();
      encryptLearnedRecipe(server, recipe);
      persistStore();
    }

    return {
      ok: true,
      httpStatus: 200,
      creditsRemaining: discovered.creditsRemaining,
      recordsFound: discovered.customers.length,
      detectedFields: discovered.detectedFields,
      message: `Conectado via Estágio 3: Sessão & Receita em Cache (${discovered.customers.length} registro(s)).`,
    };
  }

  return null;
}

export async function runAdvancedCascadeConnection(
  server: ServerRecord,
  options?: { forceRefresh?: boolean },
): Promise<AdvancedConnectionTestResult> {
  try {
    if (server.sandbox) {
      server.lastConnectionStage = 'SANDBOX';
      server.lastStageSummary = 'Conectado via Modo Simulação (Preview)';
      persistStore();
      return {
        ok: true,
        stage: 'SANDBOX',
        stageLabel: 'Conectado via Modo Simulação (Preview)',
        httpStatus: 200,
        creditsRemaining: server.creditsRemaining,
        recordsFound: null,
        detectedFields: ['id', 'username', 'name', 'whatsapp', 'expires_at', 'status'],
        message: `Modo Avançado em Simulação (Preview) validado para "${server.name}".`,
      };
    }

    const proxyUrl = resolveServerProxyUrl(server);

    // Stage 3: Reuse cached encrypted session & learned recipe whenever available
    if (!options?.forceRefresh) {
      const cachedOk = await withStageTimeout(
        tryStage3CachedSession(server),
        STAGE_TIMEOUT_MS,
        'Timeout no Estágio 3 (15s).',
      ).catch(() => null);
      if (cachedOk) {
        server.lastConnectionStage = 'STAGE_3_CACHED';
        server.lastStageSummary = 'Conectado via Estágio 3: Sessão & Receita em Cache';
        persistStore();
        return {
          ok: true,
          stage: 'STAGE_3_CACHED',
          stageLabel: 'Conectado via Estágio 3: Sessão & Receita em Cache',
          httpStatus: cachedOk.httpStatus,
          creditsRemaining: cachedOk.creditsRemaining,
          recordsFound: cachedOk.recordsFound,
          detectedFields: cachedOk.detectedFields,
          message: cachedOk.message,
        };
      }
    }

    // Manual Session Contingency (Cookie / cURL pasted by operator)
    let manualAttempt: Awaited<ReturnType<typeof tryManualSessionFallback>> = null;
    if (server.credentials.manualSessionCookieEnc) {
      manualAttempt = await withStageTimeout(
        tryManualSessionFallback(server, proxyUrl),
        STAGE_TIMEOUT_MS,
        'Timeout ao validar Sessão Manual / Cookie (15s).',
      ).catch((err) => ({
        ok: false as const,
        httpStatus: null,
        message: err instanceof Error ? err.message : 'Erro ao validar Cookie/cURL manual.',
      }));

      if (manualAttempt?.ok && manualAttempt.session && manualAttempt.recipe) {
        encryptAdvancedSession(server, manualAttempt.session);
        encryptLearnedRecipe(server, manualAttempt.recipe);
        server.lastConnectionStage = 'MANUAL_SESSION';
        server.lastStageSummary = 'Conectado via Sessão Manual (Cookie / cURL)';
        persistStore();
        return {
          ok: true,
          stage: 'MANUAL_SESSION',
          stageLabel: 'Conectado via Sessão Manual (Cookie / cURL)',
          httpStatus: manualAttempt.httpStatus,
          creditsRemaining: manualAttempt.creditsRemaining,
          recordsFound: manualAttempt.recordsFound ?? null,
          detectedFields: manualAttempt.detectedFields || ['cookies'],
          message: manualAttempt.message,
        };
      }
    }

    // Stage 1: Smart HTTP Probe (Zero RAM, max 15s)
    const stage1 = await withStageTimeout(
      runStage1HttpProbe(server),
      STAGE_TIMEOUT_MS,
      'Timeout no Estágio 1: HTTP Stealth (15s).',
    ).catch((err) => ({
      ok: false as const,
      escalateToStage2: true,
      sawCloudflare403: false,
      httpStatus: null,
      message: err instanceof Error ? err.message : 'Timeout no Estágio 1.',
    }));

    if (stage1.ok && 'session' in stage1 && stage1.session && stage1.recipe) {
      encryptAdvancedSession(server, stage1.session);
      encryptLearnedRecipe(server, stage1.recipe);
      server.lastConnectionStage = 'STAGE_1_HTTP';
      server.lastStageSummary = 'Conectado via Estágio 1: HTTP Stealth';
      persistStore();
      return {
        ok: true,
        stage: 'STAGE_1_HTTP',
        stageLabel: 'Conectado via Estágio 1: HTTP Stealth',
        httpStatus: stage1.httpStatus,
        creditsRemaining: stage1.creditsRemaining,
        recordsFound: stage1.recordsFound ?? null,
        detectedFields: stage1.detectedFields || ['session'],
        message: `Conectado via Estágio 1: HTTP Stealth (${maskUrlForDiagnostic(server.url)}).`,
      };
    }

    const remoteWs = resolveRemoteBrowserWsEndpoint(server);
    const hasCreds = Boolean(
      decryptSecret(server.credentials.usernameEnc) && decryptSecret(server.credentials.passwordEnc),
    );
    const shouldEscalate = (stage1.escalateToStage2 || (Boolean(remoteWs) && hasCreds)) && !stage1.message.includes('SSRF') && hasCreds;

    if (!shouldEscalate) {
      server.lastConnectionStage = 'FAILED';
      server.lastStageSummary = stage1.message;
      persistStore();
      return {
        ok: false,
        stage: 'FAILED',
        stageLabel: 'Falha no Estágio 1 (HTTP Stealth)',
        httpStatus: stage1.httpStatus,
        recordsFound: null,
        detectedFields: [],
        message: stage1.message,
      };
    }

    server.lastConnectionStage = 'STAGE_1_HTTP';
    const blockedStatus = stage1.httpStatus || (stage1.sawCloudflare403 ? 403 : 502);
    server.lastStageSummary = remoteWs
      ? 'Estágio 1 barrado pelo Cloudflare (403) -> Iniciando Estágio 2 no Navegador Remoto...'
      : `Estágio 1 bloqueado (HTTP ${blockedStatus}) -> Executando Estágio 2 (Navegador + IA)...`;
    persistStore();

    addIntegrationLog({
      tenantId: server.tenantId,
      action: 'TEST_CONNECTION',
      engine: 'ADVANCED_AI',
      status: 'SUCCESS',
      summary: server.lastStageSummary,
      durationMs: 0,
      sandbox: false,
      errorScreenshot: null,
      metadata: {
        serverId: server.id,
        stage: 'STAGE_1_HTTP',
        escalatingTo: 'STAGE_2_BROWSER_AI',
        httpStatus: blockedStatus,
        hasRemoteBrowserWs: Boolean(remoteWs),
      },
    });

    // Stage 2: Headless / Remote Browser Stealth + Gemini 3.1 Flash Lite (up to 28s incl. Cloudflare 12s wait)
    const ramCheck = checkRamForHeadlessBrowser();
    const stage2 = await withStageTimeout(
      runStage2BrowserWithAi(server),
      STAGE_2_TIMEOUT_MS,
      'Timeout no Estágio 2: Navegador + IA (28s).',
    ).catch((err) => ({
      ok: false as const,
      stage: 'FAILED' as ServerConnectionStage,
      stageLabel: remoteWs
        ? 'Erro/Timeout no Browser Remoto (Estágio 2)'
        : 'Erro/Timeout no Estágio 2',
      architecture: undefined as string | undefined,
      usedGemini: false,
      ramStatus: ramCheck,
      httpStatus: 500,
      missingBrowserBinary: isMissingChromiumError(err),
      sawCloudflare403: false,
      message: err instanceof Error ? err.message : 'Timeout no Estágio 2 (28s).',
    }));

    if (stage2.ok && 'session' in stage2 && stage2.session && stage2.recipe) {
      encryptAdvancedSession(server, stage2.session);
      encryptLearnedRecipe(server, stage2.recipe);
      server.lastConnectionStage = 'STAGE_2_BROWSER_AI';
      server.lastStageSummary = stage2.stageLabel;
      persistStore();
      return {
        ok: true,
        stage: 'STAGE_2_BROWSER_AI',
        stageLabel: stage2.stageLabel,
        architecture: stage2.architecture,
        usedGemini: stage2.usedGemini,
        ramStatus: stage2.ramStatus,
        httpStatus: stage2.httpStatus,
        creditsRemaining: stage2.creditsRemaining,
        recordsFound: stage2.recordsFound ?? null,
        detectedFields: stage2.detectedFields || ['cookies'],
        message: stage2.message,
      };
    }

    // When a remote browser WebSocket was configured and attempted:
    if (remoteWs) {
      if (stage2.sawCloudflare403) {
        const cfMsg = `${CLOUDFLARE_403_GUIDANCE} Ou use a Janela de Login Conectada (Anti-Cloudflare) para sincronizar em 1 clique.`;
        server.lastConnectionStage = 'FAILED';
        server.lastStageSummary = cfMsg;
        persistStore();
        return {
          ok: false,
          stage: 'FAILED',
          stageLabel: 'Bloqueio Cloudflare no Estágio 2',
          usedGemini: stage2.usedGemini,
          ramStatus: stage2.ramStatus,
          httpStatus: 403,
          recordsFound: null,
          detectedFields: [],
          message: cfMsg,
        };
      }

      // If puppeteer.connect failed (e.g. token invalid, timeout, connection refused, or launch error),
      // expose the exact exception message rather than masking as generic Stage 1 403 error.
      const failureMsg = stage2.message || 'Falha ao conectar no navegador remoto (Estágio 2).';
      const failureLabel = stage2.stageLabel || 'Erro no Browser Remoto WebSocket (Estágio 2)';
      const enrichedMsg = `${failureMsg} Dica: Você também pode sincronizar em 1 clique abrindo a Janela de Login Conectada (Anti-Cloudflare).`;
      server.lastConnectionStage = 'FAILED';
      server.lastStageSummary = enrichedMsg;
      persistStore();
      return {
        ok: false,
        stage: 'FAILED',
        stageLabel: failureLabel,
        usedGemini: stage2.usedGemini,
        ramStatus: stage2.ramStatus,
        httpStatus: stage2.httpStatus ?? 502,
        recordsFound: null,
        detectedFields: [],
        message: enrichedMsg,
      };
    }

    // Stage 1.5 Fallback (No Chromium required): Fetch + Hidden CSRF Scraping + Gemini 3.1 (max 15s)
    const stage15 = await withStageTimeout(
      runStage15FetchAiProbe(server),
      STAGE_TIMEOUT_MS,
      'Timeout no Estágio 1.5: Fetch Avançado + Gemini 3.1 (15s).',
    ).catch((err) => ({
      ok: false as const,
      stage: 'FAILED' as ServerConnectionStage,
      stageLabel: 'Timeout no Estágio 1.5',
      usedGemini: false,
      sawCloudflare403: false,
      httpStatus: null,
      message: err instanceof Error ? err.message : 'Timeout no Estágio 1.5 (15s).',
    }));

    if (stage15.ok && 'session' in stage15 && stage15.session && stage15.recipe) {
      encryptAdvancedSession(server, stage15.session);
      encryptLearnedRecipe(server, stage15.recipe);
      server.lastConnectionStage = 'STAGE_1_5_FETCH_AI';
      server.lastStageSummary = stage15.stageLabel;
      persistStore();
      return {
        ok: true,
        stage: 'STAGE_1_5_FETCH_AI',
        stageLabel: stage15.stageLabel,
        usedGemini: stage15.usedGemini,
        ramStatus: stage2.ramStatus,
        httpStatus: stage15.httpStatus,
        creditsRemaining: stage15.creditsRemaining,
        recordsFound: stage15.recordsFound ?? null,
        detectedFields: stage15.detectedFields || ['cookies', 'csrf'],
        message: stage15.message,
      };
    }

    const sawCloudflare403 = Boolean(
      stage1.sawCloudflare403 ||
        stage2.sawCloudflare403 ||
        stage15.sawCloudflare403 ||
        manualAttempt?.sawCloudflare403 ||
        stage1.httpStatus === 403 ||
        stage15.httpStatus === 403,
    );

    const combinedFailureMsg = sawCloudflare403
      ? `${CLOUDFLARE_403_GUIDANCE}${manualAttempt && !manualAttempt.ok ? ` (${manualAttempt.message})` : ''}`
      : stage2.stage === 'RAM_GUARD'
        ? `${stage2.message} Fallback Estágio 1.5: ${stage15.message}`
        : stage2.missingBrowserBinary
          ? `Navegador Chromium indisponível neste container. Fallback Estágio 1.5 (Fetch + IA): ${stage15.message}`
          : `${stage2.message} · Estágio 1.5: ${stage15.message}`;

    const finalStage: ServerConnectionStage =
      !sawCloudflare403 && stage2.stage === 'RAM_GUARD' ? 'RAM_GUARD' : 'FAILED';
    server.lastConnectionStage = finalStage;
    server.lastStageSummary = combinedFailureMsg;
    persistStore();

    return {
      ok: false,
      stage: finalStage,
      stageLabel: sawCloudflare403
        ? 'Bloqueio Cloudflare (403)'
        : stage15.stageLabel || stage2.stageLabel,
      usedGemini: stage2.usedGemini || stage15.usedGemini,
      ramStatus: stage2.ramStatus,
      httpStatus: sawCloudflare403 ? 403 : (stage15.httpStatus ?? stage2.httpStatus),
      recordsFound: null,
      detectedFields: [],
      message: combinedFailureMsg,
    };
  } catch (err) {
    const safeMsg =
      err instanceof Error ? err.message : 'Erro interno ao executar cascata do Modo Avançado.';
    server.lastConnectionStage = 'FAILED';
    server.lastStageSummary = safeMsg;
    persistStore();
    return {
      ok: false,
      stage: 'FAILED',
      stageLabel: 'Erro interno na cascata IA',
      ramStatus: checkRamForHeadlessBrowser(),
      httpStatus: 500,
      recordsFound: null,
      detectedFields: [],
      message: safeMsg,
    };
  }
}

const activeAdvancedConnectionJobs = new Map<string, Promise<AdvancedConnectionTestResult>>();

export function isAdvancedConnectionJobRunning(serverId: string): boolean {
  return activeAdvancedConnectionJobs.has(serverId);
}

export async function connectAndLearn(
  server: ServerRecord,
  tenantId?: string,
  options?: { forceRefresh?: boolean },
): Promise<AdvancedConnectionTestResult & { latencyMs: number }> {
  server.status = 'CONNECTING';
  server.lastStageSummary = 'Conectando via IA (Estágios 1/2)...';
  server.updatedAt = new Date().toISOString();
  persistStore();

  const startedAt = Date.now();
  try {
    const result = await runAdvancedCascadeConnection(server, { forceRefresh: true, ...options });
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const db = getDb();
    const target = db.servers.find((s) => s.id === server.id && (tenantId ? s.tenantId === tenantId : true));
    const srv = target || server;

    srv.lastLatencyMs = latencyMs;
    if (result.ok) {
      srv.status = 'CONNECTED';
      if (result.creditsRemaining !== undefined) {
        const keepExistingFraction =
          result.creditsRemaining % 1 === 0 &&
          srv.creditsRemaining % 1 !== 0 &&
          Math.floor(srv.creditsRemaining) === result.creditsRemaining;
        if (!keepExistingFraction) {
          srv.creditsRemaining = result.creditsRemaining;
        }
        if (srv.creditsRemaining > srv.creditsTotal) {
          srv.creditsTotal = srv.creditsRemaining;
        }
      }
      srv.lastSyncAt = new Date().toISOString();
      srv.updatedAt = srv.lastSyncAt;
      srv.lastConnectionStage = result.stage;
      srv.lastStageSummary = result.stageLabel;
      persistStore();

      addIntegrationLog({
        tenantId: srv.tenantId,
        action: 'TEST_CONNECTION',
        engine: result.stage || 'ADVANCED_AI',
        status: srv.sandbox ? 'SANDBOX' : 'SUCCESS',
        summary: `${result.stageLabel} — "${srv.name}" (Latência: ${latencyMs}ms)`,
        durationMs: latencyMs,
        sandbox: srv.sandbox,
        errorScreenshot: null,
        metadata: {
          serverId: srv.id,
          httpStatus: result.httpStatus ?? null,
          creditsRemaining: srv.creditsRemaining,
          recordsFound: result.recordsFound ?? null,
          stage: result.stage,
          usedGemini: Boolean(result.usedGemini),
          latencyMs,
        },
      });
    } else {
      srv.status = 'ERROR';
      srv.updatedAt = new Date().toISOString();
      srv.lastConnectionStage = result.stage || 'FAILED';
      srv.lastStageSummary = result.message || 'Falha ao conectar via Modo Avançado.';
      persistStore();

      addIntegrationLog({
        tenantId: srv.tenantId,
        action: 'TEST_CONNECTION',
        engine: result.stage || 'ADVANCED_AI',
        status: 'ERROR',
        summary: srv.lastStageSummary,
        durationMs: latencyMs,
        sandbox: false,
        errorScreenshot: null,
        metadata: {
          serverId: srv.id,
          httpStatus: result.httpStatus ?? null,
          stage: result.stage,
          latencyMs,
        },
      });
    }

    return {
      ...result,
      latencyMs,
    };
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const msg = err instanceof Error ? err.message : 'Erro inesperado na conexão do Modo Avançado.';
    const db = getDb();
    const target = db.servers.find((s) => s.id === server.id && (tenantId ? s.tenantId === tenantId : true));
    const srv = target || server;
    srv.status = 'ERROR';
    srv.updatedAt = new Date().toISOString();
    srv.lastLatencyMs = latencyMs;
    srv.lastConnectionStage = 'FAILED';
    srv.lastStageSummary = msg;
    persistStore();

    addIntegrationLog({
      tenantId: srv.tenantId,
      action: 'TEST_CONNECTION',
      engine: 'ADVANCED_AI',
      status: 'ERROR',
      summary: msg,
      durationMs: latencyMs,
      sandbox: false,
      errorScreenshot: null,
      metadata: { serverId: srv.id, latencyMs },
    });

    return {
      ok: false,
      stage: 'FAILED',
      stageLabel: 'Erro na cascata IA',
      httpStatus: 500,
      recordsFound: null,
      detectedFields: [],
      message: msg,
      latencyMs,
    };
  }
}

export function startAdvancedConnectionJob(
  server: ServerRecord,
  options?: { forceRefresh?: boolean },
): { started: boolean; alreadyRunning: boolean } {
  if (activeAdvancedConnectionJobs.has(server.id)) {
    return { started: false, alreadyRunning: true };
  }

  const jobPromise = connectAndLearn(server, server.tenantId, options)
    .finally(() => {
      activeAdvancedConnectionJobs.delete(server.id);
    });

  activeAdvancedConnectionJobs.set(server.id, jobPromise);
  return { started: true, alreadyRunning: false };
}

async function ensureValidAdvancedContext(server: ServerRecord): Promise<{
  ok: boolean;
  session?: AdvancedSessionData;
  recipe?: LearnedRecipeData;
  error?: string;
}> {
  let session = decryptAdvancedSession(server);
  let recipe = decryptLearnedRecipe(server);
  if (session && recipe) {
    return { ok: true, session, recipe };
  }
  const cascade = await runAdvancedCascadeConnection(server, { forceRefresh: true });
  if (!cascade.ok) {
    return { ok: false, error: cascade.message };
  }
  session = decryptAdvancedSession(server);
  recipe = decryptLearnedRecipe(server);
  if (!session || !recipe) {
    return { ok: false, error: 'Sessão criptografada indisponível após autenticação.' };
  }
  return { ok: true, session, recipe };
}

async function executeRecipeMutation(
  server: ServerRecord,
  action: 'create_test' | 'renew' | 'block' | 'unblock' | 'delete',
  payload: Record<string, unknown>,
): Promise<PanelCallResult> {
  const ctx = await ensureValidAdvancedContext(server);
  if (!ctx.ok || !ctx.session || !ctx.recipe) {
    return { ok: false, httpStatus: 502, message: ctx.error || 'Falha ao obter sessão salva.' };
  }

  const baseUrl = server.url.trim().replace(/\/+$/, '');
  const jar = await restoreCookieJar(ctx.session, baseUrl);
  const username = decryptSecret(server.credentials.usernameEnc).trim();
  const password = decryptSecret(server.credentials.passwordEnc).trim();
  const proxyUrl = resolveServerProxyUrl(server);
  const authHeaders: Record<string, string> = {
    ...(ctx.session.extraHeaders || {}),
    ...(ctx.session.bearerToken ? { Authorization: `Bearer ${ctx.session.bearerToken}` } : {}),
  };

  const targetUrl =
    ctx.recipe.authMethod === 'MANAGER_API'
      ? (baseUrl.includes('/manager-api') ? baseUrl : `${baseUrl}/manager-api`)
      : action === 'create_test'
        ? ctx.recipe.createTestEndpoint || `${baseUrl}/api/tests`
        : action === 'renew'
          ? ctx.recipe.renewEndpoint || `${baseUrl}/api/clients/renew`
          : action === 'delete'
            ? ctx.recipe.deleteEndpoint || `${baseUrl}/api/clients/delete`
            : ctx.recipe.blockEndpoint || `${baseUrl}/api/clients/block`;

  const bodyObj =
    ctx.recipe.authMethod === 'MANAGER_API'
      ? { action, username, password, ...payload }
      : payload;

  try {
    const res = await fetchWithJarAndSsrf({
      url: targetUrl,
      method: 'POST',
      jar,
      origin: ctx.session.origin || new URL(baseUrl).origin,
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
      },
      body: JSON.stringify(bodyObj),
      proxyUrl,
      userAgent: ctx.session.userAgent,
    });

    if (res.status === 401 || res.status === 403) {
      // Session expired: refresh cascade once
      const refreshed = await runAdvancedCascadeConnection(server, { forceRefresh: true });
      if (!refreshed.ok) {
        return { ok: false, httpStatus: res.status, message: refreshed.message };
      }
      const nextSession = decryptAdvancedSession(server);
      if (nextSession) {
        const nextJar = await restoreCookieJar(nextSession, baseUrl);
        const retryRes = await fetchWithJarAndSsrf({
          url: targetUrl,
          method: 'POST',
          jar: nextJar,
          origin: nextSession.origin || new URL(baseUrl).origin,
          headers: {
            'Content-Type': 'application/json',
            ...(nextSession.extraHeaders || {}),
            ...(nextSession.bearerToken ? { Authorization: `Bearer ${nextSession.bearerToken}` } : {}),
          },
          body: JSON.stringify(bodyObj),
          proxyUrl,
          userAgent: nextSession.userAgent,
        });
        if (retryRes.ok) {
          const obj = (retryRes.json && typeof retryRes.json === 'object' ? retryRes.json : {}) as Record<string, unknown>;
          return {
            ok: true,
            httpStatus: retryRes.status,
            username: typeof obj.username === 'string' ? obj.username : undefined,
            password: typeof obj.password === 'string' ? obj.password : undefined,
            message: `Operação "${action}" executada via Estágio 3 (sessão renovada).`,
            raw: scrubPayloadForDiagnostic(retryRes.json),
          };
        }
      }
      return { ok: false, httpStatus: res.status, message: `Painel rejeitou operação "${action}" (HTTP ${res.status}).` };
    }

    if (!res.ok) {
      return {
        ok: false,
        httpStatus: res.status,
        message: `Erro HTTP ${res.status} ao executar "${action}" via receita em cache.`,
      };
    }

    const obj = (res.json && typeof res.json === 'object' ? res.json : {}) as Record<string, unknown>;
    return {
      ok: true,
      httpStatus: res.status,
      username: typeof obj.username === 'string' ? obj.username : undefined,
      password: typeof obj.password === 'string' ? obj.password : undefined,
      message: `Operação "${action}" executada via Estágio 3 (Receita em Cache).`,
      raw: scrubPayloadForDiagnostic(res.json),
    };
  } catch (err) {
    return {
      ok: false,
      httpStatus: null,
      message: err instanceof Error ? err.message : `Erro ao executar "${action}".`,
    };
  }
}

interface ExtractedTrialData {
  username?: string;
  password?: string;
  dnsUrl?: string;
  expiresAt?: string;
}

function extractTrialCredentialsFromUnknownPayload(payload: unknown, depth = 0): ExtractedTrialData {
  if (!payload || typeof payload !== 'object' || depth > 3) return {};
  if (Array.isArray(payload)) {
    for (const item of payload.slice(0, 5)) {
      const found = extractTrialCredentialsFromUnknownPayload(item, depth + 1);
      if (found.username && found.password) return found;
    }
    return {};
  }

  const obj = payload as Record<string, unknown>;
  const pickStr = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    }
    return undefined;
  };

  let username = pickStr('username', 'usuario', 'login', 'user', 'line_user', 'test_username');
  let password = pickStr('password', 'senha', 'pass', 'test_password');
  let dnsUrl = pickStr('dns', 'url', 'server_url', 'serverUrl', 'host', 'domain', 'servidor', 'server');
  let expiresAt = pickStr('expires_at', 'expiresAt', 'exp_date', 'vencimento', 'validade', 'expire_date');

  for (const nestedKey of ['data', 'user', 'cliente', 'account', 'test', 'trial', 'result', 'line']) {
    const nested = obj[nestedKey];
    if (nested && typeof nested === 'object') {
      const sub = extractTrialCredentialsFromUnknownPayload(nested, depth + 1);
      if (!username && sub.username) username = sub.username;
      if (!password && sub.password) password = sub.password;
      if (!dnsUrl && sub.dnsUrl) dnsUrl = sub.dnsUrl;
      if (!expiresAt && sub.expiresAt) expiresAt = sub.expiresAt;
    }
  }

  return { username, password, dnsUrl, expiresAt };
}

interface QuickTestBrowserPlan {
  stepType: 'NAVIGATE_OR_CLICK' | 'SUBMIT_TRIAL_FORM' | 'ALREADY_CREATED';
  navSelector?: string;
  triggerSelector?: string;
  packageSelectSelector?: string;
  packageOptionValue?: string;
  usernameInputSelector?: string;
  passwordInputSelector?: string;
  submitSelector?: string;
  extractedUsername?: string;
  extractedPassword?: string;
  extractedDnsUrl?: string;
  extractedExpiresAt?: string;
}

async function askGeminiForQuickTestBrowserPlan(params: {
  tenantId: string;
  currentUrl: string;
  packageId?: string;
  interactiveDomSummary: string;
}): Promise<QuickTestBrowserPlan | null> {
  const apiKey = resolveGeminiApiKey(params.tenantId);
  if (!apiKey || !params.interactiveDomSummary.trim()) return null;

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const prompt = [
    `URL atual do painel IPTV autenticado: ${params.currentUrl}`,
    params.packageId
      ? `ID/Nome de pacote preferencial para o teste: ${params.packageId}`
      : 'Nenhum pacote específico obrigatório (use o plano de teste rápido padrão do painel).',
    'Analise o resumo de elementos interativos (links, botões, menus, formulários, selects) e texto visível abaixo e retorne em JSON estrito:',
    '- stepType: ALREADY_CREATED se usuário/senha do teste já estiverem visíveis na tela; NAVIGATE_OR_CLICK se houver menu/botão de "Teste Rápido / Gerar Teste / Criar Teste / Trial"; SUBMIT_TRIAL_FORM se houver formulário aberto aguardando preenchimento/envio.',
    '- navSelector: seletor CSS do link/aba do menu para ir até a área de testes (se ainda não estiver nela).',
    '- triggerSelector: seletor CSS do botão/link que gera o teste rápido ou abre o formulário de teste.',
    '- packageSelectSelector e packageOptionValue: se houver <select> de pacote/plano na tela.',
    '- usernameInputSelector, passwordInputSelector, submitSelector: se houver formulário de criação exigindo envio.',
    '- extractedUsername, extractedPassword, extractedDnsUrl, extractedExpiresAt: caso stepType seja ALREADY_CREATED.',
    '',
    'ELEMENTOS DO PAINEL:',
    params.interactiveDomSummary.slice(0, 12_000),
  ].join('\n');

  try {
    const response = await withStageTimeout(
      ai.models.generateContent({
        model: GEMINI_SELECTOR_MODEL,
        contents: prompt,
        config: {
          systemInstruction: IPTV_SPECIALIST_SYSTEM_INSTRUCTION,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              stepType: {
                type: Type.STRING,
                enum: ['NAVIGATE_OR_CLICK', 'SUBMIT_TRIAL_FORM', 'ALREADY_CREATED'],
              },
              navSelector: { type: Type.STRING },
              triggerSelector: { type: Type.STRING },
              packageSelectSelector: { type: Type.STRING },
              packageOptionValue: { type: Type.STRING },
              usernameInputSelector: { type: Type.STRING },
              passwordInputSelector: { type: Type.STRING },
              submitSelector: { type: Type.STRING },
              extractedUsername: { type: Type.STRING },
              extractedPassword: { type: Type.STRING },
              extractedDnsUrl: { type: Type.STRING },
              extractedExpiresAt: { type: Type.STRING },
            },
            required: ['stepType'],
          },
        },
      }),
      9_000,
      'Timeout ao consultar Gemini 3.1 para localizar geração de teste rápido no painel.',
    );

    const text = (response.text || '').trim();
    if (!text) return null;
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const stepRaw = String(parsed.stepType || '');
    const stepType: QuickTestBrowserPlan['stepType'] =
      stepRaw === 'ALREADY_CREATED' || stepRaw === 'SUBMIT_TRIAL_FORM'
        ? stepRaw
        : 'NAVIGATE_OR_CLICK';

    const optStr = (val: unknown): string | undefined =>
      typeof val === 'string' && val.trim() ? val.trim() : undefined;

    return {
      stepType,
      navSelector: optStr(parsed.navSelector),
      triggerSelector: optStr(parsed.triggerSelector),
      packageSelectSelector: optStr(parsed.packageSelectSelector),
      packageOptionValue: optStr(parsed.packageOptionValue),
      usernameInputSelector: optStr(parsed.usernameInputSelector),
      passwordInputSelector: optStr(parsed.passwordInputSelector),
      submitSelector: optStr(parsed.submitSelector),
      extractedUsername: optStr(parsed.extractedUsername),
      extractedPassword: optStr(parsed.extractedPassword),
      extractedDnsUrl: optStr(parsed.extractedDnsUrl),
      extractedExpiresAt: optStr(parsed.extractedExpiresAt),
    };
  } catch {
    return null;
  }
}

async function askGeminiToExtractTrialCredentialsFromText(params: {
  tenantId: string;
  baseUrl: string;
  pageText: string;
}): Promise<ExtractedTrialData | null> {
  const cleanText = params.pageText.trim();
  if (!cleanText) return null;

  const userMatch = cleanText.match(
    /(?:usu[aá]rio|username|login|user)\s*[:\-]\s*([a-zA-Z0-9_.-]{3,40})/i,
  );
  const passMatch = cleanText.match(
    /(?:senha|password|pass)\s*[:\-]\s*([^\s\n\r]{3,40})/i,
  );
  const urlMatch = cleanText.match(/(https?:\/\/[^\s"'<>]+)/i);
  const expMatch = cleanText.match(
    /(?:validade|vencimento|expira(?:\s*em)?|expires?)\s*[:\-]\s*([^\n\r]{4,40})/i,
  );

  if (userMatch?.[1] && passMatch?.[1]) {
    return {
      username: userMatch[1].trim(),
      password: passMatch[1].trim(),
      dnsUrl: urlMatch?.[1]?.trim() || params.baseUrl,
      expiresAt: expMatch?.[1]?.trim(),
    };
  }

  const apiKey = resolveGeminiApiKey(params.tenantId);
  if (!apiKey) return null;

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  try {
    const response = await withStageTimeout(
      ai.models.generateContent({
        model: GEMINI_SELECTOR_MODEL,
        contents: [
          `Extraia em JSON estrito as credenciais do usuário de teste recém-gerado no texto abaixo do painel (${params.baseUrl}).`,
          'Se não houver usuário e senha gerados com clareza, deixe username e password vazios.',
          '',
          cleanText.slice(0, 6_000),
        ].join('\n'),
        config: {
          systemInstruction: IPTV_SPECIALIST_SYSTEM_INSTRUCTION,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              found: { type: Type.BOOLEAN },
              username: { type: Type.STRING },
              password: { type: Type.STRING },
              dnsUrl: { type: Type.STRING },
              expiresAt: { type: Type.STRING },
            },
            required: ['found'],
          },
        },
      }),
      8_000,
      'Timeout ao extrair dados do teste gerado via Gemini 3.1.',
    );
    const raw = (response.text || '').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      found?: boolean;
      username?: string;
      password?: string;
      dnsUrl?: string;
      expiresAt?: string;
    };
    if (!parsed.found || !parsed.username?.trim() || !parsed.password?.trim()) {
      return null;
    }
    return {
      username: parsed.username.trim(),
      password: parsed.password.trim(),
      dnsUrl: parsed.dnsUrl?.trim() || params.baseUrl,
      expiresAt: parsed.expiresAt?.trim(),
    };
  } catch {
    return null;
  }
}

export async function generateQuickTestViaAiAndRemoteBrowser(
  server: ServerRecord,
  options?: { actionName?: string; packageId?: string },
): Promise<PanelCallResult> {
  const baseUrl = String(server.url || '').trim().replace(/\/+$/, '');
  const ssrf = await validatePublicHttpsUrl(baseUrl);
  if (!ssrf.valid || !ssrf.normalizedUrl) {
    return {
      ok: false,
      httpStatus: 400,
      message: ssrf.error || 'URL bloqueada pela proteção SSRF.',
    };
  }

  const origin = new URL(ssrf.normalizedUrl).origin;
  const generatedUser = `teste_${crypto.randomBytes(3).toString('hex')}`;
  const generatedPass = crypto.randomBytes(4).toString('hex');
  const defaultExpiresAt = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();

  // 1) Fast HTTP Stage 3 probe on common trial endpoints if an authenticated session exists
  const ctx = await ensureValidAdvancedContext(server).catch(() => ({
    ok: false as const,
    session: undefined,
    recipe: undefined,
    error: undefined,
  }));

  if (ctx.ok && ctx.session) {
    const jar = await restoreCookieJar(ctx.session, baseUrl);
    const proxyUrl = resolveServerProxyUrl(server);
    const authHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(ctx.session.extraHeaders || {}),
      ...(ctx.session.bearerToken ? { Authorization: `Bearer ${ctx.session.bearerToken}` } : {}),
    };
    const httpTrialCandidates = Array.from(
      new Set(
        [
          ctx.recipe?.createTestEndpoint,
          `${origin}/api/quick-test`,
          `${origin}/api/tests`,
          `${origin}/api/trials`,
          `${origin}/api/lines/trial`,
          `${origin}/api/test`,
        ].filter((u): u is string => Boolean(u)),
      ),
    );

    for (const candidateEp of httpTrialCandidates) {
      try {
        const res = await fetchWithJarAndSsrf({
          url: candidateEp,
          method: 'POST',
          jar,
          origin,
          headers: authHeaders,
          body: JSON.stringify({
            username: generatedUser,
            password: generatedPass,
            test_username: generatedUser,
            test_password: generatedPass,
            durationHours: 4,
            ...(options?.packageId ? { package_id: options.packageId, plan_id: options.packageId } : {}),
          }),
          proxyUrl,
          userAgent: ctx.session.userAgent,
        });
        if (res.ok && res.json !== null) {
          const extracted = extractTrialCredentialsFromUnknownPayload(res.json);
          if (extracted.username && extracted.password) {
            return {
              ok: true,
              httpStatus: res.status,
              actionUsed: maskUrlForDiagnostic(candidateEp),
              username: extracted.username,
              password: extracted.password,
              newExpiresAt: extracted.expiresAt || defaultExpiresAt,
              raw: scrubPayloadForDiagnostic(res.json),
              message: 'Teste rápido gerado via sessão inteligente.',
            };
          }
        }
      } catch {
        // try next endpoint
      }
    }
  }

  // 2) Remote Browser (puppeteer-core) / Local Browser + Gemini 3.1 Flash Lite crawler
  const remoteWsUrl = resolveRemoteBrowserWsEndpoint(server);
  const ramStatus = checkRamForHeadlessBrowser();
  if (!remoteWsUrl && !ramStatus.allowed) {
    return {
      ok: false,
      httpStatus: 503,
      message:
        ramStatus.reason ||
        'Memória RAM insuficiente e nenhum Navegador Remoto global configurado.',
    };
  }

  let runtime: Awaited<ReturnType<typeof loadOptionalBrowserRuntime>> = null;
  try {
    runtime = await loadOptionalBrowserRuntime(remoteWsUrl);
  } catch (err) {
    return {
      ok: false,
      httpStatus: 400,
      message: err instanceof Error ? err.message : 'Endpoint de navegador remoto inválido.',
    };
  }

  if (!runtime) {
    return {
      ok: false,
      httpStatus: 501,
      message: 'Nenhum navegador disponível para executar o fallback com IA.',
    };
  }

  const panelUser = decryptSecret(server.credentials.usernameEnc).trim();
  const panelPass = decryptSecret(server.credentials.passwordEnc).trim();

  return runWithBrowserMutex(async () => {
    const refs: {
      browser: DynamicBrowserLike | null;
      context: DynamicContextLike | null;
      page: DynamicPageLike | null;
    } = { browser: null, context: null, page: null };

    try {
      return await withStageTimeout(
        (async (): Promise<PanelCallResult> => {
          refs.browser = await runtime!.launch();
          if (refs.browser.newContext) {
            refs.context = await refs.browser.newContext({
              userAgent: CHROME_STEALTH_UA,
              locale: 'pt-BR',
              viewport: { width: 1280, height: 720 },
              ignoreHTTPSErrors: false,
            });
            refs.page = await refs.context.newPage();
          } else if (refs.browser.newPage) {
            refs.page = await refs.browser.newPage();
            if (refs.page.setUserAgent) {
              await refs.page.setUserAgent(CHROME_STEALTH_UA);
            }
          }

          const page = refs.page;
          if (!page) {
            return { ok: false, httpStatus: 500, message: 'Não foi possível abrir aba no navegador.' };
          }

          if (page.setRequestInterception && page.on) {
            await page.setRequestInterception(true);
            page.on('request', async (req: any) => {
              try {
                const rt = String(req.resourceType?.() || '');
                const reqUrl = String(req.url?.() || '');
                if (rt === 'image' || rt === 'media' || rt === 'font' || rt === 'stylesheet') {
                  await req.abort();
                  return;
                }
                const reqSsrf = await validatePublicHttpsUrl(reqUrl);
                if (!reqSsrf.valid) {
                  await req.abort();
                  return;
                }
                await req.continue();
              } catch {
                await req.abort().catch(() => undefined);
              }
            });
          }

          const trialCapture: {
            trial: ExtractedTrialData | null;
            raw: unknown;
            endpoint: { url: string; method: 'GET' | 'POST' } | null;
          } = {
            trial: null,
            raw: null,
            endpoint: null,
          };

          if (page.on) {
            page.on('response', async (res: any) => {
              try {
                const url = String(res.url?.() || '');
                const status = Number(res.status?.() || 0);
                const headers = typeof res.headers === 'function' ? res.headers() : {};
                const ct = String(headers['content-type'] || headers['Content-Type'] || '').toLowerCase();
                if (
                  url.startsWith(origin) &&
                  status >= 200 &&
                  status < 300 &&
                  (ct.includes('application/json') || url.includes('/api/') || url.includes('manager-api'))
                ) {
                  const body = await res.json().catch(() => null);
                  if (body) {
                    const ext = extractTrialCredentialsFromUnknownPayload(body);
                    if (ext.username && ext.password) {
                      trialCapture.trial = ext;
                      trialCapture.raw = body;
                      const m = String(res.request?.()?.method?.() || 'POST').toUpperCase();
                      trialCapture.endpoint = {
                        url,
                        method: m === 'GET' ? 'GET' : 'POST',
                      };
                    }
                  }
                }
              } catch {
                // ignore
              }
            });
          }

          await page.goto(ssrf.normalizedUrl!, {
            waitUntil: 'domcontentloaded',
            timeout: BROWSER_NAV_TIMEOUT_MS,
          });
          await humanPause(700, 1100);

          // Wait up to 10s for Cloudflare automatic JS verification
          for (let cf = 0; cf < 4; cf += 1) {
            const html = await page.content().catch(() => '');
            if (!isCloudflareOrWafChallenge(200, html)) break;
            await humanPause(2300, 2600);
          }

          // Restore saved session storage if available
          const savedSession = decryptAdvancedSession(server);
          if (savedSession && (savedSession.localStorageData || savedSession.sessionStorageData)) {
            await page
              .evaluate(
                (ls: Record<string, string> | undefined, ss: Record<string, string> | undefined) => {
                  if (ls) {
                    for (const [k, v] of Object.entries(ls)) {
                      try {
                        window.localStorage.setItem(k, v);
                      } catch {
                        // ignore
                      }
                    }
                  }
                  if (ss) {
                    for (const [k, v] of Object.entries(ss)) {
                      try {
                        window.sessionStorage.setItem(k, v);
                      } catch {
                        // ignore
                      }
                    }
                  }
                },
                savedSession.localStorageData,
                savedSession.sessionStorageData,
              )
              .catch(() => undefined);
            await page.goto(ssrf.normalizedUrl!, {
              waitUntil: 'domcontentloaded',
              timeout: BROWSER_NAV_TIMEOUT_MS,
            });
            await humanPause(800, 1200);
          }

          // Authenticate if currently on login screen
          const hasLoginForm = await page
            .evaluate(() => Boolean(document.querySelector('input[type="password"]')))
            .catch(() => false);
          if (hasLoginForm) {
            if (!panelUser || !panelPass) {
              return {
                ok: false,
                httpStatus: 401,
                message: 'Credenciais do painel ausentes para autenticação automática.',
              };
            }
            const loginHtml = await page.content().catch(() => '');
            const aiLogin = await askGeminiIptvBrainForLogin(
              server.tenantId,
              buildSimplifiedFormHtml(loginHtml),
              page.url(),
            );
            const domLogin: LoginFormSelectors | null = await page
              .evaluate(() => {
                const pwd = document.querySelector<HTMLInputElement>('input[type="password"]');
                if (!pwd) return null;
                const form = pwd.closest('form') || document;
                const userEl = Array.from(
                  form.querySelectorAll<HTMLInputElement>(
                    'input[type="text"], input[type="email"], input[name*="user"], input[name*="login"], input[name*="email"], input:not([type])',
                  ),
                ).find((el) => el !== pwd && el.type !== 'hidden' && el.type !== 'checkbox');
                const subEl = form.querySelector<HTMLElement>(
                  'button[type="submit"], input[type="submit"], button:not([type="button"])',
                );
                const sel = (el: Element | null | undefined): string | null => {
                  if (!el) return null;
                  if (el.id) return `#${CSS.escape(el.id)}`;
                  const name = el.getAttribute('name');
                  if (name) return `${el.tagName.toLowerCase()}[name="${name.replace(/"/g, '\\"')}"]`;
                  const t = el.getAttribute('type');
                  if (t) return `${el.tagName.toLowerCase()}[type="${t}"]`;
                  return el.tagName.toLowerCase();
                };
                const u = sel(userEl);
                const p = sel(pwd);
                const s = sel(subEl);
                return u && p && s ? { usernameInput: u, passwordInput: p, submitButton: s } : null;
              })
              .catch(() => null);

            const loginSel = aiLogin?.selectors || domLogin;
            if (!loginSel) {
              return {
                ok: false,
                httpStatus: 422,
                message: 'Formulário de login não identificado pelo fallback IA.',
              };
            }
            if (page.fill) {
              await page.fill(loginSel.usernameInput, panelUser);
              await page.fill(loginSel.passwordInput, panelPass);
            } else if (page.type) {
              await page.type(loginSel.usernameInput, panelUser, { delay: 20 });
              await page.type(loginSel.passwordInput, panelPass, { delay: 20 });
            }
            await humanPause(400, 700);
            await page.click(loginSel.submitButton);
            if (page.waitForLoadState) {
              await page.waitForLoadState('networkidle', { timeout: 7_000 }).catch(() => undefined);
            }
            await humanPause(1500, 2200);
          }

          const collectInteractiveSummary = async (): Promise<string> =>
            page
              .evaluate(() => {
                const buildSel = (el: Element): string => {
                  if (el.id) return `#${CSS.escape(el.id)}`;
                  const name = el.getAttribute('name');
                  if (name) return `${el.tagName.toLowerCase()}[name="${name.replace(/"/g, '\\"')}"]`;
                  const href = el.getAttribute('href');
                  if (href && href !== '#' && !href.startsWith('javascript:')) {
                    return `a[href="${href.replace(/"/g, '\\"')}"]`;
                  }
                  const dataTest = el.getAttribute('data-testid') || el.getAttribute('data-action');
                  if (dataTest) {
                    const attr = el.hasAttribute('data-testid') ? 'data-testid' : 'data-action';
                    return `[${attr}="${dataTest.replace(/"/g, '\\"')}"]`;
                  }
                  const cls = Array.from(el.classList).slice(0, 2).join('.');
                  return cls ? `${el.tagName.toLowerCase()}.${cls}` : el.tagName.toLowerCase();
                };

                const items: string[] = [];
                const els = document.querySelectorAll('a, button, [role="button"], input, select, form');
                for (const el of Array.from(els).slice(0, 140)) {
                  const tag = el.tagName.toLowerCase();
                  const sel = buildSel(el);
                  const text = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
                  const href = el.getAttribute('href') || '';
                  const type = el.getAttribute('type') || '';
                  if (tag === 'select') {
                    const opts = Array.from(el.querySelectorAll('option'))
                      .slice(0, 10)
                      .map((o) => `${o.value}:${(o.textContent || '').trim().slice(0, 30)}`)
                      .join('|');
                    items.push(`<select sel="${sel}" opts="${opts}">`);
                  } else {
                    items.push(`<${tag} sel="${sel}" type="${type}" href="${href}">${text}</${tag}>`);
                  }
                }
                const bodySnippet = (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 2000);
                return `TEXTO_VISIVEL: ${bodySnippet}\n\nELEMENTOS:\n${items.join('\n')}`;
              })
              .catch(() => '');

          // Up to 2 navigation/trigger rounds guided by Gemini 3.1 Flash Lite
          for (let round = 0; round < 2 && !trialCapture.trial; round += 1) {
            const summary = await collectInteractiveSummary();
            const plan = await askGeminiForQuickTestBrowserPlan({
              tenantId: server.tenantId,
              currentUrl: page.url(),
              packageId: options?.packageId,
              interactiveDomSummary: summary,
            });
            if (!plan) break;

            if (
              plan.stepType === 'ALREADY_CREATED' &&
              plan.extractedUsername &&
              plan.extractedPassword
            ) {
              trialCapture.trial = {
                username: plan.extractedUsername,
                password: plan.extractedPassword,
                dnsUrl: plan.extractedDnsUrl || baseUrl,
                expiresAt: plan.extractedExpiresAt,
              };
              break;
            }

            if (plan.navSelector && !plan.triggerSelector && !plan.submitSelector) {
              await page.click(plan.navSelector).catch(() => undefined);
              await humanPause(1400, 2000);
              continue;
            }

            if (plan.navSelector && plan.triggerSelector) {
              const hasTrigger = await page
                .evaluate((s: string) => Boolean(document.querySelector(s)), plan.triggerSelector)
                .catch(() => false);
              if (!hasTrigger) {
                await page.click(plan.navSelector).catch(() => undefined);
                await humanPause(1400, 2000);
              }
            }

            if (plan.packageSelectSelector && (plan.packageOptionValue || options?.packageId)) {
              const targetOpt = plan.packageOptionValue || options?.packageId || '';
              await page
                .evaluate(
                  (sel: string, val: string) => {
                    const el = document.querySelector<HTMLSelectElement>(sel);
                    if (!el) return;
                    const match = Array.from(el.options).find(
                      (o) =>
                        o.value === val ||
                        (o.textContent || '').toLowerCase().includes(val.toLowerCase()),
                    );
                    if (match) {
                      el.value = match.value;
                      el.dispatchEvent(new Event('change', { bubbles: true }));
                    }
                  },
                  plan.packageSelectSelector,
                  targetOpt,
                )
                .catch(() => undefined);
            }

            if (plan.usernameInputSelector) {
              if (page.fill) await page.fill(plan.usernameInputSelector, generatedUser).catch(() => undefined);
              else if (page.type) await page.type(plan.usernameInputSelector, generatedUser, { delay: 15 }).catch(() => undefined);
            }
            if (plan.passwordInputSelector) {
              if (page.fill) await page.fill(plan.passwordInputSelector, generatedPass).catch(() => undefined);
              else if (page.type) await page.type(plan.passwordInputSelector, generatedPass, { delay: 15 }).catch(() => undefined);
            }

            const actionSel = plan.submitSelector || plan.triggerSelector;
            if (actionSel) {
              await page.click(actionSel).catch(() => undefined);
              if (page.waitForLoadState) {
                await page.waitForLoadState('networkidle', { timeout: 6_000 }).catch(() => undefined);
              }
              await humanPause(1800, 2500);
            }

            if (trialCapture.trial) break;

            const postClickText = await page
              .evaluate(() => (document.body?.innerText || '').slice(0, 6000))
              .catch(() => '');
            const textExtracted = await askGeminiToExtractTrialCredentialsFromText({
              tenantId: server.tenantId,
              baseUrl,
              pageText: postClickText,
            });
            if (textExtracted?.username && textExtracted?.password) {
              trialCapture.trial = textExtracted;
              break;
            }
          }

          if (trialCapture.trial && trialCapture.trial.username && trialCapture.trial.password) {
            if (trialCapture.endpoint) {
              const currentRecipe = decryptLearnedRecipe(server);
              if (currentRecipe) {
                const updatedRecipe: LearnedRecipeData = {
                  ...currentRecipe,
                  createTestEndpoint: trialCapture.endpoint.url,
                  createTestMethod: trialCapture.endpoint.method,
                  usedGemini: true,
                  updatedAt: new Date().toISOString(),
                };
                server.learnedRecipeEnc = encryptSecret(JSON.stringify(updatedRecipe));
                persistStore();
              }
            }
            return {
              ok: true,
              httpStatus: 200,
              actionUsed: 'GEMINI_REMOTE_BROWSER_TRIAL',
              username: trialCapture.trial.username,
              password: trialCapture.trial.password,
              newExpiresAt: trialCapture.trial.expiresAt || defaultExpiresAt,
              raw: scrubPayloadForDiagnostic(
                trialCapture.raw || {
                  username: trialCapture.trial.username,
                  password: trialCapture.trial.password,
                  url: trialCapture.trial.dnsUrl || baseUrl,
                  expiresAt: trialCapture.trial.expiresAt || defaultExpiresAt,
                },
              ),
              message: 'Teste rápido gerado via Gemini 3.1 + Navegador Remoto.',
            };
          }

          return {
            ok: false,
            httpStatus: 502,
            message: 'Não foi possível localizar ou gerar um teste rápido neste painel via IA + Navegador Remoto.',
          };
        })(),
        32_000,
        'Timeout ao gerar teste rápido via IA + Navegador Remoto.',
      );
    } catch (err) {
      return {
        ok: false,
        httpStatus: 500,
        message: err instanceof Error ? err.message : 'Erro ao gerar teste rápido via Navegador Remoto.',
      };
    } finally {
      if (refs.page?.close) await refs.page.close().catch(() => undefined);
      if (refs.context?.close) await refs.context.close().catch(() => undefined);
      if (refs.browser?.close) {
        await refs.browser.close().catch(() => {
          if (refs.browser?.disconnect) return refs.browser.disconnect();
          return undefined;
        });
      }
    }
  });
}

export class AdvancedAiPanelAdapter implements PanelAdapter {
  readonly mode = 'WEB_SESSION' as const;

  async testarConexao(server: ServerRecord): Promise<AdvancedConnectionTestResult> {
    return runAdvancedCascadeConnection(server);
  }

  async testConnection(server: ServerRecord): Promise<PanelCallResult> {
    return this.testarConexao(server);
  }

  async listarClientesCompletos(server: ServerRecord): Promise<ExternalClientsFullResult> {
    const batch = await this.fetchCustomersBatch(server, { page: 1, limit: 200 });
    return {
      ok: batch.ok,
      statusText: batch.statusText,
      customers: batch.customers,
      batchesProcessed: 1,
      creditsRemaining: batch.creditsRemaining,
      rawSample: batch.rawSample,
    };
  }

  async fetchCustomersBatch(
    server: ServerRecord,
    _params: { page: number; limit: number; actionHint?: string },
  ): Promise<CustomersBatchResult> {
    const ctx = await ensureValidAdvancedContext(server);
    if (!ctx.ok || !ctx.session || !ctx.recipe) {
      return {
        ok: false,
        statusText: ctx.error || 'Falha ao autenticar no Modo Avançado.',
        customers: [],
        rawSample: {},
      };
    }

    const baseUrl = server.url.trim().replace(/\/+$/, '');
    const jar = await restoreCookieJar(ctx.session, baseUrl);
    const username = decryptSecret(server.credentials.usernameEnc).trim();
    const password = decryptSecret(server.credentials.passwordEnc).trim();
    const proxyUrl = resolveServerProxyUrl(server);

    const discovered = await discoverClientEndpointWithSession({
      baseUrl,
      origin: ctx.session.origin || new URL(baseUrl).origin,
      jar,
      bearerToken: ctx.session.bearerToken,
      preferredEndpoint: ctx.recipe.listClientsEndpoint,
      username,
      password,
      proxyUrl,
      userAgent: ctx.session.userAgent,
      extraHeaders: ctx.session.extraHeaders,
    });

    if (discovered.endpoint) {
      return {
        ok: true,
        statusText: 'Clientes sincronizados via Estágio 3 (Sessão em Cache)',
        actionUsed: 'ADVANCED_AI_CACHED',
        customers: discovered.customers,
        totalPages: 1,
        totalCount: discovered.customers.length,
        pagesConsulted: 1,
        isConfirmedEmptyList: discovered.customers.length === 0,
        creditsRemaining: discovered.creditsRemaining,
        detectedFields: discovered.detectedFields,
        rawSample: discovered.rawSample ?? {},
      };
    }

    return {
      ok: false,
      statusText: 'Sessão válida, porém endpoint de listagem de clientes ainda não mapeado para este painel.',
      customers: [],
      rawSample: {},
    };
  }

  async fetchPlans(server: ServerRecord): Promise<PlansFetchResult> {
    const ctx = await ensureValidAdvancedContext(server);
    if (!ctx.ok || !ctx.session) {
      return { ok: false, statusText: ctx.error || 'Sessão indisponível.', plans: [], rawSample: {} };
    }

    const baseUrl = server.url.trim().replace(/\/+$/, '');
    const jar = await restoreCookieJar(ctx.session, baseUrl);
    const proxyUrl = resolveServerProxyUrl(server);
    const authHeaders: Record<string, string> = {
      ...(ctx.session.extraHeaders || {}),
      ...(ctx.session.bearerToken ? { Authorization: `Bearer ${ctx.session.bearerToken}` } : {}),
    };

    for (const ep of [ctx.recipe?.plansEndpoint, `${baseUrl}/api/plans`, `${baseUrl}/store/config`].filter(
      (v): v is string => Boolean(v),
    )) {
      try {
        const res = await fetchWithJarAndSsrf({
          url: ep,
          method: 'GET',
          jar,
          origin: ctx.session.origin || new URL(baseUrl).origin,
          headers: authHeaders,
          proxyUrl,
          userAgent: ctx.session.userAgent,
        });
        if (!res.ok) continue;
        if (res.json !== null) {
          const parsed = parsePlans(res.json);
          if (parsed.length > 0) {
            return {
              ok: true,
              statusText: 'Planos obtidos via Estágio 3',
              plans: parsed,
              rawSample: scrubPayloadForDiagnostic(res.json),
            };
          }
        } else if (res.text) {
          const htmlPlans = parseHtmlPlans(res.text);
          if (htmlPlans.length > 0) {
            return {
              ok: true,
              statusText: 'Planos obtidos via HTML em cache',
              plans: htmlPlans,
              rawSample: { htmlPlans: htmlPlans.length },
            };
          }
        }
      } catch {
        // try next
      }
    }

    return { ok: true, statusText: 'Nenhum plano externo retornado', plans: [], rawSample: {} };
  }

  async createQuickTest(
    server: ServerRecord,
    options?: { actionName?: string; packageId?: string },
  ): Promise<PanelCallResult> {
    const testUsername = `teste_${crypto.randomBytes(3).toString('hex')}`;
    const testPassword = crypto.randomBytes(4).toString('hex');
    const existingRecipe = decryptLearnedRecipe(server);

    if (existingRecipe?.createTestEndpoint || existingRecipe?.authMethod === 'MANAGER_API') {
      const res = await executeRecipeMutation(server, 'create_test', {
        test_username: testUsername,
        test_password: testPassword,
        actionName: options?.actionName || 'create_test',
        package_id: options?.packageId || undefined,
      });
      if (res.ok) {
        return {
          ...res,
          username: res.username || testUsername,
          password: res.password || testPassword,
        };
      }
    }

    return generateQuickTestViaAiAndRemoteBrowser(server, options);
  }

  async renovarCliente(
    server: ServerRecord,
    externalId: string | null | undefined,
    dias: number,
    username = '',
  ): Promise<PanelCallResult> {
    return this.renewCustomer(server, { externalId, username, days: dias });
  }

  async renewCustomer(
    server: ServerRecord,
    params: { externalId?: string | null; username: string; days: number },
  ): Promise<PanelCallResult> {
    return executeRecipeMutation(server, 'renew', {
      customer_id: params.externalId || undefined,
      target_username: params.username,
      days: params.days,
    });
  }

  async blockCustomer(
    server: ServerRecord,
    params: { externalId?: string | null; username: string; unblock: boolean },
  ): Promise<PanelCallResult> {
    return executeRecipeMutation(server, params.unblock ? 'unblock' : 'block', {
      customer_id: params.externalId || undefined,
      target_username: params.username,
      unblock: params.unblock,
    });
  }

  async excluirCliente(
    server: ServerRecord,
    externalId: string | null | undefined,
    username = '',
  ): Promise<PanelCallResult> {
    return this.deleteCustomer(server, { externalId, username });
  }

  async deleteCustomer(
    server: ServerRecord,
    params: { externalId?: string | null; username: string },
  ): Promise<PanelCallResult> {
    return executeRecipeMutation(server, 'delete', {
      customer_id: params.externalId || undefined,
      target_username: params.username,
    });
  }
}
