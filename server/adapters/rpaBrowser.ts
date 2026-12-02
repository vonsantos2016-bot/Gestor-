import fs from 'node:fs';
import puppeteer from 'puppeteer';
import type { Browser, LaunchOptions, Page } from 'puppeteer';
import { decryptSecret } from '../crypto.ts';
import {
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
  parseCustomersWithMapping,
  parseHtmlCustomers,
  parseHtmlPlans,
  parsePlans,
  scrubPayloadForDiagnostic,
} from './xuiParser.ts';
import type { ParsedExternalCustomer, ParsedExternalPlan } from './xuiParser.ts';

export const RPA_BROWSER_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-blink-features=AutomationControlled',
];

export const RPA_STEALTH_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const RPA_VIEWPORT = {
  width: 1366,
  height: 768,
};

export interface InterceptedApiRequest {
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

export interface StealthRpaDiagnosticInfo {
  engine: 'PUPPETEER_STEALTH';
  currentUrl: string;
  clientsTargetUrl: string;
  configTargetUrl: string;
  visibleText: string;
  interceptedApiUrls: string[];
  interceptedApiDetails: InterceptedApiRequest[];
  creditsExtracted: number | null;
  creditsSource: string;
  screenshotDataUrl: string | null;
}

export interface StealthRpaInspectionResult {
  ok: boolean;
  httpStatus: number | null;
  actionUsed: string;
  message: string;
  creditsRemaining?: number;
  customers: ParsedExternalCustomer[];
  detectedFields: string[];
  plans: ParsedExternalPlan[];
  infoDiagnostic: StealthRpaDiagnosticInfo;
  clientsRawSample: unknown;
  plansRawSample: unknown;
}

const INSPECTION_CACHE_TTL_MS = 15_000;
const inspectionCache = new Map<
  string,
  {
    expiresAt: number;
    promise?: Promise<StealthRpaInspectionResult>;
    result?: StealthRpaInspectionResult;
  }
>();

export function clearStealthRpaCache(serverId: string): void {
  inspectionCache.delete(serverId);
}

function resolveBrowserExecutablePathSync(): string | undefined {
  const envPath = process.env.PUPPETEER_EXECUTABLE_PATH?.trim() || process.env.CHROME_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) {
    return envPath;
  }
  return undefined;
}

async function resolveBrowserExecutablePathAsync(): Promise<string | undefined> {
  const envPath = resolveBrowserExecutablePathSync();
  if (envPath) return envPath;
  try {
    const bundledPath = await Promise.resolve(puppeteer.executablePath());
    if (typeof bundledPath === 'string' && bundledPath && fs.existsSync(bundledPath)) {
      return bundledPath;
    }
  } catch {
    // ignore and try system candidates
  }
  const systemCandidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  return systemCandidates.find((p) => fs.existsSync(p));
}

export function buildStealthLaunchOptions(): LaunchOptions {
  const executablePath = resolveBrowserExecutablePathSync();
  return {
    headless: true,
    args: [...RPA_BROWSER_ARGS],
    defaultViewport: { ...RPA_VIEWPORT },
    ...(executablePath ? { executablePath } : {}),
  };
}

async function resolveStealthLaunchOptions(): Promise<LaunchOptions> {
  const base = buildStealthLaunchOptions();
  if (base.executablePath) return base;
  const executablePath = await resolveBrowserExecutablePathAsync();
  return executablePath ? { ...base, executablePath } : base;
}

export async function applyStealthToPage(page: Page): Promise<void> {
  await page.setUserAgent(RPA_STEALTH_USER_AGENT);
  await page.setViewport({ ...RPA_VIEWPORT });
  await page.setExtraHTTPHeaders({
    'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
  });
  await page.evaluateOnNewDocument(() => {
    try {
      delete (Navigator.prototype as unknown as Record<string, unknown>).webdriver;
    } catch {
      // ignore
    }
    if ('webdriver' in navigator) {
      try {
        Object.defineProperty(Navigator.prototype, 'webdriver', {
          get: () => undefined,
          configurable: true,
        });
      } catch {
        // ignore
      }
      try {
        Object.defineProperty(navigator, 'webdriver', {
          get: () => undefined,
          configurable: true,
        });
      } catch {
        // ignore
      }
    }
    try {
      Object.defineProperty(navigator, 'languages', {
        get: () => ['pt-BR', 'pt', 'en-US', 'en'],
        configurable: true,
      });
    } catch {
      // ignore
    }
    try {
      Object.defineProperty(navigator, 'plugins', {
        get: () => [
          { name: 'Chrome PDF Plugin', filename: 'internal-pdf-viewer' },
          { name: 'Chrome PDF Viewer', filename: 'mhjfbmdgcfjbbpaeojofohoefgiehjai' },
          { name: 'Native Client', filename: 'internal-nacl-plugin' },
        ],
        configurable: true,
      });
    } catch {
      // ignore
    }
    const win = window as unknown as { chrome?: Record<string, unknown> };
    if (!win.chrome) {
      win.chrome = { runtime: {} };
    }
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProfileOrDashboardUrl(rawUrl: string): boolean {
  const lower = rawUrl.toLowerCase();
  if (/\/(clients|customers|clientes|lines|users|packages|plans|bouquets)\b/.test(lower)) {
    return false;
  }
  return /(\/me\b|profile|perfil|user_info|userinfo|dashboard|balance|saldo|credit|account|session|auth\/user|reseller|config|stats|kpis)/.test(
    lower,
  );
}

export function extractExactCreditsFromPayloads(
  payloads: CapturedJsonEntry[],
  headerHtmlCandidates: string[],
): { credits?: number; source: string } {
  // 1. Highest priority: explicit profile/dashboard/user/balance JSON endpoints
  const prioritized = [...payloads].sort((a, b) => {
    const aScore = isProfileOrDashboardUrl(a.url) ? 0 : 1;
    const bScore = isProfileOrDashboardUrl(b.url) ? 0 : 1;
    return aScore - bScore;
  });

  for (const entry of prioritized) {
    if (!isProfileOrDashboardUrl(entry.url)) {
      // For non-profile URLs, only accept if payload explicitly carries a user_info/profile/reseller object
      if (!entry.data || typeof entry.data !== 'object' || Array.isArray(entry.data)) continue;
      const obj = entry.data as Record<string, unknown>;
      const hasUserScope = Boolean(
        obj.user_info || obj.user || obj.profile || obj.reseller || obj.account || obj.me,
      );
      if (!hasUserScope) continue;
    }
    const extracted = extractCreditsFromJson(entry.data);
    if (extracted !== undefined) {
      return { credits: extracted, source: `json:${entry.maskedUrl}` };
    }
  }

  // 2. Fallback: exact header / navbar / credit-badge DOM element only
  for (const html of headerHtmlCandidates) {
    const htmlCredits = extractCreditsFromHtml(html);
    if (htmlCredits !== undefined) {
      return { credits: htmlCredits, source: 'header:dom' };
    }
  }

  return { credits: undefined, source: 'not_found' };
}

async function waitForCloudflareIfPresent(page: Page): Promise<boolean> {
  for (let i = 0; i < 4; i += 1) {
    const titleAndBody = await page
      .evaluate(() => `${document.title}\n${(document.body?.innerText || '').slice(0, 400)}`)
      .catch(() => '');
    const lower = titleAndBody.toLowerCase();
    const isCf =
      lower.includes('just a moment') ||
      lower.includes('checking your browser') ||
      lower.includes('attention required! | cloudflare');
    if (!isCf) return false;
    await sleep(2000);
  }
  const stillCf = await page
    .evaluate(() => `${document.title}\n${(document.body?.innerText || '').slice(0, 400)}`.toLowerCase())
    .catch(() => '');
  return (
    stillCf.includes('just a moment') ||
    stillCf.includes('checking your browser') ||
    stillCf.includes('attention required! | cloudflare')
  );
}

async function performBrowserLogin(
  page: Page,
  server: ServerRecord,
  username: string,
  password: string,
): Promise<{ attempted: boolean; loggedIn: boolean; authError?: string }> {
  const hasPasswordField = await page
    .waitForSelector('input[type="password"]', { timeout: 3500 })
    .then(() => true)
    .catch(() => false);

  if (!hasPasswordField) {
    return { attempted: false, loggedIn: true };
  }

  if (!username || !password) {
    return {
      attempted: false,
      loggedIn: false,
      authError: 'Usuário e senha são obrigatórios para login RPA.',
    };
  }

  const userSelectors = [
    server.rpaConfig?.usernameSelector,
    'input[type="email"]',
    'input[autocomplete="username"]',
    'input[name*="user" i]',
    'input[name*="login" i]',
    'input[name*="email" i]',
    'input[name*="usuario" i]',
    'input[type="text"]',
  ].filter((s): s is string => Boolean(s && s.trim()));

  let typedUser = false;
  for (const sel of userSelectors) {
    const handle = await page.$(sel);
    if (handle) {
      await handle.click({ count: 3 }).catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await handle.type(username, { delay: 12 });
      typedUser = true;
      break;
    }
  }

  const passSelector = server.rpaConfig?.passwordSelector?.trim() || 'input[type="password"]';
  const passHandle = await page.$(passSelector);
  if (passHandle) {
    await passHandle.click({ count: 3 }).catch(() => {});
    await page.keyboard.press('Backspace').catch(() => {});
    await passHandle.type(password, { delay: 12 });
  }

  if (!typedUser || !passHandle) {
    return { attempted: true, loggedIn: false };
  }

  const submitSelector = server.rpaConfig?.submitSelector?.trim();
  let clickedSubmit = false;
  if (submitSelector) {
    const btn = await page.$(submitSelector);
    if (btn) {
      await btn.click().catch(() => {});
      clickedSubmit = true;
    }
  }

  if (!clickedSubmit) {
    const btn = await page.$('button[type="submit"], input[type="submit"]');
    if (btn) {
      await btn.click().catch(() => {});
      clickedSubmit = true;
    }
  }

  if (!clickedSubmit) {
    clickedSubmit = await page
      .evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
        const match = btns.find((b) =>
          /entrar|login|acessar|sign\s*in|log\s*in|submit/i.test((b.textContent || '').trim()),
        );
        if (match && match instanceof HTMLElement) {
          match.click();
          return true;
        }
        return false;
      })
      .catch(() => false);
  }

  if (!clickedSubmit) {
    await page.keyboard.press('Enter').catch(() => {});
  }

  await Promise.race([
    page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 10000 }).catch(() => {}),
    sleep(4000),
  ]);
  await sleep(1200);

  const afterState = await page
    .evaluate(() => ({
      url: window.location.href,
      hasPassword: Boolean(document.querySelector('input[type="password"]')),
      text: (document.body?.innerText || '').toLowerCase().slice(0, 800),
    }))
    .catch(() => ({ url: '', hasPassword: false, text: '' }));

  const explicitBadCreds =
    afterState.text.includes('senha incorreta') ||
    afterState.text.includes('credenciais inválidas') ||
    afterState.text.includes('invalid credentials') ||
    afterState.text.includes('usuário não encontrado') ||
    afterState.text.includes('incorrect password');

  if (afterState.hasPassword && explicitBadCreds) {
    return { attempted: true, loggedIn: false, authError: 'Usuário ou senha incorretos.' };
  }

  return { attempted: true, loggedIn: !afterState.hasPassword || !afterState.url.includes('login') };
}

async function extractSessionAuthFromBrowser(page: Page): Promise<string | null> {
  try {
    const storageToken = await page.evaluate(() => {
      const candidateKeys = ['token', 'accessToken', 'access_token', 'jwt', 'authToken', 'auth_token'];
      for (const store of [window.localStorage, window.sessionStorage]) {
        try {
          for (const key of candidateKeys) {
            const val = store.getItem(key);
            if (val && val.trim().length > 10) return val.trim();
          }
          for (let i = 0; i < store.length; i += 1) {
            const k = store.key(i) || '';
            if (/token|jwt|auth/i.test(k)) {
              const v = store.getItem(k);
              if (v && v.trim().length > 10 && !v.trim().startsWith('{')) {
                return v.trim();
              }
            }
          }
        } catch {
          // ignore storage access errors
        }
      }
      return '';
    });
    if (storageToken) {
      const cleaned = normalizeTokenValue(storageToken);
      if (cleaned) return `Bearer ${cleaned}`;
    }

    const cookies = await page.cookies();
    if (cookies.length > 0) {
      return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    }
  } catch {
    // ignore
  }
  return null;
}

async function executeStealthInspection(server: ServerRecord): Promise<StealthRpaInspectionResult> {
  const cleanBaseUrl = String(server.url || '').trim().replace(/\/$/, '');
  const ssrfBase = await validatePublicHttpsUrl(cleanBaseUrl);
  if (!ssrfBase.valid || !ssrfBase.normalizedUrl) {
    return {
      ok: false,
      httpStatus: null,
      actionUsed: 'PUPPETEER_STEALTH',
      message: ssrfBase.error || 'URL bloqueada pela proteção SSRF.',
      customers: [],
      detectedFields: [],
      plans: [],
      infoDiagnostic: {
        engine: 'PUPPETEER_STEALTH',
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

  for (const target of [loginEntryUrl, configTargetUrl, clientsTargetUrl]) {
    const check = await validatePublicHttpsUrl(target);
    if (!check.valid) {
      return {
        ok: false,
        httpStatus: null,
        actionUsed: 'PUPPETEER_STEALTH',
        message: check.error || `URL bloqueada pela proteção SSRF (${target}).`,
        customers: [],
        detectedFields: [],
        plans: [],
        infoDiagnostic: {
          engine: 'PUPPETEER_STEALTH',
          currentUrl: target,
          clientsTargetUrl,
          configTargetUrl,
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
  }

  const username = decryptSecret(server.credentials.usernameEnc).trim();
  const password = decryptSecret(server.credentials.passwordEnc).trim();
  const apiKey = normalizeTokenValue(decryptSecret(server.credentials.apiKeyEnc));

  let browser: Browser | null = null;
  const interceptedApiDetails: InterceptedApiRequest[] = [];
  const interceptedUrlSet = new Set<string>();
  const capturedJsonPayloads: CapturedJsonEntry[] = [];
  const headerHtmlSnapshots: string[] = [];

  try {
    browser = await puppeteer.launch(await resolveStealthLaunchOptions());
    const page = await browser.newPage();
    await applyStealthToPage(page);

    if (apiKey) {
      await page.setExtraHTTPHeaders({
        'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
        Authorization: `Bearer ${apiKey}`,
      });
    }

    page.on('response', async (response) => {
      try {
        const req = response.request();
        const resourceType = req.resourceType();
        if (resourceType !== 'xhr' && resourceType !== 'fetch') return;

        const rawUrl = response.url();
        const maskedUrl = maskUrlForDiagnostic(rawUrl);
        const contentType = response.headers()['content-type'] || '';
        const status = response.status();

        interceptedUrlSet.add(maskedUrl);
        if (interceptedApiDetails.length < 80) {
          interceptedApiDetails.push({
            url: maskedUrl,
            method: req.method(),
            status,
            contentType,
          });
        }

        if (status >= 200 && status < 300 && (contentType.includes('json') || rawUrl.includes('/api'))) {
          const text = await response.text().catch(() => '');
          const trimmed = text.trim();
          if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
              const parsed = JSON.parse(trimmed);
              capturedJsonPayloads.push({
                url: rawUrl,
                maskedUrl,
                status,
                data: parsed,
              });
            } catch {
              // ignore non-JSON body
            }
          }
        }
      } catch {
        // ignore detached response reads
      }
    });

    // 1. Entry & Login
    const loginResp = await page
      .goto(loginEntryUrl, { waitUntil: 'networkidle2', timeout: 18000 })
      .catch(() => null);

    const blockedByCfOnEntry = await waitForCloudflareIfPresent(page);
    if (blockedByCfOnEntry) {
      const cfText = await page
        .evaluate(() => (document.body?.innerText || '').trim().slice(0, 1000))
        .catch(() => '');
      const cfShot = await page
        .screenshot({ type: 'jpeg', quality: 50, encoding: 'base64' })
        .catch(() => '');
      return {
        ok: false,
        httpStatus: 403,
        actionUsed: 'PUPPETEER_STEALTH',
        message: 'Bloqueio de IP de Nuvem (Cloudflare). Em produção/rede residencial funcionará normalmente.',
        customers: [],
        detectedFields: [],
        plans: [],
        infoDiagnostic: {
          engine: 'PUPPETEER_STEALTH',
          currentUrl: page.url(),
          clientsTargetUrl,
          configTargetUrl,
          visibleText: cfText,
          interceptedApiUrls: Array.from(interceptedUrlSet),
          interceptedApiDetails,
          creditsExtracted: null,
          creditsSource: 'cloudflare_blocked',
          screenshotDataUrl: cfShot ? `data:image/jpeg;base64,${cfShot}` : null,
        },
        clientsRawSample: null,
        plansRawSample: null,
      };
    }

    const loginRes = await performBrowserLogin(page, server, username, password);
    if (loginRes.authError) {
      const errText = await page
        .evaluate(() => (document.body?.innerText || '').trim().slice(0, 1000))
        .catch(() => '');
      const errShot = await page
        .screenshot({ type: 'jpeg', quality: 50, encoding: 'base64' })
        .catch(() => '');
      return {
        ok: false,
        httpStatus: 401,
        actionUsed: 'PUPPETEER_STEALTH',
        message: loginRes.authError,
        customers: [],
        detectedFields: [],
        plans: [],
        infoDiagnostic: {
          engine: 'PUPPETEER_STEALTH',
          currentUrl: page.url(),
          clientsTargetUrl,
          configTargetUrl,
          visibleText: errText,
          interceptedApiUrls: Array.from(interceptedUrlSet),
          interceptedApiDetails,
          creditsExtracted: null,
          creditsSource: 'auth_failed',
          screenshotDataUrl: errShot ? `data:image/jpeg;base64,${errShot}` : null,
        },
        clientsRawSample: null,
        plansRawSample: null,
      };
    }

    // Capture header snapshot from post-login landing/dashboard page
    const dashboardHtml = await page.content().catch(() => '');
    if (dashboardHtml) headerHtmlSnapshots.push(dashboardHtml);

    const sessionTokenOrCookie = await extractSessionAuthFromBrowser(page);
    if (sessionTokenOrCookie) {
      server.sessionCookie = sessionTokenOrCookie;
    }

    // 2. Navigate to dynamic Planos/Config route (default: /store/config)
    await page.goto(configTargetUrl, { waitUntil: 'networkidle2', timeout: 15000 }).catch(() => null);
    await sleep(1200);
    const configHtml = await page.content().catch(() => '');
    if (configHtml) headerHtmlSnapshots.push(configHtml);

    // 3. Navigate to dynamic Clientes route (default: /iptv/clients)
    const clientsResp = await page
      .goto(clientsTargetUrl, { waitUntil: 'networkidle2', timeout: 15000 })
      .catch(() => null);
    await sleep(1800);

    const currentUrl = page.url();
    const visibleText = await page
      .evaluate(() => (document.body?.innerText || '').trim().slice(0, 1000))
      .catch(() => '');
    const screenshotBase64 = await page
      .screenshot({ type: 'jpeg', quality: 50, encoding: 'base64' })
      .catch(() => '');
    const clientsHtml = await page.content().catch(() => '');
    if (clientsHtml) headerHtmlSnapshots.push(clientsHtml);

    const refreshedSession = await extractSessionAuthFromBrowser(page);
    if (refreshedSession) {
      server.sessionCookie = refreshedSession;
    }

    // Extract exact balance exclusively from profile/dashboard JSON or exact header element
    const creditInfo = extractExactCreditsFromPayloads(capturedJsonPayloads, headerHtmlSnapshots);

    // Extract customers from intercepted JSON payloads (or rendered HTML table fallback)
    let bestCustomers: ParsedExternalCustomer[] = [];
    let bestDetectedFields: string[] = [];
    let clientsRawSample: unknown = null;

    const clientSortedPayloads = [...capturedJsonPayloads].sort((a, b) => {
      const aMatch =
        a.url.includes(clientsPath) || /client|customer|line|user|iptv|p2p/i.test(a.url) ? 0 : 1;
      const bMatch =
        b.url.includes(clientsPath) || /client|customer|line|user|iptv|p2p/i.test(b.url) ? 0 : 1;
      return aMatch - bMatch;
    });

    for (const entry of clientSortedPayloads) {
      const parsed = parseCustomersWithMapping(entry.data, server.fieldMapping);
      if (parsed.customers.length > 0) {
        bestCustomers = parsed.customers;
        bestDetectedFields = parsed.detectedFields;
        clientsRawSample = {
          endpoint: entry.maskedUrl,
          httpStatus: entry.status,
          payload: scrubPayloadForDiagnostic(entry.data),
        };
        break;
      }
    }

    if (bestCustomers.length === 0 && clientsHtml) {
      const htmlParsed = parseHtmlCustomers(clientsHtml);
      if (htmlParsed.customers.length > 0) {
        bestCustomers = htmlParsed.customers;
        bestDetectedFields = htmlParsed.detectedFields;
        clientsRawSample = {
          endpoint: currentUrl,
          source: 'RENDERED_DOM_TABLE',
          rowsSample: htmlParsed.customers.slice(0, 5),
        };
      }
    }

    if (!clientsRawSample) {
      clientsRawSample = {
        endpoint: currentUrl,
        targetUrl: clientsTargetUrl,
        httpStatus: clientsResp?.status() ?? null,
        visibleTextPreview: visibleText.slice(0, 500),
        interceptedApiUrls: Array.from(interceptedUrlSet),
      };
    }

    // Extract plans from intercepted /store/config or plans JSON (or rendered DOM table fallback)
    let bestPlans: ParsedExternalPlan[] = [];
    let plansRawSample: unknown = null;

    const planSortedPayloads = [...capturedJsonPayloads].sort((a, b) => {
      const aMatch =
        a.url.includes(configPath) || /config|store|plan|package|bouquet/i.test(a.url) ? 0 : 1;
      const bMatch =
        b.url.includes(configPath) || /config|store|plan|package|bouquet/i.test(b.url) ? 0 : 1;
      return aMatch - bMatch;
    });

    for (const entry of planSortedPayloads) {
      const parsedPlans = parsePlans(entry.data);
      if (parsedPlans.length > 0) {
        bestPlans = parsedPlans;
        plansRawSample = {
          endpoint: entry.maskedUrl,
          httpStatus: entry.status,
          payload: scrubPayloadForDiagnostic(entry.data),
        };
        break;
      }
    }

    if (bestPlans.length === 0) {
      const htmlPlans = parseHtmlPlans(configHtml || clientsHtml);
      if (htmlPlans.length > 0) {
        bestPlans = htmlPlans;
        plansRawSample = {
          endpoint: configTargetUrl,
          source: 'RENDERED_DOM_TABLE',
          plansSample: htmlPlans.slice(0, 5),
        };
      }
    }

    if (!plansRawSample) {
      const matchingConfigPayload = planSortedPayloads.find(
        (p) => p.url.includes(configPath) || /config|store/i.test(p.url),
      );
      plansRawSample = matchingConfigPayload
        ? {
            endpoint: matchingConfigPayload.maskedUrl,
            httpStatus: matchingConfigPayload.status,
            payload: scrubPayloadForDiagnostic(matchingConfigPayload.data),
          }
        : {
            endpoint: configTargetUrl,
            interceptedApiUrls: Array.from(interceptedUrlSet),
          };
    }

    const interceptedApiUrls = Array.from(interceptedUrlSet);
    const infoDiagnostic: StealthRpaDiagnosticInfo = {
      engine: 'PUPPETEER_STEALTH',
      currentUrl,
      clientsTargetUrl,
      configTargetUrl,
      visibleText,
      interceptedApiUrls,
      interceptedApiDetails,
      creditsExtracted: creditInfo.credits ?? null,
      creditsSource: creditInfo.source,
      screenshotDataUrl: screenshotBase64 ? `data:image/jpeg;base64,${screenshotBase64}` : null,
    };

    const hasSessionSuccess =
      bestCustomers.length > 0 ||
      bestPlans.length > 0 ||
      creditInfo.credits !== undefined ||
      (!currentUrl.toLowerCase().includes('/login') &&
        Boolean(sessionTokenOrCookie) &&
        (loginResp?.ok() ?? true));

    server.status = hasSessionSuccess ? 'ONLINE' : 'OFFLINE';
    server.lastSyncAt = new Date().toISOString();
    server.updatedAt = server.lastSyncAt;
    persistStore();

    return {
      ok: hasSessionSuccess,
      httpStatus: clientsResp?.status() ?? loginResp?.status() ?? (hasSessionSuccess ? 200 : 502),
      actionUsed: 'PUPPETEER_STEALTH',
      message: hasSessionSuccess
        ? `Sessão Stealth RPA concluída · ${bestCustomers.length} cliente(s), ${bestPlans.length} plano(s).`
        : `Robô Stealth acessou ${currentUrl}, mas não autenticou ou não encontrou dados em ${clientsPath}.`,
      creditsRemaining: creditInfo.credits,
      customers: bestCustomers,
      detectedFields: bestDetectedFields,
      plans: bestPlans,
      infoDiagnostic,
      clientsRawSample,
      plansRawSample,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      httpStatus: null,
      actionUsed: 'PUPPETEER_STEALTH',
      message: `Falha no navegador RPA Stealth: ${errMsg}`,
      customers: [],
      detectedFields: [],
      plans: [],
      infoDiagnostic: {
        engine: 'PUPPETEER_STEALTH',
        currentUrl: clientsTargetUrl,
        clientsTargetUrl,
        configTargetUrl,
        visibleText: errMsg.slice(0, 1000),
        interceptedApiUrls: Array.from(interceptedUrlSet),
        interceptedApiDetails,
        creditsExtracted: null,
        creditsSource: 'browser_error',
        screenshotDataUrl: null,
      },
      clientsRawSample: null,
      plansRawSample: null,
    };
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

export async function inspectPanelWithStealthBrowser(
  server: ServerRecord,
  options: { forceRefresh?: boolean } = {},
): Promise<StealthRpaInspectionResult> {
  const now = Date.now();
  const cached = inspectionCache.get(server.id);

  if (!options.forceRefresh && cached) {
    if (cached.promise) {
      return cached.promise;
    }
    if (cached.result && cached.expiresAt > now) {
      return cached.result;
    }
  }

  const promise = executeStealthInspection(server)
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

export async function renewCustomerViaStealthBrowser(
  server: ServerRecord,
  params: { externalId?: string | null; username: string; days: number },
): Promise<{ ok: boolean; httpStatus: number | null; message: string; newExpiresAt?: string }> {
  const cleanBaseUrl = String(server.url || '').trim().replace(/\/$/, '');
  const ssrf = await validatePublicHttpsUrl(cleanBaseUrl);
  if (!ssrf.valid || !ssrf.normalizedUrl) {
    return { ok: false, httpStatus: null, message: ssrf.error || 'URL bloqueada pela proteção SSRF.' };
  }

  const baseUrl = ssrf.normalizedUrl.replace(/\/$/, '');
  const clientsPath = normalizeOptionalRoutePath(server.clientsPath) || '/iptv/clients';
  const clientsTargetUrl = resolveCandidateEndpoint(baseUrl, clientsPath);
  const loginEntryUrl = server.rpaConfig?.loginUrl?.trim()
    ? resolveCandidateEndpoint(baseUrl, server.rpaConfig.loginUrl.trim())
    : baseUrl;

  const username = decryptSecret(server.credentials.usernameEnc).trim();
  const password = decryptSecret(server.credentials.passwordEnc).trim();

  let browser: Browser | null = null;
  try {
    browser = await puppeteer.launch(await resolveStealthLaunchOptions());
    const page = await browser.newPage();
    await applyStealthToPage(page);

    await page.goto(loginEntryUrl, { waitUntil: 'networkidle2', timeout: 18000 }).catch(() => null);
    await waitForCloudflareIfPresent(page);
    const loginRes = await performBrowserLogin(page, server, username, password);
    if (loginRes.authError) {
      return { ok: false, httpStatus: 401, message: loginRes.authError };
    }

    await page.goto(clientsTargetUrl, { waitUntil: 'networkidle2', timeout: 15000 }).catch(() => null);
    await sleep(1500);

    const idOrUser = encodeURIComponent(params.externalId || params.username);
    const candidateApiPaths = [
      `${clientsPath.replace(/\/$/, '')}/${idOrUser}/renew`,
      `${clientsPath.replace(/\/$/, '')}/renew`,
      `/api/clients/${idOrUser}/renew`,
      `/clients/${idOrUser}/renew`,
    ];

    const evalRes = await page.evaluate(
      async (paths, payload) => {
        const token =
          window.localStorage.getItem('token') ||
          window.localStorage.getItem('accessToken') ||
          window.localStorage.getItem('access_token') ||
          window.sessionStorage.getItem('token') ||
          '';
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        };
        if (token) {
          headers.Authorization = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
        }
        for (const relPath of paths) {
          try {
            const res = await fetch(relPath, {
              method: 'POST',
              headers,
              credentials: 'include',
              body: JSON.stringify(payload),
            });
            if (res.ok) {
              return { ok: true, status: res.status };
            }
          } catch {
            // try next
          }
        }
        return { ok: false, status: 502 };
      },
      candidateApiPaths,
      {
        days: params.days,
        dias: params.days,
        username: params.username,
        externalId: params.externalId || undefined,
      },
    );

    if (evalRes.ok) {
      return {
        ok: true,
        httpStatus: evalRes.status,
        message: `Cliente ${params.username} renovado via RPA Stealth por +${params.days} dias.`,
        newExpiresAt: new Date(Date.now() + params.days * 24 * 60 * 60 * 1000).toISOString(),
      };
    }

    return {
      ok: false,
      httpStatus: evalRes.status,
      message: 'O painel externo recusou a renovação via navegador RPA.',
    };
  } catch (err) {
    return {
      ok: false,
      httpStatus: null,
      message: err instanceof Error ? err.message : 'Erro ao executar renovação no navegador RPA.',
    };
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}
