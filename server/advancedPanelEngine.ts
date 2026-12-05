import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import os from 'node:os';
import { GoogleGenAI, Type } from '@google/genai';
import * as cheerio from 'cheerio';
import { CookieJar } from 'tough-cookie';
import { resolveGeminiApiKey } from './aiSupport.ts';
import { decryptSecret, encryptSecret } from './crypto.ts';
import {
  extractTokenFromLoginResponse,
  maskUrlForDiagnostic,
  normalizeTokenValue,
  resolveCandidateEndpoint,
} from './panelAuthHelpers.ts';
import { validatePublicHttpsUrl } from './ssrf.ts';
import { addIntegrationLog, getDb, persistStore } from './store.ts';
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
const MIN_TOTAL_RAM_BYTES = 1.5 * 1024 * 1024 * 1024; // 1.5 GB
const MIN_FREE_RAM_BYTES = 160 * 1024 * 1024; // 160 MB safety floor
const MAX_ATTEMPTS_PER_TEST = 2;
const HTTP_TIMEOUT_MS = 15_000;
const STAGE_TIMEOUT_MS = 15_000;
const BROWSER_NAV_TIMEOUT_MS = 15_000;

const CHROME_STEALTH_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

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
  stageSource: 'STAGE_1_HTTP' | 'STAGE_1_5_FETCH_AI' | 'STAGE_2_BROWSER_AI';
  authMethod: 'JWT_BEARER' | 'COOKIE_SESSION' | 'MANAGER_API' | 'HTML_FORM';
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
  usedGemini?: boolean;
  ramStatus?: RamGuardStatus;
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

function encryptAdvancedSession(server: ServerRecord, session: AdvancedSessionData): void {
  server.advancedSessionEnc = encryptSecret(JSON.stringify(session));
}

function decryptAdvancedSession(server: ServerRecord): AdvancedSessionData | null {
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

function encryptLearnedRecipe(server: ServerRecord, recipe: LearnedRecipeData): void {
  server.learnedRecipeEnc = encryptSecret(JSON.stringify(recipe));
}

function decryptLearnedRecipe(server: ServerRecord): LearnedRecipeData | null {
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

async function fetchWithJarAndSsrf(params: {
  url: string;
  method?: 'GET' | 'POST';
  jar: CookieJar;
  origin: string;
  headers?: Record<string, string>;
  body?: string;
  maxRedirects?: number;
  timeoutMs?: number;
}): Promise<HttpProbeResponse> {
  const { jar, origin, maxRedirects = 4, timeoutMs = HTTP_TIMEOUT_MS } = params;
  let currentUrl = params.url;
  let currentMethod: 'GET' | 'POST' = params.method || 'GET';
  let currentBody = params.body;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const ssrf = await validatePublicHttpsUrl(currentUrl);
    if (!ssrf.valid || !ssrf.normalizedUrl) {
      throw new Error(ssrf.error || 'URL bloqueada pela proteção SSRF.');
    }
    currentUrl = ssrf.normalizedUrl;

    const cookieHeader = await jar.getCookieString(currentUrl).catch(() => '');
    const reqHeaders: Record<string, string> = {
      ...buildChromeStealthHeaders(origin, currentUrl),
      ...(params.headers || {}),
    };
    if (cookieHeader) {
      reqHeaders.Cookie = cookieHeader;
    }

    const res = await fetch(currentUrl, {
      method: currentMethod,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: reqHeaders,
      body: currentMethod === 'POST' ? currentBody : undefined,
    });

    const rawSetCookies =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : res.headers.get('set-cookie')
          ? [res.headers.get('set-cookie') as string]
          : [];

    for (const sc of rawSetCookies) {
      if (sc) {
        await jar.setCookie(sc, currentUrl).catch(() => undefined);
      }
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (loc && hop < maxRedirects) {
        const nextResolved = new URL(loc, currentUrl).toString();
        currentUrl = nextResolved;
        if (res.status === 301 || res.status === 302 || res.status === 303) {
          currentMethod = 'GET';
          currentBody = undefined;
        }
        continue;
      }
    }

    const text = await res.text();
    const contentType = res.headers.get('content-type') || '';
    let json: unknown = null;
    if (contentType.includes('application/json') || text.trim().startsWith('{') || text.trim().startsWith('[')) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }

    return {
      ok: res.ok,
      status: res.status,
      url: currentUrl,
      contentType,
      text,
      json,
      headers: res.headers,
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

async function askGeminiForLoginSelectors(
  tenantId: string,
  simplifiedHtml: string,
): Promise<LoginFormSelectors | null> {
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
    'Analise o HTML simplificado abaixo de uma página de login de painel web.',
    'Retorne seletores CSS válidos e específicos para preencher usuário/e-mail, senha e clicar no botão de login.',
    'Prefira seletores estáveis por #id, [name="..."], [type="password"] ou button[type="submit"].',
    '',
    'HTML:',
    simplifiedHtml,
  ].join('\n');

  const response = await ai.models.generateContent({
    model: GEMINI_SELECTOR_MODEL,
    contents: prompt,
    config: {
      systemInstruction:
        'Você é um especialista em automação DOM. Responda exclusivamente em JSON válido conforme o schema.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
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
        },
        required: ['usernameInput', 'passwordInput', 'submitButton'],
      },
    },
  });

  const text = (response.text || '').trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as Partial<LoginFormSelectors>;
    if (
      typeof parsed.usernameInput === 'string' &&
      parsed.usernameInput.trim() &&
      typeof parsed.passwordInput === 'string' &&
      parsed.passwordInput.trim() &&
      typeof parsed.submitButton === 'string' &&
      parsed.submitButton.trim()
    ) {
      return {
        usernameInput: parsed.usernameInput.trim(),
        passwordInput: parsed.passwordInput.trim(),
        submitButton: parsed.submitButton.trim(),
      };
    }
  } catch {
    return null;
  }
  return null;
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
    const rawStatus = String(obj.status ?? obj.state ?? '').toUpperCase();
    const status: ExternalParsedCustomer['status'] =
      rawStatus.includes('BLOCK') || rawStatus.includes('SUSP') || obj.enabled === false || obj.enabled === 0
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
}): Promise<{
  endpoint?: string;
  method?: 'GET' | 'POST';
  customers: ExternalParsedCustomer[];
  detectedFields: string[];
  creditsRemaining?: number;
  rawSample?: unknown;
}> {
  const { baseUrl, origin, jar, bearerToken, preferredEndpoint, username, password } = params;
  const authHeaders: Record<string, string> = bearerToken
    ? { Authorization: `Bearer ${bearerToken}` }
    : {};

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
 * Stage 1: Smart HTTP Probe (Zero RAM)
 * Attempts silent authentication via realistic Chrome headers + persistent CookieJar
 * on common endpoints (/api/auth/login, /manager-api, /login, /api/login).
 */
async function runStage1HttpProbe(
  server: ServerRecord,
): Promise<{
  ok: boolean;
  escalateToStage2: boolean;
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
      escalateToStage2: false,
      httpStatus: null,
      message: ssrf.error || 'URL bloqueada pela proteção SSRF.',
    };
  }

  const parsedOrigin = new URL(ssrf.normalizedUrl).origin;
  const username = decryptSecret(server.credentials.usernameEnc).trim();
  const password = decryptSecret(server.credentials.passwordEnc).trim();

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

  // Step 1A: Initial GET to gather cookies, CSRF token, and inspect WAF/Cloudflare
  let formHint: ReturnType<typeof extractFormHintsFromHtml> = null;
  try {
    const landing = await fetchWithJarAndSsrf({
      url: baseUrl,
      method: 'GET',
      jar,
      origin: parsedOrigin,
    });
    lastStatus = landing.status;

    if (isCloudflareOrWafChallenge(landing.status, landing.text, landing.headers)) {
      sawChallengeOrBlocked = true;
      lastError = `Bloqueio/WAF detectado na entrada (HTTP ${landing.status}).`;
    } else if (landing.ok && landing.json !== null && isLikelyJsonSuccess(landing.json)) {
      const token = normalizeTokenValue(
        extractTokenFromLoginResponse(landing.json, landing.headers) || '',
      );
      const { cookieHeader, cookies } = await serializeJarForUrl(jar, baseUrl);
      const credits = extractCreditsFromJson(landing.json);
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
        loginUrl: baseUrl,
        loginMethod: 'GET',
        updatedAt: new Date().toISOString(),
      };
      return {
        ok: true,
        escalateToStage2: false,
        httpStatus: landing.status,
        message: 'Conectado via Estágio 1: HTTP Stealth',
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

  // Step 1B: Build prioritized auth attempts (strictly capped at MAX_ATTEMPTS_PER_TEST)
  const candidateTargets: Array<{
    url: string;
    method: 'POST' | 'GET';
    contentType: 'json' | 'form' | 'query';
    body?: string;
    headers?: Record<string, string>;
    authMethod: LearnedRecipeData['authMethod'];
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
    });
  }

  candidateTargets.push(
    {
      url: `${baseUrl}/api/auth/login`,
      method: 'POST',
      contentType: 'json',
      body: JSON.stringify({ username, user: username, email: username, password }),
      headers: { 'Content-Type': 'application/json' },
      authMethod: 'JWT_BEARER',
    },
    {
      url: baseUrl.includes('/manager-api') ? baseUrl : `${baseUrl}/manager-api`,
      method: 'POST',
      contentType: 'json',
      body: JSON.stringify({ action: 'info', username, password }),
      headers: { 'Content-Type': 'application/json' },
      authMethod: 'MANAGER_API',
    },
    {
      url: `${baseUrl}/api/login`,
      method: 'POST',
      contentType: 'json',
      body: JSON.stringify({ username, email: username, password }),
      headers: { 'Content-Type': 'application/json' },
      authMethod: 'JWT_BEARER',
    },
    {
      url: `${baseUrl}/login`,
      method: 'POST',
      contentType: 'form',
      body: new URLSearchParams({ username, password }).toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      authMethod: 'HTML_FORM',
    },
  );

  // Max 2 auth rounds per test as mandated by anti-block limits
  let authAttempts = 0;
  for (const target of candidateTargets) {
    if (sawChallengeOrBlocked && authAttempts >= 1) break;
    if (authAttempts >= MAX_ATTEMPTS_PER_TEST) break;

    if (authAttempts > 0) {
      await humanPause(1000, 2000);
    }
    authAttempts += 1;

    try {
      const res = await fetchWithJarAndSsrf({
        url: target.url,
        method: target.method,
        jar,
        origin: parsedOrigin,
        headers: target.headers,
        body: target.body,
      });
      lastStatus = res.status;

      if (isCloudflareOrWafChallenge(res.status, res.text, res.headers)) {
        sawChallengeOrBlocked = true;
        lastError = `Bloqueio/Cloudflare/HTTP ${res.status} em ${maskUrlForDiagnostic(target.url)}.`;
        continue;
      }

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
          loginUrl: target.url,
          loginMethod: target.method,
          listClientsEndpoint: discovered.endpoint,
          listClientsMethod: discovered.method,
          createTestEndpoint:
            target.authMethod === 'MANAGER_API'
              ? target.url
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
          creditsRemaining: credits,
          recordsFound: discovered.endpoint ? discovered.customers.length : null,
          detectedFields: discovered.detectedFields.length > 0 ? discovered.detectedFields : ['session', 'auth'],
          session,
          recipe,
        };
      }

      if (res.status === 403 || res.status === 502) {
        sawChallengeOrBlocked = true;
      }
      lastError = `Rota ${maskUrlForDiagnostic(target.url)} retornou HTTP ${res.status}.`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : 'Erro ao sondar rota HTTP.';
    }
  }

  return {
    ok: false,
    escalateToStage2: sawChallengeOrBlocked || lastStatus === 403 || lastStatus === 502 || lastStatus === 404 || lastStatus === null,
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
  on?(event: string, listener: (...args: any[]) => void): void;
  route?(pattern: string, handler: (route: any) => Promise<void> | void): Promise<void>;
  setRequestInterception?(enabled: boolean): Promise<void>;
  setUserAgent?(ua: string): Promise<void>;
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
  close(): Promise<void>;
}

async function loadOptionalBrowserRuntime(): Promise<{
  engine: 'playwright' | 'puppeteer';
  launch: () => Promise<DynamicBrowserLike>;
} | null> {
  const require = createRequire(import.meta.url);

  try {
    const pwModName = 'playwright';
    const pw = require(pwModName) as {
      chromium?: { launch: (opts: Record<string, unknown>) => Promise<DynamicBrowserLike> };
    };
    if (pw?.chromium?.launch) {
      return {
        engine: 'playwright',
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
 * Stage 1.5: Advanced Fetch + HTML Form Scraping + CSRF + Gemini 3.1 Flash Lite
 * Executes without Chromium/Playwright when container has no browser binary or hits RAM guard.
 */
async function runStage15FetchAiProbe(server: ServerRecord): Promise<{
  ok: boolean;
  stage: ServerConnectionStage;
  stageLabel: string;
  usedGemini: boolean;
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
  const jar = new CookieJar();

  const candidatePages = [ssrf.normalizedUrl];
  if (!/\/login/i.test(ssrf.normalizedUrl)) {
    candidatePages.push(`${baseUrl}/login`);
  }

  let landingRes: HttpProbeResponse | null = null;
  let lastError = 'Não foi possível baixar o formulário HTML de login no Estágio 1.5.';
  let lastStatus: number | null = null;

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
      });
      lastStatus = res.status;
      if (isCloudflareOrWafChallenge(res.status, res.text, res.headers)) {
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
      stageLabel: 'Falha no Estágio 1.5 (Fetch Avançado)',
      usedGemini: false,
      httpStatus: lastStatus,
      message: lastError,
    };
  }

  if (isCloudflareOrWafChallenge(landingRes.status, landingRes.text, landingRes.headers)) {
    return {
      ok: false,
      stage: 'FAILED',
      stageLabel: 'Bloqueio Cloudflare/WAF no Estágio 1.5',
      usedGemini: false,
      httpStatus: landingRes.status,
      message: `Bloqueio Cloudflare/WAF detectado (HTTP ${landingRes.status}) ao tentar baixar o HTML de login.`,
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
    });

    if (isCloudflareOrWafChallenge(submitRes.status, submitRes.text, submitRes.headers)) {
      return {
        ok: false,
        stage: 'FAILED',
        stageLabel: 'Bloqueio Cloudflare/WAF no Estágio 1.5',
        usedGemini,
        httpStatus: submitRes.status,
        message: `Bloqueio/WAF (HTTP ${submitRes.status}) ao enviar formulário direto via Estágio 1.5.`,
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

      const stageLabel = usedGemini
        ? 'Conectado via Estágio 1.5: Fetch Avançado + Gemini 3.1'
        : 'Conectado via Estágio 1.5: Fetch Avançado + CSRF';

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

/**
 * Stage 2: Headless Stealth + Gemini 3.1 Flash Lite
 * Guarded by RAM lock + global browser mutex + heavy resource blocking + SSRF checks.
 * Never captures or persists screenshots.
 */
async function runStage2BrowserWithAi(server: ServerRecord): Promise<{
  ok: boolean;
  stage: ServerConnectionStage;
  stageLabel: string;
  usedGemini: boolean;
  ramStatus: RamGuardStatus;
  httpStatus: number | null;
  message: string;
  missingBrowserBinary?: boolean;
  creditsRemaining?: number;
  recordsFound?: number | null;
  detectedFields?: string[];
  session?: AdvancedSessionData;
  recipe?: LearnedRecipeData;
}> {
  const ramStatus = checkRamForHeadlessBrowser();
  if (!ramStatus.allowed) {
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

  const runtime = await loadOptionalBrowserRuntime();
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
        'Binário Chromium/Playwright não encontrado neste container; acionando fallback HTTP/IA sem navegador.',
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
      browser = await runtime.launch();

      const interceptedApiEndpoints: Array<{ url: string; method: string; status: number }> = [];
      let capturedBearerToken: string | undefined;

      if (runtime.engine === 'playwright' && browser.newContext) {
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
                resourceType === 'media' ||
                resourceType === 'font' ||
                resourceType === 'stylesheet'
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
      }

      if (!page) {
        throw new Error('Não foi possível inicializar uma aba no navegador invisível.');
      }

      if (page.on) {
        page.on('response', async (res: any) => {
          try {
            const url = String(res.url?.() || '');
            const status = Number(res.status?.() || 0);
            const headers = typeof res.headers === 'function' ? res.headers() : {};
            const ct = String(headers['content-type'] || '').toLowerCase();
            if (url.startsWith(origin) && (ct.includes('application/json') || url.includes('/api/'))) {
              const method = String(res.request?.()?.method?.() || 'GET').toUpperCase();
              interceptedApiEndpoints.push({ url, method, status });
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
        timeout: BROWSER_NAV_TIMEOUT_MS,
      });
      await humanPause(1000, 1800);

      // Step 2A: Deterministic DOM detection first
      let selectors: LoginFormSelectors | null = await page.evaluate(() => {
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

      let usedGemini = false;
      if (!selectors) {
        const rawHtml = await page.content();
        const simplifiedHtml = buildSimplifiedFormHtml(rawHtml);
        selectors = await askGeminiForLoginSelectors(server.tenantId, simplifiedHtml);
        if (selectors) {
          usedGemini = true;
        }
      }

      if (!selectors) {
        return {
          ok: false,
          stage: 'FAILED',
          stageLabel: 'Falha no Estágio 2: Formulário de login não identificado',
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
        await humanPause(400, 800);
        await page.fill(selectors.passwordInput, password);
      } else if (page.type) {
        await page.type(selectors.usernameInput, username, { delay: 35 });
        await humanPause(400, 800);
        await page.type(selectors.passwordInput, password, { delay: 35 });
      }

      await humanPause(1000, 1600);
      await page.click(selectors.submitButton);
      if (page.waitForLoadState) {
        await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => undefined);
      }
      await humanPause(1200, 2000);

      // Extract storage token & cookies
      const storageToken = await page.evaluate(() => {
        try {
          const keys = ['token', 'access_token', 'auth_token', 'jwt', 'painel_token'];
          for (const k of keys) {
            const v = window.localStorage?.getItem(k) || window.sessionStorage?.getItem(k);
            if (v && v.length > 10) return v;
          }
        } catch {
          // ignore
        }
        return null;
      });

      if (storageToken && !capturedBearerToken) {
        capturedBearerToken = normalizeTokenValue(storageToken);
      }

      const rawCookies: StoredCookieEntry[] = context
        ? await context.cookies()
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
          usedGemini,
          ramStatus,
          httpStatus: 401,
          message:
            'O formulário foi submetido via navegador, mas o painel permaneceu na tela de login sem emitir cookies ou token de sessão.',
        };
      }

      const clientsEp = interceptedApiEndpoints.find(
        (ep) =>
          ep.status >= 200 &&
          ep.status < 300 &&
          /client|customer|user|iptv|line/i.test(ep.url),
      );

      const session: AdvancedSessionData = {
        cookies: rawCookies,
        cookieHeader,
        bearerToken: capturedBearerToken,
        userAgent: CHROME_STEALTH_UA,
        origin,
        updatedAt: new Date().toISOString(),
      };

      const recipe: LearnedRecipeData = {
        stageSource: 'STAGE_2_BROWSER_AI',
        authMethod: capturedBearerToken ? 'JWT_BEARER' : 'COOKIE_SESSION',
        loginUrl: ssrf.normalizedUrl!,
        loginMethod: 'POST',
        loginSelectors: selectors,
        listClientsEndpoint: clientsEp?.url,
        listClientsMethod: (clientsEp?.method === 'POST' ? 'POST' : 'GET'),
        usedGemini,
        updatedAt: new Date().toISOString(),
      };

      return {
        ok: true,
        stage: 'STAGE_2_BROWSER_AI',
        stageLabel: usedGemini
          ? 'Conectado via Estágio 2: Navegador + Gemini 3.1'
          : 'Conectado via Estágio 2: Navegador Stealth',
        usedGemini,
        ramStatus,
        httpStatus: 200,
        message: usedGemini
          ? 'Conectado via Estágio 2: Navegador + Gemini 3.1 (seletores aprendidos e sessão criptografada).'
          : 'Conectado via Estágio 2: Navegador Stealth (sessão e cookies criptografados).',
        recordsFound: null,
        detectedFields: ['cookies', ...(capturedBearerToken ? ['bearerToken'] : [])],
        session,
        recipe,
      };
    } catch (err) {
      const missingBinary = isMissingChromiumError(err);
      return {
        ok: false,
        stage: 'FAILED',
        stageLabel: missingBinary
          ? 'Estágio 2 indisponível (Chromium ausente no container)'
          : 'Erro no Estágio 2 (Navegador + IA)',
        usedGemini: false,
        ramStatus,
        httpStatus: 500,
        missingBrowserBinary: missingBinary,
        message: missingBinary
          ? 'Binário do Chromium não está instalado no container (Executable doesn\'t exist).'
          : err instanceof Error
            ? err.message
            : 'Falha inesperada no navegador invisível.',
      };
    } finally {
      if (page?.close) await page.close().catch(() => undefined);
      if (context?.close) await context.close().catch(() => undefined);
      if (browser?.close) await browser.close().catch(() => undefined);
    }
  });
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

  const discovered = await discoverClientEndpointWithSession({
    baseUrl,
    origin: session.origin || new URL(baseUrl).origin,
    jar,
    bearerToken: session.bearerToken,
    preferredEndpoint: recipe.listClientsEndpoint,
    username,
    password,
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

    // Stage 1: Smart HTTP Probe (Zero RAM, max 15s)
    const stage1 = await withStageTimeout(
      runStage1HttpProbe(server),
      STAGE_TIMEOUT_MS,
      'Timeout no Estágio 1: HTTP Stealth (15s).',
    ).catch((err) => ({
      ok: false as const,
      escalateToStage2: true,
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

    if (!stage1.escalateToStage2) {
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

    // Stage 2: Headless Stealth + Gemini 3.1 Flash Lite (with RAM Lock, max 15s)
    const ramCheck = checkRamForHeadlessBrowser();
    const stage2 = await withStageTimeout(
      runStage2BrowserWithAi(server),
      STAGE_TIMEOUT_MS,
      'Timeout no Estágio 2: Navegador + IA (15s).',
    ).catch((err) => ({
      ok: false as const,
      stage: 'FAILED' as ServerConnectionStage,
      stageLabel: 'Erro/Timeout no Estágio 2',
      usedGemini: false,
      ramStatus: ramCheck,
      httpStatus: 500,
      missingBrowserBinary: isMissingChromiumError(err),
      message: err instanceof Error ? err.message : 'Timeout no Estágio 2 (15s).',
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
        usedGemini: stage2.usedGemini,
        ramStatus: stage2.ramStatus,
        httpStatus: stage2.httpStatus,
        creditsRemaining: stage2.creditsRemaining,
        recordsFound: stage2.recordsFound ?? null,
        detectedFields: stage2.detectedFields || ['cookies'],
        message: stage2.message,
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

    const combinedFailureMsg =
      stage2.stage === 'RAM_GUARD'
        ? `${stage2.message} Fallback Estágio 1.5: ${stage15.message}`
        : stage2.missingBrowserBinary
          ? `Navegador Chromium indisponível neste container. Fallback Estágio 1.5 (Fetch + IA): ${stage15.message}`
          : `${stage2.message} · Estágio 1.5: ${stage15.message}`;

    const finalStage: ServerConnectionStage =
      stage2.stage === 'RAM_GUARD' ? 'RAM_GUARD' : 'FAILED';
    server.lastConnectionStage = finalStage;
    server.lastStageSummary = combinedFailureMsg;
    persistStore();

    return {
      ok: false,
      stage: finalStage,
      stageLabel: stage15.stageLabel || stage2.stageLabel,
      usedGemini: stage2.usedGemini || stage15.usedGemini,
      ramStatus: stage2.ramStatus,
      httpStatus: stage15.httpStatus ?? stage2.httpStatus,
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

export function startAdvancedConnectionJob(
  server: ServerRecord,
  options?: { forceRefresh?: boolean },
): { started: boolean; alreadyRunning: boolean } {
  if (activeAdvancedConnectionJobs.has(server.id)) {
    return { started: false, alreadyRunning: true };
  }

  server.status = 'CONNECTING';
  server.lastStageSummary = 'Conectando via IA (Estágios 1/2)...';
  server.updatedAt = new Date().toISOString();
  persistStore();

  const startedAt = Date.now();
  const jobPromise = (async (): Promise<AdvancedConnectionTestResult> => {
    try {
      const result = await runAdvancedCascadeConnection(server, options);
      const db = getDb();
      const target = db.servers.find((s) => s.id === server.id && s.tenantId === server.tenantId);
      if (!target) {
        return result;
      }

      if (result.ok) {
        target.status = 'CONNECTED';
        if (result.creditsRemaining !== undefined) {
          const keepExistingFraction =
            result.creditsRemaining % 1 === 0 &&
            target.creditsRemaining % 1 !== 0 &&
            Math.floor(target.creditsRemaining) === result.creditsRemaining;
          if (!keepExistingFraction) {
            target.creditsRemaining = result.creditsRemaining;
          }
          if (target.creditsRemaining > target.creditsTotal) {
            target.creditsTotal = target.creditsRemaining;
          }
        }
        target.lastSyncAt = new Date().toISOString();
        target.updatedAt = target.lastSyncAt;
        target.lastConnectionStage = result.stage;
        target.lastStageSummary = result.stageLabel;
        persistStore();

        addIntegrationLog({
          tenantId: target.tenantId,
          action: 'TEST_CONNECTION',
          engine: result.stage || 'ADVANCED_AI',
          status: target.sandbox ? 'SANDBOX' : 'SUCCESS',
          summary: `${result.stageLabel} — "${target.name}"`,
          durationMs: Date.now() - startedAt,
          sandbox: target.sandbox,
          errorScreenshot: null,
          metadata: {
            serverId: target.id,
            httpStatus: result.httpStatus ?? null,
            creditsRemaining: target.creditsRemaining,
            recordsFound: result.recordsFound ?? null,
            stage: result.stage,
            usedGemini: Boolean(result.usedGemini),
          },
        });
      } else {
        target.status = 'ERROR';
        target.updatedAt = new Date().toISOString();
        target.lastConnectionStage = result.stage || 'FAILED';
        target.lastStageSummary = result.message || 'Falha ao conectar via Modo Avançado.';
        persistStore();

        addIntegrationLog({
          tenantId: target.tenantId,
          action: 'TEST_CONNECTION',
          engine: result.stage || 'ADVANCED_AI',
          status: 'ERROR',
          summary: target.lastStageSummary,
          durationMs: Date.now() - startedAt,
          sandbox: false,
          errorScreenshot: null,
          metadata: {
            serverId: target.id,
            httpStatus: result.httpStatus ?? null,
            stage: result.stage,
          },
        });
      }

      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro inesperado na conexão em segundo plano.';
      const db = getDb();
      const target = db.servers.find((s) => s.id === server.id && s.tenantId === server.tenantId);
      if (target) {
        target.status = 'ERROR';
        target.updatedAt = new Date().toISOString();
        target.lastConnectionStage = 'FAILED';
        target.lastStageSummary = msg;
        persistStore();

        addIntegrationLog({
          tenantId: target.tenantId,
          action: 'TEST_CONNECTION',
          engine: 'ADVANCED_AI',
          status: 'ERROR',
          summary: msg,
          durationMs: Date.now() - startedAt,
          sandbox: false,
          errorScreenshot: null,
          metadata: { serverId: target.id },
        });
      }
      return {
        ok: false,
        stage: 'FAILED',
        stageLabel: 'Erro na cascata IA',
        httpStatus: 500,
        recordsFound: null,
        detectedFields: [],
        message: msg,
      };
    } finally {
      activeAdvancedConnectionJobs.delete(server.id);
    }
  })();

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
  const authHeaders: Record<string, string> = ctx.session.bearerToken
    ? { Authorization: `Bearer ${ctx.session.bearerToken}` }
    : {};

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
            ...(nextSession.bearerToken ? { Authorization: `Bearer ${nextSession.bearerToken}` } : {}),
          },
          body: JSON.stringify(bodyObj),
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

    const discovered = await discoverClientEndpointWithSession({
      baseUrl,
      origin: ctx.session.origin || new URL(baseUrl).origin,
      jar,
      bearerToken: ctx.session.bearerToken,
      preferredEndpoint: ctx.recipe.listClientsEndpoint,
      username,
      password,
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
    const authHeaders: Record<string, string> = ctx.session.bearerToken
      ? { Authorization: `Bearer ${ctx.session.bearerToken}` }
      : {};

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
    return res;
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
