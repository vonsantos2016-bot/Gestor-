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

  // 1. Strings starting with /api/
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

  // 2. Strings containing keywords: client, iptv, line, user, package, plan, store, config, renew, credit, manager-api
  const keywordRegex =
    /['"`]((?:\/api\/|\/)[a-zA-Z0-9_.\-\/]*(?:client|iptv|line|user|package|plan|store|config|renew|credit|manager-api)[a-zA-Z0-9_.\-\/]*)['"`]/gi;
  while ((match = keywordRegex.exec(jsCode)) !== null) {
    const ep = match[1];
    if (
      ep &&
      ep.length >= 4 &&
      ep.length <= 120 &&
      !/\s/.test(ep) &&
      !/\.(png|jpg|jpeg|gif|svg|ico|css|woff2?|ttf|eot|map|js|wasm|webp)$/i.test(ep)
    ) {
      const clean = ep.split('?')[0].replace(/\/+/g, '/');
      discovered.add(clean);
      if (!clean.startsWith('/api/') && !clean.startsWith('/api')) {
        discovered.add(`/api${clean}`);
      }
    }
  }

  // 3. /manager-api queries
  const managerRegex = /['"`](\/manager-api\?[a-zA-Z0-9_=&-]+)['"`]/gi;
  while ((match = managerRegex.exec(jsCode)) !== null) {
    const ep = match[1];
    if (ep && !/\s/.test(ep)) {
      discovered.add(ep);
    }
  }

  return Array.from(discovered);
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
      signal: init.signal || AbortSignal.timeout(9000),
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
    if (!session.csrfToken && bodyText) {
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

async function executeLightweightHttpInspection(
  server: ServerRecord,
): Promise<LightweightRpaInspectionResult> {
  const cleanBaseUrl = String(server.url || '').trim().replace(/\/$/, '');
  const ssrfBase = await validatePublicHttpsUrl(cleanBaseUrl);
  if (!ssrfBase.valid || !ssrfBase.normalizedUrl) {
    return {
      ok: false,
      httpStatus: null,
      actionUsed: 'HTTP_LIGHTWEIGHT_RPA',
      message: ssrfBase.error || 'URL bloqueada pela proteção SSRF.',
      customers: [],
      detectedFields: [],
      plans: [],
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
    return {
      ok: false,
      httpStatus: authRes.httpStatus ?? 401,
      actionUsed: 'HTTP_LIGHTWEIGHT_RPA',
      message: authRes.authError || 'Falha de autenticação HTTP RPA.',
      customers: [],
      detectedFields: [],
      plans: [],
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
        screenshotDataUrl: null,
      },
      clientsRawSample: null,
      plansRawSample: null,
    };
  }

  let reauthenticated = false;
  const testedEndpointsSummary: TestedEndpointSummary[] = [];

  const probeEndpoint = async (
    targetUrl: string,
  ): Promise<{
    url: string;
    status: number | null;
    contentType: string;
    json: unknown | null;
    bodyText: string;
  } | null> => {
    try {
      let step = await fetchHttpWithSession(
        targetUrl,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json, text/html, text/plain;q=0.9, */*;q=0.8',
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
              },
            },
            session,
            5,
            server,
          );
        }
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

      return { url: step.finalUrl, status, contentType, json, bodyText: step.bodyText };
    } catch {
      return null;
    }
  };

  // ========================================================================
  // Executar APENAS as 2 requisições pós-login (/iptv/clients e /store/config)
  // Sem loop de testes em /api/*, /api.php ou /manager-api
  // ========================================================================
  const clientsRes = await probeEndpoint(clientsTargetUrl);
  const configRes = await probeEndpoint(configTargetUrl);

  // ========================================================================
  // Extrair qualquer <table> ou <script> encontrado nessas duas respostas
  // Preview limitado a até 3.000 caracteres
  // ========================================================================
  const clientsHtmlPreview = extractTableAndScriptPreview(clientsRes?.bodyText || '');
  const configHtmlPreview = extractTableAndScriptPreview(configRes?.bodyText || '');

  // ========================================================================
  // Parse de Clientes a partir da resposta de clientsTargetUrl
  // ========================================================================
  let bestCustomers: ParsedExternalCustomer[] = [];
  let bestDetectedFields: string[] = [];
  let currentUrl = clientsRes?.url || clientsTargetUrl;
  let lastClientsStatus: number | null = clientsRes?.status ?? authRes.httpStatus;
  let lastClientsBody = clientsRes?.bodyText || '';

  if (clientsRes) {
    if (clientsRes.json !== null) {
      const parsed = parseCustomersWithMapping(clientsRes.json, server.fieldMapping);
      bestCustomers = parsed.customers;
      bestDetectedFields = parsed.detectedFields;
    } else if (clientsRes.bodyText) {
      const htmlParsed = parseHtmlCustomers(clientsRes.bodyText);
      if (htmlParsed.customers.length > 0) {
        bestCustomers = htmlParsed.customers;
        bestDetectedFields = htmlParsed.detectedFields;
      } else {
        for (const embedded of extractEmbeddedSpaJson(clientsRes.bodyText)) {
          const parsed = parseCustomersWithMapping(embedded, server.fieldMapping);
          if (parsed.customers.length > 0) {
            bestCustomers = parsed.customers;
            bestDetectedFields = parsed.detectedFields;
            break;
          }
        }
      }
    }
  }

  // ========================================================================
  // Parse de Planos a partir da resposta de configTargetUrl
  // ========================================================================
  let bestPlans: ParsedExternalPlan[] = [];
  let configHtml = configRes?.bodyText || '';

  if (configRes) {
    if (configRes.json !== null) {
      bestPlans = parsePlans(configRes.json);
    } else if (configRes.bodyText) {
      const htmlPlans = parseHtmlPlans(configRes.bodyText);
      if (htmlPlans.length > 0) {
        bestPlans = htmlPlans;
      } else {
        for (const embedded of extractEmbeddedSpaJson(configRes.bodyText)) {
          const plans = parsePlans(embedded);
          if (plans.length > 0) {
            bestPlans = plans;
            break;
          }
        }
      }
    }
  }

  // ========================================================================
  // Leitura de Créditos / Saldo dos dados capturados
  // ========================================================================
  let creditInfo = extractExactCreditsFromPayloads(capturedJsonPayloads, htmlSnapshots);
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

  // Extrair endpoints encontrados nos scripts (apenas leitura nos previews, sem chamadas)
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
    endpoint: maskUrlForDiagnostic(currentUrl),
    targetUrl: clientsTargetUrl,
    httpStatus: lastClientsStatus,
    clientsHtmlPreview,
    payload: clientsRes?.json ? scrubPayloadForDiagnostic(clientsRes.json) : undefined,
    customersFound: bestCustomers.length,
    sample: bestCustomers.slice(0, 5),
    testedEndpointsSummary: testedEndpointsSummary.filter((s) => s.url === clientsTargetUrl),
    interceptedApiUrls,
  };

  const plansRawSample = {
    endpoint: maskUrlForDiagnostic(configRes?.url || configTargetUrl),
    targetUrl: configTargetUrl,
    httpStatus: configRes?.status ?? null,
    configHtmlPreview,
    payload: configRes?.json ? scrubPayloadForDiagnostic(configRes.json) : undefined,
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

  const hasSessionSuccess =
    !isClientsRedirectedToLogin &&
    (bestCustomers.length > 0 ||
      bestPlans.length > 0 ||
      creditInfo.credits !== undefined ||
      Boolean((session.bearerToken && !isHoneypotOrCsrfToken(session.bearerToken)) || serializedCookies));

  server.status = hasSessionSuccess ? 'ONLINE' : 'OFFLINE';
  server.lastSyncAt = new Date().toISOString();
  server.updatedAt = server.lastSyncAt;
  persistStore();

  return {
    ok: hasSessionSuccess,
    httpStatus: lastClientsStatus ?? authRes.httpStatus ?? (hasSessionSuccess ? 200 : 502),
    actionUsed: 'HTTP_LIGHTWEIGHT_RPA',
    message: isClientsRedirectedToLogin
      ? `A sessão expirou ou foi redirecionada para a página de login ao acessar ${clientsPath}. Verifique as credenciais de acesso.`
      : hasSessionSuccess
      ? `Sessão HTTP leve concluída · ${bestCustomers.length} cliente(s), ${bestPlans.length} plano(s).`
      : `Sessão HTTP acessou ${currentUrl}, mas não localizou dados em ${clientsPath}.`,
    creditsRemaining: creditInfo.credits,
    customers: bestCustomers,
    detectedFields: bestDetectedFields,
    plans: bestPlans,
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

export async function renewCustomerViaHttp(
  server: ServerRecord,
  params: { externalId?: string | null; username: string; days: number },
): Promise<{ ok: boolean; httpStatus: number | null; actionUsed?: string; message: string; newExpiresAt?: string }> {
  return enqueuePanelOperation(async () => {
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

    const hasExistingSession = Boolean(session.bearerToken || server.sessionCookie);
    if (!hasExistingSession) {
      const auth = await authenticateHttpRpa({
        server,
        baseUrl,
        loginEntryUrl,
        session,
        probedDetails,
        probedUrlSet,
        capturedJsonPayloads,
        htmlSnapshots,
      });
      if (!auth.ok) {
        return {
          ok: false,
          httpStatus: auth.httpStatus ?? 401,
          message: auth.authError || 'Falha na autenticação HTTP para renovação.',
        };
      }
    }

    let resolvedExternalId = params.externalId ? String(params.externalId).trim() : '';
    let resolvedPlanExternalId: string | undefined;

    if (!resolvedExternalId && params.username) {
      for (const clientUrl of deriveInternalRouteApiCandidates(baseUrl, clientsPath)) {
        try {
          const step = await fetchHttpWithSession(clientUrl, { method: 'GET' }, session);
          if (!step.response.ok) continue;
          const json = tryParseJson(step.bodyText);
          const list =
            json !== null
              ? parseCustomersWithMapping(json, server.fieldMapping).customers
              : parseHtmlCustomers(step.bodyText).customers;
          const matched = list.find(
            (c) => c.username.toLowerCase() === params.username.trim().toLowerCase(),
          );
          if (matched) {
            if (matched.externalId) resolvedExternalId = matched.externalId;
            if (matched.planExternalId) resolvedPlanExternalId = matched.planExternalId;
            break;
          }
        } catch {
          // continue
        }
      }
    }

    if (server.configPath || !resolvedPlanExternalId) {
      for (const cfgUrl of deriveInternalRouteApiCandidates(baseUrl, configPath)) {
        try {
          const step = await fetchHttpWithSession(cfgUrl, { method: 'GET' }, session);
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
    const candidateRenewUrls = Array.from(
      new Set([
        `${baseUrl}/manager-api?action=renew&username=${encodeURIComponent(params.username)}&days=${params.days}`,
        `${baseUrl}/manager-api?action=extend_line&username=${encodeURIComponent(params.username)}&days=${params.days}`,
        `${baseUrl}/manager-api?action=extend&username=${encodeURIComponent(params.username)}&days=${params.days}`,
        `${baseUrl}/manager-api?action=renew_line&username=${encodeURIComponent(params.username)}&days=${params.days}`,
        `${baseUrl}/manager-api?action=prolong&username=${encodeURIComponent(params.username)}&days=${params.days}`,
        `${baseUrl}/manager-api?action=renew`,
        `${baseUrl}/manager-api?action=extend_line`,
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

    let reauthenticated = false;

    for (const renewUrl of candidateRenewUrls) {
      try {
        if (renewUrl.includes('/manager-api')) {
          try {
            const getStep = await fetchHttpWithSession(
              renewUrl,
              {
                method: 'GET',
                headers: { Accept: 'application/json, text/plain;q=0.9, */*;q=0.8' },
              },
              session,
              3,
              server,
            );
            if (getStep.response.ok) {
              const jsonBody = tryParseJson(getStep.bodyText);
              const isSuccess =
                jsonBody &&
                typeof jsonBody === 'object' &&
                !Array.isArray(jsonBody) &&
                ((jsonBody as Record<string, unknown>).success === true ||
                  (jsonBody as Record<string, unknown>).status === true ||
                  (jsonBody as Record<string, unknown>).result === 'success' ||
                  (jsonBody as Record<string, unknown>).ok === true);
              if (isSuccess) {
                const serializedCookies = await session.jar.getCookieString(baseUrl);
                if (session.bearerToken) {
                  server.sessionCookie = `Bearer ${session.bearerToken}`;
                } else if (serializedCookies) {
                  server.sessionCookie = serializedCookies;
                }
                persistStore();
                return {
                  ok: true,
                  httpStatus: getStep.response.status,
                  actionUsed: maskUrlForDiagnostic(getStep.finalUrl),
                  message: `Cliente ${params.username} renovado instantaneamente via /manager-api por +${params.days} dias.`,
                  newExpiresAt: new Date(Date.now() + params.days * 24 * 60 * 60 * 1000).toISOString(),
                };
              }
            }
          } catch {
            // continue to POST
          }
        }

        let step = await fetchHttpWithSession(
          renewUrl,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
            },
            body: JSON.stringify({
              days: params.days,
              dias: params.days,
              username: params.username,
              externalId: resolvedExternalId || params.externalId || undefined,
              planId: resolvedPlanExternalId,
            }),
          },
          session,
        );

        if ((step.response.status === 401 || step.response.status === 403) && !reauthenticated) {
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
            step = await fetchHttpWithSession(
              renewUrl,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
                },
                body: JSON.stringify({
                  days: params.days,
                  dias: params.days,
                  username: params.username,
                  externalId: resolvedExternalId || params.externalId || undefined,
                  planId: resolvedPlanExternalId,
                }),
              },
              session,
            );
          }
        }

        if (step.response.ok) {
          const ct = (step.response.headers.get('content-type') || '').toLowerCase();
          const trimmedBody = step.bodyText.trim().toLowerCase();
          const isHtmlCatchAll =
            ct.includes('text/html') ||
            trimmedBody.startsWith('<!doctype') ||
            trimmedBody.startsWith('<html');
          if (isHtmlCatchAll) {
            continue;
          }

          const jsonBody = tryParseJson(step.bodyText);
          if (jsonBody && typeof jsonBody === 'object' && !Array.isArray(jsonBody)) {
            const obj = jsonBody as Record<string, unknown>;
            if (obj.success === false || obj.ok === false || typeof obj.error === 'string') {
              continue;
            }
          }

          const serializedCookies = await session.jar.getCookieString(baseUrl);
          if (session.bearerToken) {
            server.sessionCookie = `Bearer ${session.bearerToken}`;
          } else if (serializedCookies) {
            server.sessionCookie = serializedCookies;
          }
          persistStore();
          return {
            ok: true,
            httpStatus: step.response.status,
            actionUsed: maskUrlForDiagnostic(step.finalUrl),
            message: `Cliente ${params.username} renovado via HTTP leve por +${params.days} dias.`,
            newExpiresAt: new Date(Date.now() + params.days * 24 * 60 * 60 * 1000).toISOString(),
          };
        }
      } catch {
        // try next
      }
    }

    return {
      ok: false,
      httpStatus: 502,
      message: 'O painel externo recusou a renovação via RPA HTTP.',
    };
  });
}

export const renewCustomerViaStealthBrowser = renewCustomerViaHttp;
