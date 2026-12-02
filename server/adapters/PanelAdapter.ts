import crypto from 'node:crypto';
import { decryptSecret } from '../crypto.ts';
import {
  extractCustomerName,
  extractPhoneFromText,
  normalizeBrWhatsapp,
} from '../nameExtractor.ts';
import { PanelConnectorService } from '../panelConnector.ts';
import {
  extractTokenFromLoginResponse,
  logExternalPanelHttpError,
  maskUrlForDiagnostic,
  normalizeTokenValue,
  resolveCandidateEndpoint,
} from '../panelAuthHelpers.ts';
import { probeServerUrl, validatePublicHttpsUrl } from '../ssrf.ts';
import type { ServerJsonFieldMapping, ServerRecord } from '../types.ts';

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
  rawMetadata: Record<string, unknown>;
}

export interface CustomersBatchResult {
  ok: boolean;
  statusText: string;
  actionUsed?: string;
  customers: ExternalParsedCustomer[];
  totalPages?: number;
  totalCount?: number;
  creditsRemaining?: number;
  detectedFields?: string[];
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
  createQuickTest(server: ServerRecord): Promise<PanelCallResult>;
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
const RETRY_DELAYS_MS = [2000, 4000, 8000];
const panelJwtTokenCache = new Map<string, { token: string; expiresAtMs: number }>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function scrubRawMetadata(row: Record<string, unknown>): Record<string, unknown> {
  const scrubbed: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    const lk = k.toLowerCase();
    if (
      lk.includes('password') ||
      lk.includes('senha') ||
      lk === 'pass' ||
      lk.includes('secret') ||
      lk.includes('token') ||
      lk.includes('api_key') ||
      lk === 'key'
    ) {
      scrubbed[k] = v ? '[REDACTED]' : null;
    } else if (v !== undefined) {
      scrubbed[k] = v;
    }
  }
  return scrubbed;
}

export function extractCreditsFromJson(data: unknown): number | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const obj = data as Record<string, unknown>;
  const dataObj = obj.data as Record<string, unknown> | undefined;
  const userObj = obj.user as Record<string, unknown> | undefined;
  const resellerObj = obj.reseller as Record<string, unknown> | undefined;
  const userInfoObj = obj.user_info as Record<string, unknown> | undefined;

  const candidates = [
    obj.credits_decimal,
    obj.exact_credits,
    obj.saldo_exato,
    obj.balance,
    obj.saldo,
    obj.credits,
    obj.creditos,
    dataObj?.credits_decimal,
    dataObj?.balance,
    dataObj?.saldo,
    dataObj?.credits,
    dataObj?.creditos,
    userObj?.balance,
    userObj?.credits,
    userObj?.creditos,
    resellerObj?.credits,
    userInfoObj?.credits,
  ];

  let firstParsed: number | undefined;
  for (const val of candidates) {
    let parsed: number | undefined;
    if (typeof val === 'number' && Number.isFinite(val)) {
      parsed = Math.round(val * 100) / 100;
    } else if (typeof val === 'string' && val.trim() !== '') {
      const n = Number.parseFloat(val.replace(',', '.'));
      if (Number.isFinite(n)) {
        parsed = Math.round(n * 100) / 100;
      }
    }
    if (parsed !== undefined) {
      if (parsed % 1 !== 0) return parsed;
      if (firstParsed === undefined) firstParsed = parsed;
    }
  }
  return firstParsed;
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

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function getByDotPath(obj: unknown, dotPath?: string): unknown {
  if (!obj || typeof obj !== 'object' || !dotPath) return undefined;
  const parts = dotPath
    .split('.')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;

  let current: unknown = obj;
  for (const part of parts) {
    if (FORBIDDEN_PATH_KEYS.has(part)) return undefined;
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    if (Array.isArray(current)) {
      const idx = Number.parseInt(part, 10);
      if (!Number.isFinite(idx) || idx < 0 || idx >= current.length) return undefined;
      current = current[idx];
    } else {
      current = (current as Record<string, unknown>)[part];
    }
  }
  return current;
}

export function extractArrayFromJson(
  data: unknown,
  preferredKeys: string[],
  listRootPath?: string,
): Record<string, unknown>[] {
  if (listRootPath && listRootPath.trim()) {
    const mapped = getByDotPath(data, listRootPath.trim());
    if (Array.isArray(mapped)) {
      return mapped.filter(
        (item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'),
      );
    }
  }
  if (Array.isArray(data)) {
    return data.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'));
  }
  if (!data || typeof data !== 'object') return [];
  const obj = data as Record<string, unknown>;
  for (const key of [...preferredKeys, 'data', 'items', 'results', 'rows', 'list']) {
    const candidate = obj[key];
    if (Array.isArray(candidate)) {
      return candidate.filter(
        (item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'),
      );
    }
    if (candidate && typeof candidate === 'object') {
      const nested = candidate as Record<string, unknown>;
      for (const subKey of [...preferredKeys, 'items', 'list', 'rows', 'data']) {
        if (Array.isArray(nested[subKey])) {
          return (nested[subKey] as unknown[]).filter(
            (item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'),
          );
        }
      }
    }
  }
  return [];
}

function parseFlexibleExpiry(raw: unknown): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d{10,13}$/.test(trimmed)) {
      const num = Number.parseInt(trimmed, 10);
      const ms = trimmed.length >= 13 ? num : num * 1000;
      const d = new Date(ms);
      if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
    const brMatch = trimmed.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
    if (brMatch) {
      const d = new Date(`${brMatch[3]}-${brMatch[2]}-${brMatch[1]}T23:59:59Z`);
      if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
    const d = new Date(trimmed);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
}

function pickMappedString(
  row: Record<string, unknown>,
  mappedPath: string | undefined,
  fallbacks: unknown[],
): string {
  if (mappedPath && mappedPath.trim()) {
    const mappedVal = getByDotPath(row, mappedPath.trim());
    if (mappedVal !== null && mappedVal !== undefined && String(mappedVal).trim() !== '') {
      return String(mappedVal).trim();
    }
  }
  for (const candidate of fallbacks) {
    if (candidate !== null && candidate !== undefined && String(candidate).trim() !== '') {
      return String(candidate).trim();
    }
  }
  return '';
}

function pickMappedRaw(
  row: Record<string, unknown>,
  mappedPath: string | undefined,
  fallbacks: unknown[],
): unknown {
  if (mappedPath && mappedPath.trim()) {
    const mappedVal = getByDotPath(row, mappedPath.trim());
    if (mappedVal !== null && mappedVal !== undefined && String(mappedVal).trim() !== '') {
      return mappedVal;
    }
  }
  for (const candidate of fallbacks) {
    if (candidate !== null && candidate !== undefined && String(candidate).trim() !== '') {
      return candidate;
    }
  }
  return undefined;
}

export function parseCustomersWithMapping(
  data: unknown,
  mapping?: ServerJsonFieldMapping,
): { customers: ExternalParsedCustomer[]; detectedFields: string[] } {
  const rows = extractArrayFromJson(
    data,
    ['clientes', 'clients', 'customers', 'users', 'lines'],
    mapping?.listRootPath,
  );
  const out: ExternalParsedCustomer[] = [];
  const detectedFields =
    rows.length > 0
      ? Object.keys(scrubRawMetadata(rows[0])).slice(0, 14)
      : [];

  for (const row of rows) {
    const externalIdStr = pickMappedString(row, mapping?.idField, [
      row.id,
      row.client_id,
      row.user_id,
      row.line_id,
      row.external_id,
    ]);
    const externalId = externalIdStr || null;

    const username = pickMappedString(row, mapping?.usernameField, [
      row.username,
      row.usuario,
      row.user,
      row.login,
      row.line_user,
    ]);

    const rawNameSource = pickMappedString(row, mapping?.nameField, [
      row.name,
      row.nome,
      row.full_name,
      row.cliente,
      row.notes,
      row.observacao,
    ]);

    if (!rawNameSource && !username && !externalId) continue;

    // 3-Stage NER / Heuristic Name Extraction Pipeline
    const extracted = extractCustomerName(rawNameSource, { username, externalId });

    const password = String(row.password || row.senha || row.pass || '').trim();
    const rawPhoneField = pickMappedString(row, mapping?.whatsappField, [
      row.whatsapp,
      row.telefone,
      row.phone,
      row.celular,
    ]);
    const whatsapp =
      normalizeBrWhatsapp(rawPhoneField) ||
      extractPhoneFromText(`${rawNameSource} ${String(row.notes || row.observacao || '')}`);
    const email = String(row.email || '').trim().toLowerCase();
    const expiresAt = parseFlexibleExpiry(
      pickMappedRaw(row, mapping?.expiresAtField, [
        row.expiresAt,
        row.expires_at,
        row.exp_date,
        row.expire_at,
        row.expiration,
        row.expira_em,
        row.data_expiracao,
        row.vencimento,
        row.validade,
        row.data_vencimento,
        row.due_date,
      ]),
    );

    const statusRaw = pickMappedString(row, mapping?.statusField, [
      row.status,
      row.situacao,
      row.enabled,
    ]).toLowerCase();
    const isBlocked =
      statusRaw === 'blocked' ||
      statusRaw === 'bloqueado' ||
      statusRaw === 'suspenso' ||
      statusRaw === 'suspended' ||
      statusRaw === 'inactive' ||
      statusRaw === '0' ||
      statusRaw === 'false' ||
      row.enabled === 0 ||
      row.enabled === false;

    const expMs = new Date(expiresAt).getTime();
    let status: ExternalParsedCustomer['status'] = 'ACTIVE';
    if (isBlocked) status = 'BLOCKED';
    else if (expMs <= Date.now()) status = 'EXPIRED';
    else if (expMs - Date.now() <= 5 * 24 * 60 * 60 * 1000) status = 'EXPIRING';

    out.push({
      externalId,
      name: extracted.extractedName,
      pendingReview: extracted.pendingReview,
      username: username || extracted.extractedName.toLowerCase().replace(/\s+/g, '_'),
      password,
      whatsapp,
      email,
      expiresAt,
      status,
      planExternalId:
        row.package_id || row.plan_id || row.plano_id
          ? String(row.package_id || row.plan_id || row.plano_id)
          : undefined,
      planName:
        row.package_name || row.plan_name || row.plano
          ? String(row.package_name || row.plan_name || row.plano)
          : undefined,
      notes: String(row.notes || row.observacao || row.obs || 'Sincronizado via API externa').trim(),
      rawMetadata: scrubRawMetadata(row),
    });
  }
  return { customers: out, detectedFields };
}

function parsePlans(data: unknown): ExternalParsedPlan[] {
  const rows = extractArrayFromJson(data, ['planos', 'plans', 'pacotes', 'packages', 'bouquets']);
  const out: ExternalParsedPlan[] = [];

  for (const row of rows) {
    const name = String(row.name || row.nome || row.package_name || row.title || '').trim();
    const externalPlanId = String(row.id || row.package_id || row.plan_id || row.codigo || name).trim();
    if (!name || !externalPlanId) continue;

    const rawDays = Number(row.durationDays || row.duration_days || row.dias || row.days || 30);
    const durationDays = Number.isFinite(rawDays) && rawDays > 0 ? Math.round(rawDays) : 30;

    let priceCents = 3500;
    if (typeof row.priceCents === 'number') priceCents = Math.max(100, Math.round(row.priceCents));
    else if (row.price !== undefined || row.preco !== undefined || row.valor !== undefined) {
      const num = Number.parseFloat(String(row.price ?? row.preco ?? row.valor).replace(',', '.'));
      if (Number.isFinite(num) && num > 0) {
        priceCents = Math.round(num * 100);
      }
    }

    out.push({
      externalPlanId,
      name,
      durationDays,
      priceCents,
    });
  }
  return out;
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
      'Content-Type': 'application/json',
      'User-Agent': 'PainelSync-Adapter/2.0',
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
  const apiKey = normalizeTokenValue(decryptSecret(server.credentials.apiKeyEnc));
  const username = decryptSecret(server.credentials.usernameEnc).trim();
  const password = decryptSecret(server.credentials.passwordEnc).trim();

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

  const uniqueActions = Array.from(new Set(actionCandidates.map((a) => a.trim()).filter(Boolean)));

  for (const action of uniqueActions) {
    const isRestPath = action.startsWith('/') || action.startsWith('https://');
    const methodsToTry: Array<'GET' | 'POST'> =
      preferredMethod === 'GET' ? ['GET', 'POST'] : ['POST', 'GET'];

    let moveToNextAction = false;

    for (const method of methodsToTry) {
      let baseTargetUrl: URL;
      if (isRestPath) {
        const replacedPath = action
          .replace(/\{id\}/gi, encodeURIComponent(String(extraParams.id ?? extraParams.client_id ?? '')))
          .replace(
            /\{username\}/gi,
            encodeURIComponent(String(extraParams.client_username ?? extraParams.client ?? '')),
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
        if (tokenForCall && !isRestPath) {
          urlObj.searchParams.set('key', tokenForCall);
        }
        if (method === 'GET') {
          if (!isRestPath && username) urlObj.searchParams.set('username', username);
          if (!isRestPath && password) urlObj.searchParams.set('password', password);
          for (const [k, v] of Object.entries(extraParams)) {
            urlObj.searchParams.set(k, String(v));
          }
        }

        const headers: Record<string, string> = {
          Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
          'User-Agent': 'PainelSync-Adapter/2.0',
        };
        if (tokenForCall) {
          headers.Authorization = `Bearer ${tokenForCall}`;
          headers['X-API-Key'] = tokenForCall;
          headers['X-Panel-Key'] = tokenForCall;
          headers['x-access-token'] = tokenForCall;
        }
        if (method === 'POST') {
          headers['Content-Type'] = 'application/json';
        }

        const fetchInit: RequestInit = {
          method,
          redirect: 'manual',
          signal: AbortSignal.timeout(6500),
          headers,
        };

        if (method === 'POST') {
          fetchInit.body = JSON.stringify({
            ...(isRestPath ? {} : { action }),
            key: tokenForCall || undefined,
            api_key: tokenForCall || undefined,
            panel_key: tokenForCall || undefined,
            username: username || undefined,
            password: password || undefined,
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
            method,
            url: callRes.targetUrlStr,
            headers: callRes.headers,
            status: callRes.response.status,
            responseBody: callRes.rawText,
            note: 'Erro 401/403 ao autenticar no painel externo',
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
              if (
                callRes.response.status === 401 ||
                callRes.response.status === 403 ||
                meta.errCode === 'missing_key' ||
                meta.errCode === 'invalid_key'
              ) {
                logExternalPanelHttpError({
                  scope: 'PanelAdapter',
                  serverName: server.name,
                  method,
                  url: callRes.targetUrlStr,
                  headers: callRes.headers,
                  status: callRes.response.status,
                  responseBody: callRes.rawText,
                  note: 'Permaneceu 401/403 mesmo após login JWT com usuário/senha',
                });
              }
            }
          }
        }

        if (
          callRes.response.status === 401 ||
          callRes.response.status === 403 ||
          meta.errCode === 'missing_key' ||
          meta.errCode === 'invalid_key'
        ) {
          return {
            ok: false,
            httpStatus: callRes.response.status,
            actionUsed: action,
            message: `Falha de autenticação no painel externo (${meta.msg}). Verifique a API Key / Chave Pessoal e o usuário/senha.`,
            raw: callRes.json ?? callRes.rawText.slice(0, 400),
          };
        }

        if (callRes.response.status === 405) {
          continue;
        }

        if (!callRes.response.ok) {
          logExternalPanelHttpError({
            scope: 'PanelAdapter',
            serverName: server.name,
            method,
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
            raw: callRes.json ?? callRes.rawText.slice(0, 400),
          };
          moveToNextAction = true;
          break;
        }

        if (callRes.response.ok && meta.explicitSuccess !== false) {
          const credits = extractCreditsFromJson(callRes.json);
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
            raw: callRes.json ?? callRes.rawText.slice(0, 400),
          };
        }

        lastResult = {
          ok: false,
          httpStatus: callRes.response.status,
          actionUsed: action,
          message: meta.msg,
          raw: callRes.json ?? callRes.rawText.slice(0, 400),
        };
        break;
      } catch (err) {
        console.error('[PanelAdapter][Network Exception]', {
          server: server.name,
          method,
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

  return lastResult;
}

class RestApiPanelAdapter implements PanelAdapter {
  readonly mode = 'REST_API' as const;

  async testarConexao(server: ServerRecord): Promise<PanelTestConnectionResult> {
    const custom = server.customActions?.info ? [server.customActions.info] : [];
    const [infoRes, firstBatch] = await Promise.all([
      performManagerRequest(
        server,
        [
          ...custom,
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
        raw: infoRes.raw ?? firstBatch.rawSample,
      };
    }

    return {
      ok: false,
      httpStatus: infoRes.httpStatus,
      actionUsed: infoRes.actionUsed,
      recordsFound: null,
      detectedFields: [],
      message: infoRes.message,
      raw: infoRes.raw,
    };
  }

  async testConnection(server: ServerRecord): Promise<PanelCallResult> {
    return this.testarConexao(server);
  }

  async listarClientesCompletos(server: ServerRecord): Promise<ExternalClientsFullResult> {
    const seenKeys = new Set<string>();
    const allCustomers: ExternalParsedCustomer[] = [];
    let actionHint: string | undefined;
    let firstStatusText = 'Sem resposta';
    let firstSample: unknown = null;
    let creditsRemaining: number | undefined;
    let anyOk = false;
    let batchesProcessed = 0;

    for (let page = 1; page <= 40; page += 1) {
      if (page > 1) await sleep(600);
      const batch = await this.fetchCustomersBatch(server, {
        page,
        limit: 50,
        actionHint,
      });
      if (page === 1) {
        firstStatusText = batch.statusText;
        firstSample = batch.rawSample;
        actionHint = batch.actionUsed;
        creditsRemaining = batch.creditsRemaining;
      }
      if (!batch.ok) break;
      anyOk = true;
      batchesProcessed = page;
      if (batch.customers.length === 0) break;

      let newInBatch = 0;
      for (const cus of batch.customers) {
        const key = cus.externalId ? `id:${cus.externalId}` : `user:${cus.username.toLowerCase()}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          allCustomers.push(cus);
          newInBatch += 1;
        }
      }
      if (newInBatch === 0) break;
      if (batch.totalCount && allCustomers.length >= batch.totalCount) break;
      if (batch.totalPages && page >= batch.totalPages) break;
      if (!batch.totalPages && !batch.totalCount && batch.customers.length < 50) break;
    }

    return {
      ok: anyOk,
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
    const customPlans = server.customActions?.plans ? [server.customActions.plans] : [];
    const res = await performManagerRequest(
      server,
      [
        ...customPlans,
        'planos',
        'listar_planos',
        'pacotes',
        'listar_pacotes',
        'plans',
        'packages',
        'bouquets',
        '/api/plans',
        '/api/packages',
      ],
      {},
      'GET',
    );
    const plans = res.ok ? parsePlans(res.raw) : [];
    return {
      ok: res.ok,
      statusText: res.ok
        ? `OK (${res.actionUsed}) · ${plans.length} registros`
        : `${res.httpStatus ?? 'ERR'}: ${res.message}`,
      plans,
      rawSample: Array.isArray(res.raw) ? res.raw.slice(0, 2) : (res.raw ?? null),
    };
  }

  async fetchCustomersBatch(
    server: ServerRecord,
    params: { page: number; limit: number; actionHint?: string },
  ): Promise<CustomersBatchResult> {
    const customClients = server.customActions?.clients ? [server.customActions.clients] : [];
    const actions = params.actionHint
      ? [params.actionHint]
      : [
          ...customClients,
          'clientes',
          'listar_clientes',
          'consultar_clientes',
          'clients',
          'list_clients',
          'get_clients',
          'customers',
          'users',
          'lines',
          '/api/customers',
          '/api/clients',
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
        rawSample: res.raw ?? null,
      };
    }

    const parsed = parseCustomersWithMapping(res.raw, server.fieldMapping);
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
      rawObj?.total ?? rawObj?.count ?? paginationObj?.total ?? paginationObj?.count ?? 0,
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
      rawSample: Array.isArray(res.raw) ? res.raw.slice(0, 2) : (res.raw ?? null),
    };
  }

  async createQuickTest(server: ServerRecord): Promise<PanelCallResult> {
    const custom = server.customActions?.quickTest ? [server.customActions.quickTest] : [];
    return performManagerRequest(
      server,
      [
        ...custom,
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
      ],
      {},
      'POST',
    );
  }

  async renewCustomer(
    server: ServerRecord,
    params: { externalId?: string | null; username: string; days: number },
  ): Promise<PanelCallResult> {
    const custom = server.customActions?.renew ? [server.customActions.renew] : [];
    const extra: Record<string, string | number> = {
      client_username: params.username,
      client: params.username,
      days: params.days,
      dias: params.days,
    };
    if (params.externalId) {
      extra.id = params.externalId;
      extra.client_id = params.externalId;
    }
    return performManagerRequest(
      server,
      [...custom, 'renovar', 'renovar_cliente', 'estender', 'renew', 'renew_client', 'extend'],
      extra,
      'POST',
    );
  }

  async blockCustomer(
    server: ServerRecord,
    params: { externalId?: string | null; username: string; unblock: boolean },
  ): Promise<PanelCallResult> {
    const custom = server.customActions?.block && !params.unblock ? [server.customActions.block] : [];
    const extra: Record<string, string | number> = {
      client_username: params.username,
      client: params.username,
    };
    if (params.externalId) {
      extra.id = params.externalId;
      extra.client_id = params.externalId;
    }
    return performManagerRequest(
      server,
      params.unblock
        ? ['desbloquear', 'desbloquear_cliente', 'ativar', 'unblock', 'unblock_client', 'enable']
        : [...custom, 'bloquear', 'bloquear_cliente', 'block', 'block_client', 'disable'],
      extra,
      'POST',
    );
  }

  async deleteCustomer(
    server: ServerRecord,
    params: { externalId?: string | null; username: string },
  ): Promise<PanelCallResult> {
    const custom = server.customActions?.delete ? [server.customActions.delete] : [];
    const extra: Record<string, string | number> = {
      client_username: params.username,
      client: params.username,
    };
    if (params.externalId) {
      extra.id = params.externalId;
      extra.client_id = params.externalId;
    }
    return performManagerRequest(
      server,
      [
        ...custom,
        'excluir',
        'excluir_cliente',
        'deletar',
        'remover_cliente',
        'delete',
        'delete_client',
        'remove_client',
      ],
      extra,
      'POST',
    );
  }
}

class WebSessionPanelAdapter implements PanelAdapter {
  readonly mode: ServerRecord['integrationMode'];

  constructor(mode: ServerRecord['integrationMode']) {
    this.mode = mode;
  }

  async testarConexao(server: ServerRecord): Promise<PanelTestConnectionResult> {
    const connRes = await PanelConnectorService.testConnection(server);
    let recordsFound: number | null = connRes.recordsFound ?? null;
    let detectedFields = connRes.detectedFields || [];

    if (connRes.ok && !server.sandbox) {
      const listRes = await PanelConnectorService.listClientsViaSession(server);
      if (listRes.ok) {
        recordsFound = listRes.customers.length;
        if (listRes.detectedFields.length > 0) {
          detectedFields = listRes.detectedFields;
        }
      }
    }

    return {
      ok: connRes.ok,
      httpStatus: connRes.httpStatus,
      recordsFound,
      detectedFields,
      creditsRemaining: connRes.creditsRemaining,
      message: connRes.message,
      raw: connRes.raw,
    };
  }

  async testConnection(server: ServerRecord): Promise<PanelCallResult> {
    return this.testarConexao(server);
  }

  async listarClientesCompletos(server: ServerRecord): Promise<ExternalClientsFullResult> {
    const res = await PanelConnectorService.listClientsViaSession(server);
    return {
      ok: res.ok,
      statusText: res.statusText,
      customers: res.customers,
      batchesProcessed: res.ok ? 1 : 0,
      rawSample: res.rawSample,
    };
  }

  async fetchPlans(server: ServerRecord): Promise<PlansFetchResult> {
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
    const res = await PanelConnectorService.listClientsViaSession(server);
    return {
      ok: res.ok,
      statusText: res.statusText,
      actionUsed: 'WEB_SESSION',
      customers: res.customers,
      totalPages: 1,
      totalCount: res.customers.length,
      detectedFields: res.detectedFields,
      rawSample: res.rawSample,
    };
  }

  async createQuickTest(server: ServerRecord): Promise<PanelCallResult> {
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
    return PanelConnectorService.renewCustomer(server, params.username, params.days, params.externalId);
  }

  async blockCustomer(
    server: ServerRecord,
    params: { externalId?: string | null; username: string; unblock: boolean },
  ): Promise<PanelCallResult> {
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

export function getPanelAdapter(server: ServerRecord): PanelAdapter {
  if (server.sandbox) return sandboxAdapter;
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
