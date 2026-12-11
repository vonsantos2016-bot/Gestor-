import fs from 'node:fs';
import path from 'node:path';
import * as cheerio from 'cheerio';
import { CookieJar } from 'tough-cookie';
import { decryptSecret, encryptSecret } from '../crypto.ts';
import {
  extractTokenFromLoginResponse,
  logExternalPanelHttpError,
  maskSecretForDiagnostic,
  maskUrlForDiagnostic,
  normalizeOptionalRoutePath,
  normalizeTokenValue,
  resolveCandidateEndpoint,
} from '../panelAuthHelpers.ts';
import { validatePublicHttpsUrl } from '../ssrf.ts';
import { persistStore } from '../store.ts';
import type { ServerRecord } from '../types.ts';
import {
  extractCreditsFromHtml,
  extractCreditsFromJson,
  getByDotPath,
  parseCustomersWithMapping,
  parseFlexibleExpiry,
  parseHtmlCustomers,
  parseHtmlPlans,
  parsePlans,
  scrubPayloadForDiagnostic,
} from './xuiParser.ts';
import type { ParsedExternalCustomer, ParsedExternalPlan } from './xuiParser.ts';
import { AsyncLocalStorage } from 'node:async_hooks';

export const RPA_HTTP_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface ProbedEndpointDetail {
  url: string;
  method: string;
  status: number | null;
  contentType: string;
}

export interface CapturedJsonEntry {
  url: string;
  maskedUrl: string;
  status: number;
  data: unknown;
}

export interface TestedEndpointSummary {
  url: string;
  method: string;
  status: number | null;
  contentType: string;
  jsonPreview?: unknown;
  bodySnippet?: string;
}

export interface RpaTechnicalLog {
  authStatus: 'AUTHENTICATED' | 'REAUTHENTICATED' | 'FAILED' | 'CLOUDFLARE_BLOCKED';
  connectionStatus: 'CONNECTED' | 'RATE_LIMITED' | 'UNAUTHORIZED' | 'ERROR';
  endpointUsed: string;
  httpStatus: number | null;
  responseTimeMs: number;
  recordsReceived: number;
  pagesConsulted: number;
  isConfirmedEmptyList: boolean;
  failureReason: string | null;
}

export interface DataTableColumnDef {
  data: string;
  name: string;
  searchable: boolean;
  orderable: boolean;
}

export interface ExtractedDataTableConfig {
  ajaxUrl: string;
  method: 'GET' | 'POST';
  columns: DataTableColumnDef[];
  orderColumn: number;
  orderDir: 'asc' | 'desc';
  pageLength: number;
}

export interface LightweightRpaDiagnosticInfo {
  engine: 'HTTP_LIGHTWEIGHT_RPA';
  currentUrl: string;
  clientsTargetUrl: string;
  configTargetUrl: string;
  visibleText: string;
  clientsHtmlPreview?: string;
  configHtmlPreview?: string;
  capturedTokenMasked?: string | null;
  cookiesObtained?: string[];
  csrfToken?: string | null;
  extractedJsEndpoints?: string[];
  testedEndpointsSummary?: TestedEndpointSummary[];
  interceptedApiUrls: string[];
  interceptedApiDetails: ProbedEndpointDetail[];
  creditsExtracted: number | null;
  creditsSource: string;
  technicalLog?: RpaTechnicalLog;
  screenshotDataUrl: null;
}

export interface LightweightRpaInspectionResult {
  ok: boolean;
  httpStatus: number | null;
  actionUsed: string;
  message: string;
  creditsRemaining?: number;
  customers: ParsedExternalCustomer[];
  detectedFields: string[];
  plans: ParsedExternalPlan[];
  totalRecordsReported?: number;
  pagesConsulted: number;
  isConfirmedEmptyList: boolean;
  technicalLog: RpaTechnicalLog;
  infoDiagnostic: LightweightRpaDiagnosticInfo;
  clientsRawSample: unknown;
  plansRawSample: unknown;
}

// ============================================================================
// Sequential Queue (1 sync/renewal at a time) — avoids RAM spikes.
// ============================================================================

const queueContext = new AsyncLocalStorage<{ active: boolean }>();
let queueTail: Promise<void> = Promise.resolve();
let activeQueueTasks = 0;
let pendingQueueTasks = 0;

export function getPanelQueueStats(): { active: number; pending: number } {
  return { active: activeQueueTasks, pending: pendingQueueTasks };
}

export function enqueuePanelOperation<T>(task: () => Promise<T>): Promise<T> {
  if (queueContext.getStore()?.active) {
    return task();
  }

  pendingQueueTasks += 1;
  const run = async (): Promise<T> => {
    pendingQueueTasks = Math.max(0, pendingQueueTasks - 1);
    activeQueueTasks += 1;
    try {
      return await queueContext.run({ active: true }, task);
    } finally {
      activeQueueTasks = Math.max(0, activeQueueTasks - 1);
    }
  };

  const next = queueTail.then(run, run);
  queueTail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

const INSPECTION_CACHE_TTL_MS = 15_000;
const inspectionCache = new Map<
  string,
  {
    expiresAt: number;
    promise?: Promise<LightweightRpaInspectionResult>;
    result?: LightweightRpaInspectionResult;
  }
>();

export function clearStealthRpaCache(serverId: string): void {
  inspectionCache.delete(serverId);
}

export const clearRpaSessionCache = clearStealthRpaCache;

function pruneExpiredCache(): void {
  const now = Date.now();
  for (const [key, entry] of inspectionCache.entries()) {
    if (!entry.promise && entry.expiresAt <= now) {
      inspectionCache.delete(key);
    }
  }
}

function isCloudflareChallengeBody(status: number, headers: Headers, body: string): boolean {
  const lowerBody = body.toLowerCase();
  const cfMitigated = (headers.get('cf-mitigated') || '').toLowerCase();
  const serverHdr = (headers.get('server') || '').toLowerCase();
  if (cfMitigated.includes('challenge')) return true;
  return (
    body.includes('Attention Required! | Cloudflare') ||
    lowerBody.includes('just a moment...') ||
    lowerBody.includes('/cdn-cgi/challenge-platform') ||
    lowerBody.includes('cf-browser-verification') ||
    (status === 403 && serverHdr.includes('cloudflare') && lowerBody.includes('ray id'))
  );
}

function parseSetCookiesIntoJar(jar: CookieJar, headers: Headers, url: string): Promise<void> {
  const rawCookies: string[] = [];
  const getSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof getSetCookie === 'function') {
    const list = getSetCookie.call(headers);
    if (Array.isArray(list)) rawCookies.push(...list);
  } else {
    const single = headers.get('set-cookie');
    if (single) rawCookies.push(single);
  }

  return (async () => {
    for (const cookieStr of rawCookies) {
      try {
        await jar.setCookie(cookieStr, url);
      } catch {
        const firstPart = cookieStr.split(';')[0]?.trim();
        if (firstPart && firstPart.includes('=')) {
          try {
            await jar.setCookie(firstPart, url);
          } catch {
            // ignore
          }
        }
      }
    }
  })();
}

interface HttpSessionState {
  jar: CookieJar;
  bearerToken: string;
  csrfToken?: string;
  discoveredJsEndpoints?: string[];
}

function extractCsrfTokenFromHtml(html: string): string | null {
  if (!html || typeof html !== 'string') return null;
  const scriptMatches = [
    html.match(/window\._csrf_token\s*=\s*["']([^"']{8,})["']/i),
    html.match(/(?:var|let|const)\s+_csrf_token\s*=\s*["']([^"']{8,})["']/i),
    html.match(/["']_csrf_token["']\s*:\s*["']([^"']{8,})["']/i),
  ];
  for (const m of scriptMatches) {
    if (m && m[1] && m[1].trim()) return m[1].trim();
  }
  try {
    const $ = cheerio.load(html);
    const meta = $(
      'meta[name="csrf-token"], meta[name="csrf_token"], meta[name="_csrf"], meta[name="xsrf-token"]',
    ).attr('content');
    if (meta && meta.trim()) return meta.trim();
    const input = $(
      'input[name="_csrf"], input[name="csrf_token"], input[name="_token"], input[name="csrf"]',
    ).val();
    if (typeof input === 'string' && input.trim()) return input.trim();
  } catch {
    // ignore
  }
  return null;
}

async function syncCsrfFromJar(session: HttpSessionState, url: string): Promise<void> {
  if (session.csrfToken) return;
  try {
    const cookies = await session.jar.getCookies(url);
    for (const c of cookies) {
      if (/^(xsrf[-_]?token|_csrf|csrf[-_]?token)$/i.test(c.key)) {
        try {
          session.csrfToken = decodeURIComponent(c.value);
        } catch {
          session.csrfToken = c.value;
        }
        break;
      }
    }
  } catch {
    // ignore
  }
}

export async function getCookiesSummaryForDiagnostic(jar: CookieJar, baseUrl: string): Promise<string[]> {
  try {
    const cookies = await jar.getCookies(baseUrl);
    return cookies.map((c) => {
      const val = c.value || '';
      const masked = val.length > 8 ? `${val.slice(0, 3)}***${val.slice(-3)}` : '***';
      return `${c.key}=${masked}`;
    });
  } catch {
    return [];
  }
}

export function extractScriptUrlsFromHtml(html: string, pageUrl: string): string[] {
  const urls: string[] = [];
  if (!html || typeof html !== 'string') return urls;
  try {
    const $ = cheerio.load(html);
    $('script[src]').each((_, el) => {
      const src = $(el).attr('src');
      if (src && !src.startsWith('data:') && !src.startsWith('blob:')) {
        try {
          const resolved = new URL(src, pageUrl).toString();
          urls.push(resolved);
        } catch {
          // ignore invalid url
        }
      }
    });
  } catch {
    // ignore
  }
  // Sort priority: main app bundles first
  urls.sort((a, b) => {
    const aPriority = /\/(index|app|main|bundle|vendor)-?[a-zA-Z0-9_\-.]*\.js/i.test(a) ? 0 : 1;
    const bPriority = /\/(index|app|main|bundle|vendor)-?[a-zA-Z0-9_\-.]*\.js/i.test(b) ? 0 : 1;
    return aPriority - bPriority;
  });
  return Array.from(new Set(urls));
}

export function extractApiEndpointsFromJs(jsCode: string): string[] {
  const discovered = new Set<string>();
  if (!jsCode || typeof jsCode !== 'string') return [];

  // 1. Literal /api/... endpoints
  const apiRegex = /['"`](\/api\/[a-zA-Z0-9_.\-\/]{2,80})['"`]/gi;
  let match: RegExpExecArray | null;
  while ((match = apiRegex.exec(jsCode)) !== null) {
    const ep = match[1];
    if (
      ep &&
      !/\s/.test(ep) &&
      !/\.(png|jpg|jpeg|gif|svg|ico|css|woff2?|ttf|eot|map|js|wasm|webp)$/i.test(ep)
    ) {
      discovered.add(ep.split('?')[0].replace(/\/+/g, '/'));
    }
  }

  // 2. Literal /sys/api.php, /api.php or /manager-api query endpoints
  const sysOrManagerRegex =
    /['"`](\/(?:sys\/api\.php|api\.php|manager-api)(?:\?[a-zA-Z0-9_=&%.\-]+)?)['"`]/gi;
  while ((match = sysOrManagerRegex.exec(jsCode)) !== null) {
    const ep = match[1];
    if (ep && !/\s/.test(ep)) {
      discovered.add(ep);
    }
  }

  return Array.from(discovered);
}

const DEFAULT_XUI_CLIENT_COLUMNS: DataTableColumnDef[] = [
  'id',
  'display_username',
  'password',
  'charged_value',
  'created_at',
  'exp_date',
  'reseller_name',
  'max_connections',
  'reseller_notes',
  'status',
  'action',
].map((data) => ({
  data,
  name: '',
  searchable: true,
  orderable: true,
}));

function extractBracketBlock(source: string, openIdx: number, openChar: string, closeChar: string): string {
  let depth = 0;
  let inQuote: string | null = null;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i];
    const nextCh = source[i + 1];
    if (inLineComment) {
      if (ch === '\n' || ch === '\r') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && nextCh === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inQuote) {
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '/' && nextCh === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && nextCh === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inQuote = ch;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openIdx, i + 1);
      }
    }
  }
  return '';
}

function parseDataTableColumnsBlock(columnsArrayText: string): DataTableColumnDef[] {
  const cols: DataTableColumnDef[] = [];
  if (!columnsArrayText) return cols;
  let idx = 0;
  while (idx < columnsArrayText.length) {
    const braceStart = columnsArrayText.indexOf('{', idx);
    if (braceStart < 0) break;
    const objBlock = extractBracketBlock(columnsArrayText, braceStart, '{', '}');
    if (!objBlock) break;
    idx = braceStart + objBlock.length;

    const dataNullMatch = objBlock.match(/\bdata\s*:\s*null\b/i);
    const dataStrMatch = objBlock.match(/\b["']?data["']?\s*:\s*['"]([^'"]*)['"]/i);
    const nameMatch = objBlock.match(/\b["']?name["']?\s*:\s*['"]([^'"]*)['"]/i);
    const searchableMatch = objBlock.match(/\b["']?searchable["']?\s*:\s*(true|false)\b/i);
    const orderableMatch = objBlock.match(/\b["']?orderable["']?\s*:\s*(true|false)\b/i);

    if (dataStrMatch || dataNullMatch) {
      cols.push({
        data: dataStrMatch ? dataStrMatch[1] : '',
        name: nameMatch ? nameMatch[1] : '',
        searchable: searchableMatch ? searchableMatch[1].toLowerCase() === 'true' : true,
        orderable: orderableMatch ? orderableMatch[1].toLowerCase() === 'true' : true,
      });
    }
  }
  return cols;
}

export function extractDataTableConfigFromHtml(
  html: string,
  pageUrl: string,
): ExtractedDataTableConfig | null {
  if (!html || typeof html !== 'string') return null;

  let scriptTexts = '';
  try {
    const $ = cheerio.load(html);
    $('script').each((_, el) => {
      const inner = $(el).html();
      if (inner) scriptTexts += `\n${inner}`;
    });
  } catch {
    scriptTexts = html;
  }
  if (!scriptTexts) scriptTexts = html;

  // Isolar blocos .DataTable(...) / .dataTable(...) para não confundir com ajax de Select2 (ex: get_resellers_simple)
  const dtBlocks: string[] = [];
  const dtCallRegex = /\.(?:DataTable|dataTable)\s*\(/g;
  let dtMatch: RegExpExecArray | null;
  while ((dtMatch = dtCallRegex.exec(scriptTexts)) !== null) {
    const parenIdx = scriptTexts.indexOf('(', dtMatch.index);
    if (parenIdx >= 0) {
      const callBlock =
        extractBracketBlock(scriptTexts, parenIdx, '(', ')') ||
        scriptTexts.slice(parenIdx, parenIdx + 8000);
      if (callBlock) dtBlocks.push(callBlock);
    }
  }

  const candidateBlocks = dtBlocks.length > 0 ? dtBlocks : [scriptTexts];
  let chosenBlock = '';
  let rawAjaxUrl = '';
  let method: 'GET' | 'POST' = 'GET';

  for (const block of candidateBlocks) {
    let candidateUrl = '';
    let candidateMethod: 'GET' | 'POST' = 'GET';

    const ajaxObjMatch = block.match(/\bajax\s*:\s*\{([\s\S]{0,600}?)\}/i);
    const ajaxStrMatch = block.match(/\bajax\s*:\s*["']([^"']+)["']/i);
    const legacyAjaxMatch = block.match(/\bsAjaxSource\s*:\s*["']([^"']+)["']/i);

    const objIdx = ajaxObjMatch?.index ?? Number.MAX_SAFE_INTEGER;
    const strIdx = ajaxStrMatch?.index ?? Number.MAX_SAFE_INTEGER;

    if (strIdx < objIdx && ajaxStrMatch?.[1]) {
      candidateUrl = ajaxStrMatch[1].trim();
    } else if (ajaxObjMatch) {
      const urlProp = ajaxObjMatch[1].match(/\burl\s*:\s*["']([^"']+)["']/i);
      if (urlProp && urlProp[1]) candidateUrl = urlProp[1].trim();
      const typeProp = ajaxObjMatch[1].match(/\b(?:type|method)\s*:\s*["'](GET|POST)["']/i);
      if (typeProp && typeProp[1].toUpperCase() === 'POST') candidateMethod = 'POST';
    } else if (legacyAjaxMatch?.[1]) {
      candidateUrl = legacyAjaxMatch[1].trim();
    }

    if (candidateUrl) {
      chosenBlock = block;
      rawAjaxUrl = candidateUrl;
      method = candidateMethod;
      if (/get_clients|clients|lines|users/i.test(candidateUrl)) {
        break;
      }
    }
  }

  if (!rawAjaxUrl) return null;

  let ajaxUrl = rawAjaxUrl;
  try {
    ajaxUrl = new URL(rawAjaxUrl, pageUrl).toString();
  } catch {
    return null;
  }

  let columns: DataTableColumnDef[] = [];
  const columnsKeyMatch = chosenBlock.match(/\bcolumns\s*:\s*\[/i);
  if (columnsKeyMatch && columnsKeyMatch.index !== undefined) {
    const bracketIdx = chosenBlock.indexOf('[', columnsKeyMatch.index);
    if (bracketIdx >= 0) {
      const block = extractBracketBlock(chosenBlock, bracketIdx, '[', ']');
      columns = parseDataTableColumnsBlock(block);
    }
  }

  if (columns.length === 0) {
    if (rawAjaxUrl.includes('action=get_clients')) {
      columns = DEFAULT_XUI_CLIENT_COLUMNS.map((c) => ({ ...c }));
    } else {
      try {
        const $ = cheerio.load(html);
        const thCount = $('table thead th, table thead td').length;
        const count = thCount > 0 ? thCount : 10;
        columns = Array.from({ length: count }, (_, idx) => ({
          data: String(idx),
          name: '',
          searchable: true,
          orderable: true,
        }));
      } catch {
        columns = DEFAULT_XUI_CLIENT_COLUMNS.map((c) => ({ ...c }));
      }
    }
  }

  const orderMatch = chosenBlock.match(/\border\s*:\s*\[\s*\[\s*(\d+)\s*,\s*["'](asc|desc)["']\s*\]\s*\]/i);
  const orderColumn = orderMatch ? Number.parseInt(orderMatch[1], 10) : 0;
  const orderDir: 'asc' | 'desc' = orderMatch && orderMatch[2].toLowerCase() === 'asc' ? 'asc' : 'desc';

  const pageLengthMatch = chosenBlock.match(/\b(?:pageLength|iDisplayLength)\s*:\s*(\d+)/i);
  const parsedLen = pageLengthMatch ? Number.parseInt(pageLengthMatch[1], 10) : 50;
  const pageLength = Number.isFinite(parsedLen) && parsedLen > 0 ? Math.min(100, Math.max(25, parsedLen)) : 50;

  return {
    ajaxUrl,
    method,
    columns,
    orderColumn: Number.isFinite(orderColumn) ? orderColumn : 0,
    orderDir,
    pageLength,
  };
}

function hasEmptyHtmlTableBody(html: string): boolean {
  if (!html || typeof html !== 'string' || !html.includes('<table')) return false;
  try {
    const $ = cheerio.load(html);
    const tables = $('table');
    if (tables.length === 0) return false;
    const rows = $('table tbody tr').length;
    return rows === 0;
  } catch {
    return false;
  }
}

export function isLoginHtml(html: string): boolean {
  if (!html || typeof html !== 'string') return false;
  const lower = html.toLowerCase();
  return (
    lower.includes('continuar conectado') ||
    lower.includes('esqueceu a senha') ||
    lower.includes('painel do cliente') ||
    lower.includes('button-login') ||
    lower.includes('id="form-1"') ||
    lower.includes("id='form-1'") ||
    (lower.includes('sys/api.php') && (lower.includes('"login"') || lower.includes("'login'"))) ||
    (lower.includes('type="password"') &&
      (lower.includes('username') || lower.includes('usuário') || lower.includes('login') || lower.includes('senha')))
  );
}

export function isHoneypotOrCsrfToken(val: string): boolean {
  if (!val || typeof val !== 'string') return false;
  const trimmed = val.trim();
  // Formato hp_token do Xtream UI: timestamp_em_segundos.hash_hexadecimal (ex: 1796213330.cd9b3f94...)
  if (/^\d{9,11}\.[a-f0-9]{32,}/i.test(trimmed)) return true;
  if (/^(csrf[-_]?token|_csrf|xsrf[-_]?token)$/i.test(trimmed)) return true;
  return false;
}

export function extractHpToken(html: string): string {
  if (!html || typeof html !== 'string') return '';
  const scriptMatch = html.match(/(?:var\s+)?hp_token\s*[:=]\s*["']([^"']+)["']/i);
  if (scriptMatch && scriptMatch[1]) {
    return scriptMatch[1].trim();
  }
  try {
    const $ = cheerio.load(html);
    const val = $('input[name="hp_token"], input#hp_token').val();
    if (typeof val === 'string' && val.trim()) return val.trim();
  } catch {
    // ignore
  }
  return '';
}

export function extractWebsiteField(html: string): string {
  if (!html || typeof html !== 'string') return '';
  try {
    const $ = cheerio.load(html);
    const val = $('input[name="website"], input#website').val();
    if (typeof val === 'string') return val;
  } catch {
    // ignore
  }
  return '';
}

async function createHttpSessionState(server: ServerRecord, baseUrl: string): Promise<HttpSessionState> {
  const jar = new CookieJar();
  let apiKey = normalizeTokenValue(decryptSecret(server.credentials.apiKeyEnc));
  if (isHoneypotOrCsrfToken(apiKey)) {
    apiKey = '';
    server.credentials.apiKeyEnc = encryptSecret('');
    persistStore();
  }
  let bearerToken = apiKey;

  const stored = (server.sessionCookie || '').trim();
  if (stored) {
    if (/^bearer\s+/i.test(stored)) {
      const token = normalizeTokenValue(stored);
      if (token && !isHoneypotOrCsrfToken(token)) bearerToken = token;
    } else {
      const pairs = stored
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const pair of pairs) {
        try {
          await jar.setCookie(pair, baseUrl);
        } catch {
          // ignore
        }
      }
    }
  }

  const session: HttpSessionState = { jar, bearerToken, csrfToken: undefined, discoveredJsEndpoints: [] };
  await syncCsrfFromJar(session, baseUrl);
  return session;
}

export function extractApiKeyFromContent(text: string, json?: unknown): string | null {
  if (json && typeof json === 'object') {
    const found =
      getByDotPath(json, 'api_key') ||
      getByDotPath(json, 'apiKey') ||
      getByDotPath(json, 'key') ||
      getByDotPath(json, 'token') ||
      getByDotPath(json, 'access_token') ||
      getByDotPath(json, 'user_info.api_key') ||
      getByDotPath(json, 'data.api_key');
    if (typeof found === 'string') {
      const trimmed = found.trim();
      if (trimmed.length >= 6 && !isHoneypotOrCsrfToken(trimmed)) {
        return trimmed;
      }
    }
  }
  // Se o texto for HTML de página de login, NUNCA extrair tokens como API key
  if (!text || isLoginHtml(text)) return null;

  const patterns = [
    /(?:^|[^a-zA-Z0-9_])api_key\s*[:=]\s*['"]([a-zA-Z0-9_\-\.\/]{8,})['"]/i,
    /(?:^|[^a-zA-Z0-9_])apiKey\s*[:=]\s*['"]([a-zA-Z0-9_\-\.\/]{8,})['"]/i,
    /(?:^|[^a-zA-Z0-9_])api-key\s*[:=]\s*['"]([a-zA-Z0-9_\-\.\/]{8,})['"]/i,
    /(?:^|[^a-zA-Z0-9_])access_token\s*[:=]\s*['"]([a-zA-Z0-9_\-\.\/]{8,})['"]/i,
    /(?:^|[^a-zA-Z0-9_])bearer_token\s*[:=]\s*['"]([a-zA-Z0-9_\-\.\/]{8,})['"]/i,
    /(?:^|[^a-zA-Z0-9_])auth_token\s*[:=]\s*['"]([a-zA-Z0-9_\-\.\/]{8,})['"]/i,
    /(?:^|[^a-zA-Z0-9_])jwt\s*[:=]\s*['"]([a-zA-Z0-9_\-\.\/]{8,})['"]/i,
    /(?:^|[^a-zA-Z0-9_])token\s*[:=]\s*['"]([a-zA-Z0-9_\-\.\/]{8,})['"]/i,
    /api_key=([a-zA-Z0-9_\-\.\/]{8,})/i,
    /apiKey=([a-zA-Z0-9_\-\.\/]{8,})/i,
  ];
  for (const pat of patterns) {
    const m = text.match(pat);
    if (m && m[1] && m[1].length >= 8 && !isHoneypotOrCsrfToken(m[1])) {
      return m[1].trim();
    }
  }
  try {
    const $ = cheerio.load(text);
    const metaKey = $('meta[name="api-key"], meta[name="apiKey"], meta[name="api_key"]').attr('content');
    if (metaKey && metaKey.trim().length >= 8 && !isHoneypotOrCsrfToken(metaKey)) return metaKey.trim();
    const inputKey = $('input[name="api_key"], input[name="apiKey"], input[id*="api_key" i]').val();
    if (typeof inputKey === 'string' && inputKey.trim().length >= 8 && !isHoneypotOrCsrfToken(inputKey)) return inputKey.trim();
  } catch {
    // ignore
  }
  return null;
}

function ensureApiKeyQueryAndHeaders(
  urlStr: string,
  session: HttpSessionState,
  headers: Headers,
): string {
  if (!headers.has('X-Requested-With')) {
    headers.set('X-Requested-With', 'XMLHttpRequest');
  }

  if (session.csrfToken) {
    if (!headers.has('X-XSRF-TOKEN')) headers.set('X-XSRF-TOKEN', session.csrfToken);
    if (!headers.has('x-csrf-token')) headers.set('x-csrf-token', session.csrfToken);
  }

  const apiKey = session.bearerToken;
  if (apiKey) {
    if (!headers.has('Authorization')) headers.set('Authorization', `Bearer ${apiKey}`);
    if (!headers.has('X-API-Key')) headers.set('X-API-Key', apiKey);
    if (!headers.has('x-api-key')) headers.set('x-api-key', apiKey);
    if (!headers.has('x-access-token')) headers.set('x-access-token', apiKey);

    if (
      urlStr.includes('/manager-api') ||
      urlStr.includes('api.php') ||
      (urlStr.includes('action=') && !urlStr.includes('/api/'))
    ) {
      try {
        const u = new URL(urlStr);
        if (!u.searchParams.has('api_key')) {
          u.searchParams.set('api_key', apiKey);
        }
        return u.toString();
      } catch {
        const sep = urlStr.includes('?') ? '&' : '?';
        if (!urlStr.includes('api_key=')) {
          return `${urlStr}${sep}api_key=${encodeURIComponent(apiKey)}`;
        }
      }
    }
  }
  return urlStr;
}

async function fetchHttpWithSession(
  initialUrl: string,
  init: RequestInit,
  session: HttpSessionState,
  maxRedirects = 5,
  server?: ServerRecord,
): Promise<{ response: Response; finalUrl: string; bodyText: string; sentHeaders: Headers }> {
  let currentUrl = String(initialUrl || '').trim();
  let currentMethod = (init.method || 'GET').toUpperCase();
  let currentBody = init.body;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const ssrf = await validatePublicHttpsUrl(currentUrl);
    if (!ssrf.valid || !ssrf.normalizedUrl) {
      throw new Error(`SSRF_BLOCKED: ${ssrf.error || 'URL bloqueada pela proteção SSRF.'}`);
    }
    currentUrl = ssrf.normalizedUrl;

    await syncCsrfFromJar(session, currentUrl);

    const headers = new Headers(init.headers || {});
    if (!headers.has('User-Agent')) {
      headers.set('User-Agent', RPA_HTTP_USER_AGENT);
    }
    if (!headers.has('Accept-Language')) {
      headers.set('Accept-Language', 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7');
    }
    currentUrl = ensureApiKeyQueryAndHeaders(currentUrl, session, headers);

    const jarCookie = await session.jar.getCookieString(currentUrl);
    if (jarCookie) {
      headers.set('Cookie', jarCookie);
    }

    const response = await fetch(currentUrl, {
      ...init,
      method: currentMethod,
      body: currentMethod === 'GET' || currentMethod === 'HEAD' ? undefined : currentBody,
      headers,
      redirect: 'manual',
      signal: init.signal || AbortSignal.timeout(8000),
    });

    await parseSetCookiesIntoJar(session.jar, response.headers, currentUrl);
    await syncCsrfFromJar(session, currentUrl);

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) {
        const bodyText = await response.text();
        return { response, finalUrl: currentUrl, bodyText, sentHeaders: headers };
      }
      const nextUrl = new URL(location, currentUrl).toString();
      const nextSsrf = await validatePublicHttpsUrl(nextUrl);
      if (!nextSsrf.valid || !nextSsrf.normalizedUrl) {
        throw new Error(`SSRF_BLOCKED: Redirecionamento bloqueado (${nextSsrf.error || 'inválido'}).`);
      }
      currentUrl = nextSsrf.normalizedUrl;
      if (response.status === 303 || (response.status === 302 && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = undefined;
        headers.delete('Content-Type');
      }
      continue;
    }

    const bodyText = await response.text();
    if (bodyText && !bodyText.trim().startsWith('{') && !bodyText.trim().startsWith('[')) {
      const foundCsrf = extractCsrfTokenFromHtml(bodyText);
      if (foundCsrf) session.csrfToken = foundCsrf;
    }
    if (!session.bearerToken && server && bodyText && !isLoginHtml(bodyText)) {
      const foundKey = extractApiKeyFromContent(bodyText, tryParseJson(bodyText));
      if (foundKey && !isHoneypotOrCsrfToken(foundKey)) {
        session.bearerToken = foundKey;
        server.credentials.apiKeyEnc = encryptSecret(foundKey);
        persistStore();
      }
    }
    return { response, finalUrl: currentUrl, bodyText, sentHeaders: headers };
  }

  throw new Error('Excesso de redirecionamentos ao contatar o painel externo.');
}

function tryParseJson(text: string): unknown | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function extractEmbeddedSpaJson(html: string): unknown[] {
  const results: unknown[] = [];
  if (!html || (!html.includes('__NEXT_DATA__') && !html.includes('application/json'))) {
    return results;
  }
  try {
    const $ = cheerio.load(html);
    $('script#__NEXT_DATA__, script[type="application/json"]').each((_, el) => {
      const content = $(el).html()?.trim();
      if (!content) return;
      const parsed = tryParseJson(content);
      if (parsed !== null) {
        results.push(parsed);
      }
    });
  } catch {
    // ignore
  }
  return results;
}

function extractVisibleTextSummary(html: string): string {
  if (!html) return '';
  try {
    const $ = cheerio.load(html);
    $('script, style, noscript, svg').remove();
    return $('body').text().replace(/\s+/g, ' ').trim().slice(0, 1000);
  } catch {
    return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1000);
  }
}

export function extractTableAndScriptPreview(rawContent: string, maxChars = 3000): string {
  if (!rawContent || typeof rawContent !== 'string') return '';
  const trimmed = rawContent.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return trimmed.slice(0, maxChars);
  }
  try {
    const $ = cheerio.load(trimmed);
    const extracted: string[] = [];

    // Extrair tabelas encontradas
    $('table').each((i, el) => {
      const html = $.html(el);
      if (html) {
        extracted.push(`<!-- [TABLE ${i + 1}] -->\n${html.trim()}`);
      }
    });

    // Extrair scripts encontrados (arquivos externos e inline)
    $('script').each((i, el) => {
      const src = $(el).attr('src');
      const inner = $(el).html()?.trim();
      const type = $(el).attr('type') || '';
      const id = $(el).attr('id') || '';
      if (src) {
        extracted.push(`<script src="${src}"${type ? ` type="${type}"` : ''}></script>`);
      }
      if (inner) {
        extracted.push(
          `<script${id ? ` id="${id}"` : ''}${type ? ` type="${type}"` : ''}>\n${inner}\n</script>`,
        );
      }
    });

    if (extracted.length > 0) {
      return extracted.join('\n\n').slice(0, maxChars);
    }

    return trimmed.slice(0, maxChars);
  } catch {
    return trimmed.slice(0, maxChars);
  }
}

function isProfileOrDashboardUrl(url: string): boolean {
  return /\/(me|profile|user|account|dashboard|kpis|user_info|reseller|saldo|balance|credits|config|store\/config)/i.test(
    url,
  );
}

export function extractExactCreditsFromPayloads(
  jsonPayloads: CapturedJsonEntry[],
  htmlSnapshots: string[],
): { credits?: number; source: string } {
  const ordered = [...jsonPayloads].sort((a, b) => {
    const aScore = isProfileOrDashboardUrl(a.url) ? 0 : 1;
    const bScore = isProfileOrDashboardUrl(b.url) ? 0 : 1;
    return aScore - bScore;
  });

  for (const entry of ordered) {
    const credits = extractCreditsFromJson(entry.data);
    if (credits !== undefined) {
      return { credits, source: `json:${entry.maskedUrl}` };
    }
  }

  for (const html of htmlSnapshots) {
    const headerCredits = extractCreditsFromHtml(html);
    if (headerCredits !== undefined) {
      return { credits: headerCredits, source: 'html_header' };
    }
  }

  return { credits: undefined, source: 'not_found' };
}

function deriveInternalRouteApiCandidates(baseUrl: string, routePath: string): string[] {
  const cleanRoute = normalizeOptionalRoutePath(routePath) || '/';
  const noTrailing = cleanRoute.replace(/\/$/, '') || '/';
  const candidates: string[] = [resolveCandidateEndpoint(baseUrl, cleanRoute)];

  if (!cleanRoute.startsWith('http://') && !cleanRoute.startsWith('https://')) {
    if (!cleanRoute.startsWith('/api/') && cleanRoute !== '/api') {
      candidates.push(`${baseUrl}/api${noTrailing}`);
      candidates.push(`${baseUrl}/api/v1${noTrailing}`);
    }
    if (noTrailing !== '/') {
      candidates.push(`${baseUrl}${noTrailing}/list`);
      candidates.push(`${baseUrl}${noTrailing}/data`);
      candidates.push(`${baseUrl}/api${noTrailing}/list`);
    }
  }
  return Array.from(new Set(candidates));
}

async function authenticateHttpRpa(params: {
  server: ServerRecord;
  baseUrl: string;
  loginEntryUrl: string;
  session: HttpSessionState;
  probedDetails: ProbedEndpointDetail[];
  probedUrlSet: Set<string>;
  capturedJsonPayloads: CapturedJsonEntry[];
  htmlSnapshots: string[];
}): Promise<{
  ok: boolean;
  httpStatus: number | null;
  cloudflareBlocked?: boolean;
  authError?: string;
  lastHtml?: string;
  lastUrl: string;
}> {
  const {
    server,
    baseUrl,
    loginEntryUrl,
    session,
    probedDetails,
    probedUrlSet,
    capturedJsonPayloads,
    htmlSnapshots,
  } = params;

  const username = decryptSecret(server.credentials.usernameEnc).trim();
  const password = decryptSecret(server.credentials.passwordEnc).trim();
  const apiKey = normalizeTokenValue(decryptSecret(server.credentials.apiKeyEnc));

  if (apiKey && !session.bearerToken) {
    session.bearerToken = apiKey;
  }

  const recordStep = (url: string, method: string, status: number | null, contentType: string, json: unknown) => {
    const masked = maskUrlForDiagnostic(url);
    probedUrlSet.add(masked);
    if (probedDetails.length < 60) {
      probedDetails.push({ url: masked, method, status, contentType });
    }
    if (json !== null && status !== null && status >= 200 && status < 300) {
      capturedJsonPayloads.push({ url, maskedUrl: masked, status, data: json });
    }
  };

  let lastUrl = loginEntryUrl;
  let lastHtml = '';
  let lastStatus: number | null = null;

  try {
    const entryStep = await fetchHttpWithSession(
      loginEntryUrl,
      {
        method: 'GET',
        headers: {
          Accept: 'text/html,application/json,application/xhtml+xml,*/*;q=0.8',
        },
      },
      session,
    );
    lastUrl = entryStep.finalUrl;
    lastStatus = entryStep.response.status;
    const contentType = entryStep.response.headers.get('content-type') || '';

    if (isCloudflareChallengeBody(entryStep.response.status, entryStep.response.headers, entryStep.bodyText)) {
      recordStep(lastUrl, 'GET', lastStatus, contentType, null);
      return {
        ok: false,
        httpStatus: lastStatus,
        cloudflareBlocked: true,
        authError: 'Bloqueio de IP de Nuvem (Cloudflare). Em produção/rede residencial funcionará normalmente.',
        lastHtml: entryStep.bodyText,
        lastUrl,
      };
    }

    const entryJson = tryParseJson(entryStep.bodyText);
    recordStep(lastUrl, 'GET', lastStatus, contentType, entryJson);

    if (entryJson === null && entryStep.bodyText) {
      lastHtml = entryStep.bodyText;
      if (htmlSnapshots.length < 4) htmlSnapshots.push(entryStep.bodyText.slice(0, 80_000));
      for (const embedded of extractEmbeddedSpaJson(entryStep.bodyText)) {
        capturedJsonPayloads.push({
          url: lastUrl,
          maskedUrl: maskUrlForDiagnostic(lastUrl),
          status: lastStatus,
          data: embedded,
        });
      }
    }

    if (session.bearerToken && isHoneypotOrCsrfToken(session.bearerToken)) {
      session.bearerToken = '';
    }

    if (session.bearerToken && (!username || !password)) {
      return { ok: true, httpStatus: lastStatus, lastHtml, lastUrl };
    }

    if (!username || !password) {
      return {
        ok: false,
        httpStatus: 400,
        authError: 'Usuário e senha (ou API Key) são obrigatórios para conexão RPA HTTP.',
        lastHtml,
        lastUrl,
      };
    }

    // ========================================================================
    // Autenticação nativa Xtream UI / Xtream Codes via /sys/api.php
    // ========================================================================
    const hasSysApi =
      entryStep.bodyText.includes('sys/api.php') ||
      entryStep.bodyText.includes('/sys/api.php') ||
      entryStep.bodyText.includes('button-login') ||
      entryStep.bodyText.includes('hp_token') ||
      entryStep.bodyText.includes('form-1');

    if (hasSysApi && username && password) {
      try {
        const sysApiUrl = new URL('/sys/api.php', baseUrl).toString();
        const hpToken = extractHpToken(entryStep.bodyText);
        const website = extractWebsiteField(entryStep.bodyText);

        const sysParams = new URLSearchParams();
        sysParams.append('action', 'login');
        sysParams.append('username', username);
        sysParams.append('password', password);
        sysParams.append('recaptcha', '');
        sysParams.append('keep_logged', '1');
        sysParams.append('hp_token', hpToken);
        sysParams.append('webdriver', '0');
        sysParams.append('website', website);
        sysParams.append('twofa_code', '');
        sysParams.append('twofa_remember', '0');

        const sysStep = await fetchHttpWithSession(
          sysApiUrl,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
              'X-Requested-With': 'XMLHttpRequest',
              Referer: entryStep.finalUrl,
              Accept: 'application/json, text/javascript, */*; q=0.01',
            },
            body: sysParams.toString(),
          },
          session,
          5,
          server,
        );

        const sysStatus = sysStep.response.status;
        const sysCt = sysStep.response.headers.get('content-type') || '';
        const sysJson = tryParseJson(sysStep.bodyText) as Record<string, unknown> | null;
        recordStep(sysStep.finalUrl, 'POST', sysStatus, sysCt, sysJson);

        if (sysJson && typeof sysJson === 'object') {
          if (sysJson.success === true || sysJson.result === 'success' || sysJson.status === true) {
            const token =
              extractTokenFromLoginResponse(sysJson, sysStep.response.headers) ||
              extractApiKeyFromContent(sysStep.bodyText, sysJson);
            if (token && !isHoneypotOrCsrfToken(token)) {
              session.bearerToken = token;
              server.credentials.apiKeyEnc = encryptSecret(token);
              persistStore();
            }
            return {
              ok: true,
              httpStatus: sysStatus,
              lastHtml: '',
              lastUrl: new URL('/dashboard', baseUrl).toString(),
            };
          }

          if (sysJson.success === false || sysJson.result === 'error' || sysJson.status === false) {
            const rawMsg = String(sysJson.message || sysJson.error || sysJson.msg || '');
            let friendlyMsg = 'Falha ao autenticar no painel externo.';
            if (/invalid_user_or_pass/i.test(rawMsg)) {
              friendlyMsg = 'Usuário e/ou senha incorreto(s) no painel externo.';
            } else if (/cant_connect/i.test(rawMsg)) {
              friendlyMsg = 'Não foi possível se conectar ao banco de dados do painel no momento.';
            } else if (/blocked/i.test(rawMsg)) {
              friendlyMsg = 'Usuário bloqueado no painel externo.';
            } else if (/browser_check/i.test(rawMsg)) {
              friendlyMsg = 'Não foi possível validar o navegador (browser check) no painel externo.';
            } else if (rawMsg) {
              friendlyMsg = `Erro no painel: ${rawMsg}`;
            }
            return {
              ok: false,
              httpStatus: 401,
              authError: friendlyMsg,
              lastHtml: sysStep.bodyText,
              lastUrl: sysStep.finalUrl,
            };
          }
        }
      } catch {
        // Continua para outros fluxos se /sys/api.php falhar na rede
      }
    }

    if (entryJson === null && entryStep.bodyText) {
      const $ = cheerio.load(entryStep.bodyText);
      const form = $('form').first();
      const hasPasswordField =
        form.length > 0 &&
        form.find('input[type="password"], input[name*="pass" i], input[name*="senha" i]').length > 0;

      if (hasPasswordField) {
        const rawAction = form.attr('action') || entryStep.finalUrl;
        const formActionUrl = new URL(rawAction, entryStep.finalUrl).toString();
        const formData = new URLSearchParams();
        let foundUserField = false;
        let foundPassField = false;

        form.find('input').each((_, el) => {
          const name = $(el).attr('name');
          const type = ($(el).attr('type') || 'text').toLowerCase();
          const value = $(el).attr('value') || '';
          if (!name) return;

          if (type === 'hidden') {
            formData.append(name, value);
          } else if (type === 'password' || /pass|senha/i.test(name)) {
            formData.append(name, password);
            foundPassField = true;
          } else if (type === 'text' || type === 'email' || /user|login|email|usuario/i.test(name)) {
            formData.append(name, username);
            foundUserField = true;
          }
        });

        if (!foundUserField) formData.append('username', username);
        if (!foundPassField) formData.append('password', password);

        const postStep = await fetchHttpWithSession(
          formActionUrl,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Referer: entryStep.finalUrl,
              Accept: 'text/html,application/json,*/*;q=0.8',
            },
            body: formData.toString(),
          },
          session,
        );
        lastUrl = postStep.finalUrl;
        lastStatus = postStep.response.status;
        const postCt = postStep.response.headers.get('content-type') || '';

        if (isCloudflareChallengeBody(postStep.response.status, postStep.response.headers, postStep.bodyText)) {
          recordStep(lastUrl, 'POST', lastStatus, postCt, null);
          return {
            ok: false,
            httpStatus: lastStatus,
            cloudflareBlocked: true,
            authError: 'Bloqueio de IP de Nuvem (Cloudflare). Em produção/rede residencial funcionará normalmente.',
            lastHtml: postStep.bodyText,
            lastUrl,
          };
        }

        const postJson = tryParseJson(postStep.bodyText);
        recordStep(lastUrl, 'POST', lastStatus, postCt, postJson);

        const postToken = extractTokenFromLoginResponse(postJson, postStep.response.headers);
        const returnHtml =
          postStep.bodyText && !postStep.bodyText.trim().startsWith('{') && !postStep.bodyText.trim().startsWith('[')
            ? postStep.bodyText
            : (lastHtml || postStep.bodyText);
        if (postStep.response.ok && postToken && !isHoneypotOrCsrfToken(postToken)) {
          session.bearerToken = postToken;
          return { ok: true, httpStatus: lastStatus, lastHtml: returnHtml, lastUrl };
        }

        const cookiesNow = (await session.jar.getCookieString(lastUrl)) || (await session.jar.getCookieString(baseUrl));
        const $after = cheerio.load(postStep.bodyText);
        const stillHasPassword = $after('input[type="password"]').length > 0;
        const lowerPost = postStep.bodyText.toLowerCase();
        const explicitLoginErr =
          lowerPost.includes('senha incorreta') ||
          lowerPost.includes('invalid credentials') ||
          lowerPost.includes('usuário não encontrado') ||
          lowerPost.includes('credenciais inválidas');

        if (postStep.response.ok && cookiesNow && !stillHasPassword && !explicitLoginErr && !isLoginHtml(postStep.bodyText)) {
          if (htmlSnapshots.length < 4) htmlSnapshots.push(postStep.bodyText.slice(0, 80_000));
          return { ok: true, httpStatus: lastStatus, lastHtml: returnHtml, lastUrl };
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('SSRF_BLOCKED')) {
      return { ok: false, httpStatus: null, authError: msg, lastUrl };
    }
  }

  const customLogin = server.rpaConfig?.loginUrl?.trim()
    ? resolveCandidateEndpoint(baseUrl, server.rpaConfig.loginUrl.trim())
    : null;

  const loginUrls = Array.from(
    new Set(
      [
        customLogin,
        `${baseUrl}/api/login`,
        `${baseUrl}/api/auth/login`,
        `${baseUrl}/login`,
        `${baseUrl}/api/v1/auth/login`,
        `${baseUrl}/api/v1/login`,
        `${baseUrl}/api/session`,
        `${baseUrl}/auth/login`,
        `${baseUrl}/session`,
      ].filter((u): u is string => Boolean(u)),
    ),
  );

  let explicitAuthError: string | undefined;

  for (const candidateLoginUrl of loginUrls) {
    try {
      const jsonBody = JSON.stringify({
        email: username,
        username,
        user: username,
        login: username,
        password,
        senha: password,
        ...(session.csrfToken ? { _csrf: session.csrfToken, csrf_token: session.csrfToken } : {}),
      });

      let loginStep = await fetchHttpWithSession(
        candidateLoginUrl,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
            'Content-Type': 'application/json',
            Referer: baseUrl,
          },
          body: jsonBody,
        },
        session,
        5,
        server,
      );

      // Se JSON falhar com status não autoritativo (ex: 404, 405, 415), tentar Form URL-encoded
      if (
        !loginStep.response.ok &&
        loginStep.response.status !== 401 &&
        loginStep.response.status !== 403
      ) {
        const formParams = new URLSearchParams();
        formParams.append('username', username);
        formParams.append('password', password);
        formParams.append('user', username);
        formParams.append('login', username);
        formParams.append('email', username);
        formParams.append('senha', password);
        if (session.csrfToken) {
          formParams.append('_csrf', session.csrfToken);
          formParams.append('csrf_token', session.csrfToken);
        }
        const formStep = await fetchHttpWithSession(
          candidateLoginUrl,
          {
            method: 'POST',
            headers: {
              Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
              'Content-Type': 'application/x-www-form-urlencoded',
              Referer: baseUrl,
            },
            body: formParams.toString(),
          },
          session,
          5,
          server,
        );
        if (formStep.response.ok || formStep.response.status === 401 || formStep.response.status === 403) {
          loginStep = formStep;
        }
      }

      const status = loginStep.response.status;
      const contentType = loginStep.response.headers.get('content-type') || '';
      const json = tryParseJson(loginStep.bodyText);
      recordStep(loginStep.finalUrl, 'POST', status, contentType, json);
      lastUrl = loginStep.finalUrl;
      lastStatus = status;

      if (isCloudflareChallengeBody(status, loginStep.response.headers, loginStep.bodyText)) {
        return {
          ok: false,
          httpStatus: status,
          cloudflareBlocked: true,
          authError: 'Bloqueio de IP de Nuvem (Cloudflare). Em produção/rede residencial funcionará normalmente.',
          lastHtml: loginStep.bodyText,
          lastUrl,
        };
      }

      if (loginStep.response.ok) {
        const token =
          extractTokenFromLoginResponse(json, loginStep.response.headers) ||
          extractApiKeyFromContent(loginStep.bodyText, json);
        const cookies =
          (await session.jar.getCookieString(loginStep.finalUrl)) ||
          (await session.jar.getCookieString(baseUrl));
        const returnHtml =
          loginStep.bodyText && !loginStep.bodyText.trim().startsWith('{') && !loginStep.bodyText.trim().startsWith('[')
            ? loginStep.bodyText
            : (lastHtml || loginStep.bodyText);
        if (token && !isHoneypotOrCsrfToken(token)) {
          session.bearerToken = token;
          server.credentials.apiKeyEnc = encryptSecret(token);
          persistStore();
          return { ok: true, httpStatus: status, lastHtml: returnHtml, lastUrl };
        }
        if (cookies && !isLoginHtml(loginStep.bodyText)) {
          return { ok: true, httpStatus: status, lastHtml: returnHtml, lastUrl };
        }
      } else if (status === 401 || status === 403) {
        explicitAuthError = 'Usuário ou senha incorretos ao autenticar no painel externo.';
      }
    } catch {
      // try next
    }
  }

  if (session.bearerToken && !isHoneypotOrCsrfToken(session.bearerToken)) {
    return { ok: true, httpStatus: lastStatus, lastHtml, lastUrl };
  }

  return {
    ok: false,
    httpStatus: lastStatus ?? 401,
    authError: explicitAuthError || 'Não foi possível autenticar via HTTP leve no painel externo.',
    lastHtml,
    lastUrl,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildDataTableParams(
  cfg: ExtractedDataTableConfig,
  draw: number,
  start: number,
  length: number,
  csrfToken?: string,
): URLSearchParams {
  const params = new URLSearchParams();
  params.set('draw', String(draw));
  cfg.columns.forEach((col, idx) => {
    params.set(`columns[${idx}][data]`, col.data);
    params.set(`columns[${idx}][name]`, col.name);
    params.set(`columns[${idx}][searchable]`, String(col.searchable));
    params.set(`columns[${idx}][orderable]`, String(col.orderable));
    params.set(`columns[${idx}][search][value]`, '');
    params.set(`columns[${idx}][search][regex]`, 'false');
  });
  params.set('order[0][column]', String(cfg.orderColumn));
  params.set('order[0][dir]', cfg.orderDir);
  params.set('start', String(start));
  params.set('length', String(length));
  params.set('search[value]', '');
  params.set('search[regex]', 'false');
  if (csrfToken) {
    params.set('_csrf_token', csrfToken);
  }
  return params;
}

async function executeLightweightHttpInspection(
  server: ServerRecord,
): Promise<LightweightRpaInspectionResult> {
  const opStart = Date.now();
  const cleanBaseUrl = String(server.url || '').trim().replace(/\/$/, '');
  const ssrfBase = await validatePublicHttpsUrl(cleanBaseUrl);
  if (!ssrfBase.valid || !ssrfBase.normalizedUrl) {
    const errMsg = ssrfBase.error || 'URL bloqueada pela proteção SSRF.';
    const techLog: RpaTechnicalLog = {
      authStatus: 'FAILED',
      connectionStatus: 'ERROR',
      endpointUsed: maskUrlForDiagnostic(cleanBaseUrl),
      httpStatus: null,
      responseTimeMs: Date.now() - opStart,
      recordsReceived: 0,
      pagesConsulted: 0,
      isConfirmedEmptyList: false,
      failureReason: errMsg,
    };
    return {
      ok: false,
      httpStatus: null,
      actionUsed: 'HTTP_LIGHTWEIGHT_RPA',
      message: errMsg,
      customers: [],
      detectedFields: [],
      plans: [],
      pagesConsulted: 0,
      isConfirmedEmptyList: false,
      technicalLog: techLog,
      infoDiagnostic: {
        engine: 'HTTP_LIGHTWEIGHT_RPA',
        currentUrl: cleanBaseUrl,
        clientsTargetUrl: '',
        configTargetUrl: '',
        visibleText: '',
        interceptedApiUrls: [],
        interceptedApiDetails: [],
        creditsExtracted: null,
        creditsSource: 'ssrf_blocked',
        technicalLog: techLog,
        screenshotDataUrl: null,
      },
      clientsRawSample: null,
      plansRawSample: null,
    };
  }

  const baseUrl = ssrfBase.normalizedUrl.replace(/\/$/, '');
  const clientsPath = normalizeOptionalRoutePath(server.clientsPath) || '/iptv/clients';
  const configPath = normalizeOptionalRoutePath(server.configPath) || '/store/config';
  const clientsTargetUrl = resolveCandidateEndpoint(baseUrl, clientsPath);
  const configTargetUrl = resolveCandidateEndpoint(baseUrl, configPath);
  const loginEntryUrl = server.rpaConfig?.loginUrl?.trim()
    ? resolveCandidateEndpoint(baseUrl, server.rpaConfig.loginUrl.trim())
    : baseUrl;

  const session = await createHttpSessionState(server, baseUrl);
  const probedDetails: ProbedEndpointDetail[] = [];
  const probedUrlSet = new Set<string>();
  const capturedJsonPayloads: CapturedJsonEntry[] = [];
  const htmlSnapshots: string[] = [];

  const authRes = await authenticateHttpRpa({
    server,
    baseUrl,
    loginEntryUrl,
    session,
    probedDetails,
    probedUrlSet,
    capturedJsonPayloads,
    htmlSnapshots,
  });

  if (!authRes.ok) {
    const authStatus: RpaTechnicalLog['authStatus'] = authRes.cloudflareBlocked
      ? 'CLOUDFLARE_BLOCKED'
      : 'FAILED';
    const connStatus: RpaTechnicalLog['connectionStatus'] =
      authRes.httpStatus === 429 ? 'RATE_LIMITED' : 'UNAUTHORIZED';
    const techLog: RpaTechnicalLog = {
      authStatus,
      connectionStatus: connStatus,
      endpointUsed: maskUrlForDiagnostic(authRes.lastUrl),
      httpStatus: authRes.httpStatus ?? 401,
      responseTimeMs: Date.now() - opStart,
      recordsReceived: 0,
      pagesConsulted: 0,
      isConfirmedEmptyList: false,
      failureReason: authRes.authError || 'Falha de autenticação HTTP RPA.',
    };
    return {
      ok: false,
      httpStatus: authRes.httpStatus ?? 401,
      actionUsed: 'HTTP_LIGHTWEIGHT_RPA',
      message: authRes.authError || 'Falha de autenticação HTTP RPA.',
      customers: [],
      detectedFields: [],
      plans: [],
      pagesConsulted: 0,
      isConfirmedEmptyList: false,
      technicalLog: techLog,
      infoDiagnostic: {
        engine: 'HTTP_LIGHTWEIGHT_RPA',
        currentUrl: authRes.lastUrl,
        clientsTargetUrl,
        configTargetUrl,
        visibleText: extractVisibleTextSummary(authRes.lastHtml || ''),
        interceptedApiUrls: Array.from(probedUrlSet),
        interceptedApiDetails: probedDetails,
        creditsExtracted: null,
        creditsSource: 'auth_failed',
        technicalLog: techLog,
        screenshotDataUrl: null,
      },
      clientsRawSample: null,
      plansRawSample: null,
    };
  }

  let reauthenticated = false;
  let rateLimited = false;
  const testedEndpointsSummary: TestedEndpointSummary[] = [];

  const probeEndpoint = async (
    targetUrl: string,
    extraHeaders?: Record<string, string>,
  ): Promise<{
    url: string;
    status: number | null;
    contentType: string;
    json: unknown | null;
    bodyText: string;
    latencyMs: number;
  } | null> => {
    const reqStart = Date.now();
    try {
      let step = await fetchHttpWithSession(
        targetUrl,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json, text/html, text/plain;q=0.9, */*;q=0.8',
            ...(extraHeaders || {}),
          },
        },
        session,
        5,
        server,
      );

      if (
        (step.response.status === 401 || step.response.status === 403 || isLoginHtml(step.bodyText)) &&
        !reauthenticated
      ) {
        reauthenticated = true;
        server.sessionCookie = undefined;
        const freshSession = await createHttpSessionState(server, baseUrl);
        const reAuth = await authenticateHttpRpa({
          server,
          baseUrl,
          loginEntryUrl,
          session: freshSession,
          probedDetails,
          probedUrlSet,
          capturedJsonPayloads,
          htmlSnapshots,
        });
        if (reAuth.ok) {
          session.jar = freshSession.jar;
          session.bearerToken = freshSession.bearerToken;
          if (freshSession.csrfToken) session.csrfToken = freshSession.csrfToken;
          step = await fetchHttpWithSession(
            targetUrl,
            {
              method: 'GET',
              headers: {
                Accept: 'application/json, text/html, text/plain;q=0.9, */*;q=0.8',
                ...(extraHeaders || {}),
              },
            },
            session,
            5,
            server,
          );
        }
      }

      if (step.response.status === 429) {
        rateLimited = true;
      }

      const status = step.response.status;
      const contentType = step.response.headers.get('content-type') || '';
      const masked = maskUrlForDiagnostic(step.finalUrl);
      probedUrlSet.add(masked);
      if (probedDetails.length < 60) {
        probedDetails.push({ url: masked, method: 'GET', status, contentType });
      }

      const json = tryParseJson(step.bodyText);
      if (testedEndpointsSummary.length < 60) {
        testedEndpointsSummary.push({
          url: masked,
          method: 'GET',
          status,
          contentType,
          jsonPreview: json !== null ? scrubPayloadForDiagnostic(json) : undefined,
          bodySnippet: json === null && step.bodyText ? step.bodyText.slice(0, 300) : undefined,
        });
      }

      if (step.response.ok && json !== null) {
        capturedJsonPayloads.push({
          url: step.finalUrl,
          maskedUrl: masked,
          status,
          data: json,
        });
      } else if (step.response.ok && step.bodyText) {
        if (htmlSnapshots.length < 6) {
          htmlSnapshots.push(step.bodyText.slice(0, 80_000));
        }
        for (const embedded of extractEmbeddedSpaJson(step.bodyText)) {
          capturedJsonPayloads.push({
            url: step.finalUrl,
            maskedUrl: masked,
            status,
            data: embedded,
          });
        }
      }

      return {
        url: step.finalUrl,
        status,
        contentType,
        json,
        bodyText: step.bodyText,
        latencyMs: Date.now() - reqStart,
      };
    } catch {
      return null;
    }
  };

  // ========================================================================
  // Passo 1 & 2: Carregar página de clientes (/iptv/clients) e config (/store/config)
  // ========================================================================
  const clientsRes = await probeEndpoint(clientsTargetUrl);
  const configRes = await probeEndpoint(configTargetUrl);

  const clientsHtmlPreview = extractTableAndScriptPreview(clientsRes?.bodyText || '');
  const configHtmlPreview = extractTableAndScriptPreview(configRes?.bodyText || '');

  // ========================================================================
  // Extração de Clientes (Prioridade 1: XHR real / DataTables; Prioridade 2: HTML DOM / JSON)
  // ========================================================================
  let bestCustomers: ParsedExternalCustomer[] = [];
  let bestDetectedFields: string[] = [];
  let currentUrl = clientsRes?.url || clientsTargetUrl;
  let lastClientsStatus: number | null = clientsRes?.status ?? authRes.httpStatus;
  let lastClientsBody = clientsRes?.bodyText || '';
  let pagesConsulted = clientsRes ? 1 : 0;
  let totalRecordsReported: number | undefined;
  let isConfirmedEmptyList = false;
  let dataTableFailureReason: string | null = null;
  let firstDataTablePayload: unknown = undefined;
  let primaryEndpointUsed = maskUrlForDiagnostic(currentUrl);
  let dataTableEndpointLatencyMs = clientsRes?.latencyMs ?? 0;

  if (clientsRes) {
    if (clientsRes.json !== null) {
      const parsed = parseCustomersWithMapping(clientsRes.json, server.fieldMapping);
      bestCustomers = parsed.customers;
      bestDetectedFields = parsed.detectedFields;
      const jsonObj =
        clientsRes.json && typeof clientsRes.json === 'object' && !Array.isArray(clientsRes.json)
          ? (clientsRes.json as Record<string, unknown>)
          : null;
      const explicitTotal = Number(
        jsonObj?.recordsTotal ?? jsonObj?.total ?? (Array.isArray(clientsRes.json) ? clientsRes.json.length : NaN),
      );
      if (Number.isFinite(explicitTotal)) {
        totalRecordsReported = explicitTotal;
      }
      if (clientsRes.status && clientsRes.status >= 200 && clientsRes.status < 300 && bestCustomers.length === 0) {
        if (
          Array.isArray(clientsRes.json) ||
          explicitTotal === 0 ||
          (jsonObj &&
            (Array.isArray(jsonObj.data) || Array.isArray(jsonObj.clients) || Array.isArray(jsonObj.lines)))
        ) {
          isConfirmedEmptyList = true;
        }
      }
    } else if (clientsRes.bodyText && !isLoginHtml(clientsRes.bodyText)) {
      const htmlParsed = parseHtmlCustomers(clientsRes.bodyText);
      if (htmlParsed.customers.length > 0) {
        bestCustomers = htmlParsed.customers;
        bestDetectedFields = htmlParsed.detectedFields;
        totalRecordsReported = htmlParsed.customers.length;
      } else {
        for (const embedded of extractEmbeddedSpaJson(clientsRes.bodyText)) {
          const parsed = parseCustomersWithMapping(embedded, server.fieldMapping);
          if (parsed.customers.length > 0) {
            bestCustomers = parsed.customers;
            bestDetectedFields = parsed.detectedFields;
            totalRecordsReported = parsed.customers.length;
            break;
          }
        }
      }

      // Prioridade 1: Se a página contém configuração DataTables (ajax + columns + _csrf_token),
      // executar a requisição XHR real paginada (ex: /sys/api.php?action=get_clients&reseller=...)
      if (bestCustomers.length === 0) {
        const dtConfig = extractDataTableConfigFromHtml(clientsRes.bodyText, currentUrl);
        if (dtConfig) {
          const seenCustomers = new Set<string>();
          const collectedCustomers: ParsedExternalCustomer[] = [];
          const maxPages = 60;
          let dtPages = 0;
          let dtRetriedReauth = false;

          for (let pageIdx = 0; pageIdx < maxPages; pageIdx += 1) {
            if (pageIdx > 0) await sleep(250);
            const startOffset = pageIdx * dtConfig.pageLength;
            const drawNumber = pageIdx + 1;
            const dtParams = buildDataTableParams(
              dtConfig,
              drawNumber,
              startOffset,
              dtConfig.pageLength,
              session.csrfToken,
            );

            let requestUrl = dtConfig.ajaxUrl;
            const fetchInit: RequestInit = {
              method: dtConfig.method,
              headers: {
                Accept: 'application/json, text/javascript, */*; q=0.01',
                'X-Requested-With': 'XMLHttpRequest',
                Referer: currentUrl,
              },
            };

            if (dtConfig.method === 'GET') {
              const u = new URL(dtConfig.ajaxUrl);
              dtParams.forEach((v, k) => {
                u.searchParams.set(k, v);
              });
              requestUrl = u.toString();
            } else {
              (fetchInit.headers as Record<string, string>)['Content-Type'] =
                'application/x-www-form-urlencoded; charset=UTF-8';
              fetchInit.body = dtParams.toString();
            }

            primaryEndpointUsed = maskUrlForDiagnostic(dtConfig.ajaxUrl);
            const dtStart = Date.now();
            let dtStep = await fetchHttpWithSession(requestUrl, fetchInit, session, 5, server);
            dataTableEndpointLatencyMs = Date.now() - dtStart;

            if (
              (dtStep.response.status === 401 ||
                dtStep.response.status === 403 ||
                isLoginHtml(dtStep.bodyText)) &&
              !dtRetriedReauth
            ) {
              dtRetriedReauth = true;
              reauthenticated = true;
              server.sessionCookie = undefined;
              const freshSession = await createHttpSessionState(server, baseUrl);
              const reAuth = await authenticateHttpRpa({
                server,
                baseUrl,
                loginEntryUrl,
                session: freshSession,
                probedDetails,
                probedUrlSet,
                capturedJsonPayloads,
                htmlSnapshots,
              });
              if (reAuth.ok) {
                session.jar = freshSession.jar;
                session.bearerToken = freshSession.bearerToken;
                session.csrfToken = freshSession.csrfToken;
                const refreshedClients = await probeEndpoint(clientsTargetUrl);
                if (refreshedClients?.bodyText) {
                  const freshCsrf = extractCsrfTokenFromHtml(refreshedClients.bodyText);
                  if (freshCsrf) session.csrfToken = freshCsrf;
                }
                const retryParams = buildDataTableParams(
                  dtConfig,
                  drawNumber,
                  startOffset,
                  dtConfig.pageLength,
                  session.csrfToken,
                );
                let retryUrl = dtConfig.ajaxUrl;
                const retryInit: RequestInit = {
                  method: dtConfig.method,
                  headers: {
                    Accept: 'application/json, text/javascript, */*; q=0.01',
                    'X-Requested-With': 'XMLHttpRequest',
                    Referer: currentUrl,
                  },
                };
                if (dtConfig.method === 'GET') {
                  const u = new URL(dtConfig.ajaxUrl);
                  retryParams.forEach((v, k) => {
                    u.searchParams.set(k, v);
                  });
                  retryUrl = u.toString();
                } else {
                  (retryInit.headers as Record<string, string>)['Content-Type'] =
                    'application/x-www-form-urlencoded; charset=UTF-8';
                  retryInit.body = retryParams.toString();
                }
                const retryStart = Date.now();
                dtStep = await fetchHttpWithSession(retryUrl, retryInit, session, 5, server);
                dataTableEndpointLatencyMs = Date.now() - retryStart;
              }
            }

            const dtStatus = dtStep.response.status;
            const dtCt = dtStep.response.headers.get('content-type') || '';
            const dtMasked = maskUrlForDiagnostic(dtStep.finalUrl);
            lastClientsStatus = dtStatus;
            probedUrlSet.add(dtMasked);
            if (probedDetails.length < 60) {
              probedDetails.push({ url: dtMasked, method: dtConfig.method, status: dtStatus, contentType: dtCt });
            }

            const dtJson = tryParseJson(dtStep.bodyText);
            if (testedEndpointsSummary.length < 60) {
              testedEndpointsSummary.push({
                url: dtMasked,
                method: dtConfig.method,
                status: dtStatus,
                contentType: dtCt,
                jsonPreview: dtJson !== null ? scrubPayloadForDiagnostic(dtJson) : undefined,
                bodySnippet: dtJson === null && dtStep.bodyText ? dtStep.bodyText.slice(0, 300) : undefined,
              });
            }

            if (dtStatus === 429) {
              rateLimited = true;
              dataTableFailureReason = 'HTTP 429: Painel externo limitou temporariamente as requisições.';
              break;
            }
            if (dtStatus === 401 || dtStatus === 403 || isLoginHtml(dtStep.bodyText)) {
              dataTableFailureReason = `HTTP ${dtStatus}: Sessão não autorizada ou expirada ao consultar DataTables.`;
              break;
            }
            if (!dtStep.response.ok) {
              dataTableFailureReason = `HTTP ${dtStatus}: Erro retornado pelo endpoint DataTables.`;
              break;
            }
            if (!dtJson || typeof dtJson !== 'object' || Array.isArray(dtJson)) {
              dataTableFailureReason = 'Resposta não JSON recebida do endpoint DataTables.';
              break;
            }

            const dtObj = dtJson as Record<string, unknown>;
            if (dtObj.success === false || dtObj.result === 'error') {
              dataTableFailureReason = String(dtObj.message || dtObj.error || 'Painel retornou erro na consulta de clientes.');
              break;
            }
            if (!Array.isArray(dtObj.data)) {
              dataTableFailureReason = 'Payload DataTables sem array "data".';
              break;
            }

            dtPages += 1;
            if (firstDataTablePayload === undefined) {
              firstDataTablePayload = dtJson;
            }

            const recTotal = Number(dtObj.recordsTotal);
            const recFiltered = Number(dtObj.recordsFiltered);
            if (Number.isFinite(recTotal) && recTotal >= 0) {
              totalRecordsReported = recTotal;
            }

            if (dtObj.data.length === 0) {
              if (recTotal === 0 && (Number.isNaN(recFiltered) || recFiltered === 0)) {
                isConfirmedEmptyList = true;
              }
              break;
            }

            const parsedPage = parseCustomersWithMapping(dtJson, server.fieldMapping);
            if (bestDetectedFields.length === 0 && parsedPage.detectedFields.length > 0) {
              bestDetectedFields = parsedPage.detectedFields;
            }

            let newInPage = 0;
            for (const cus of parsedPage.customers) {
              const dedupKey = cus.externalId
                ? `id:${cus.externalId}`
                : `user:${cus.username.toLowerCase()}`;
              if (!seenCustomers.has(dedupKey)) {
                seenCustomers.add(dedupKey);
                collectedCustomers.push(cus);
                newInPage += 1;
              }
            }

            if (newInPage === 0) break;
            if (Number.isFinite(recFiltered) && recFiltered > 0 && collectedCustomers.length >= recFiltered) {
              break;
            }
            if (Number.isFinite(recTotal) && recTotal > 0 && collectedCustomers.length >= recTotal) {
              break;
            }
            if (
              dtObj.data.length < dtConfig.pageLength &&
              !(Number.isFinite(recTotal) && recTotal > collectedCustomers.length)
            ) {
              break;
            }
          }

          if (dtPages > 0) {
            pagesConsulted = dtPages;
          }
          if (collectedCustomers.length > 0) {
            bestCustomers = collectedCustomers;
          }
        }
      }
    }
  }

  // ========================================================================
  // Parse de Planos (/store/config, com fallback opcional a /plans quando linkado no HTML)
  // ========================================================================
  let bestPlans: ParsedExternalPlan[] = [];
  let effectiveConfigRes = configRes;
  const configHtml = configRes?.bodyText || '';

  const parsePlansFromResponse = (resObj: typeof configRes): ParsedExternalPlan[] => {
    if (!resObj) return [];
    if (resObj.json !== null) {
      return parsePlans(resObj.json);
    }
    if (resObj.bodyText) {
      const htmlPlans = parseHtmlPlans(resObj.bodyText);
      if (htmlPlans.length > 0) return htmlPlans;
      for (const embedded of extractEmbeddedSpaJson(resObj.bodyText)) {
        const plans = parsePlans(embedded);
        if (plans.length > 0) return plans;
      }
    }
    return [];
  };

  bestPlans = parsePlansFromResponse(configRes);

  if (
    bestPlans.length === 0 &&
    !server.configPath &&
    clientsRes?.bodyText &&
    /href\s*=\s*["']\/?plans["']/i.test(clientsRes.bodyText)
  ) {
    const plansUrl = new URL('/plans', baseUrl).toString();
    const plansFallbackRes = await probeEndpoint(plansUrl);
    if (plansFallbackRes) {
      const fallbackPlans = parsePlansFromResponse(plansFallbackRes);
      if (fallbackPlans.length > 0) {
        bestPlans = fallbackPlans;
        effectiveConfigRes = plansFallbackRes;
      } else {
        const plansDtConfig = extractDataTableConfigFromHtml(plansFallbackRes.bodyText, plansFallbackRes.url);
        if (plansDtConfig) {
          const dtParams = buildDataTableParams(plansDtConfig, 1, 0, 100, session.csrfToken);
          const u = new URL(plansDtConfig.ajaxUrl);
          if (plansDtConfig.method === 'GET') {
            dtParams.forEach((v, k) => u.searchParams.set(k, v));
          }
          try {
            const dtPlansStep = await fetchHttpWithSession(
              u.toString(),
              {
                method: plansDtConfig.method,
                headers: {
                  Accept: 'application/json, text/javascript, */*; q=0.01',
                  'X-Requested-With': 'XMLHttpRequest',
                  Referer: plansFallbackRes.url,
                },
                body: plansDtConfig.method === 'POST' ? dtParams.toString() : undefined,
              },
              session,
              5,
              server,
            );
            const dtPlansJson = tryParseJson(dtPlansStep.bodyText);
            if (dtPlansJson) {
              const dtParsedPlans = parsePlans(dtPlansJson);
              if (dtParsedPlans.length > 0) {
                bestPlans = dtParsedPlans;
                effectiveConfigRes = {
                  url: dtPlansStep.finalUrl,
                  status: dtPlansStep.response.status,
                  contentType: dtPlansStep.response.headers.get('content-type') || '',
                  json: dtPlansJson,
                  bodyText: dtPlansStep.bodyText,
                  latencyMs: 0,
                };
              }
            }
          } catch {
            // ignore optional /plans DataTables fallback failure
          }
        }
      }
    }
  }

  // ========================================================================
  // Leitura de Créditos / Saldo dos dados capturados
  // ========================================================================
  const creditInfo = extractExactCreditsFromPayloads(capturedJsonPayloads, htmlSnapshots);
  if (creditInfo.credits === undefined && (clientsRes?.bodyText || configRes?.bodyText)) {
    const fallbackCredits = extractExactCreditsFromPayloads(
      [],
      [clientsRes?.bodyText || '', configRes?.bodyText || ''],
    );
    if (fallbackCredits.credits !== undefined) {
      creditInfo.credits = fallbackCredits.credits;
      creditInfo.source = fallbackCredits.source;
    }
  }

  // Extrair endpoints encontrados nos scripts (sem chamadas cegas)
  const discoveredEndpointsFromJs: string[] = [];
  for (const snippet of [clientsHtmlPreview, configHtmlPreview, authRes.lastHtml || '']) {
    for (const ep of extractApiEndpointsFromJs(snippet)) {
      if (!discoveredEndpointsFromJs.includes(ep)) {
        discoveredEndpointsFromJs.push(ep);
      }
    }
  }
  session.discoveredJsEndpoints = discoveredEndpointsFromJs;

  const visibleText = extractVisibleTextSummary(lastClientsBody || configHtml);
  const interceptedApiUrls = Array.from(probedUrlSet);
  const cookiesObtained = await getCookiesSummaryForDiagnostic(session.jar, baseUrl);

  const clientsRawSample = {
    endpoint: primaryEndpointUsed,
    targetUrl: clientsTargetUrl,
    httpStatus: lastClientsStatus,
    pagesConsulted,
    recordsTotal: totalRecordsReported ?? bestCustomers.length,
    clientsHtmlPreview,
    payload: firstDataTablePayload
      ? scrubPayloadForDiagnostic(firstDataTablePayload)
      : clientsRes?.json
        ? scrubPayloadForDiagnostic(clientsRes.json)
        : undefined,
    customersFound: bestCustomers.length,
    sample: bestCustomers.slice(0, 5).map((c) => ({
      ...c,
      password: c.password ? '[REDACTED]' : '',
    })),
    testedEndpointsSummary: testedEndpointsSummary.filter(
      (s) => s.url === clientsTargetUrl || s.url.includes('action=get_clients'),
    ),
    interceptedApiUrls,
  };

  const plansRawSample = {
    endpoint: maskUrlForDiagnostic(effectiveConfigRes?.url || configTargetUrl),
    targetUrl: configTargetUrl,
    httpStatus: effectiveConfigRes?.status ?? null,
    configHtmlPreview,
    payload: effectiveConfigRes?.json ? scrubPayloadForDiagnostic(effectiveConfigRes.json) : undefined,
    plansFound: bestPlans.length,
    sample: bestPlans.slice(0, 5),
    testedEndpointsSummary: testedEndpointsSummary.filter((s) => s.url === configTargetUrl),
    interceptedApiUrls,
  };

  const serializedCookies =
    (await session.jar.getCookieString(currentUrl)) || (await session.jar.getCookieString(baseUrl));
  if (session.bearerToken) {
    server.sessionCookie = `Bearer ${session.bearerToken}`;
  } else if (serializedCookies) {
    server.sessionCookie = serializedCookies;
  }

  const isClientsRedirectedToLogin = isLoginHtml(lastClientsBody);
  const emptyTbodyDetected = hasEmptyHtmlTableBody(lastClientsBody);
  const clientsHttpOk = Boolean(clientsRes && clientsRes.status !== null && clientsRes.status < 400);

  let failureReason: string | null = null;
  if (rateLimited) {
    failureReason = dataTableFailureReason || 'HTTP 429: Painel externo limitou requisições temporariamente.';
  } else if (!clientsRes) {
    failureReason = `Falha de rede ao acessar ${clientsTargetUrl}.`;
  } else if (clientsRes.status === 401 || clientsRes.status === 403 || isClientsRedirectedToLogin) {
    failureReason = `Sessão expirada ou bloqueada (HTTP ${lastClientsStatus ?? 401}) ao acessar ${clientsPath}.`;
  } else if (!clientsHttpOk) {
    failureReason = `HTTP ${clientsRes.status} ao acessar ${clientsPath}.`;
  } else if (dataTableFailureReason) {
    failureReason = dataTableFailureReason;
  } else if (bestCustomers.length === 0 && !isConfirmedEmptyList && emptyTbodyDetected) {
    failureReason =
      `Página ${clientsPath} retornou HTTP 200 com <tbody> vazio e nenhum registro foi extraído via XHR/API.`;
  } else if (bestCustomers.length === 0 && !isConfirmedEmptyList && bestPlans.length === 0 && creditInfo.credits === undefined) {
    failureReason = `Nenhum cliente ou dado estruturado encontrado em ${clientsPath}.`;
  }

  const hasSessionSuccess =
    failureReason === null &&
    (bestCustomers.length > 0 ||
      isConfirmedEmptyList ||
      bestPlans.length > 0 ||
      creditInfo.credits !== undefined);

  const techLog: RpaTechnicalLog = {
    authStatus: reauthenticated ? 'REAUTHENTICATED' : 'AUTHENTICATED',
    connectionStatus: rateLimited
      ? 'RATE_LIMITED'
      : lastClientsStatus === 401 || lastClientsStatus === 403 || isClientsRedirectedToLogin
        ? 'UNAUTHORIZED'
        : hasSessionSuccess
          ? 'CONNECTED'
          : 'ERROR',
    endpointUsed: primaryEndpointUsed,
    httpStatus: lastClientsStatus ?? authRes.httpStatus,
    responseTimeMs: dataTableEndpointLatencyMs || Date.now() - opStart,
    recordsReceived: bestCustomers.length,
    pagesConsulted,
    isConfirmedEmptyList,
    failureReason,
  };

  console.info('[HTTP_LIGHTWEIGHT_RPA][SyncDiagnostic]', {
    serverId: server.id,
    serverName: server.name,
    ...techLog,
  });

  server.status = hasSessionSuccess ? 'ONLINE' : 'OFFLINE';
  if (hasSessionSuccess) {
    server.lastSyncAt = new Date().toISOString();
  }
  server.updatedAt = new Date().toISOString();
  persistStore();

  return {
    ok: hasSessionSuccess,
    httpStatus: lastClientsStatus ?? authRes.httpStatus ?? (hasSessionSuccess ? 200 : 502),
    actionUsed: 'HTTP_LIGHTWEIGHT_RPA',
    message: failureReason
      ? failureReason
      : isConfirmedEmptyList && bestCustomers.length === 0
        ? `Sessão HTTP leve autenticada · Painel confirmou 0 clientes cadastrados (${pagesConsulted} página).`
        : `Sessão HTTP leve concluída · ${bestCustomers.length} cliente(s) em ${pagesConsulted} página(s), ${bestPlans.length} plano(s).`,
    creditsRemaining: creditInfo.credits,
    customers: bestCustomers,
    detectedFields: bestDetectedFields,
    plans: bestPlans,
    totalRecordsReported,
    pagesConsulted,
    isConfirmedEmptyList,
    technicalLog: techLog,
    infoDiagnostic: {
      engine: 'HTTP_LIGHTWEIGHT_RPA',
      currentUrl,
      clientsTargetUrl,
      configTargetUrl,
      visibleText,
      clientsHtmlPreview,
      configHtmlPreview,
      capturedTokenMasked: maskSecretForDiagnostic(session.bearerToken) || null,
      cookiesObtained,
      csrfToken: session.csrfToken ? maskSecretForDiagnostic(session.csrfToken) : null,
      extractedJsEndpoints: discoveredEndpointsFromJs,
      testedEndpointsSummary: testedEndpointsSummary.slice(0, 50),
      interceptedApiUrls,
      interceptedApiDetails: probedDetails,
      creditsExtracted: creditInfo.credits ?? null,
      creditsSource: creditInfo.source,
      technicalLog: techLog,
      screenshotDataUrl: null,
    },
    clientsRawSample,
    plansRawSample,
  };
}

export async function inspectPanelWithHttp(
  server: ServerRecord,
  options: { forceRefresh?: boolean } = {},
): Promise<LightweightRpaInspectionResult> {
  pruneExpiredCache();
  const now = Date.now();
  const cached = inspectionCache.get(server.id);

  if (!options.forceRefresh && cached) {
    if (cached.promise) return cached.promise;
    if (cached.result && cached.expiresAt > now) return cached.result;
  }

  const promise = enqueuePanelOperation(() => executeLightweightHttpInspection(server))
    .then((result) => {
      inspectionCache.set(server.id, {
        expiresAt: Date.now() + INSPECTION_CACHE_TTL_MS,
        result,
      });
      return result;
    })
    .catch((err) => {
      inspectionCache.delete(server.id);
      throw err;
    });

  inspectionCache.set(server.id, {
    expiresAt: now + INSPECTION_CACHE_TTL_MS,
    promise,
  });

  return promise;
}

export const inspectPanelWithStealthBrowser = inspectPanelWithHttp;

interface ExtractedWriteEndpoint {
  url: string;
  method: 'GET' | 'POST';
  action?: string;
  idParam?: string;
  durationParam?: string;
}

interface ExtractedWriteConfig {
  renew?: ExtractedWriteEndpoint;
  block?: ExtractedWriteEndpoint;
  delete?: ExtractedWriteEndpoint;
}

interface InterpretedWriteResponse {
  ok: boolean;
  httpStatus: number;
  message: string;
  newExpiresAt?: string;
  creditsRemaining?: number;
  username?: string;
  password?: string;
  isAuthError: boolean;
  isRateLimited: boolean;
  isActionUnknown: boolean;
  isBusinessError: boolean;
  isHtmlDecoy: boolean;
}

function extractMessageFromWriteJson(json: unknown): string | null {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const obj = json as Record<string, unknown>;
  for (const key of ['message', 'msg', 'error', 'erro', 'detail', 'reason']) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

export function interpretWritePanelResponse(
  status: number,
  headers: Headers,
  bodyText: string,
  strictConfirm = true,
): InterpretedWriteResponse {
  const ct = (headers.get('content-type') || '').toLowerCase();
  const trimmed = String(bodyText || '').trim();
  const lower = trimmed.toLowerCase();

  if (status === 429) {
    return {
      ok: false,
      httpStatus: 429,
      message: 'HTTP 429: Painel externo limitou temporariamente as requisições.',
      isAuthError: false,
      isRateLimited: true,
      isActionUnknown: false,
      isBusinessError: false,
      isHtmlDecoy: false,
    };
  }

  if (isCloudflareChallengeBody(status, headers, bodyText)) {
    return {
      ok: false,
      httpStatus: status || 403,
      message: 'Bloqueio de IP / WAF (Cloudflare) no painel externo.',
      isAuthError: true,
      isRateLimited: false,
      isActionUnknown: false,
      isBusinessError: false,
      isHtmlDecoy: true,
    };
  }

  if (status === 401 || status === 403 || status === 419 || isLoginHtml(bodyText)) {
    const json = tryParseJson(bodyText) as Record<string, unknown> | null;
    const errCode = typeof json?.error === 'string' ? json.error : '';
    const msg = extractMessageFromWriteJson(json) || `HTTP ${status || 401}: Sessão/CSRF expirado ou acesso negado.`;
    return {
      ok: false,
      httpStatus: status === 200 ? 401 : status || 401,
      message: msg,
      isAuthError: true,
      isRateLimited: false,
      isActionUnknown: errCode === 'invalid_action' || errCode === 'unknown_action',
      isBusinessError: false,
      isHtmlDecoy: isLoginHtml(bodyText),
    };
  }

  const isHtml =
    ct.includes('text/html') ||
    lower.startsWith('<!doctype') ||
    lower.startsWith('<html') ||
    lower.includes('<h1>forbidden</h1>');

  if (isHtml) {
    return {
      ok: false,
      httpStatus: status,
      message: `Painel retornou página HTML inesperada (HTTP ${status}) em vez de confirmação da operação.`,
      isAuthError: false,
      isRateLimited: false,
      isActionUnknown: status === 404,
      isBusinessError: false,
      isHtmlDecoy: true,
    };
  }

  const json = tryParseJson(bodyText);
  if (json && typeof json === 'object' && !Array.isArray(json)) {
    const obj = json as Record<string, unknown>;
    const errCode = typeof obj.error === 'string' ? obj.error.trim().toLowerCase() : '';
    const msgText = extractMessageFromWriteJson(obj);
    const msgLower = (msgText || '').toLowerCase();

    const isActionUnknown =
      errCode === 'invalid_action' ||
      errCode === 'unknown_action' ||
      errCode === 'action_not_found' ||
      msgLower.includes('invalid_action') ||
      msgLower.includes('unknown_action') ||
      msgLower.includes('action not found') ||
      msgLower.includes('ação desconhecida');

    const hasExplicitFailure =
      obj.success === false ||
      obj.ok === false ||
      obj.status === false ||
      obj.status === 0 ||
      String(obj.status || '').toLowerCase() === 'error' ||
      String(obj.result || '').toLowerCase() === 'error' ||
      obj.result === false ||
      obj.error === true ||
      Boolean(errCode) ||
      (typeof obj.erro === 'string' && obj.erro.trim().length > 0);

    if (status < 200 || status >= 300 || hasExplicitFailure) {
      const isAuthErrCode =
        errCode === 'missing_key' ||
        errCode === 'invalid_key' ||
        errCode === 'unauthorized' ||
        msgLower.includes('csrf') ||
        msgLower.includes('sessão expirada') ||
        msgLower.includes('session expired');
      return {
        ok: false,
        httpStatus: status,
        message: msgText || `Painel recusou a operação (HTTP ${status}).`,
        isAuthError: isAuthErrCode,
        isRateLimited: false,
        isActionUnknown,
        isBusinessError: !isAuthErrCode && !isActionUnknown && status >= 200 && status < 500,
        isHtmlDecoy: false,
      };
    }

    const dataSub =
      obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
        ? (obj.data as Record<string, unknown>)
        : obj.user && typeof obj.user === 'object' && !Array.isArray(obj.user)
          ? (obj.user as Record<string, unknown>)
          : obj.cliente && typeof obj.cliente === 'object' && !Array.isArray(obj.cliente)
            ? (obj.cliente as Record<string, unknown>)
            : obj.account && typeof obj.account === 'object' && !Array.isArray(obj.account)
              ? (obj.account as Record<string, unknown>)
              : undefined;

    const pickString = (...vals: unknown[]): string | undefined => {
      for (const v of vals) {
        if (typeof v === 'string' && v.trim()) return v.trim();
        if (typeof v === 'number' && Number.isFinite(v)) return String(v);
      }
      return undefined;
    };

    const extractedUser = pickString(
      obj.username,
      obj.usuario,
      obj.login,
      typeof obj.user === 'string' ? obj.user : undefined,
      dataSub?.username,
      dataSub?.usuario,
      dataSub?.login,
      typeof dataSub?.user === 'string' ? dataSub.user : undefined,
    );
    const extractedPass = pickString(
      obj.password,
      obj.senha,
      obj.pass,
      dataSub?.password,
      dataSub?.senha,
      dataSub?.pass,
    );

    const rawExp =
      obj.new_exp_date ??
      obj.exp_date ??
      obj.expires_at ??
      obj.expiresAt ??
      obj.vencimento ??
      obj.data_expiracao ??
      dataSub?.exp_date ??
      dataSub?.expires_at ??
      dataSub?.expiresAt ??
      dataSub?.vencimento ??
      dataSub?.data_expiracao;
    const newExpiresAt = rawExp ? parseFlexibleExpiry(rawExp) : undefined;
    const creditsRemaining = extractCreditsFromJson(obj);

    const hasExplicitPositive =
      obj.success === true ||
      obj.ok === true ||
      obj.status === true ||
      obj.status === 1 ||
      String(obj.status || '').toLowerCase() === 'success' ||
      String(obj.result || '').toLowerCase() === 'success' ||
      String(obj.result || '').toLowerCase() === 'ok' ||
      obj.renewed === true ||
      obj.blocked === true ||
      obj.unblocked === true ||
      obj.deleted === true ||
      Boolean(newExpiresAt) ||
      Boolean(extractedUser && extractedPass) ||
      /sucesso|renovad|renewed|extended|bloquead|desbloquead|excluid|success|criado|gerado/i.test(msgLower);

    if (strictConfirm && !hasExplicitPositive) {
      return {
        ok: false,
        httpStatus: status,
        message: msgText || 'Resposta JSON do painel não confirmou explicitamente a conclusão da operação.',
        isAuthError: false,
        isRateLimited: false,
        isActionUnknown: false,
        isBusinessError: false,
        isHtmlDecoy: false,
      };
    }

    return {
      ok: true,
      httpStatus: status,
      message: msgText || `Operação confirmada pelo painel (HTTP ${status}).`,
      newExpiresAt,
      creditsRemaining,
      username: extractedUser,
      password: extractedPass,
      isAuthError: false,
      isRateLimited: false,
      isActionUnknown: false,
      isBusinessError: false,
      isHtmlDecoy: false,
    };
  }

  // Resposta texto não JSON (ex: "ok", "success")
  if (status >= 200 && status < 300) {
    if (!strictConfirm || /^(ok|success|true|1|renovado)$/i.test(trimmed)) {
      return {
        ok: true,
        httpStatus: status,
        message: trimmed || `HTTP ${status}`,
        isAuthError: false,
        isRateLimited: false,
        isActionUnknown: false,
        isBusinessError: false,
        isHtmlDecoy: false,
      };
    }
  }

  return {
    ok: false,
    httpStatus: status,
    message: trimmed.slice(0, 200) || `HTTP ${status}: Resposta inválida do painel externo.`,
    isAuthError: false,
    isRateLimited: false,
    isActionUnknown: status === 404 || status === 405,
    isBusinessError: false,
    isHtmlDecoy: false,
  };
}

export function extractPanelWriteConfigFromHtml(
  html: string,
  pageUrl: string,
): ExtractedWriteConfig {
  const result: ExtractedWriteConfig = {};
  if (!html || typeof html !== 'string') return result;

  let scriptTexts = '';
  try {
    const $ = cheerio.load(html);
    $('script').each((_, el) => {
      const t = $(el).html();
      if (t) scriptTexts += `\n${t}`;
    });
  } catch {
    scriptTexts = html;
  }
  if (!scriptTexts) scriptTexts = html;

  const findAjaxNearSelector = (
    selectorHint: RegExp,
    actionHint: RegExp,
  ): ExtractedWriteEndpoint | undefined => {
    const actionMatch = scriptTexts.match(actionHint);
    const sliceStart =
      actionMatch?.index !== undefined
        ? Math.max(0, actionMatch.index - 500)
        : (() => {
            const selMatch = scriptTexts.match(selectorHint);
            return selMatch?.index !== undefined ? Math.max(0, selMatch.index - 100) : -1;
          })();
    if (sliceStart < 0) return undefined;

    const snippet = scriptTexts.slice(sliceStart, sliceStart + 1800);
    const urlMatch = snippet.match(/\burl\s*:\s*["'`]([^"'`]+)["'`]/i);
    const typeMatch = snippet.match(/\b(?:type|method)\s*:\s*["'](GET|POST)["']/i);
    const actMatch = snippet.match(/\baction\s*[:=]\s*["']([^"']+)["']/i);
    if (!urlMatch?.[1] && !actMatch?.[1]) return undefined;

    try {
      const resolvedUrl = urlMatch?.[1]
        ? new URL(urlMatch[1].trim(), pageUrl).toString()
        : new URL('/sys/api.php', pageUrl).toString();
      const idParamMatch = snippet.match(/\b(client_id|user_id|line_id|id)\s*:/i);
      const durParamMatch = snippet.match(/\b(months|meses|days|dias)\s*:/i);
      return {
        url: resolvedUrl,
        method: typeMatch?.[1]?.toUpperCase() === 'POST' ? 'POST' : 'GET',
        action: actMatch?.[1]?.trim(),
        idParam: idParamMatch?.[1],
        durationParam: durParamMatch?.[1],
      };
    } catch {
      return undefined;
    }
  };

  result.renew = findAjaxNearSelector(
    /\.btrenewplus|\.btrenew\b/i,
    /action\s*[:=]\s*["'](renew_client_plus|renew_client|extend_client)["']/i,
  );
  result.block = findAjaxNearSelector(
    /\.btblock\b/i,
    /action\s*[:=]\s*["'](toggle_block_client|block_client|toggle_block)["']/i,
  );
  result.delete = findAjaxNearSelector(
    /\.btdelete|\.btremove/i,
    /action\s*[:=]\s*["'](delete_client|remove_client)["']/i,
  );

  return result;
}

async function ensureAuthenticatedClientsSession(params: {
  server: ServerRecord;
  baseUrl: string;
  clientsPath: string;
  loginEntryUrl: string;
  session: HttpSessionState;
  forceFetchClients?: boolean;
}): Promise<{
  ok: boolean;
  httpStatus: number | null;
  authError?: string;
  clientsHtml: string;
  clientsFinalUrl: string;
  writeConfig: ExtractedWriteConfig;
}> {
  const { server, baseUrl, clientsPath, loginEntryUrl, session, forceFetchClients } = params;
  const clientsTargetUrl = resolveCandidateEndpoint(baseUrl, clientsPath);

  if (!session.bearerToken && !server.sessionCookie) {
    const auth = await authenticateHttpRpa({
      server,
      baseUrl,
      loginEntryUrl,
      session,
      probedDetails: [],
      probedUrlSet: new Set<string>(),
      capturedJsonPayloads: [],
      htmlSnapshots: [],
    });
    if (!auth.ok) {
      return {
        ok: false,
        httpStatus: auth.httpStatus ?? 401,
        authError: auth.authError || 'Falha na autenticação HTTP no painel externo.',
        clientsHtml: '',
        clientsFinalUrl: clientsTargetUrl,
        writeConfig: {},
      };
    }
  }

  let clientsHtml = '';
  let clientsFinalUrl = clientsTargetUrl;
  let lastStatus: number | null = 200;

  if (forceFetchClients || !session.csrfToken) {
    try {
      let page = await fetchHttpWithSession(
        clientsTargetUrl,
        {
          method: 'GET',
          headers: {
            Accept: 'text/html,application/json,*/*;q=0.8',
            Referer: baseUrl,
          },
        },
        session,
        3,
        server,
      );
      lastStatus = page.response.status;
      if (page.response.status === 401 || page.response.status === 403 || isLoginHtml(page.bodyText)) {
        server.sessionCookie = undefined;
        const freshSession = await createHttpSessionState(server, baseUrl);
        const reAuth = await authenticateHttpRpa({
          server,
          baseUrl,
          loginEntryUrl,
          session: freshSession,
          probedDetails: [],
          probedUrlSet: new Set<string>(),
          capturedJsonPayloads: [],
          htmlSnapshots: [],
        });
        if (!reAuth.ok) {
          return {
            ok: false,
            httpStatus: reAuth.httpStatus ?? 401,
            authError: reAuth.authError || 'Sessão expirada e falha ao reautenticar no painel externo.',
            clientsHtml: '',
            clientsFinalUrl: clientsTargetUrl,
            writeConfig: {},
          };
        }
        session.jar = freshSession.jar;
        session.bearerToken = freshSession.bearerToken;
        if (freshSession.csrfToken) session.csrfToken = freshSession.csrfToken;
        page = await fetchHttpWithSession(
          clientsTargetUrl,
          {
            method: 'GET',
            headers: {
              Accept: 'text/html,application/json,*/*;q=0.8',
              Referer: baseUrl,
            },
          },
          session,
          3,
          server,
        );
        lastStatus = page.response.status;
      }

      if (page.response.status === 401 || page.response.status === 403 || isLoginHtml(page.bodyText)) {
        return {
          ok: false,
          httpStatus: page.response.status === 200 ? 401 : page.response.status,
          authError: `Sessão não autorizada (HTTP ${page.response.status}) ao acessar ${clientsPath}.`,
          clientsHtml: page.bodyText,
          clientsFinalUrl: page.finalUrl,
          writeConfig: {},
        };
      }

      clientsHtml = page.bodyText || '';
      clientsFinalUrl = page.finalUrl;
      const freshCsrf = extractCsrfTokenFromHtml(clientsHtml);
      if (freshCsrf) session.csrfToken = freshCsrf;
    } catch (err) {
      return {
        ok: false,
        httpStatus: lastStatus,
        authError: err instanceof Error ? err.message : 'Erro de rede ao validar sessão no painel externo.',
        clientsHtml: '',
        clientsFinalUrl: clientsTargetUrl,
        writeConfig: {},
      };
    }
  }

  return {
    ok: true,
    httpStatus: lastStatus,
    clientsHtml,
    clientsFinalUrl,
    writeConfig: clientsHtml ? extractPanelWriteConfigFromHtml(clientsHtml, clientsFinalUrl) : {},
  };
}

async function lookupCustomerInPanelSession(params: {
  server: ServerRecord;
  baseUrl: string;
  clientsPath: string;
  clientsHtml: string;
  clientsFinalUrl: string;
  session: HttpSessionState;
  externalId?: string | null;
  username: string;
}): Promise<{ customer?: ParsedExternalCustomer; creditsRemaining?: number }> {
  const { server, baseUrl, clientsPath, clientsHtml, clientsFinalUrl, session, externalId, username } = params;
  const targetUser = username.trim().toLowerCase();
  const targetId = externalId ? String(externalId).trim() : '';

  const matchRow = (list: ParsedExternalCustomer[]): ParsedExternalCustomer | undefined =>
    list.find(
      (c) =>
        (targetId && c.externalId === targetId) ||
        (targetUser && c.username.toLowerCase() === targetUser),
    );

  // 1. Tentar via DataTables XHR (se presente em clientsHtml)
  const dtConfig = clientsHtml ? extractDataTableConfigFromHtml(clientsHtml, clientsFinalUrl) : null;
  if (dtConfig) {
    try {
      const dtParams = buildDataTableParams(dtConfig, 1, 0, Math.min(dtConfig.pageLength, 50), session.csrfToken);
      if (targetUser || targetId) {
        dtParams.set('search[value]', targetUser || targetId);
      }
      let reqUrl = dtConfig.ajaxUrl;
      const init: RequestInit = {
        method: dtConfig.method,
        headers: {
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'X-Requested-With': 'XMLHttpRequest',
          Referer: clientsFinalUrl,
        },
      };
      if (dtConfig.method === 'GET') {
        const u = new URL(dtConfig.ajaxUrl);
        dtParams.forEach((v, k) => u.searchParams.set(k, v));
        reqUrl = u.toString();
      } else {
        (init.headers as Record<string, string>)['Content-Type'] =
          'application/x-www-form-urlencoded; charset=UTF-8';
        init.body = dtParams.toString();
      }
      const step = await fetchHttpWithSession(reqUrl, init, session, 3, server);
      const json = tryParseJson(step.bodyText);
      if (step.response.ok && json) {
        const parsed = parseCustomersWithMapping(json, server.fieldMapping).customers;
        const found = matchRow(parsed);
        if (found) {
          return {
            customer: found,
            creditsRemaining: extractCreditsFromJson(json) ?? (clientsHtml ? extractCreditsFromHtml(clientsHtml) : undefined),
          };
        }
      }
    } catch {
      // fallback below
    }
  }

  // 2. Fallback HTML direto ou endpoints REST derivados
  if (clientsHtml) {
    const htmlParsed = parseHtmlCustomers(clientsHtml).customers;
    const foundHtml = matchRow(htmlParsed);
    if (foundHtml) {
      return {
        customer: foundHtml,
        creditsRemaining: extractCreditsFromHtml(clientsHtml),
      };
    }
  }

  for (const clientUrl of deriveInternalRouteApiCandidates(baseUrl, clientsPath)) {
    try {
      const step = await fetchHttpWithSession(clientUrl, { method: 'GET' }, session, 3, server);
      if (!step.response.ok) continue;
      const json = tryParseJson(step.bodyText);
      const list =
        json !== null
          ? parseCustomersWithMapping(json, server.fieldMapping).customers
          : parseHtmlCustomers(step.bodyText).customers;
      const found = matchRow(list);
      if (found) {
        return {
          customer: found,
          creditsRemaining: json !== null ? extractCreditsFromJson(json) : extractCreditsFromHtml(step.bodyText),
        };
      }
    } catch {
      // continue
    }
  }

  return {};
}

async function persistHttpSessionState(
  server: ServerRecord,
  session: HttpSessionState,
  baseUrl: string,
): Promise<void> {
  const serializedCookies = await session.jar.getCookieString(baseUrl);
  if (session.bearerToken) {
    server.sessionCookie = `Bearer ${session.bearerToken}`;
  } else if (serializedCookies) {
    server.sessionCookie = serializedCookies;
  }
  persistStore();
}

export async function renewCustomerViaHttp(
  server: ServerRecord,
  params: { externalId?: string | null; username: string; days: number },
): Promise<{
  ok: boolean;
  httpStatus: number | null;
  actionUsed?: string;
  message: string;
  newExpiresAt?: string;
  creditsRemaining?: number;
}> {
  return enqueuePanelOperation(async () => {
    if (!Number.isFinite(params.days) || params.days < 1 || params.days > 3650) {
      return {
        ok: false,
        httpStatus: 422,
        message: 'Quantidade de dias inválida para renovação (permitido entre 1 e 3650 dias).',
      };
    }

    const cleanBaseUrl = String(server.url || '').trim().replace(/\/$/, '');
    const ssrf = await validatePublicHttpsUrl(cleanBaseUrl);
    if (!ssrf.valid || !ssrf.normalizedUrl) {
      return {
        ok: false,
        httpStatus: null,
        message: ssrf.error || 'URL bloqueada pela proteção SSRF.',
      };
    }

    const baseUrl = ssrf.normalizedUrl.replace(/\/$/, '');
    const clientsPath = normalizeOptionalRoutePath(server.clientsPath) || '/iptv/clients';
    const configPath = normalizeOptionalRoutePath(server.configPath) || '/store/config';
    const cleanClientsPath = clientsPath.replace(/\/$/, '');
    const loginEntryUrl = server.rpaConfig?.loginUrl?.trim()
      ? resolveCandidateEndpoint(baseUrl, server.rpaConfig.loginUrl.trim())
      : baseUrl;

    const session = await createHttpSessionState(server, baseUrl);
    const probedDetails: ProbedEndpointDetail[] = [];
    const probedUrlSet = new Set<string>();
    const capturedJsonPayloads: CapturedJsonEntry[] = [];
    const htmlSnapshots: string[] = [];

    const authSession = await ensureAuthenticatedClientsSession({
      server,
      baseUrl,
      clientsPath,
      loginEntryUrl,
      session,
      forceFetchClients: false,
    });
    if (!authSession.ok) {
      return {
        ok: false,
        httpStatus: authSession.httpStatus ?? 401,
        message: authSession.authError || 'Falha na autenticação HTTP para renovação.',
      };
    }

    let clientsHtml = authSession.clientsHtml;
    let clientsFinalUrl = authSession.clientsFinalUrl;
    let writeConfig = authSession.writeConfig;

    let resolvedExternalId = params.externalId ? String(params.externalId).trim() : '';
    let resolvedPlanExternalId: string | undefined;

    if (!resolvedExternalId && params.username) {
      const lookup = await lookupCustomerInPanelSession({
        server,
        baseUrl,
        clientsPath,
        clientsHtml,
        clientsFinalUrl,
        session,
        externalId: params.externalId,
        username: params.username,
      });
      if (lookup.customer?.externalId) resolvedExternalId = lookup.customer.externalId;
      if (lookup.customer?.planExternalId) resolvedPlanExternalId = lookup.customer.planExternalId;
    }

    if (server.configPath || !resolvedPlanExternalId) {
      for (const cfgUrl of deriveInternalRouteApiCandidates(baseUrl, configPath)) {
        try {
          const step = await fetchHttpWithSession(cfgUrl, { method: 'GET' }, session, 3, server);
          if (!step.response.ok) continue;
          const json = tryParseJson(step.bodyText);
          if (json !== null) {
            const plans = parsePlans(json);
            const matchingPlan = plans.find((p) => p.durationDays === params.days) || plans[0];
            if (matchingPlan && !resolvedPlanExternalId) {
              resolvedPlanExternalId = matchingPlan.externalPlanId;
            }
            if (plans.length > 0) break;
          }
        } catch {
          // ignore
        }
      }
    }

    const idOrUser = encodeURIComponent(resolvedExternalId || params.username);
    const months = Math.max(1, Math.round(params.days / 30));

    const refreshSessionAndCsrfOnce = async (): Promise<boolean> => {
      server.sessionCookie = undefined;
      const freshSession = await createHttpSessionState(server, baseUrl);
      const reAuth = await authenticateHttpRpa({
        server,
        baseUrl,
        loginEntryUrl,
        session: freshSession,
        probedDetails,
        probedUrlSet,
        capturedJsonPayloads,
        htmlSnapshots,
      });
      if (!reAuth.ok) return false;
      session.jar = freshSession.jar;
      session.bearerToken = freshSession.bearerToken;
      if (freshSession.csrfToken) session.csrfToken = freshSession.csrfToken;
      const refreshedClients = await ensureAuthenticatedClientsSession({
        server,
        baseUrl,
        clientsPath,
        loginEntryUrl,
        session,
        forceFetchClients: true,
      });
      if (refreshedClients.clientsHtml) {
        clientsHtml = refreshedClients.clientsHtml;
        clientsFinalUrl = refreshedClients.clientsFinalUrl;
        writeConfig = refreshedClients.writeConfig;
      }
      return refreshedClients.ok;
    };

    const verifyPostRenewExpiry = async (
      initialExpiry?: string,
      initialCredits?: number,
    ): Promise<{ expiresAt?: string; creditsRemaining?: number }> => {
      if (initialExpiry && initialCredits !== undefined) {
        return { expiresAt: initialExpiry, creditsRemaining: initialCredits };
      }
      try {
        const refreshed = await lookupCustomerInPanelSession({
          server,
          baseUrl,
          clientsPath,
          clientsHtml,
          clientsFinalUrl,
          session,
          externalId: resolvedExternalId || params.externalId,
          username: params.username,
        });
        return {
          expiresAt: initialExpiry || refreshed.customer?.expiresAt,
          creditsRemaining: initialCredits ?? refreshed.creditsRemaining,
        };
      } catch {
        return { expiresAt: initialExpiry, creditsRemaining: initialCredits };
      }
    };

    let lastFailure: { httpStatus: number | null; message: string } | null = null;
    let reauthenticated = false;

    // 1. /manager-api (apenas quando houver API Key / Bearer Token ou URL explícita /manager-api)
    if (session.bearerToken || baseUrl.includes('/manager-api')) {
      const managerUrls = [
        `${baseUrl}/manager-api?action=renew&username=${encodeURIComponent(params.username)}&days=${params.days}`,
        `${baseUrl}/manager-api?action=extend_line&username=${encodeURIComponent(params.username)}&days=${params.days}`,
        `${baseUrl}/manager-api?action=renew_line&username=${encodeURIComponent(params.username)}&days=${params.days}`,
        `${baseUrl}/manager-api?action=extend&username=${encodeURIComponent(params.username)}&days=${params.days}`,
      ];
      for (const mUrl of managerUrls) {
        try {
          const u = new URL(mUrl);
          if (resolvedExternalId) {
            u.searchParams.set('id', resolvedExternalId);
            u.searchParams.set('user_id', resolvedExternalId);
            u.searchParams.set('line_id', resolvedExternalId);
          }
          const getStep = await fetchHttpWithSession(
            u.toString(),
            {
              method: 'GET',
              headers: {
                Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
                'X-Requested-With': 'XMLHttpRequest',
                Referer: clientsFinalUrl,
              },
            },
            session,
            3,
            server,
          );
          const interpreted = interpretWritePanelResponse(
            getStep.response.status,
            getStep.response.headers,
            getStep.bodyText,
            true,
          );
          if (interpreted.ok) {
            await persistHttpSessionState(server, session, baseUrl);
            const verified = await verifyPostRenewExpiry(
              interpreted.newExpiresAt,
              interpreted.creditsRemaining,
            );
            return {
              ok: true,
              httpStatus: interpreted.httpStatus,
              actionUsed: maskUrlForDiagnostic(getStep.finalUrl),
              message: `Cliente ${params.username} renovado instantaneamente via /manager-api por +${params.days} dias.`,
              newExpiresAt:
                verified.expiresAt ||
                new Date(Date.now() + params.days * 24 * 60 * 60 * 1000).toISOString(),
              creditsRemaining: verified.creditsRemaining,
            };
          }
          if (interpreted.isRateLimited || interpreted.isBusinessError) {
            return {
              ok: false,
              httpStatus: interpreted.httpStatus,
              message: interpreted.message,
            };
          }
          if (!interpreted.isHtmlDecoy) {
            lastFailure = { httpStatus: interpreted.httpStatus, message: interpreted.message };
          }
        } catch {
          // continue
        }
      }
    }

    // 2. Fluxo nativo /sys/api.php (com CSRF + Referer + X-Requested-With; GET + POST form-urlencoded)
    const hasSysApiPanel =
      Boolean(session.csrfToken) ||
      Boolean(writeConfig.renew?.url.includes('sys/api.php')) ||
      clientsHtml.includes('sys/api.php');

    if (hasSysApiPanel) {
      if (!session.csrfToken) {
        const refreshed = await ensureAuthenticatedClientsSession({
          server,
          baseUrl,
          clientsPath,
          loginEntryUrl,
          session,
          forceFetchClients: true,
        });
        if (!refreshed.ok) {
          return {
            ok: false,
            httpStatus: refreshed.httpStatus ?? 401,
            message: refreshed.authError || 'Não foi possível obter CSRF atualizado para renovação.',
          };
        }
        clientsHtml = refreshed.clientsHtml;
        clientsFinalUrl = refreshed.clientsFinalUrl;
        writeConfig = refreshed.writeConfig;
      }

      if (!resolvedExternalId) {
        return {
          ok: false,
          httpStatus: 422,
          message: `ID externo do cliente "${params.username}" não localizado no painel para renovação.`,
        };
      }

      const sysActions = Array.from(
        new Set(
          [
            writeConfig.renew?.action,
            'renew_client_plus',
            'renew_client',
            'extend_client',
          ].filter((a): a is string => Boolean(a)),
        ),
      );
      const sysBaseUrl = writeConfig.renew?.url || `${baseUrl}/sys/api.php`;

      for (const sysAction of sysActions) {
        const methodsToTry: Array<'GET' | 'POST'> =
          writeConfig.renew?.method === 'POST' ? ['POST', 'GET'] : ['GET', 'POST'];

        let moveToNextAction = false;
        for (const method of methodsToTry) {
          const buildSysRequest = () => {
            const csrf = session.csrfToken || '';
            const queryOrForm = new URLSearchParams({
              action: sysAction,
              client_id: resolvedExternalId,
              user_id: resolvedExternalId,
              id: resolvedExternalId,
              months: String(months),
              days: String(params.days),
              ...(resolvedPlanExternalId ? { package_id: resolvedPlanExternalId } : {}),
              ...(csrf ? { _csrf_token: csrf } : {}),
            });
            if (method === 'GET') {
              const u = new URL(sysBaseUrl);
              queryOrForm.forEach((v, k) => u.searchParams.set(k, v));
              return {
                url: u.toString(),
                init: {
                  method: 'GET',
                  headers: {
                    Accept: 'application/json, text/javascript, */*; q=0.01',
                    'X-Requested-With': 'XMLHttpRequest',
                    Referer: clientsFinalUrl,
                  },
                } as RequestInit,
              };
            }
            return {
              url: sysBaseUrl,
              init: {
                method: 'POST',
                headers: {
                  Accept: 'application/json, text/javascript, */*; q=0.01',
                  'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                  'X-Requested-With': 'XMLHttpRequest',
                  Referer: clientsFinalUrl,
                  Origin: baseUrl,
                },
                body: queryOrForm.toString(),
              } as RequestInit,
            };
          };

          try {
            let req = buildSysRequest();
            let step = await fetchHttpWithSession(req.url, req.init, session, 3, server);
            let interpreted = interpretWritePanelResponse(
              step.response.status,
              step.response.headers,
              step.bodyText,
              true,
            );

            if (interpreted.isAuthError && !reauthenticated) {
              reauthenticated = true;
              const okRefresh = await refreshSessionAndCsrfOnce();
              if (okRefresh) {
                req = buildSysRequest();
                step = await fetchHttpWithSession(req.url, req.init, session, 3, server);
                interpreted = interpretWritePanelResponse(
                  step.response.status,
                  step.response.headers,
                  step.bodyText,
                  true,
                );
              }
            }

            if (interpreted.ok) {
              await persistHttpSessionState(server, session, baseUrl);
              const verified = await verifyPostRenewExpiry(
                interpreted.newExpiresAt,
                interpreted.creditsRemaining,
              );
              return {
                ok: true,
                httpStatus: interpreted.httpStatus,
                actionUsed: maskUrlForDiagnostic(step.finalUrl),
                message: `Cliente ${params.username} renovado instantaneamente via /sys/api.php por +${params.days} dias.`,
                newExpiresAt:
                  verified.expiresAt ||
                  new Date(Date.now() + params.days * 24 * 60 * 60 * 1000).toISOString(),
                creditsRemaining: verified.creditsRemaining,
              };
            }

            if (interpreted.isRateLimited || interpreted.isBusinessError) {
              return {
                ok: false,
                httpStatus: interpreted.httpStatus,
                message: interpreted.message,
              };
            }

            lastFailure = { httpStatus: interpreted.httpStatus, message: interpreted.message };
            if (interpreted.isAuthError) {
              return {
                ok: false,
                httpStatus: interpreted.httpStatus,
                message: interpreted.message,
              };
            }
            if (interpreted.isActionUnknown) {
              moveToNextAction = true;
              break;
            }
          } catch (err) {
            lastFailure = {
              httpStatus: null,
              message: err instanceof Error ? err.message : 'Erro de rede ao renovar via /sys/api.php.',
            };
          }
        }
        if (moveToNextAction) continue;
      }
    }

    // 3. Endpoints REST SPA / customizados
    const candidateRestRenewUrls = Array.from(
      new Set([
        ...(server.customActions?.renew
          ? [resolveCandidateEndpoint(baseUrl, server.customActions.renew)]
          : []),
        `${baseUrl}${cleanClientsPath}/${idOrUser}/renew`,
        `${baseUrl}/api${cleanClientsPath}/${idOrUser}/renew`,
        `${baseUrl}${cleanClientsPath}/${idOrUser}/renovar`,
        `${baseUrl}/api${cleanClientsPath}/${idOrUser}/renovar`,
        `${baseUrl}${cleanClientsPath}/renew`,
        `${baseUrl}/api${cleanClientsPath}/renew`,
        `${baseUrl}/api/clients/${idOrUser}/renew`,
        `${baseUrl}/clients/${idOrUser}/renew`,
      ]),
    );

    for (const renewUrl of candidateRestRenewUrls) {
      try {
        const makePostInit = (): RequestInit => ({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
            'X-Requested-With': 'XMLHttpRequest',
            Referer: clientsFinalUrl,
            Origin: baseUrl,
          },
          body: JSON.stringify({
            days: params.days,
            dias: params.days,
            months,
            username: params.username,
            externalId: resolvedExternalId || params.externalId || undefined,
            planId: resolvedPlanExternalId,
          }),
        });

        let step = await fetchHttpWithSession(renewUrl, makePostInit(), session, 3, server);
        let interpreted = interpretWritePanelResponse(
          step.response.status,
          step.response.headers,
          step.bodyText,
          false,
        );

        if (interpreted.isAuthError && !reauthenticated) {
          reauthenticated = true;
          const okRefresh = await refreshSessionAndCsrfOnce();
          if (okRefresh) {
            step = await fetchHttpWithSession(renewUrl, makePostInit(), session, 3, server);
            interpreted = interpretWritePanelResponse(
              step.response.status,
              step.response.headers,
              step.bodyText,
              false,
            );
          }
        }

        if (interpreted.ok) {
          await persistHttpSessionState(server, session, baseUrl);
          const verified = await verifyPostRenewExpiry(
            interpreted.newExpiresAt,
            interpreted.creditsRemaining,
          );
          return {
            ok: true,
            httpStatus: interpreted.httpStatus,
            actionUsed: maskUrlForDiagnostic(step.finalUrl),
            message: `Cliente ${params.username} renovado via HTTP leve por +${params.days} dias.`,
            newExpiresAt:
              verified.expiresAt ||
              new Date(Date.now() + params.days * 24 * 60 * 60 * 1000).toISOString(),
            creditsRemaining: verified.creditsRemaining,
          };
        }

        if (interpreted.isRateLimited || interpreted.isBusinessError) {
          return {
            ok: false,
            httpStatus: interpreted.httpStatus,
            message: interpreted.message,
          };
        }
        if (!interpreted.isHtmlDecoy && step.response.status !== 404) {
          lastFailure = { httpStatus: interpreted.httpStatus, message: interpreted.message };
        }
      } catch {
        // try next
      }
    }

    return {
      ok: false,
      httpStatus: lastFailure?.httpStatus ?? 502,
      message: lastFailure?.message || 'O painel externo recusou a renovação via RPA HTTP.',
    };
  });
}

export async function blockCustomerViaHttp(
  server: ServerRecord,
  params: { externalId?: string | null; username: string; unblock: boolean },
): Promise<{ ok: boolean; httpStatus: number | null; actionUsed?: string; message: string }> {
  return enqueuePanelOperation(async () => {
    const cleanBaseUrl = String(server.url || '').trim().replace(/\/$/, '');
    const ssrf = await validatePublicHttpsUrl(cleanBaseUrl);
    if (!ssrf.valid || !ssrf.normalizedUrl) {
      return { ok: false, httpStatus: null, message: ssrf.error || 'URL bloqueada pela proteção SSRF.' };
    }
    const baseUrl = ssrf.normalizedUrl.replace(/\/$/, '');
    const clientsPath = normalizeOptionalRoutePath(server.clientsPath) || '/iptv/clients';
    const cleanClientsPath = clientsPath.replace(/\/$/, '');
    const session = await createHttpSessionState(server, baseUrl);
    const loginEntryUrl = server.rpaConfig?.loginUrl?.trim()
      ? resolveCandidateEndpoint(baseUrl, server.rpaConfig.loginUrl.trim())
      : baseUrl;

    const authSession = await ensureAuthenticatedClientsSession({
      server,
      baseUrl,
      clientsPath,
      loginEntryUrl,
      session,
      forceFetchClients: false,
    });
    if (!authSession.ok) {
      return {
        ok: false,
        httpStatus: authSession.httpStatus ?? 401,
        message: authSession.authError || 'Falha de autenticação HTTP ao bloquear/desbloquear.',
      };
    }

    let userId = params.externalId ? String(params.externalId).trim() : '';
    let lookedUpCustomer: ParsedExternalCustomer | undefined;
    if (!userId && params.username) {
      const lookup = await lookupCustomerInPanelSession({
        server,
        baseUrl,
        clientsPath,
        clientsHtml: authSession.clientsHtml,
        clientsFinalUrl: authSession.clientsFinalUrl,
        session,
        username: params.username,
      });
      lookedUpCustomer = lookup.customer;
      if (lookup.customer?.externalId) userId = lookup.customer.externalId;
    }

    // 1. /manager-api se tiver Bearer/API key explícita
    if (session.bearerToken || baseUrl.includes('/manager-api')) {
      const actionCandidates = params.unblock
        ? ['unblock', 'unblock_line', 'enable_line']
        : ['block', 'block_line', 'disable_line'];
      for (const act of actionCandidates) {
        try {
          const u = new URL(`${baseUrl}/manager-api`);
          u.searchParams.set('action', act);
          u.searchParams.set('username', params.username);
          if (userId) {
            u.searchParams.set('id', userId);
            u.searchParams.set('user_id', userId);
          }
          const step = await fetchHttpWithSession(
            u.toString(),
            {
              method: 'GET',
              headers: {
                Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
                'X-Requested-With': 'XMLHttpRequest',
                Referer: authSession.clientsFinalUrl,
              },
            },
            session,
            3,
            server,
          );
          const interpreted = interpretWritePanelResponse(step.response.status, step.response.headers, step.bodyText, true);
          if (interpreted.ok) {
            await persistHttpSessionState(server, session, baseUrl);
            return {
              ok: true,
              httpStatus: interpreted.httpStatus,
              actionUsed: maskUrlForDiagnostic(step.finalUrl),
              message: params.unblock
                ? `Cliente ${params.username} desbloqueado via /manager-api.`
                : `Cliente ${params.username} bloqueado via /manager-api.`,
            };
          }
        } catch {
          // continue
        }
      }
    }

    // 2. /sys/api.php?action=toggle_block_client
    const hasSysApi = Boolean(session.csrfToken) || authSession.clientsHtml.includes('sys/api.php');
    if (hasSysApi) {
      if (!userId) {
        return { ok: false, httpStatus: 422, message: 'ID externo do cliente não disponível para /sys/api.php.' };
      }
      if (!session.csrfToken) {
        await ensureAuthenticatedClientsSession({
          server,
          baseUrl,
          clientsPath,
          loginEntryUrl,
          session,
          forceFetchClients: true,
        });
      }
      if (!session.csrfToken) {
        return { ok: false, httpStatus: 401, message: 'Token CSRF não disponível para /sys/api.php.' };
      }

      const blockAction = authSession.writeConfig.block?.action || 'toggle_block_client';
      const isToggleAction = blockAction.toLowerCase().includes('toggle');

      // Segurança anti-inversão para endpoints toggle: verifica estado atual no painel antes de alternar
      if (isToggleAction) {
        if (!lookedUpCustomer && (params.username || userId)) {
          const lookup = await lookupCustomerInPanelSession({
            server,
            baseUrl,
            clientsPath,
            clientsHtml: authSession.clientsHtml,
            clientsFinalUrl: authSession.clientsFinalUrl,
            session,
            externalId: userId,
            username: params.username,
          });
          lookedUpCustomer = lookup.customer;
        }
        if (lookedUpCustomer) {
          const remoteIsBlocked = lookedUpCustomer.status === 'BLOCKED';
          if (remoteIsBlocked && !params.unblock) {
            await persistHttpSessionState(server, session, baseUrl);
            return {
              ok: true,
              httpStatus: 200,
              actionUsed: 'already_blocked_skip_toggle',
              message: `Cliente ${params.username || userId} já está bloqueado no painel externo.`,
            };
          }
          if (!remoteIsBlocked && params.unblock) {
            await persistHttpSessionState(server, session, baseUrl);
            return {
              ok: true,
              httpStatus: 200,
              actionUsed: 'already_unblocked_skip_toggle',
              message: `Cliente ${params.username || userId} já está desbloqueado no painel externo.`,
            };
          }
        }
      }

      const preferredMethod = authSession.writeConfig.block?.method === 'POST' ? 'POST' : 'GET';
      const methods: Array<'GET' | 'POST'> =
        preferredMethod === 'POST' ? ['POST', 'GET'] : ['GET', 'POST'];

      for (const method of methods) {
        const qs = new URLSearchParams({
          action: blockAction,
          user_id: userId,
          client_id: userId,
          _csrf_token: session.csrfToken,
        });
        const url = method === 'GET'
          ? `${baseUrl}/sys/api.php?${qs.toString()}`
          : `${baseUrl}/sys/api.php`;
        const step = await fetchHttpWithSession(
          url,
          {
            method,
            headers: {
              Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
              'X-Requested-With': 'XMLHttpRequest',
              Referer: authSession.clientsFinalUrl,
              ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', Origin: baseUrl } : {}),
            },
            ...(method === 'POST' ? { body: qs.toString() } : {}),
          },
          session,
          3,
          server,
        );
        const interpreted = interpretWritePanelResponse(step.response.status, step.response.headers, step.bodyText, true);
        if (interpreted.ok) {
          await persistHttpSessionState(server, session, baseUrl);
          return {
            ok: true,
            httpStatus: interpreted.httpStatus,
            actionUsed: maskUrlForDiagnostic(step.finalUrl),
            message: params.unblock
              ? `Cliente ${params.username} desbloqueado via /sys/api.php.`
              : `Cliente ${params.username} bloqueado via /sys/api.php.`,
          };
        }
        if (interpreted.isBusinessError || interpreted.isRateLimited) {
          return { ok: false, httpStatus: interpreted.httpStatus, message: interpreted.message };
        }
        // Nunca dispara o segundo método HTTP em ação toggle se o painel respondeu 2xx (evita duplo toggle)
        if (
          isToggleAction &&
          step.response.status >= 200 &&
          step.response.status < 300 &&
          !interpreted.isActionUnknown &&
          !interpreted.isAuthError
        ) {
          return { ok: false, httpStatus: interpreted.httpStatus, message: interpreted.message };
        }
      }
    }

    // 3. Fallback REST
    const idOrUser = encodeURIComponent(userId || params.username);
    const segment = params.unblock ? 'unblock' : 'block';
    const restCandidates = Array.from(
      new Set([
        ...(server.customActions?.block && !params.unblock
          ? [resolveCandidateEndpoint(baseUrl, server.customActions.block)]
          : []),
        `${baseUrl}${cleanClientsPath}/${idOrUser}/${segment}`,
        `${baseUrl}/api${cleanClientsPath}/${idOrUser}/${segment}`,
        `${baseUrl}/api/clients/${idOrUser}/${segment}`,
      ]),
    );
    for (const actionUrl of restCandidates) {
      try {
        const step = await fetchHttpWithSession(
          actionUrl,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
              'X-Requested-With': 'XMLHttpRequest',
              Referer: authSession.clientsFinalUrl,
            },
            body: JSON.stringify({ username: params.username, externalId: userId || undefined, unblock: params.unblock }),
          },
          session,
          3,
          server,
        );
        const interpreted = interpretWritePanelResponse(step.response.status, step.response.headers, step.bodyText, false);
        if (interpreted.ok) {
          await persistHttpSessionState(server, session, baseUrl);
          return {
            ok: true,
            httpStatus: interpreted.httpStatus,
            actionUsed: maskUrlForDiagnostic(step.finalUrl),
            message: params.unblock
              ? `Cliente ${params.username} desbloqueado com sucesso.`
              : `Cliente ${params.username} bloqueado com sucesso.`,
          };
        }
      } catch {
        // next
      }
    }

    return {
      ok: false,
      httpStatus: 502,
      message: 'Não foi possível alterar o status do cliente no painel externo via HTTP leve.',
    };
  });
}

export async function deleteCustomerViaHttp(
  server: ServerRecord,
  params: { externalId?: string | null; username: string },
): Promise<{ ok: boolean; httpStatus: number | null; actionUsed?: string; message: string }> {
  return enqueuePanelOperation(async () => {
    const cleanBaseUrl = String(server.url || '').trim().replace(/\/$/, '');
    const ssrf = await validatePublicHttpsUrl(cleanBaseUrl);
    if (!ssrf.valid || !ssrf.normalizedUrl) {
      return { ok: false, httpStatus: null, message: ssrf.error || 'URL bloqueada pela proteção SSRF.' };
    }
    const baseUrl = ssrf.normalizedUrl.replace(/\/$/, '');
    const clientsPath = normalizeOptionalRoutePath(server.clientsPath) || '/iptv/clients';
    const cleanClientsPath = clientsPath.replace(/\/$/, '');
    const session = await createHttpSessionState(server, baseUrl);
    const loginEntryUrl = server.rpaConfig?.loginUrl?.trim()
      ? resolveCandidateEndpoint(baseUrl, server.rpaConfig.loginUrl.trim())
      : baseUrl;

    const authSession = await ensureAuthenticatedClientsSession({
      server,
      baseUrl,
      clientsPath,
      loginEntryUrl,
      session,
      forceFetchClients: false,
    });
    if (!authSession.ok) {
      return {
        ok: false,
        httpStatus: authSession.httpStatus ?? 401,
        message: authSession.authError || 'Falha de autenticação HTTP ao excluir cliente.',
      };
    }

    let userId = params.externalId ? String(params.externalId).trim() : '';
    if (!userId && params.username) {
      const lookup = await lookupCustomerInPanelSession({
        server,
        baseUrl,
        clientsPath,
        clientsHtml: authSession.clientsHtml,
        clientsFinalUrl: authSession.clientsFinalUrl,
        session,
        username: params.username,
      });
      if (lookup.customer?.externalId) userId = lookup.customer.externalId;
    }

    if (session.csrfToken && userId) {
      for (const actionName of [authSession.writeConfig.delete?.action || 'delete_client', 'remove_client']) {
        for (const method of ['GET', 'POST'] as const) {
          const qs = new URLSearchParams({
            action: actionName,
            user_id: userId,
            client_id: userId,
            id: userId,
            _csrf_token: session.csrfToken,
          });
          const url = method === 'GET' ? `${baseUrl}/sys/api.php?${qs.toString()}` : `${baseUrl}/sys/api.php`;
          try {
            const step = await fetchHttpWithSession(
              url,
              {
                method,
                headers: {
                  Accept: 'application/json, text/javascript, */*; q=0.01',
                  'X-Requested-With': 'XMLHttpRequest',
                  Referer: authSession.clientsFinalUrl,
                  ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', Origin: baseUrl } : {}),
                },
                ...(method === 'POST' ? { body: qs.toString() } : {}),
              },
              session,
              3,
              server,
            );
            const interpreted = interpretWritePanelResponse(step.response.status, step.response.headers, step.bodyText, true);
            if (interpreted.ok) {
              await persistHttpSessionState(server, session, baseUrl);
              return {
                ok: true,
                httpStatus: interpreted.httpStatus,
                actionUsed: maskUrlForDiagnostic(step.finalUrl),
                message: `Cliente ${params.username} excluído no painel externo.`,
              };
            }
            if (interpreted.isActionUnknown) break;
          } catch {
            // continue
          }
        }
      }
    }

    const idOrUser = encodeURIComponent(userId || params.username);
    const deleteUrls = Array.from(
      new Set([
        ...(server.customActions?.delete ? [resolveCandidateEndpoint(baseUrl, server.customActions.delete)] : []),
        `${baseUrl}${cleanClientsPath}/${idOrUser}`,
        `${baseUrl}/api${cleanClientsPath}/${idOrUser}`,
        `${baseUrl}/api/clients/${idOrUser}`,
      ]),
    );
    for (const delUrl of deleteUrls) {
      try {
        const step = await fetchHttpWithSession(
          delUrl,
          {
            method: 'DELETE',
            headers: {
              Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
              'X-Requested-With': 'XMLHttpRequest',
              Referer: authSession.clientsFinalUrl,
            },
          },
          session,
          3,
          server,
        );
        const interpreted = interpretWritePanelResponse(step.response.status, step.response.headers, step.bodyText, false);
        if (interpreted.ok) {
          await persistHttpSessionState(server, session, baseUrl);
          return {
            ok: true,
            httpStatus: interpreted.httpStatus,
            actionUsed: maskUrlForDiagnostic(step.finalUrl),
            message: `Cliente ${params.username} excluído no painel externo.`,
          };
        }
      } catch {
        // continue
      }
    }

    return {
      ok: false,
      httpStatus: 502,
      message: 'Painel externo recusou a exclusão via HTTP leve.',
    };
  });
}

export async function createQuickTestViaHttp(
  server: ServerRecord,
): Promise<{
  ok: boolean;
  httpStatus: number | null;
  actionUsed?: string;
  username?: string;
  password?: string;
  newExpiresAt?: string;
  message: string;
}> {
  return enqueuePanelOperation(async () => {
    const cleanBaseUrl = String(server.url || '').trim().replace(/\/$/, '');
    const ssrf = await validatePublicHttpsUrl(cleanBaseUrl);
    if (!ssrf.valid || !ssrf.normalizedUrl) {
      return { ok: false, httpStatus: null, message: ssrf.error || 'URL bloqueada pela proteção SSRF.' };
    }
    const baseUrl = ssrf.normalizedUrl.replace(/\/$/, '');
    const clientsPath = normalizeOptionalRoutePath(server.clientsPath) || '/iptv/clients';
    const session = await createHttpSessionState(server, baseUrl);
    const loginEntryUrl = server.rpaConfig?.loginUrl?.trim()
      ? resolveCandidateEndpoint(baseUrl, server.rpaConfig.loginUrl.trim())
      : baseUrl;

    const authSession = await ensureAuthenticatedClientsSession({
      server,
      baseUrl,
      clientsPath,
      loginEntryUrl,
      session,
      forceFetchClients: false,
    });
    if (!authSession.ok) {
      return {
        ok: false,
        httpStatus: authSession.httpStatus ?? 401,
        message: authSession.authError || 'Falha de autenticação HTTP ao gerar teste rápido.',
      };
    }

    const candidates = Array.from(
      new Set([
        ...(server.customActions?.quickTest ? [resolveCandidateEndpoint(baseUrl, server.customActions.quickTest)] : []),
        `${baseUrl}/api/quick-test`,
        `${baseUrl}/api/test`,
        `${baseUrl}/quick-test`,
      ]),
    );
    for (const url of candidates) {
      try {
        const step = await fetchHttpWithSession(
          url,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
              'X-Requested-With': 'XMLHttpRequest',
              Referer: authSession.clientsFinalUrl,
            },
            body: JSON.stringify({ durationHours: 4 }),
          },
          session,
          3,
          server,
        );
        const interpreted = interpretWritePanelResponse(step.response.status, step.response.headers, step.bodyText, false);
        if (interpreted.ok) {
          await persistHttpSessionState(server, session, baseUrl);
          return {
            ok: true,
            httpStatus: interpreted.httpStatus,
            actionUsed: maskUrlForDiagnostic(step.finalUrl),
            username: interpreted.username,
            password: interpreted.password,
            newExpiresAt: interpreted.newExpiresAt,
            message: 'Usuário de teste gerado com sucesso no painel externo.',
          };
        }
      } catch {
        // continue
      }
    }

    return {
      ok: false,
      httpStatus: 502,
      message: 'Painel externo não respondeu ao endpoint de teste rápido.',
    };
  });
}

export const renewCustomerViaStealthBrowser = renewCustomerViaHttp;
