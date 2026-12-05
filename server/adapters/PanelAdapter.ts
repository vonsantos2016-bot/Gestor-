import crypto from 'node:crypto';
import { decryptSecret } from '../crypto.ts';
import {
  extractArrayFromJson,
  extractCreditsFromHtml,
  extractCreditsFromJson,
  getByDotPath,
  parseCustomersWithMapping,
  parseFlexibleExpiry,
  parseHtmlCustomers,
  parseHtmlPlans,
  parsePlans,
  scrubPayloadForDiagnostic,
  scrubRawMetadata,
} from './xuiParser.ts';
import { PanelConnectorService } from '../panelConnector.ts';
import {
  extractTokenFromLoginResponse,
  logExternalPanelHttpError,
  maskUrlForDiagnostic,
  normalizeOptionalRoutePath,
  normalizeTokenValue,
  resolveCandidateEndpoint,
} from '../panelAuthHelpers.ts';
import {
  RPA_HTTP_USER_AGENT,
  blockCustomerViaHttp,
  clearRpaSessionCache,
  clearStealthRpaCache,
  createQuickTestViaHttp,
  deleteCustomerViaHttp,
  enqueuePanelOperation,
  getPanelQueueStats,
  inspectPanelWithHttp,
  interpretWritePanelResponse,
  renewCustomerViaHttp,
} from './rpaHttp.ts';
import type { RpaTechnicalLog } from './rpaHttp.ts';
import { probeServerUrl, validatePublicHttpsUrl } from '../ssrf.ts';
import type { ServerRecord } from '../types.ts';
import { AdvancedAiPanelAdapter } from '../advancedPanelEngine.ts';

export {
  clearRpaSessionCache,
  clearStealthRpaCache,
  enqueuePanelOperation,
  extractArrayFromJson,
  extractCreditsFromJson,
  getByDotPath,
  getPanelQueueStats,
  parseCustomersWithMapping,
  parsePlans,
};

export interface PanelCallResult {
  ok: boolean;
  httpStatus: number | null;
  actionUsed?: string;
  creditsRemaining?: number;
  username?: string;
  password?: string;
  newExpiresAt?: string;
  recordsFound?: number | null;
  detectedFields?: string[];
  message: string;
  raw?: unknown;
}

export interface PanelTestConnectionResult extends PanelCallResult {
  recordsFound: number | null;
  detectedFields: string[];
}

export interface ExternalClientsFullResult {
  ok: boolean;
  statusText: string;
  customers: ExternalParsedCustomer[];
  batchesProcessed: number;
  creditsRemaining?: number;
  technicalLog?: RpaTechnicalLog;
  rawSample: unknown;
}

export interface ExternalParsedPlan {
  externalPlanId: string;
  name: string;
  durationDays: number;
  priceCents: number;
}

export interface ExternalParsedCustomer {
  externalId: string | null;
  name: string;
  pendingReview: boolean;
  username: string;
  password: string;
  whatsapp: string;
  email: string;
  expiresAt: string;
  status: 'ACTIVE' | 'EXPIRING' | 'EXPIRED' | 'BLOCKED';
  planExternalId?: string;
  planName?: string;
  notes: string;
  chargedValueCents?: number | null;
  createdAtExternal?: string;
  resellerName?: string;
  maxConnections?: number;
  rawMetadata: Record<string, unknown>;
}

export interface CustomersBatchResult {
  ok: boolean;
  statusText: string;
  actionUsed?: string;
  customers: ExternalParsedCustomer[];
  totalPages?: number;
  totalCount?: number;
  pagesConsulted?: number;
  isConfirmedEmptyList?: boolean;
  creditsRemaining?: number;
  detectedFields?: string[];
  technicalLog?: RpaTechnicalLog;
  rawSample: unknown;
}

export interface PlansFetchResult {
  ok: boolean;
  statusText: string;
  plans: ExternalParsedPlan[];
  rawSample: unknown;
}

export interface IExternalPanelAdapter {
  readonly mode: ServerRecord['integrationMode'] | 'SANDBOX';
  listarClientesCompletos(server: ServerRecord): Promise<ExternalClientsFullResult>;
  renovarCliente(
    server: ServerRecord,
    externalId: string | null | undefined,
    dias: number,
    username?: string,
  ): Promise<PanelCallResult>;
  blockCustomer(
    server: ServerRecord,
    params: { externalId?: string | null; username: string; unblock: boolean },
  ): Promise<PanelCallResult>;
  excluirCliente(
    server: ServerRecord,
    externalId: string | null | undefined,
    username?: string,
  ): Promise<PanelCallResult>;
  testarConexao(server: ServerRecord): Promise<PanelTestConnectionResult>;
}

export interface PanelAdapter extends IExternalPanelAdapter {
  testConnection(server: ServerRecord): Promise<PanelCallResult>;
  fetchPlans(server: ServerRecord): Promise<PlansFetchResult>;
  fetchCustomersBatch(
    server: ServerRecord,
    params: { page: number; limit: number; actionHint?: string },
  ): Promise<CustomersBatchResult>;
  createQuickTest(
    server: ServerRecord,
    options?: { actionName?: string; packageId?: string },
  ): Promise<PanelCallResult>;
  renewCustomer(
    server: ServerRecord,
    params: { externalId?: string | null; username: string; days: number },
  ): Promise<PanelCallResult>;
  blockCustomer(
    server: ServerRecord,
    params: { externalId?: string | null; username: string; unblock: boolean },
  ): Promise<PanelCallResult>;
  deleteCustomer(
    server: ServerRecord,
    params: { externalId?: string | null; username: string },
  ): Promise<PanelCallResult>;
}

const TRANSIENT_STATUSES = new Set([502, 503, 504]);
const RETRY_DELAYS_MS = [400, 900];
const panelJwtTokenCache = new Map<string, { token: string; expiresAtMs: number }>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractMessageFromJson(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const obj = data as Record<string, unknown>;
  for (const key of ['message', 'msg', 'error', 'detail']) {
    if (typeof obj[key] === 'string' && obj[key].trim()) {
      return obj[key].trim();
    }
  }
  return null;
}

function isDecoyHtmlResponse(rawText: string): boolean {
  const trimmed = rawText.trim().toLowerCase();
  if (!trimmed) return false;
  const looksLikeHtml =
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<html') ||
    trimmed.includes('<head>') ||
    trimmed.includes('<body');
  if (!looksLikeHtml) return false;
  // An HTML page with login form, SPA root, or without any data table is not a REST JSON response
  const hasLoginForm = trimmed.includes('type="password"') || trimmed.includes("type='password'");
  const hasDataTable = trimmed.includes('<table') && trimmed.includes('<td');
  return hasLoginForm || !hasDataTable;
}

async function fetchWithBackoff(url: string, init: RequestInit): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      const response = await fetch(url, init);
      if (TRANSIENT_STATUSES.has(response.status) && attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt]);
        continue;
      }
      return response;
    } catch (err) {
      lastError = err;
      if (attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt]);
        continue;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Erro de rede após tentativas com backoff.');
}

async function authenticatePanelJwtToken(params: {
  server: ServerRecord;
  baseUrl: string;
  username: string;
  password: string;
  forceRefresh?: boolean;
}): Promise<string | null> {
  const { server, baseUrl, username, password, forceRefresh } = params;
  if (!username || !password) return null;

  if (!forceRefresh) {
    const cached = panelJwtTokenCache.get(server.id);
    if (cached && cached.expiresAtMs > Date.now()) {
      return cached.token;
    }
  } else {
    panelJwtTokenCache.delete(server.id);
  }

  const customLoginUrl = server.rpaConfig?.loginUrl?.trim()
    ? resolveCandidateEndpoint(baseUrl, server.rpaConfig.loginUrl.trim())
    : null;

  const loginUrls = Array.from(
    new Set(
      [
        customLoginUrl,
        `${baseUrl}/api/auth/login`,
        `${baseUrl}/api/login`,
        `${baseUrl}/auth/login`,
        `${baseUrl}/login`,
        `${baseUrl}/?action=login`,
      ].filter((u): u is string => Boolean(u)),
    ),
  );

  for (const candidateUrl of loginUrls) {
    const check = await validatePublicHttpsUrl(candidateUrl);
    if (!check.valid || !check.normalizedUrl) continue;

    const headers: Record<string, string> = {
      Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
      'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
      'Content-Type': 'application/json',
      'User-Agent': RPA_HTTP_USER_AGENT,
    };

    try {
      const response = await fetch(check.normalizedUrl, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(6500),
        headers,
        body: JSON.stringify({
          email: username,
          username,
          user: username,
          login: username,
          password,
          senha: password,
        }),
      });
      const rawText = await response.text();
      let json: unknown = null;
      try {
        json = JSON.parse(rawText);
      } catch {
        json = null;
      }

      if (response.ok) {
        const token = extractTokenFromLoginResponse(json, response.headers);
        if (token) {
          panelJwtTokenCache.set(server.id, {
            token,
            expiresAtMs: Date.now() + 15 * 60 * 1000,
          });
          return token;
        }
      } else if (response.status !== 404 && response.status !== 405) {
        logExternalPanelHttpError({
          scope: 'PanelAdapter',
          serverName: server.name,
          method: 'POST',
          url: check.normalizedUrl,
          headers,
          status: response.status,
          responseBody: rawText,
          note: 'Falha ao autenticar usuário/senha para obter JWT/Token',
        });
      }
    } catch {
      // try next candidate login endpoint
    }
  }

  return null;
}

async function performManagerRequest(
  server: ServerRecord,
  actionCandidates: string[],
  extraParams: Record<string, string | number> = {},
  preferredMethod: 'POST' | 'GET' = 'POST',
  options?: { isWriteOperation?: boolean },
): Promise<PanelCallResult> {
  const ssrf = await validatePublicHttpsUrl(String(server.url || '').trim());
  if (!ssrf.valid || !ssrf.normalizedUrl) {
    return {
      ok: false,
      httpStatus: null,
      message: ssrf.error || 'URL bloqueada pela proteção SSRF.',
    };
  }

  const baseUrl = ssrf.normalizedUrl.trim().replace(/\/$/, '');
  const baseOrigin = new URL(baseUrl).origin;
  const apiKey = normalizeTokenValue(decryptSecret(server.credentials.apiKeyEnc));
  const username = decryptSecret(server.credentials.usernameEnc).trim();
  const password = decryptSecret(server.credentials.passwordEnc).trim();
  const isWriteOp = Boolean(options?.isWriteOperation ?? preferredMethod === 'POST');

  let activeToken = apiKey;
  let jwtLoginAttempted = false;
  if (!activeToken && username && password) {
    jwtLoginAttempted = true;
    const jwt = await authenticatePanelJwtToken({
      server,
      baseUrl,
      username,
      password,
    });
    if (jwt) activeToken = jwt;
  }

  let lastResult: PanelCallResult = {
    ok: false,
    httpStatus: null,
    message: 'Nenhuma resposta recebida do servidor externo.',
  };
  const probeHistory: Array<{ action: string; method: string; status: number | null; url: string; preview: unknown }> = [];

  const uniqueActions = Array.from(new Set(actionCandidates.map((a) => a.trim()).filter(Boolean)));
  type MethodMode = 'GET' | 'POST_FORM' | 'POST_JSON';

  for (const action of uniqueActions) {
    const isRestPath = action.startsWith('/') || action.startsWith('https://');
    const isQueryActionPath =
      !isRestPath ||
      action.includes('?action=') ||
      action.includes('&action=') ||
      baseUrl.includes('/manager-api') ||
      baseUrl.includes('api.php');
    const methodsToTry: MethodMode[] = isQueryActionPath
      ? ['GET', 'POST_FORM', 'POST_JSON']
      : preferredMethod === 'GET'
        ? ['GET', 'POST_JSON']
        : ['POST_JSON', 'POST_FORM', 'GET'];

    let moveToNextAction = false;

    for (const methodMode of methodsToTry) {
      const httpMethod: 'GET' | 'POST' = methodMode === 'GET' ? 'GET' : 'POST';
      let baseTargetUrl: URL;
      if (isRestPath) {
        const replacedPath = action
          .replace(/\{id\}/gi, encodeURIComponent(String(extraParams.id ?? extraParams.client_id ?? '')))
          .replace(
            /\{username\}/gi,
            encodeURIComponent(String(extraParams.username ?? extraParams.client_username ?? extraParams.client ?? '')),
          );
        const candidateUrl = action.startsWith('https://')
          ? replacedPath
          : `${baseUrl}${replacedPath.startsWith('/') ? replacedPath : `/${replacedPath}`}`;
        const pathSsrf = await validatePublicHttpsUrl(candidateUrl);
        if (!pathSsrf.valid || !pathSsrf.normalizedUrl) {
          lastResult = {
            ok: false,
            httpStatus: null,
            actionUsed: action,
            message: pathSsrf.error || 'Endpoint REST bloqueado pela proteção SSRF.',
          };
          moveToNextAction = true;
          break;
        }
        baseTargetUrl = new URL(pathSsrf.normalizedUrl);
      } else {
        baseTargetUrl = new URL(baseUrl);
        baseTargetUrl.searchParams.set('action', action);
      }

      const executeSingleRequest = async (tokenForCall: string) => {
        const urlObj = new URL(baseTargetUrl.toString());
        const useQueryKey =
          Boolean(tokenForCall) &&
          (isQueryActionPath ||
            urlObj.pathname.includes('/manager-api') ||
            urlObj.pathname.includes('api.php') ||
            urlObj.search.includes('action='));
        if (useQueryKey) {
          if (!urlObj.searchParams.has('key')) urlObj.searchParams.set('key', tokenForCall);
          if (!urlObj.searchParams.has('api_key')) urlObj.searchParams.set('api_key', tokenForCall);
        }

        // Nunca sobrescrever o username do cliente alvo com o username da revenda;
        // só envia credenciais da revenda se não houver API Key/Token e extraParams não definir username.
        const includeResellerAuth =
          !tokenForCall && !isRestPath && extraParams.username === undefined;

        if (methodMode === 'GET') {
          if (includeResellerAuth && username) urlObj.searchParams.set('username', username);
          if (includeResellerAuth && password) urlObj.searchParams.set('password', password);
          for (const [k, v] of Object.entries(extraParams)) {
            urlObj.searchParams.set(k, String(v));
          }
        }

        const headers: Record<string, string> = {
          Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
          'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
          'User-Agent': RPA_HTTP_USER_AGENT,
          'X-Requested-With': 'XMLHttpRequest',
          Referer: `${baseOrigin}/`,
        };
        if (tokenForCall) {
          headers.Authorization = `Bearer ${tokenForCall}`;
          headers['X-API-Key'] = tokenForCall;
          headers['x-api-key'] = tokenForCall;
          headers['X-Panel-Key'] = tokenForCall;
          headers['x-access-token'] = tokenForCall;
        }
        if (httpMethod === 'POST') {
          headers.Origin = baseOrigin;
        }

        const fetchInit: RequestInit = {
          method: httpMethod,
          redirect: 'manual',
          signal: AbortSignal.timeout(8000),
          headers,
        };

        if (methodMode === 'POST_FORM') {
          headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
          const form = new URLSearchParams();
          if (!isRestPath) form.set('action', action);
          if (tokenForCall) {
            form.set('key', tokenForCall);
            form.set('api_key', tokenForCall);
          }
          if (includeResellerAuth && username) form.set('username', username);
          if (includeResellerAuth && password) form.set('password', password);
          for (const [k, v] of Object.entries(extraParams)) {
            form.set(k, String(v));
          }
          fetchInit.body = form.toString();
        } else if (methodMode === 'POST_JSON') {
          headers['Content-Type'] = 'application/json';
          fetchInit.body = JSON.stringify({
            ...(isRestPath ? {} : { action }),
            ...(tokenForCall
              ? { key: tokenForCall, api_key: tokenForCall, panel_key: tokenForCall }
              : {}),
            ...(includeResellerAuth && username ? { username } : {}),
            ...(includeResellerAuth && password ? { password } : {}),
            ...extraParams,
          });
        }

        const targetUrlStr = urlObj.toString();
        const response = await fetchWithBackoff(targetUrlStr, fetchInit);
        const contentType = response.headers.get('content-type') || '';
        const rawText = await response.text();
        let json: unknown = null;
        if (
          contentType.includes('application/json') ||
          rawText.trim().startsWith('{') ||
          rawText.trim().startsWith('[')
        ) {
          try {
            json = JSON.parse(rawText);
          } catch {
            json = null;
          }
        }
        return { response, targetUrlStr, headers, rawText, json };
      };

      try {
        let callRes = await executeSingleRequest(activeToken);

        const parseMeta = (resObj: typeof callRes) => {
          const jsonObj =
            resObj.json && typeof resObj.json === 'object' && !Array.isArray(resObj.json)
              ? (resObj.json as Record<string, unknown>)
              : null;
          const explicitSuccess = jsonObj?.success;
          const errCode = typeof jsonObj?.error === 'string' ? jsonObj.error : '';
          const msg = extractMessageFromJson(resObj.json) || `HTTP ${resObj.response.status}`;
          return { jsonObj, explicitSuccess, errCode, msg };
        };

        let meta = parseMeta(callRes);

        const isAuthFailure =
          callRes.response.status === 401 ||
          callRes.response.status === 403 ||
          meta.errCode === 'missing_key' ||
          meta.errCode === 'invalid_key';

        if (isAuthFailure) {
          logExternalPanelHttpError({
            scope: 'PanelAdapter',
            serverName: server.name,
            method: httpMethod,
            url: callRes.targetUrlStr,
            headers: callRes.headers,
            status: callRes.response.status,
            responseBody: callRes.rawText,
            note: `Erro ${callRes.response.status} ao autenticar no painel externo (${methodMode})`,
          });

          if (!jwtLoginAttempted && username && password) {
            jwtLoginAttempted = true;
            const freshToken = await authenticatePanelJwtToken({
              server,
              baseUrl,
              username,
              password,
              forceRefresh: true,
            });
            if (freshToken) {
              activeToken = freshToken;
              callRes = await executeSingleRequest(activeToken);
              meta = parseMeta(callRes);
            }
          }
        }

        probeHistory.push({
          action,
          method: methodMode,
          status: callRes.response.status,
          url: maskUrlForDiagnostic(callRes.targetUrlStr),
          preview: callRes.json
            ? scrubPayloadForDiagnostic(callRes.json)
            : callRes.rawText.slice(0, 600),
        });

        const isHardKeyAuthFailure =
          callRes.response.status === 401 ||
          meta.errCode === 'missing_key' ||
          meta.errCode === 'invalid_key';

        if (isHardKeyAuthFailure) {
          return {
            ok: false,
            httpStatus: callRes.response.status,
            actionUsed: action,
            message: `Falha de autenticação no painel externo (${meta.msg}). Verifique a API Key / Chave Pessoal e o usuário/senha.`,
            raw: {
              endpoint: maskUrlForDiagnostic(callRes.targetUrlStr),
              httpStatus: callRes.response.status,
              payload: scrubPayloadForDiagnostic(callRes.json ?? callRes.rawText.slice(0, 2000)),
            },
          };
        }

        // HTTP 403 pode ocorrer em WAF/ModSecurity por método POST/JSON ou restrição pontual: tentar próximo método/ação
        if (callRes.response.status === 403 || callRes.response.status === 405) {
          lastResult = {
            ok: false,
            httpStatus: callRes.response.status,
            actionUsed: action,
            message:
              callRes.response.status === 403
                ? `Acesso bloqueado/proibido no painel externo (HTTP 403 via ${methodMode}).`
                : `Método ${httpMethod} não permitido (HTTP 405).`,
            raw: {
              endpoint: maskUrlForDiagnostic(callRes.targetUrlStr),
              httpStatus: callRes.response.status,
              payload: scrubPayloadForDiagnostic(callRes.json ?? callRes.rawText.slice(0, 1200)),
            },
          };
          continue;
        }

        if (!callRes.response.ok) {
          logExternalPanelHttpError({
            scope: 'PanelAdapter',
            serverName: server.name,
            method: httpMethod,
            url: callRes.targetUrlStr,
            headers: callRes.headers,
            status: callRes.response.status,
            responseBody: callRes.rawText,
          });
        }

        if (
          (callRes.response.status === 400 || callRes.response.status === 404) &&
          (meta.errCode === 'invalid_action' ||
            meta.errCode === 'unknown_action' ||
            meta.errCode === 'action_not_found' ||
            meta.msg.toLowerCase().includes('desconhecida') ||
            meta.msg.toLowerCase().includes('unknown action'))
        ) {
          lastResult = {
            ok: false,
            httpStatus: callRes.response.status,
            actionUsed: action,
            message: `${meta.msg} (action=${action})`,
            raw: callRes.json ?? callRes.rawText.slice(0, 1200),
          };
          moveToNextAction = true;
          break;
        }

        if (isWriteOp) {
          const interpreted = interpretWritePanelResponse(
            callRes.response.status,
            callRes.response.headers,
            callRes.rawText,
            isQueryActionPath,
          );
          if (interpreted.ok) {
            return {
              ok: true,
              httpStatus: interpreted.httpStatus,
              actionUsed: action,
              creditsRemaining: interpreted.creditsRemaining,
              username: interpreted.username,
              password: interpreted.password,
              newExpiresAt: interpreted.newExpiresAt,
              message:
                interpreted.message !== `HTTP ${callRes.response.status}`
                  ? interpreted.message
                  : `Ação "${action}" executada (HTTP ${callRes.response.status}).`,
              raw: callRes.json ?? callRes.rawText.slice(0, 4000),
            };
          }
          if (interpreted.isBusinessError || interpreted.isRateLimited) {
            return {
              ok: false,
              httpStatus: interpreted.httpStatus,
              actionUsed: action,
              message: interpreted.message,
              raw: callRes.json ?? callRes.rawText.slice(0, 1500),
            };
          }
          lastResult = {
            ok: false,
            httpStatus: interpreted.httpStatus,
            actionUsed: action,
            message: interpreted.message,
            raw: callRes.json ?? callRes.rawText.slice(0, 1500),
          };
          if (interpreted.isActionUnknown) {
            moveToNextAction = true;
            break;
          }
          continue;
        }

        if (callRes.response.ok && callRes.json === null && isDecoyHtmlResponse(callRes.rawText)) {
          const htmlCredits = extractCreditsFromHtml(callRes.rawText);
          if (htmlCredits !== undefined && ['me', 'info', 'user_info', 'saldo', 'credits', 'balance'].includes(action)) {
            return {
              ok: true,
              httpStatus: callRes.response.status,
              actionUsed: action,
              creditsRemaining: htmlCredits,
              message: `Saldo extraído do HTML (${htmlCredits} créditos).`,
              raw: {
                endpoint: maskUrlForDiagnostic(callRes.targetUrlStr),
                httpStatus: callRes.response.status,
                creditsExtracted: htmlCredits,
                htmlPreview: callRes.rawText.slice(0, 1500),
              },
            };
          }
          lastResult = {
            ok: false,
            httpStatus: callRes.response.status,
            actionUsed: action,
            message: `Endpoint "${action}" retornou página HTML em vez de JSON.`,
            raw: {
              endpoint: maskUrlForDiagnostic(callRes.targetUrlStr),
              httpStatus: callRes.response.status,
              htmlPreview: callRes.rawText.slice(0, 1200),
            },
          };
          moveToNextAction = true;
          break;
        }

        const hasJsonErrorIndicator =
          meta.explicitSuccess === false ||
          meta.jsonObj?.ok === false ||
          meta.jsonObj?.status === false ||
          meta.jsonObj?.status === 0 ||
          String(meta.jsonObj?.status || '').toLowerCase() === 'error' ||
          String(meta.jsonObj?.result || '').toLowerCase() === 'error' ||
          meta.jsonObj?.result === false ||
          meta.jsonObj?.error === true ||
          (typeof meta.jsonObj?.error === 'string' && meta.jsonObj.error.trim().length > 0);

        if (callRes.response.ok && !hasJsonErrorIndicator) {
          const credits =
            extractCreditsFromJson(callRes.json) ??
            (callRes.json === null ? extractCreditsFromHtml(callRes.rawText) : undefined);
          const dataSub = meta.jsonObj?.data as Record<string, unknown> | undefined;
          const testUser =
            typeof meta.jsonObj?.username === 'string'
              ? meta.jsonObj.username
              : typeof dataSub?.username === 'string'
                ? dataSub.username
                : undefined;
          const testPass =
            typeof meta.jsonObj?.password === 'string'
              ? meta.jsonObj.password
              : typeof dataSub?.password === 'string'
                ? dataSub.password
                : undefined;
          const rawExpiry =
            meta.jsonObj?.expiresAt ??
            meta.jsonObj?.expires_at ??
            meta.jsonObj?.exp_date ??
            meta.jsonObj?.vencimento ??
            dataSub?.expiresAt ??
            dataSub?.expires_at ??
            dataSub?.exp_date ??
            dataSub?.vencimento;
          const newExpiresAt = rawExpiry ? parseFlexibleExpiry(rawExpiry) : undefined;

          return {
            ok: true,
            httpStatus: callRes.response.status,
            actionUsed: action,
            creditsRemaining: credits,
            username: testUser,
            password: testPass,
            newExpiresAt,
            message:
              meta.msg !== `HTTP ${callRes.response.status}`
                ? meta.msg
                : `Ação "${action}" executada (HTTP ${callRes.response.status}).`,
            raw: callRes.json ?? callRes.rawText.slice(0, 4000),
          };
        }

        lastResult = {
          ok: false,
          httpStatus: callRes.response.status,
          actionUsed: action,
          message: meta.msg,
          raw: callRes.json ?? callRes.rawText.slice(0, 1500),
        };
        break;
      } catch (err) {
        console.error('[PanelAdapter][Network Exception]', {
          server: server.name,
          method: httpMethod,
          url: maskUrlForDiagnostic(baseTargetUrl.toString()),
          error: err instanceof Error ? err.message : String(err),
        });
        lastResult = {
          ok: false,
          httpStatus: null,
          actionUsed: action,
          message:
            err instanceof Error
              ? err.message
              : 'Timeout ou erro de rede ao contatar o painel após retries.',
        };
        break;
      }
    }

    if (!moveToNextAction && lastResult.ok) break;
  }

  if (!lastResult.ok && probeHistory.length > 0) {
    return {
      ...lastResult,
      raw: {
        lastError: lastResult.message,
        probedEndpoints: probeHistory.slice(0, 6),
      },
    };
  }

  return lastResult;
}

class RestApiPanelAdapter implements PanelAdapter {
  readonly mode = 'REST_API' as const;

  async testarConexao(server: ServerRecord): Promise<PanelTestConnectionResult> {
    const configuredConfigPath = normalizeOptionalRoutePath(server.configPath);
    const defaultConfigPath = configuredConfigPath || '/store/config';
    const custom = server.customActions?.info ? [server.customActions.info] : [];
    const xuiInfoCandidates =
      server.type === 'XUI_ONE'
        ? [
            '/manager-api?action=user_info',
            '/manager-api?action=me',
            'user_info',
            'get_user_info',
            'reseller_info',
            'credits',
            '/api.php?action=user_info',
            '/api?action=user_info',
            '/api/user_info',
            '/api/reseller/info',
          ]
        : [];
    const [infoRes, firstBatch] = await Promise.all([
      performManagerRequest(
        server,
        [
          ...(configuredConfigPath ? [configuredConfigPath] : []),
          ...custom,
          ...xuiInfoCandidates,
          'me',
          'info',
          'perfil',
          'profile',
          'saldo',
          'creditos',
          'credits',
          'balance',
          'user_info',
          'status',
          'ping',
          '/api/me',
          '/api/profile',
          '/api/balance',
          '/api/dashboard/kpis',
          defaultConfigPath,
          '/api.php?action=user_info',
          '/api?action=user_info',
        ],
        {},
        'GET',
      ),
      this.fetchCustomersBatch(server, { page: 1, limit: 50 }),
    ]);

    const recordsFound = firstBatch.ok
      ? firstBatch.totalCount ?? firstBatch.customers.length
      : null;
    const detectedFields = firstBatch.detectedFields || [];
    const creditsRemaining = infoRes.creditsRemaining ?? firstBatch.creditsRemaining;

    if (infoRes.ok || firstBatch.ok) {
      const countText =
        recordsFound !== null
          ? `${recordsFound} registro(s) encontrado(s).`
          : 'Endpoint de listagem não retornou registros.';
      return {
        ok: true,
        httpStatus: infoRes.httpStatus ?? 200,
        actionUsed: infoRes.ok ? infoRes.actionUsed : firstBatch.actionUsed,
        creditsRemaining,
        recordsFound,
        detectedFields,
        message: `Conexão autenticada com sucesso · ${countText}`,
        raw: scrubPayloadForDiagnostic(infoRes.ok ? (infoRes.raw ?? firstBatch.rawSample) : firstBatch.rawSample),
      };
    }

    return {
      ok: false,
      httpStatus: infoRes.httpStatus,
      actionUsed: infoRes.actionUsed,
      recordsFound: null,
      detectedFields: [],
      message: infoRes.message,
      raw: scrubPayloadForDiagnostic(infoRes.raw),
    };
  }

  async testConnection(server: ServerRecord): Promise<PanelCallResult> {
    return this.testarConexao(server);
  }

  async listarClientesCompletos(server: ServerRecord): Promise<ExternalClientsFullResult> {
    const seenKeys = new Set<string>();
    const allCustomers: ExternalParsedCustomer[] = [];
    const batchSize = 50;
    const maxPages = 40;
    const concurrency = 5;

    const firstBatch = await this.fetchCustomersBatch(server, {
      page: 1,
      limit: batchSize,
    });
    const firstStatusText = firstBatch.statusText;
    const firstSample = firstBatch.rawSample;
    const actionHint = firstBatch.actionUsed;
    const creditsRemaining = firstBatch.creditsRemaining;

    if (!firstBatch.ok) {
      return {
        ok: false,
        statusText: firstStatusText,
        customers: [],
        batchesProcessed: 0,
        creditsRemaining,
        rawSample: firstSample,
      };
    }

    let batchesProcessed = 1;
    for (const cus of firstBatch.customers) {
      const key = cus.externalId ? `id:${cus.externalId}` : `user:${cus.username.toLowerCase()}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        allCustomers.push(cus);
      }
    }

    const totalPagesKnown = firstBatch.totalPages
      ? Math.min(maxPages, firstBatch.totalPages)
      : firstBatch.totalCount
        ? Math.min(maxPages, Math.ceil(firstBatch.totalCount / batchSize))
        : null;

    const shouldStopEarly =
      firstBatch.customers.length === 0 ||
      (firstBatch.totalCount !== undefined && allCustomers.length >= firstBatch.totalCount) ||
      (totalPagesKnown !== null && totalPagesKnown <= 1) ||
      (totalPagesKnown === null && firstBatch.customers.length < batchSize);

    if (!shouldStopEarly) {
      const lastPage = totalPagesKnown ?? maxPages;
      for (let startPage = 2; startPage <= lastPage; startPage += concurrency) {
        const wavePages: number[] = [];
        for (let p = startPage; p < startPage + concurrency && p <= lastPage; p += 1) {
          wavePages.push(p);
        }
        const waveSettled = await Promise.allSettled(
          wavePages.map((p) =>
            this.fetchCustomersBatch(server, {
              page: p,
              limit: batchSize,
              actionHint,
            }),
          ),
        );

        let waveShouldStop = false;
        for (const outcome of waveSettled) {
          if (outcome.status !== 'fulfilled' || !outcome.value.ok) {
            if (totalPagesKnown === null) waveShouldStop = true;
            continue;
          }
          const batch = outcome.value;
          batchesProcessed += 1;
          if (batch.customers.length === 0) {
            waveShouldStop = true;
            continue;
          }
          let newInBatch = 0;
          for (const cus of batch.customers) {
            const key = cus.externalId ? `id:${cus.externalId}` : `user:${cus.username.toLowerCase()}`;
            if (!seenKeys.has(key)) {
              seenKeys.add(key);
              allCustomers.push(cus);
              newInBatch += 1;
            }
          }
          if (
            newInBatch === 0 ||
            (firstBatch.totalCount !== undefined && allCustomers.length >= firstBatch.totalCount) ||
            (totalPagesKnown === null && batch.customers.length < batchSize)
          ) {
            waveShouldStop = true;
          }
        }
        if (waveShouldStop) break;
      }
    }

    return {
      ok: true,
      statusText: firstStatusText,
      customers: allCustomers,
      batchesProcessed,
      creditsRemaining,
      rawSample: firstSample,
    };
  }

  async renovarCliente(
    server: ServerRecord,
    externalId: string | null | undefined,
    dias: number,
    username = '',
  ): Promise<PanelCallResult> {
    return this.renewCustomer(server, { externalId, username, days: dias });
  }

  async excluirCliente(
    server: ServerRecord,
    externalId: string | null | undefined,
    username = '',
  ): Promise<PanelCallResult> {
    return this.deleteCustomer(server, { externalId, username });
  }

  async fetchPlans(server: ServerRecord): Promise<PlansFetchResult> {
    const configuredConfigPath = normalizeOptionalRoutePath(server.configPath);
    const defaultConfigPath = configuredConfigPath || '/store/config';
    const customPlans = server.customActions?.plans ? [server.customActions.plans] : [];
    const xuiPlanCandidates =
      server.type === 'XUI_ONE'
        ? [
            '/manager-api?action=packages',
            '/manager-api?action=config',
            '/manager-api?action=plans',
            'packages',
            'get_packages',
            'bouquets',
            'get_bouquets',
            '/api.php?action=packages',
            '/api.php?action=bouquets',
            '/api?action=packages',
            '/api?action=bouquets',
            '/api/packages',
            '/api/bouquets',
          ]
        : [];
    const res = await performManagerRequest(
      server,
      [
        ...(configuredConfigPath ? [configuredConfigPath] : []),
        ...customPlans,
        ...(server.type !== 'XUI_ONE' && !configuredConfigPath ? [defaultConfigPath] : []),
        ...xuiPlanCandidates,
        'planos',
        'listar_planos',
        'pacotes',
        'listar_pacotes',
        'plans',
        'packages',
        'get_packages',
        'bouquets',
        'get_bouquets',
        '/api/plans',
        '/api/packages',
        '/api/bouquets',
        '/api.php?action=packages',
        ...(server.type === 'XUI_ONE' && !configuredConfigPath ? [defaultConfigPath] : []),
      ],
      {},
      'GET',
    );
    const plans = res.ok
      ? typeof res.raw === 'string'
        ? parseHtmlPlans(res.raw)
        : parsePlans(res.raw)
      : [];
    return {
      ok: res.ok,
      statusText: res.ok
        ? `OK (${res.actionUsed}) · ${plans.length} registros`
        : `${res.httpStatus ?? 'ERR'}: ${res.message}`,
      plans,
      rawSample: scrubPayloadForDiagnostic(res.raw ?? null),
    };
  }

  async fetchCustomersBatch(
    server: ServerRecord,
    params: { page: number; limit: number; actionHint?: string },
  ): Promise<CustomersBatchResult> {
    const configuredClientsPath = normalizeOptionalRoutePath(server.clientsPath);
    const defaultClientsPath = configuredClientsPath || '/iptv/clients';
    const customClients = server.customActions?.clients ? [server.customActions.clients] : [];
    const xuiClientCandidates =
      server.type === 'XUI_ONE'
        ? [
            '/manager-api?action=lines',
            '/manager-api?action=users',
            '/manager-api?action=clients',
            'lines',
            'get_lines',
            'users',
            'get_users',
            '/api.php?action=lines',
            '/api.php?action=users',
            '/api?action=lines',
            '/api?action=users',
            '/api/lines',
            '/api/users',
          ]
        : [];
    const actions = params.actionHint
      ? [params.actionHint]
      : [
          ...(configuredClientsPath ? [configuredClientsPath] : []),
          ...customClients,
          ...(server.type !== 'XUI_ONE' && !configuredClientsPath ? [defaultClientsPath] : []),
          ...xuiClientCandidates,
          'clientes',
          'listar_clientes',
          'consultar_clientes',
          'clients',
          'list_clients',
          'get_clients',
          'customers',
          'users',
          'get_users',
          'lines',
          'get_lines',
          '/api/customers',
          '/api/clients',
          '/api/lines',
          '/api/users',
          '/api.php?action=lines',
          ...(server.type === 'XUI_ONE' && !configuredClientsPath ? [defaultClientsPath] : []),
        ];
    const offset = (params.page - 1) * params.limit;
    const res = await performManagerRequest(
      server,
      actions,
      { page: params.page, offset, limit: params.limit, per_page: params.limit },
      'GET',
    );

    if (!res.ok) {
      return {
        ok: false,
        statusText: `${res.httpStatus ?? 'ERR'}: ${res.message}`,
        customers: [],
        rawSample: scrubPayloadForDiagnostic(res.raw ?? null),
      };
    }

    const parsed =
      typeof res.raw === 'string'
        ? parseHtmlCustomers(res.raw)
        : parseCustomersWithMapping(res.raw, server.fieldMapping);
    const customers = parsed.customers;
    const rawObj =
      res.raw && typeof res.raw === 'object' && !Array.isArray(res.raw)
        ? (res.raw as Record<string, unknown>)
        : null;
    const paginationObj = (rawObj?.pagination || rawObj?.meta || rawObj?.data) as
      | Record<string, unknown>
      | undefined;

    const totalPagesRaw = Number(
      rawObj?.total_pages ??
        rawObj?.last_page ??
        paginationObj?.total_pages ??
        paginationObj?.last_page ??
        0,
    );
    const totalCountRaw = Number(
      rawObj?.recordsFiltered ??
        rawObj?.recordsTotal ??
        rawObj?.total ??
        rawObj?.count ??
        paginationObj?.total ??
        paginationObj?.count ??
        0,
    );

    return {
      ok: true,
      statusText: `OK (${res.actionUsed})`,
      actionUsed: res.actionUsed,
      customers,
      totalPages: Number.isFinite(totalPagesRaw) && totalPagesRaw > 0 ? totalPagesRaw : undefined,
      totalCount: Number.isFinite(totalCountRaw) && totalCountRaw > 0 ? totalCountRaw : undefined,
      creditsRemaining: res.creditsRemaining,
      detectedFields: parsed.detectedFields,
      rawSample: scrubPayloadForDiagnostic(res.raw ?? null),
    };
  }

  private hasWebSessionCredentials(server: ServerRecord): boolean {
    const user = decryptSecret(server.credentials.usernameEnc).trim();
    const pass = decryptSecret(server.credentials.passwordEnc).trim();
    return Boolean(user && pass);
  }

  private buildOriginServerForWebFallback(server: ServerRecord): ServerRecord {
    try {
      const parsed = new URL(String(server.url || '').trim());
      if (parsed.pathname && parsed.pathname !== '/') {
        return { ...server, url: parsed.origin };
      }
    } catch {
      // ignore
    }
    return server;
  }

  async createQuickTest(
    server: ServerRecord,
    options?: { actionName?: string; packageId?: string },
  ): Promise<PanelCallResult> {
    const customAction = options?.actionName?.trim();
    const hasManagerPath = String(server.url || '').includes('/manager-api');
    const isExplicitNonDefaultAction = Boolean(customAction && customAction !== 'create_test');
    const customFromOpt =
      customAction && (hasManagerPath || isExplicitNonDefaultAction)
        ? !hasManagerPath && !customAction.startsWith('/') && !customAction.startsWith('https://')
          ? [`/manager-api?action=${encodeURIComponent(customAction)}`, customAction]
          : [customAction]
        : [];
    const custom = server.customActions?.quickTest ? [server.customActions.quickTest] : [];
    const isXuiOrManager =
      server.type === 'XUI_ONE' || hasManagerPath;
    const actions = isXuiOrManager
      ? [
          ...custom,
          ...customFromOpt,
          'create_test',
          'generate_test',
          'quick_test',
          'create_trial',
          'trial',
          'test',
          'gerar_teste',
          'criar_teste',
          'teste_rapido',
          'teste',
        ]
      : [
          ...custom,
          ...customFromOpt,
          'gerar_teste',
          'criar_teste',
          'teste_rapido',
          'teste',
          'create_test',
          'generate_test',
          'quick_test',
          'test',
          'trial',
          'create_trial',
        ];
    const extraParams: Record<string, string | number> = {};
    if (options?.packageId?.trim()) {
      const pkg = options.packageId.trim();
      extraParams.package_id = pkg;
      extraParams.plano_id = pkg;
      extraParams.plan_id = pkg;
      extraParams.package = pkg;
    }
    const res = await performManagerRequest(
      server,
      actions,
      extraParams,
      'POST',
      { isWriteOperation: true },
    );
    if (
      !res.ok &&
      res.httpStatus !== 401 &&
      res.httpStatus !== 422 &&
      this.hasWebSessionCredentials(server)
    ) {
      return createQuickTestViaHttp(this.buildOriginServerForWebFallback(server));
    }
    return res;
  }

  async renewCustomer(
    server: ServerRecord,
    params: { externalId?: string | null; username: string; days: number },
  ): Promise<PanelCallResult> {
    return enqueuePanelOperation(async () => {
      if (!Number.isFinite(params.days) || params.days < 1 || params.days > 3650) {
        return {
          ok: false,
          httpStatus: 422,
          message: 'Quantidade de dias inválida para renovação (permitido entre 1 e 3650 dias).',
        };
      }

      const custom = server.customActions?.renew ? [server.customActions.renew] : [];
      const clientsRoute = normalizeOptionalRoutePath(server.clientsPath) || '/iptv/clients';
      const cleanClientsRoute = clientsRoute.replace(/\/$/, '');
      const months = Math.max(1, Math.round(params.days / 30));
      const isXuiOrManager =
        server.type === 'XUI_ONE' || String(server.url || '').includes('/manager-api');

      const extra: Record<string, string | number> = {
        username: params.username,
        user: params.username,
        client_username: params.username,
        client: params.username,
        days: params.days,
        dias: params.days,
        months,
      };
      if (params.externalId) {
        extra.id = params.externalId;
        extra.client_id = params.externalId;
        extra.user_id = params.externalId;
        extra.line_id = params.externalId;
      }

      const actions = isXuiOrManager
        ? [
            ...custom,
            'renew',
            'extend_line',
            'renew_line',
            'renew_client',
            'extend',
            'renew_user',
            'renovar',
            'renovar_cliente',
            'estender',
            ...(server.clientsPath
              ? [`${cleanClientsRoute}/{id}/renew`, `${cleanClientsRoute}/renew`]
              : []),
            `${cleanClientsRoute}/{id}/renew`,
            `${cleanClientsRoute}/renew`,
          ]
        : [
            ...custom,
            ...(server.clientsPath
              ? [`${cleanClientsRoute}/{id}/renew`, `${cleanClientsRoute}/renew`]
              : []),
            'renovar',
            'renovar_cliente',
            'estender',
            'renew',
            'renew_client',
            'extend_line',
            'renew_line',
            'extend',
            `${cleanClientsRoute}/{id}/renew`,
            `${cleanClientsRoute}/renew`,
          ];

      const res = await performManagerRequest(
        server,
        actions,
        extra,
        'POST',
        { isWriteOperation: true },
      );

      if (res.ok) {
        return res;
      }

      // Se /manager-api recusar (ex: 403 WAF, endpoint ausente ou ação indisponível na API)
      // e o servidor possuir usuário/senha de painel web configurados, tentar fluxo autenticado via sessão/CSRF.
      const isBusinessRejection =
        res.httpStatus === 422 ||
        res.httpStatus === 429 ||
        /créditos?\s+insuficientes|insufficient_credits|invalid_user|not_found|não encontrado/i.test(
          res.message || '',
        );

      if (!isBusinessRejection && res.httpStatus !== 401 && this.hasWebSessionCredentials(server)) {
        const webRes = await renewCustomerViaHttp(
          this.buildOriginServerForWebFallback(server),
          params,
        );
        if (webRes.ok || webRes.httpStatus === 422 || webRes.httpStatus === 429) {
          return webRes;
        }
      }

      return res;
    });
  }

  async blockCustomer(
    server: ServerRecord,
    params: { externalId?: string | null; username: string; unblock: boolean },
  ): Promise<PanelCallResult> {
    const custom = server.customActions?.block && !params.unblock ? [server.customActions.block] : [];
    const isXuiOrManager =
      server.type === 'XUI_ONE' || String(server.url || '').includes('/manager-api');
    const extra: Record<string, string | number> = {
      username: params.username,
      user: params.username,
      client_username: params.username,
      client: params.username,
      unblock: params.unblock ? 1 : 0,
    };
    if (params.externalId) {
      extra.id = params.externalId;
      extra.client_id = params.externalId;
      extra.user_id = params.externalId;
      extra.line_id = params.externalId;
    }
    const actions = params.unblock
      ? isXuiOrManager
        ? ['unblock', 'unblock_line', 'enable_line', 'unblock_client', 'enable', 'desbloquear', 'desbloquear_cliente', 'ativar']
        : ['desbloquear', 'desbloquear_cliente', 'ativar', 'unblock', 'unblock_client', 'unblock_line', 'enable']
      : isXuiOrManager
        ? [...custom, 'block', 'block_line', 'disable_line', 'block_client', 'disable', 'bloquear', 'bloquear_cliente']
        : [...custom, 'bloquear', 'bloquear_cliente', 'block', 'block_client', 'block_line', 'disable'];

    const res = await performManagerRequest(
      server,
      actions,
      extra,
      'POST',
      { isWriteOperation: true },
    );
    if (
      !res.ok &&
      res.httpStatus !== 401 &&
      res.httpStatus !== 422 &&
      this.hasWebSessionCredentials(server)
    ) {
      const webRes = await blockCustomerViaHttp(
        this.buildOriginServerForWebFallback(server),
        params,
      );
      if (webRes.ok) return webRes;
    }
    return res;
  }

  async deleteCustomer(
    server: ServerRecord,
    params: { externalId?: string | null; username: string },
  ): Promise<PanelCallResult> {
    const custom = server.customActions?.delete ? [server.customActions.delete] : [];
    const isXuiOrManager =
      server.type === 'XUI_ONE' || String(server.url || '').includes('/manager-api');
    const extra: Record<string, string | number> = {
      username: params.username,
      user: params.username,
      client_username: params.username,
      client: params.username,
    };
    if (params.externalId) {
      extra.id = params.externalId;
      extra.client_id = params.externalId;
      extra.user_id = params.externalId;
      extra.line_id = params.externalId;
    }
    const actions = isXuiOrManager
      ? [...custom, 'delete', 'delete_line', 'delete_client', 'remove_client', 'excluir', 'excluir_cliente', 'deletar', 'remover_cliente']
      : [...custom, 'excluir', 'excluir_cliente', 'deletar', 'remover_cliente', 'delete', 'delete_client', 'delete_line', 'remove_client'];

    const res = await performManagerRequest(
      server,
      actions,
      extra,
      'POST',
      { isWriteOperation: true },
    );
    if (
      !res.ok &&
      res.httpStatus !== 401 &&
      res.httpStatus !== 422 &&
      this.hasWebSessionCredentials(server)
    ) {
      const webRes = await deleteCustomerViaHttp(
        this.buildOriginServerForWebFallback(server),
        params,
      );
      if (webRes.ok) return webRes;
    }
    return res;
  }
}

class WebSessionPanelAdapter implements PanelAdapter {
  readonly mode: ServerRecord['integrationMode'];

  constructor(mode: ServerRecord['integrationMode']) {
    this.mode = mode;
  }

  private shouldUseLightweightHttpRpa(server: ServerRecord): boolean {
    return (
      !server.sandbox &&
      this.mode === 'WEB_SESSION' &&
      process.env.DISABLE_LIGHTWEIGHT_HTTP_RPA !== 'true'
    );
  }

  async testarConexao(server: ServerRecord): Promise<PanelTestConnectionResult> {
    if (this.shouldUseLightweightHttpRpa(server)) {
      const rpa = await inspectPanelWithHttp(server);
      return {
        ok: rpa.ok,
        httpStatus: rpa.httpStatus,
        actionUsed: rpa.actionUsed,
        recordsFound: rpa.ok ? (rpa.totalRecordsReported ?? rpa.customers.length) : null,
        detectedFields: rpa.detectedFields,
        creditsRemaining: rpa.creditsRemaining,
        message: rpa.message,
        raw: rpa.infoDiagnostic,
      };
    }

    const connRes = await PanelConnectorService.testConnection(server);
    let recordsFound: number | null = connRes.recordsFound ?? null;
    let detectedFields = connRes.detectedFields || [];
    let creditsRemaining = connRes.creditsRemaining;
    let raw = connRes.raw;

    if (connRes.ok && !server.sandbox) {
      const listRes = await PanelConnectorService.listClientsViaSession(server);
      if (listRes.creditsRemaining !== undefined && creditsRemaining === undefined) {
        creditsRemaining = listRes.creditsRemaining;
      }
      if (listRes.ok) {
        recordsFound = listRes.customers.length;
        if (listRes.detectedFields.length > 0) {
          detectedFields = listRes.detectedFields;
        }
      }
      if (!raw && listRes.rawSample) {
        raw = listRes.rawSample;
      }
    }

    return {
      ok: connRes.ok,
      httpStatus: connRes.httpStatus,
      actionUsed: connRes.actionUsed,
      recordsFound,
      detectedFields,
      creditsRemaining,
      message: connRes.message,
      raw,
    };
  }

  async testConnection(server: ServerRecord): Promise<PanelCallResult> {
    return this.testarConexao(server);
  }

  async listarClientesCompletos(server: ServerRecord): Promise<ExternalClientsFullResult> {
    if (this.shouldUseLightweightHttpRpa(server)) {
      const rpa = await inspectPanelWithHttp(server);
      return {
        ok: rpa.ok,
        statusText: rpa.ok
          ? rpa.customers.length > 0
            ? `OK (HTTP RPA Leve · ${rpa.customers.length} clientes em ${rpa.pagesConsulted} página(s))`
            : `OK (Lista vazia confirmada · ${rpa.pagesConsulted} página)`
          : rpa.message,
        customers: rpa.customers,
        batchesProcessed: rpa.pagesConsulted || (rpa.ok ? 1 : 0),
        creditsRemaining: rpa.creditsRemaining,
        technicalLog: rpa.technicalLog,
        rawSample: rpa.clientsRawSample ?? rpa.infoDiagnostic,
      };
    }

    const res = await PanelConnectorService.listClientsViaSession(server);
    return {
      ok: res.ok,
      statusText: res.statusText,
      customers: res.customers,
      batchesProcessed: res.ok ? 1 : 0,
      creditsRemaining: res.creditsRemaining,
      rawSample: res.rawSample,
    };
  }

  async fetchPlans(server: ServerRecord): Promise<PlansFetchResult> {
    if (this.shouldUseLightweightHttpRpa(server)) {
      const rpa = await inspectPanelWithHttp(server);
      return {
        ok: rpa.plans.length > 0 || rpa.ok,
        statusText:
          rpa.plans.length > 0
            ? `OK (HTTP RPA Leve · ${rpa.plans.length} planos)`
            : `0 planos (${rpa.infoDiagnostic.configTargetUrl})`,
        plans: rpa.plans,
        rawSample: rpa.plansRawSample ?? rpa.infoDiagnostic,
      };
    }

    const res = await PanelConnectorService.listPlansViaSession(server);
    return {
      ok: res.ok,
      statusText: res.statusText,
      plans: res.plans,
      rawSample: res.rawSample,
    };
  }

  async fetchCustomersBatch(
    server: ServerRecord,
    params: { page: number; limit: number; actionHint?: string },
  ): Promise<CustomersBatchResult> {
    if (params.page > 1) {
      return {
        ok: true,
        statusText: 'Fim da paginação de sessão web',
        customers: [],
        totalPages: 1,
        rawSample: null,
      };
    }

    if (this.shouldUseLightweightHttpRpa(server)) {
      const rpa = await inspectPanelWithHttp(server);
      return {
        ok: rpa.ok,
        statusText: rpa.ok
          ? rpa.customers.length > 0
            ? `OK (HTTP RPA Leve · ${rpa.customers.length} clientes em ${rpa.pagesConsulted} página(s))`
            : `OK (Lista vazia confirmada · ${rpa.pagesConsulted} página)`
          : rpa.message,
        actionUsed: rpa.actionUsed,
        customers: rpa.customers,
        totalPages: 1,
        totalCount: rpa.totalRecordsReported ?? rpa.customers.length,
        pagesConsulted: rpa.pagesConsulted,
        isConfirmedEmptyList: rpa.isConfirmedEmptyList,
        creditsRemaining: rpa.creditsRemaining,
        detectedFields: rpa.detectedFields,
        technicalLog: rpa.technicalLog,
        rawSample: rpa.clientsRawSample ?? rpa.infoDiagnostic,
      };
    }

    const res = await PanelConnectorService.listClientsViaSession(server);
    return {
      ok: res.ok,
      statusText: res.statusText,
      actionUsed: 'WEB_SESSION',
      customers: res.customers,
      totalPages: 1,
      totalCount: res.customers.length,
      creditsRemaining: res.creditsRemaining,
      detectedFields: res.detectedFields,
      rawSample: res.rawSample,
    };
  }

  async createQuickTest(
    server: ServerRecord,
    options?: { actionName?: string; packageId?: string },
  ): Promise<PanelCallResult> {
    const customAction = options?.actionName?.trim();
    const hasCustomNonDefaultAction = Boolean(customAction && customAction !== 'create_test');
    const hasManagerPath = String(server.url || '').includes('/manager-api');
    if (hasManagerPath || hasCustomNonDefaultAction || Boolean(options?.packageId?.trim())) {
      const apiRes = await restAdapter.createQuickTest(server, options);
      if (apiRes.ok) return apiRes;
    }
    if (this.shouldUseLightweightHttpRpa(server)) {
      return createQuickTestViaHttp(server);
    }
    return PanelConnectorService.createQuickTest(server);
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
    if (this.shouldUseLightweightHttpRpa(server)) {
      return renewCustomerViaHttp(server, params);
    }
    return PanelConnectorService.renewCustomer(
      server,
      params.username,
      params.days,
      params.externalId,
    );
  }

  async blockCustomer(
    server: ServerRecord,
    params: { externalId?: string | null; username: string; unblock: boolean },
  ): Promise<PanelCallResult> {
    if (this.shouldUseLightweightHttpRpa(server)) {
      return blockCustomerViaHttp(server, params);
    }
    return PanelConnectorService.blockCustomer(server, params.username, params.unblock, params.externalId);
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
    if (this.shouldUseLightweightHttpRpa(server)) {
      return deleteCustomerViaHttp(server, params);
    }
    return PanelConnectorService.deleteCustomer(server, params.username, params.externalId);
  }
}

class SandboxPanelAdapter implements PanelAdapter {
  readonly mode = 'SANDBOX' as const;

  async testarConexao(server: ServerRecord): Promise<PanelTestConnectionResult> {
    return {
      ok: true,
      httpStatus: 200,
      creditsRemaining: server.creditsRemaining,
      recordsFound: null,
      detectedFields: ['id', 'username', 'name', 'whatsapp', 'expires_at', 'status'],
      message: `Teste em Sandbox concluído para "${server.name}".`,
    };
  }

  async testConnection(server: ServerRecord): Promise<PanelCallResult> {
    return this.testarConexao(server);
  }

  async listarClientesCompletos(): Promise<ExternalClientsFullResult> {
    return {
      ok: true,
      statusText: 'Sandbox',
      customers: [],
      batchesProcessed: 0,
      rawSample: {},
    };
  }

  async fetchPlans(): Promise<PlansFetchResult> {
    return { ok: true, statusText: 'Sandbox', plans: [], rawSample: {} };
  }

  async fetchCustomersBatch(): Promise<CustomersBatchResult> {
    return { ok: true, statusText: 'Sandbox', customers: [], rawSample: {} };
  }

  async createQuickTest(): Promise<PanelCallResult> {
    return {
      ok: true,
      httpStatus: 200,
      username: `teste_${crypto.randomBytes(3).toString('hex')}`,
      password: crypto.randomBytes(4).toString('hex'),
      message: 'Usuário de teste Sandbox gerado.',
    };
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
    _server: ServerRecord,
    params: { externalId?: string | null; username: string; days: number },
  ): Promise<PanelCallResult> {
    return {
      ok: true,
      httpStatus: 200,
      message: `Renovação Sandbox (+${params.days}d) concluída.`,
    };
  }

  async blockCustomer(
    _server: ServerRecord,
    params: { externalId?: string | null; username: string; unblock: boolean },
  ): Promise<PanelCallResult> {
    return {
      ok: true,
      httpStatus: 200,
      message: params.unblock ? 'Desbloqueio Sandbox concluído.' : 'Bloqueio Sandbox concluído.',
    };
  }

  async excluirCliente(
    server: ServerRecord,
    externalId: string | null | undefined,
    username = '',
  ): Promise<PanelCallResult> {
    return this.deleteCustomer(server, { externalId, username });
  }

  async deleteCustomer(
    _server: ServerRecord,
    _params: { externalId?: string | null; username: string },
  ): Promise<PanelCallResult> {
    return {
      ok: true,
      httpStatus: 200,
      message: 'Exclusão remota Sandbox concluída.',
    };
  }
}

const restAdapter = new RestApiPanelAdapter();
const sandboxAdapter = new SandboxPanelAdapter();
const webSessionAdapter = new WebSessionPanelAdapter('WEB_SESSION');
const webhookAdapter = new WebSessionPanelAdapter('CUSTOM_WEBHOOK');
const advancedAiAdapter = new AdvancedAiPanelAdapter();

export function getPanelAdapter(server: ServerRecord): PanelAdapter {
  if (server.sandbox) return sandboxAdapter;
  if (server.connectionMode === 'ADVANCED_AI') return advancedAiAdapter;
  if (server.integrationMode === 'REST_API') return restAdapter;
  if (server.integrationMode === 'WEB_SESSION') return webSessionAdapter;
  return webhookAdapter;
}

export function getExternalPanelAdapter(server: ServerRecord): IExternalPanelAdapter {
  return getPanelAdapter(server);
}

/**
 * Detecta automaticamente REST_API vs WEB_SESSION quando o servidor não possui apiKey configurada.
 */
export async function resolveServerIntegrationMode(
  server: ServerRecord,
): Promise<ServerRecord['integrationMode']> {
  const apiKey = normalizeTokenValue(decryptSecret(server.credentials.apiKeyEnc));
  if (apiKey) return 'REST_API';
  if (server.integrationMode === 'CUSTOM_WEBHOOK') return 'CUSTOM_WEBHOOK';

  try {
    const probe = await probeServerUrl(String(server.url || '').trim());
    if (probe.detectedMode === 'REST_API' && probe.confidence === 'HIGH') {
      server.integrationMode = 'REST_API';
      return 'REST_API';
    }
    server.integrationMode = 'WEB_SESSION';
    return 'WEB_SESSION';
  } catch {
    server.integrationMode = 'WEB_SESSION';
    return 'WEB_SESSION';
  }
}
