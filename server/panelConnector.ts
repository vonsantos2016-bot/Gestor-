/**
 * PanelConnectorService - Motor de Conexão Universal (CookieJar + Cheerio + SSRF Guard)
 *
 * Conecta a qualquer painel externo utilizando URL, Usuário e Senha.
 * - CookieJar persistente via tough-cookie sincronizado com server.sessionCookie.
 * - Proteção SSRF obrigatória em todas as requisições (baseUrl, form action e redirects).
 * - Detecção amigável de bloqueios Cloudflare em ambiente de nuvem.
 * - Descoberta automática de formulário, tokens ocultos, listagem e ações.
 */

import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import { CookieJar } from 'tough-cookie';
import { enqueuePanelOperation, interpretWritePanelResponse } from './adapters/rpaHttp.ts';
import { decryptSecret } from './crypto.ts';
import {
  extractCreditsFromHtml,
  extractCreditsFromJson,
  parseCustomersWithMapping,
  parseHtmlCustomers as parseHtmlCustomersUnified,
  parseHtmlPlans,
  parsePlans,
  scrubPayloadForDiagnostic,
} from './adapters/xuiParser.ts';
import {
  extractTokenFromLoginResponse,
  logExternalPanelHttpError,
  normalizeOptionalRoutePath,
  normalizeTokenValue,
  resolveCandidateEndpoint,
} from './panelAuthHelpers.ts';
import { persistStore } from './store.ts';
import { validatePublicHttpsUrl } from './ssrf.ts';
import type { ServerRecord } from './types.ts';

export interface PanelCallResult {
  ok: boolean;
  httpStatus: number | null;
  actionUsed?: string;
  message: string;
  username?: string;
  password?: string;
  newExpiresAt?: string;
  creditsRemaining?: number;
  recordsFound?: number | null;
  detectedFields?: string[];
  raw?: unknown;
}

export interface SessionParsedCustomer {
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

export interface SessionParsedPlan {
  externalPlanId: string;
  name: string;
  durationDays: number;
  priceCents: number;
}

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

export const CLOUDFLARE_FRIENDLY_MESSAGE =
  'Bloqueio de IP de Nuvem (Cloudflare). Em produção/rede residencial funcionará normalmente.';

export function isCloudflareChallenge(status: number, headers: Headers, body: string): boolean {
  const lowerBody = body.toLowerCase();
  const cfMitigated = (headers.get('cf-mitigated') || '').toLowerCase();
  const serverHdr = (headers.get('server') || '').toLowerCase();
  if (cfMitigated.includes('challenge')) return true;
  if (
    body.includes('Attention Required! | Cloudflare') ||
    lowerBody.includes('just a moment...') ||
    lowerBody.includes('/cdn-cgi/challenge-platform') ||
    lowerBody.includes('cf-browser-verification') ||
    (status === 403 && serverHdr.includes('cloudflare') && lowerBody.includes('ray id'))
  ) {
    return true;
  }
  return false;
}

export class PanelConnectorService {
  public static toFriendlyError(err: unknown): string {
    const msg = err instanceof Error ? err.message : String(err || '');
    if (msg.includes('CLOUDFLARE_BLOCK') || msg.includes('Cloudflare')) {
      return CLOUDFLARE_FRIENDLY_MESSAGE;
    }
    if (
      msg.includes('AUTH_FAILED') ||
      msg.includes('401') ||
      msg.includes('403') ||
      msg.toLowerCase().includes('senha') ||
      msg.toLowerCase().includes('incorret')
    ) {
      return 'Usuário ou senha incorretos.';
    }
    if (
      msg.includes('ETIMEDOUT') ||
      msg.includes('ECONNREFUSED') ||
      msg.includes('ENOTFOUND') ||
      msg.toLowerCase().includes('timeout') ||
      msg.includes('502') ||
      msg.includes('503') ||
      msg.includes('504')
    ) {
      return 'Painel fora do ar no momento.';
    }
    if (msg.includes('SSRF') || msg.includes('HTTPS') || msg.toLowerCase().includes('inválida')) {
      return 'Endereço do painel inválido ou inacessível.';
    }
    return 'Não foi possível conectar ao painel externo. Verifique os dados informados.';
  }

  private static async buildJarFromServer(server: ServerRecord, targetUrl: string): Promise<CookieJar> {
    const jar = new CookieJar();
    if (server.sessionCookie && !/^bearer\s+/i.test(server.sessionCookie.trim())) {
      const pairs = server.sessionCookie.split(';').map((s) => s.trim()).filter(Boolean);
      for (const pair of pairs) {
        try {
          await jar.setCookie(pair, targetUrl);
        } catch {
          // ignore malformed cookie fragment
        }
      }
    }
    return jar;
  }

  private static async storeSetCookiesToJar(jar: CookieJar, headers: Headers, url: string): Promise<void> {
    const rawCookies: string[] = [];
    const getSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
    if (typeof getSetCookie === 'function') {
      const list = getSetCookie.call(headers);
      if (Array.isArray(list)) rawCookies.push(...list);
    } else {
      const single = headers.get('set-cookie');
      if (single) rawCookies.push(single);
    }

    for (const cookieStr of rawCookies) {
      try {
        await jar.setCookie(cookieStr, url);
      } catch {
        // Fallback: first key=val segment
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
  }

  /**
   * Executa fetch seguro com redirect: 'manual' validando todo destino contra SSRF
   * e mantendo CookieJar tough-cookie sincronizado.
   */
  public static async safeFetchWithJar(
    initialUrl: string,
    init: RequestInit,
    jar: CookieJar,
    maxRedirects = 5,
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

      const headers = new Headers(init.headers || {});
      if (!headers.has('User-Agent')) {
        headers.set('User-Agent', DEFAULT_USER_AGENT);
      }
      const jarCookie = await jar.getCookieString(currentUrl);
      if (jarCookie) {
        headers.set('Cookie', jarCookie);
      }

      const response = await fetch(currentUrl, {
        ...init,
        method: currentMethod,
        body: currentMethod === 'GET' || currentMethod === 'HEAD' ? undefined : currentBody,
        headers,
        redirect: 'manual',
        signal: init.signal || AbortSignal.timeout(10000),
      });

      await this.storeSetCookiesToJar(jar, response.headers, currentUrl);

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
      return { response, finalUrl: currentUrl, bodyText, sentHeaders: headers };
    }

    throw new Error('Excesso de redirecionamentos ao contatar o painel externo.');
  }

  private static async tryJsonLogin(
    server: ServerRecord,
    baseUrl: string,
    username: string,
    password: string,
    jar: CookieJar,
  ): Promise<{
    ok: boolean;
    sessionCookie?: string;
    message: string;
    httpStatus?: number;
    cloudflareBlocked?: boolean;
    creditsRemaining?: number;
    raw?: unknown;
  } | null> {
    const customLogin = server.rpaConfig?.loginUrl?.trim()
      ? resolveCandidateEndpoint(baseUrl, server.rpaConfig.loginUrl.trim())
      : null;

    const candidates = Array.from(
      new Set(
        [
          customLogin,
          `${baseUrl}/api/auth/login`,
          `${baseUrl}/api/login`,
          `${baseUrl}/auth/login`,
          `${baseUrl}/login`,
        ].filter((u): u is string => Boolean(u)),
      ),
    );

    for (const loginUrl of candidates) {
      try {
        const step = await this.safeFetchWithJar(
          loginUrl,
          {
            method: 'POST',
            headers: {
              Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              email: username,
              username,
              user: username,
              login: username,
              password,
              senha: password,
            }),
          },
          jar,
        );

        if (isCloudflareChallenge(step.response.status, step.response.headers, step.bodyText)) {
          server.status = 'OFFLINE';
          persistStore();
          return {
            ok: false,
            httpStatus: step.response.status,
            cloudflareBlocked: true,
            message: CLOUDFLARE_FRIENDLY_MESSAGE,
          };
        }

        let json: unknown = null;
        try {
          json = JSON.parse(step.bodyText);
        } catch {
          json = null;
        }

        if (step.response.ok) {
          const token = extractTokenFromLoginResponse(json, step.response.headers);
          const cookies = (await jar.getCookieString(step.finalUrl)) || (await jar.getCookieString(baseUrl));
          if (token || cookies) {
            server.sessionCookie = token ? `Bearer ${token}` : cookies;
            server.status = 'ONLINE';
            server.lastSyncAt = new Date().toISOString();
            server.updatedAt = server.lastSyncAt;
            persistStore();
            return {
              ok: true,
              sessionCookie: server.sessionCookie,
              httpStatus: step.response.status,
              creditsRemaining: extractCreditsFromJson(json),
              raw: scrubPayloadForDiagnostic(json ?? step.bodyText.slice(0, 1500)),
              message: token
                ? 'Conexão autenticada via Token JWT com sucesso.'
                : 'Conexão estabelecida com sucesso.',
            };
          }
        } else if (step.response.status !== 404 && step.response.status !== 405) {
          logExternalPanelHttpError({
            scope: 'PanelConnectorService',
            serverName: server.name,
            method: 'POST',
            url: step.finalUrl || loginUrl,
            headers: step.sentHeaders,
            status: step.response.status,
            responseBody: step.bodyText,
            note: 'Falha no login JSON do painel externo',
          });
          if (step.response.status === 401 || step.response.status === 403) {
            server.status = 'OFFLINE';
            persistStore();
            return {
              ok: false,
              httpStatus: step.response.status,
              message: 'Usuário ou senha incorretos.',
              raw: scrubPayloadForDiagnostic(json ?? step.bodyText.slice(0, 1500)),
            };
          }
        }
      } catch {
        // try next login endpoint
      }
    }

    return null;
  }

  public static async login(
    server: ServerRecord,
  ): Promise<{
    ok: boolean;
    sessionCookie?: string;
    message: string;
    httpStatus?: number;
    cloudflareBlocked?: boolean;
    creditsRemaining?: number;
    raw?: unknown;
  }> {
    if (server.sandbox) {
      const mockCookie = `sandbox_session_${server.id}=active`;
      server.sessionCookie = mockCookie;
      server.status = 'ONLINE';
      persistStore();
      return { ok: true, sessionCookie: mockCookie, message: 'Conexão simulada em modo Sandbox com sucesso.' };
    }

    const cleanServerUrl = String(server.url || '').trim().replace(/\/$/, '');
    const apiKey = normalizeTokenValue(decryptSecret(server.credentials.apiKeyEnc));
    const username = decryptSecret(server.credentials.usernameEnc).trim();
    const password = decryptSecret(server.credentials.passwordEnc).trim();

    if (!cleanServerUrl) {
      return { ok: false, message: 'URL do painel não informada.' };
    }

    if (apiKey && (!username || !password)) {
      server.sessionCookie = `Bearer ${apiKey}`;
      server.status = 'ONLINE';
      server.lastSyncAt = new Date().toISOString();
      server.updatedAt = server.lastSyncAt;
      persistStore();
      return {
        ok: true,
        sessionCookie: server.sessionCookie,
        httpStatus: 200,
        message: 'Token Bearer configurado com sucesso.',
      };
    }

    const startTarget = server.rpaConfig?.loginUrl?.trim()
      ? resolveCandidateEndpoint(cleanServerUrl, server.rpaConfig.loginUrl.trim())
      : cleanServerUrl;
    const ssrf = await validatePublicHttpsUrl(startTarget);
    if (!ssrf.valid || !ssrf.normalizedUrl) {
      return { ok: false, message: ssrf.error || 'URL bloqueada pela proteção SSRF.' };
    }
    const baseUrl = cleanServerUrl;
    const loginEntryUrl = ssrf.normalizedUrl.replace(/\/$/, '');

    if (!username || !password) {
      return { ok: false, message: 'Usuário e senha são obrigatórios para conectar.' };
    }

    try {
      const jar = new CookieJar();
      const getStep = await this.safeFetchWithJar(
        loginEntryUrl,
        {
          method: 'GET',
          headers: {
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          },
        },
        jar,
      );

      if (isCloudflareChallenge(getStep.response.status, getStep.response.headers, getStep.bodyText)) {
        server.status = 'OFFLINE';
        persistStore();
        return {
          ok: false,
          httpStatus: getStep.response.status,
          cloudflareBlocked: true,
          message: CLOUDFLARE_FRIENDLY_MESSAGE,
        };
      }

      const $ = cheerio.load(getStep.bodyText);
      const form = $('form').first();
      const hasPasswordFieldInForm =
        form.length > 0 &&
        form.find('input[type="password"], input[name*="pass" i], input[name*="senha" i]').length > 0;

      if (!hasPasswordFieldInForm) {
        const jsonLogin = await this.tryJsonLogin(server, baseUrl, username, password, jar);
        if (jsonLogin) return jsonLogin;
      }

      const rawAction = form.attr('action') || getStep.finalUrl;
      const resolvedLoginUrl = new URL(rawAction, getStep.finalUrl).toString();
      const postSsrf = await validatePublicHttpsUrl(resolvedLoginUrl);
      if (!postSsrf.valid || !postSsrf.normalizedUrl) {
        return { ok: false, message: postSsrf.error || 'URL de login bloqueada pela proteção SSRF.' };
      }
      const loginPostUrl = postSsrf.normalizedUrl;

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
        } else if (type === 'password' || name.toLowerCase().includes('pass') || name.toLowerCase().includes('senha')) {
          formData.append(name, password);
          foundPassField = true;
        } else if (
          type === 'text' ||
          type === 'email' ||
          name.toLowerCase().includes('user') ||
          name.toLowerCase().includes('login') ||
          name.toLowerCase().includes('usuario')
        ) {
          formData.append(name, username);
          foundUserField = true;
        }
      });

      if (!foundUserField) formData.append('username', username);
      if (!foundPassField) formData.append('password', password);

      const postStep = await this.safeFetchWithJar(
        loginPostUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Referer: getStep.finalUrl,
            Accept: 'text/html,application/json,*/*;q=0.8',
          },
          body: formData.toString(),
        },
        jar,
      );

      if (isCloudflareChallenge(postStep.response.status, postStep.response.headers, postStep.bodyText)) {
        server.status = 'OFFLINE';
        persistStore();
        return {
          ok: false,
          httpStatus: postStep.response.status,
          cloudflareBlocked: true,
          message: CLOUDFLARE_FRIENDLY_MESSAGE,
        };
      }

      let postJson: unknown = null;
      try {
        postJson = JSON.parse(postStep.bodyText);
      } catch {
        postJson = null;
      }
      const jsonToken = extractTokenFromLoginResponse(postJson, postStep.response.headers);
      if (postStep.response.ok && jsonToken) {
        server.sessionCookie = `Bearer ${jsonToken}`;
        server.status = 'ONLINE';
        server.lastSyncAt = new Date().toISOString();
        server.updatedAt = server.lastSyncAt;
        persistStore();
        return {
          ok: true,
          sessionCookie: server.sessionCookie,
          httpStatus: postStep.response.status,
          message: 'Conexão autenticada via Token JWT com sucesso.',
        };
      }

      const $after = cheerio.load(postStep.bodyText);
      const hasPasswordRemaining = $after('input[type="password"]').length > 0;
      const lowerPost = postStep.bodyText.toLowerCase();
      const isStillOnLogin =
        postStep.finalUrl.includes('login') ||
        postStep.finalUrl.includes('auth') ||
        lowerPost.includes('senha incorreta') ||
        lowerPost.includes('usuário não encontrado') ||
        lowerPost.includes('invalid credentials');

      if ((postStep.response.status === 401 || postStep.response.status === 403 || hasPasswordRemaining) && isStillOnLogin) {
        logExternalPanelHttpError({
          scope: 'PanelConnectorService',
          serverName: server.name,
          method: 'POST',
          url: postStep.finalUrl || loginPostUrl,
          headers: postStep.sentHeaders,
          status: postStep.response.status,
          responseBody: postStep.bodyText,
          note: 'Falha ao autenticar formulário de login no painel externo',
        });

        const fallbackJson = await this.tryJsonLogin(server, baseUrl, username, password, jar);
        if (fallbackJson) return fallbackJson;

        server.status = 'OFFLINE';
        persistStore();
        return { ok: false, httpStatus: postStep.response.status, message: 'Usuário ou senha incorretos.' };
      }

      const serializedCookies = await jar.getCookieString(loginPostUrl);
      const baseCookies = await jar.getCookieString(baseUrl);
      const finalCookieStr = serializedCookies || baseCookies;

      const postCredits = extractCreditsFromJson(postJson) ?? extractCreditsFromHtml(postStep.bodyText);
      server.sessionCookie = finalCookieStr || (apiKey ? `Bearer ${apiKey}` : `session_${Date.now()}`);
      server.status = 'ONLINE';
      server.lastSyncAt = new Date().toISOString();
      server.updatedAt = server.lastSyncAt;
      persistStore();

      return {
        ok: true,
        sessionCookie: server.sessionCookie,
        httpStatus: postStep.response.status,
        creditsRemaining: postCredits,
        raw: scrubPayloadForDiagnostic(
          postJson ?? {
            endpoint: postStep.finalUrl,
            httpStatus: postStep.response.status,
            creditsExtracted: postCredits ?? null,
            htmlPreview: postStep.bodyText.slice(0, 1500),
          },
        ),
        message: 'Conexão estabelecida com sucesso.',
      };
    } catch (err) {
      server.status = 'OFFLINE';
      persistStore();
      return { ok: false, message: this.toFriendlyError(err) };
    }
  }

  private static buildAuthOptions(server: ServerRecord, options: RequestInit): RequestInit {
    const headers = new Headers(options.headers || {});
    const apiKey = normalizeTokenValue(decryptSecret(server.credentials.apiKeyEnc));
    const sessionBearer =
      server.sessionCookie && /^bearer\s+/i.test(server.sessionCookie.trim())
        ? normalizeTokenValue(server.sessionCookie)
        : '';
    const activeToken = sessionBearer || apiKey;

    if (activeToken) {
      if (!headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${activeToken}`);
      }
      if (!headers.has('X-API-Key')) {
        headers.set('X-API-Key', activeToken);
      }
      if (!headers.has('X-Panel-Key')) {
        headers.set('X-Panel-Key', activeToken);
      }
      if (!headers.has('x-access-token')) {
        headers.set('x-access-token', activeToken);
      }
    }

    return {
      ...options,
      headers,
    };
  }

  public static async requestWithSession(
    server: ServerRecord,
    endpointUrl: string,
    options: RequestInit = {},
  ): Promise<{ response: Response; finalUrl: string; bodyText: string; sentHeaders: Headers }> {
    const endpointSsrf = await validatePublicHttpsUrl(String(endpointUrl || '').trim());
    if (!endpointSsrf.valid || !endpointSsrf.normalizedUrl) {
      throw new Error(`SSRF_BLOCKED: ${endpointSsrf.error || 'URL de destino bloqueada pela proteção SSRF.'}`);
    }
    const safeEndpointUrl = endpointSsrf.normalizedUrl;

    const apiKey = normalizeTokenValue(decryptSecret(server.credentials.apiKeyEnc));
    if (!server.sessionCookie && !apiKey) {
      const loginRes = await this.login(server);
      if (!loginRes.ok) {
        throw new Error(loginRes.message);
      }
    }

    let jar = await this.buildJarFromServer(server, safeEndpointUrl);
    let requestOptions = this.buildAuthOptions(server, options);
    let step = await this.safeFetchWithJar(safeEndpointUrl, requestOptions, jar);

    if (isCloudflareChallenge(step.response.status, step.response.headers, step.bodyText)) {
      throw new Error('CLOUDFLARE_BLOCK');
    }

    const method = (options.method || 'GET').toUpperCase();

    if (step.response.status === 401 || step.response.status === 403 || step.finalUrl.includes('/login')) {
      logExternalPanelHttpError({
        scope: 'PanelConnectorService',
        serverName: server.name,
        method,
        url: step.finalUrl || safeEndpointUrl,
        headers: step.sentHeaders,
        status: step.response.status,
        responseBody: step.bodyText,
        note: 'Erro 401/403 ou redirecionamento para login; tentando autenticar novamente',
      });

      const username = decryptSecret(server.credentials.usernameEnc).trim();
      const password = decryptSecret(server.credentials.passwordEnc).trim();
      if (username && password) {
        server.sessionCookie = undefined;
        const reLogin = await this.login(server);
        if (reLogin.ok) {
          jar = await this.buildJarFromServer(server, safeEndpointUrl);
          requestOptions = this.buildAuthOptions(server, options);
          step = await this.safeFetchWithJar(safeEndpointUrl, requestOptions, jar);
          if (!step.response.ok) {
            logExternalPanelHttpError({
              scope: 'PanelConnectorService',
              serverName: server.name,
              method,
              url: step.finalUrl || safeEndpointUrl,
              headers: step.sentHeaders,
              status: step.response.status,
              responseBody: step.bodyText,
              note: 'Resposta após reautenticação automática',
            });
          }
        }
      }
    } else if (!step.response.ok) {
      logExternalPanelHttpError({
        scope: 'PanelConnectorService',
        serverName: server.name,
        method,
        url: step.finalUrl || safeEndpointUrl,
        headers: step.sentHeaders,
        status: step.response.status,
        responseBody: step.bodyText,
      });
    }

    const updatedCookies = await jar.getCookieString(safeEndpointUrl);
    if (updatedCookies && !/^bearer\s+/i.test(server.sessionCookie || '')) {
      server.sessionCookie = updatedCookies;
      persistStore();
    }

    return step;
  }

  public static parseHtmlCustomers(html: string): { customers: SessionParsedCustomer[]; detectedFields: string[] } {
    return parseHtmlCustomersUnified(html);
  }

  public static async listClientsViaSession(server: ServerRecord): Promise<{
    ok: boolean;
    statusText: string;
    customers: SessionParsedCustomer[];
    detectedFields: string[];
    creditsRemaining?: number;
    rawSample: unknown;
  }> {
    if (server.sandbox) {
      return {
        ok: true,
        statusText: 'Sandbox',
        customers: [],
        detectedFields: ['username', 'name', 'expiresAt', 'status'],
        rawSample: {},
      };
    }

    const baseUrl = String(server.url || '').trim().replace(/\/$/, '');
    const configuredClientsPath = normalizeOptionalRoutePath(server.clientsPath);
    const defaultClientsUrl = resolveCandidateEndpoint(baseUrl, configuredClientsPath || '/iptv/clients');
    const customPath = (server.rpaConfig?.clientsPageUrl || server.customActions?.clients || '').trim();
    const xuiCandidates =
      server.type === 'XUI_ONE'
        ? [
            `${baseUrl}/lines`,
            `${baseUrl}/users`,
            `${baseUrl}/api.php?action=lines`,
            `${baseUrl}/api.php?action=users`,
            `${baseUrl}/api?action=lines`,
            `${baseUrl}/api?action=users`,
            `${baseUrl}/api/lines`,
            `${baseUrl}/api/users`,
            `${baseUrl}/table?id=lines`,
          ]
        : [];
    const candidates = Array.from(
      new Set([
        ...(configuredClientsPath ? [defaultClientsUrl] : []),
        ...(customPath ? [customPath] : []),
        ...(server.type !== 'XUI_ONE' && !configuredClientsPath ? [defaultClientsUrl] : []),
        ...xuiCandidates,
        `${baseUrl}/api/clients`,
        `${baseUrl}/api/customers`,
        `${baseUrl}/api/clientes`,
        `${baseUrl}/api/lines`,
        `${baseUrl}/api/users`,
        `${baseUrl}/api.php?action=lines`,
        `${baseUrl}/clients`,
        `${baseUrl}/clientes`,
        `${baseUrl}/users`,
        `${baseUrl}/lines`,
        ...(server.type === 'XUI_ONE' && !configuredClientsPath ? [defaultClientsUrl] : []),
      ]),
    );

    const probeHistory: Array<{ url: string; status: number; contentType: string; preview: unknown }> = [];

    for (const candidate of candidates) {
      const targetUrl = resolveCandidateEndpoint(baseUrl, candidate);
      try {
        const step = await this.requestWithSession(server, targetUrl, { method: 'GET' });
        const contentType = step.response.headers.get('content-type') || '';
        const trimmed = step.bodyText.trim();

        let parsedJson: unknown = null;
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          try {
            parsedJson = JSON.parse(trimmed);
          } catch {
            parsedJson = null;
          }
        }

        probeHistory.push({
          url: step.finalUrl || targetUrl,
          status: step.response.status,
          contentType,
          preview: parsedJson ? scrubPayloadForDiagnostic(parsedJson) : trimmed.slice(0, 800),
        });

        if (!step.response.ok) continue;

        if (parsedJson !== null) {
          const creditsFromPayload = extractCreditsFromJson(parsedJson);
          const parsed = parseCustomersWithMapping(parsedJson, server.fieldMapping);
          if (parsed.customers.length > 0) {
            return {
              ok: true,
              statusText: `OK (Sessão Web JSON · ${parsed.customers.length} clientes)`,
              customers: parsed.customers,
              detectedFields: parsed.detectedFields,
              creditsRemaining: creditsFromPayload,
              rawSample: scrubPayloadForDiagnostic(parsedJson),
            };
          }
        }

        const parsedHtml = this.parseHtmlCustomers(step.bodyText);
        const creditsFromHtml = extractCreditsFromHtml(step.bodyText);
        if (parsedHtml.customers.length > 0) {
          return {
            ok: true,
            statusText: `OK (Sessão Web HTML · ${parsedHtml.customers.length} clientes)`,
            customers: parsedHtml.customers,
            detectedFields: parsedHtml.detectedFields,
            creditsRemaining: creditsFromHtml,
            rawSample: {
              endpoint: step.finalUrl || targetUrl,
              httpStatus: step.response.status,
              rowsSample: parsedHtml.customers.slice(0, 5),
              htmlPreview: step.bodyText.slice(0, 1500),
            },
          };
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes('CLOUDFLARE_BLOCK')) {
          return {
            ok: false,
            statusText: CLOUDFLARE_FRIENDLY_MESSAGE,
            customers: [],
            detectedFields: [],
            rawSample: { error: CLOUDFLARE_FRIENDLY_MESSAGE, probedEndpoints: probeHistory.slice(0, 6) },
          };
        }
      }
    }

    return {
      ok: false,
      statusText: 'Nenhum endpoint ou tabela de clientes localizada na sessão web autenticada.',
      customers: [],
      detectedFields: [],
      rawSample: {
        probedEndpoints: probeHistory.slice(0, 8),
      },
    };
  }

  public static async listPlansViaSession(server: ServerRecord): Promise<{
    ok: boolean;
    statusText: string;
    plans: SessionParsedPlan[];
    rawSample: unknown;
  }> {
    if (server.sandbox) {
      return { ok: true, statusText: 'Sandbox', plans: [], rawSample: {} };
    }

    const baseUrl = String(server.url || '').trim().replace(/\/$/, '');
    const configuredConfigPath = normalizeOptionalRoutePath(server.configPath);
    const defaultConfigUrl = resolveCandidateEndpoint(baseUrl, configuredConfigPath || '/store/config');
    const customPath = (server.customActions?.plans || '').trim();
    const xuiPlanCandidates =
      server.type === 'XUI_ONE'
        ? [
            `${baseUrl}/packages`,
            `${baseUrl}/bouquets`,
            `${baseUrl}/api.php?action=packages`,
            `${baseUrl}/api.php?action=bouquets`,
            `${baseUrl}/api?action=packages`,
            `${baseUrl}/api?action=bouquets`,
            `${baseUrl}/api/packages`,
            `${baseUrl}/api/bouquets`,
          ]
        : [];
    const candidates = Array.from(
      new Set([
        ...(configuredConfigPath ? [defaultConfigUrl] : []),
        ...(customPath ? [customPath] : []),
        ...(server.type !== 'XUI_ONE' && !configuredConfigPath ? [defaultConfigUrl] : []),
        ...xuiPlanCandidates,
        `${baseUrl}/api/plans`,
        `${baseUrl}/api/packages`,
        `${baseUrl}/api/bouquets`,
        `${baseUrl}/api.php?action=packages`,
        `${baseUrl}/plans`,
        `${baseUrl}/packages`,
        `${baseUrl}/bouquets`,
        `${baseUrl}/pacotes`,
        ...(server.type === 'XUI_ONE' && !configuredConfigPath ? [defaultConfigUrl] : []),
      ]),
    );

    const probeHistory: Array<{ url: string; status: number; contentType: string; preview: unknown }> = [];

    for (const candidate of candidates) {
      const targetUrl = resolveCandidateEndpoint(baseUrl, candidate);
      try {
        const step = await this.requestWithSession(server, targetUrl, { method: 'GET' });
        const contentType = step.response.headers.get('content-type') || '';
        const trimmed = step.bodyText.trim();

        let parsedJson: unknown = null;
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          try {
            parsedJson = JSON.parse(trimmed);
          } catch {
            parsedJson = null;
          }
        }

        probeHistory.push({
          url: step.finalUrl || targetUrl,
          status: step.response.status,
          contentType,
          preview: parsedJson ? scrubPayloadForDiagnostic(parsedJson) : trimmed.slice(0, 800),
        });

        if (!step.response.ok) continue;

        if (parsedJson !== null) {
          const plans = parsePlans(parsedJson);
          if (plans.length > 0) {
            return {
              ok: true,
              statusText: `OK (Sessão Web · ${plans.length} planos)`,
              plans,
              rawSample: scrubPayloadForDiagnostic(parsedJson),
            };
          }
        }

        const htmlPlans = parseHtmlPlans(step.bodyText);
        if (htmlPlans.length > 0) {
          return {
            ok: true,
            statusText: `OK (Sessão Web HTML · ${htmlPlans.length} planos)`,
            plans: htmlPlans,
            rawSample: {
              endpoint: step.finalUrl || targetUrl,
              httpStatus: step.response.status,
              plansSample: htmlPlans.slice(0, 5),
              htmlPreview: step.bodyText.slice(0, 1500),
            },
          };
        }
      } catch {
        // continue trying candidates
      }
    }

    return {
      ok: false,
      statusText: 'Nenhum endpoint de planos localizado via sessão web.',
      plans: [],
      rawSample: {
        probedEndpoints: probeHistory.slice(0, 8),
      },
    };
  }

  public static async fetchInfoViaSession(server: ServerRecord): Promise<{
    creditsRemaining?: number;
    actionUsed?: string;
    raw?: unknown;
  }> {
    if (server.sandbox) {
      return { creditsRemaining: server.creditsRemaining, actionUsed: 'sandbox', raw: {} };
    }

    const baseUrl = String(server.url || '').trim().replace(/\/$/, '');
    const configuredConfigPath = normalizeOptionalRoutePath(server.configPath);
    const defaultConfigUrl = resolveCandidateEndpoint(baseUrl, configuredConfigPath || '/store/config');
    const customInfo = (server.customActions?.info || '').trim();
    const xuiInfoPaths =
      server.type === 'XUI_ONE'
        ? [
            `${baseUrl}/api.php?action=user_info`,
            `${baseUrl}/api?action=user_info`,
            `${baseUrl}/api/user_info`,
            `${baseUrl}/dashboard`,
            `${baseUrl}/index`,
            `${baseUrl}/`,
          ]
        : [];
    const candidates = Array.from(
      new Set([
        ...(configuredConfigPath ? [defaultConfigUrl] : []),
        ...(customInfo ? [customInfo] : []),
        ...xuiInfoPaths,
        `${baseUrl}/api/me`,
        `${baseUrl}/api/profile`,
        `${baseUrl}/api/balance`,
        `${baseUrl}/api/dashboard/kpis`,
        defaultConfigUrl,
        `${baseUrl}/dashboard`,
        `${baseUrl}/`,
      ]),
    );

    const probeHistory: Array<{ url: string; status: number; preview: unknown }> = [];

    for (const candidate of candidates) {
      const targetUrl = resolveCandidateEndpoint(baseUrl, candidate);
      try {
        const step = await this.requestWithSession(server, targetUrl, { method: 'GET' });
        const trimmed = step.bodyText.trim();
        let parsedJson: unknown = null;
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          try {
            parsedJson = JSON.parse(trimmed);
          } catch {
            parsedJson = null;
          }
        }

        probeHistory.push({
          url: step.finalUrl || targetUrl,
          status: step.response.status,
          preview: parsedJson ? scrubPayloadForDiagnostic(parsedJson) : trimmed.slice(0, 800),
        });

        if (!step.response.ok) continue;

        if (parsedJson !== null) {
          const credits = extractCreditsFromJson(parsedJson);
          if (credits !== undefined) {
            return {
              creditsRemaining: credits,
              actionUsed: step.finalUrl || targetUrl,
              raw: scrubPayloadForDiagnostic(parsedJson),
            };
          }
        } else {
          const creditsHtml = extractCreditsFromHtml(step.bodyText);
          if (creditsHtml !== undefined) {
            return {
              creditsRemaining: creditsHtml,
              actionUsed: step.finalUrl || targetUrl,
              raw: {
                endpoint: step.finalUrl || targetUrl,
                httpStatus: step.response.status,
                creditsExtracted: creditsHtml,
                htmlPreview: step.bodyText.slice(0, 1500),
              },
            };
          }
        }
      } catch {
        // continue probing
      }
    }

    return {
      raw: probeHistory.length > 0 ? { probedEndpoints: probeHistory.slice(0, 6) } : null,
    };
  }

  public static async testConnection(server: ServerRecord): Promise<PanelCallResult> {
    try {
      const loginRes = await this.login(server);
      let creditsRemaining = loginRes.creditsRemaining;
      let raw = loginRes.raw;
      let actionUsed = 'login';

      if (loginRes.ok && !server.sandbox) {
        const infoRes = await this.fetchInfoViaSession(server);
        if (infoRes.creditsRemaining !== undefined) {
          creditsRemaining = infoRes.creditsRemaining;
        }
        if (infoRes.raw) {
          raw = infoRes.raw;
        }
        if (infoRes.actionUsed) {
          actionUsed = infoRes.actionUsed;
        }
      }

      return {
        ok: loginRes.ok,
        httpStatus: loginRes.httpStatus ?? (loginRes.ok ? 200 : 401),
        actionUsed,
        creditsRemaining,
        message: loginRes.message,
        recordsFound: loginRes.ok ? 1 : 0,
        detectedFields: loginRes.ok ? ['url', 'username', 'sessionCookie'] : [],
        raw,
      };
    } catch (err) {
      return {
        ok: false,
        httpStatus: 500,
        recordsFound: null,
        message: this.toFriendlyError(err),
      };
    }
  }

  public static async renewCustomer(
    server: ServerRecord,
    username: string,
    days: number,
    externalId?: string | null,
  ): Promise<PanelCallResult> {
    if (server.sandbox) {
      const newExp = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
      return {
        ok: true,
        httpStatus: 200,
        message: `Cliente ${username} renovado por +${days} dias (Sandbox).`,
        newExpiresAt: newExp,
      };
    }

    return enqueuePanelOperation(async () => {
      const baseUrl = String(server.url || '').trim().replace(/\/$/, '');
      const clientsRoute = normalizeOptionalRoutePath(server.clientsPath) || '/iptv/clients';
      const configRoute = normalizeOptionalRoutePath(server.configPath) || '/store/config';
      const clientsBaseUrl = resolveCandidateEndpoint(baseUrl, clientsRoute).replace(/\/$/, '');
      const configUrl = resolveCandidateEndpoint(baseUrl, configRoute);
    const customAction = (server.customActions?.renew || '').trim();

    let resolvedExternalId = externalId ? String(externalId).trim() : '';
    let resolvedPlanExternalId: string | undefined;

    try {
      // Read dynamic clients route to locate missing externalId when renewing via RPA
      if (!resolvedExternalId && username) {
        try {
          const clientsStep = await this.requestWithSession(server, clientsBaseUrl, { method: 'GET' });
          if (clientsStep.response.ok) {
            const trimmed = clientsStep.bodyText.trim();
            let parsedCustomers: SessionParsedCustomer[] = [];
            if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
              try {
                const json = JSON.parse(trimmed);
                parsedCustomers = parseCustomersWithMapping(json, server.fieldMapping).customers;
              } catch {
                parsedCustomers = [];
              }
            } else {
              parsedCustomers = this.parseHtmlCustomers(clientsStep.bodyText).customers;
            }
            const matched = parsedCustomers.find(
              (c) => c.username.toLowerCase() === username.trim().toLowerCase(),
            );
            if (matched?.externalId) {
              resolvedExternalId = matched.externalId;
            }
            if (matched?.planExternalId) {
              resolvedPlanExternalId = matched.planExternalId;
            }
          }
        } catch {
          // Non-fatal: continue with direct renew endpoints
        }
      }

      // Read dynamic config/plans route to enrich renewal payload with matching package/config if available
      if (server.configPath || !resolvedPlanExternalId) {
        try {
          const configStep = await this.requestWithSession(server, configUrl, { method: 'GET' });
          if (configStep.response.ok) {
            const trimmedCfg = configStep.bodyText.trim();
            if (trimmedCfg.startsWith('{') || trimmedCfg.startsWith('[')) {
              const cfgJson = JSON.parse(trimmedCfg);
              const plans = parsePlans(cfgJson);
              const matchingPlan = plans.find((p) => p.durationDays === days) || plans[0];
              if (matchingPlan && !resolvedPlanExternalId) {
                resolvedPlanExternalId = matchingPlan.externalPlanId;
              }
            }
          }
        } catch {
          // Non-fatal: continue with renew POST
        }
      }

      const idOrUser = encodeURIComponent(resolvedExternalId || username);
      const candidateUrls = Array.from(
        new Set([
          ...(customAction ? [resolveCandidateEndpoint(baseUrl, customAction)] : []),
          `${clientsBaseUrl}/${idOrUser}/renew`,
          `${clientsBaseUrl}/${idOrUser}/renovar`,
          `${clientsBaseUrl}/renew`,
          `${baseUrl}/api/clients/${idOrUser}/renew`,
          `${baseUrl}/clients/${idOrUser}/renew`,
          `${baseUrl}/clientes/${idOrUser}/renovar`,
        ]),
      );

      let lastFailure: { httpStatus: number | null; message: string } | null = null;
      for (const renewUrl of candidateUrls) {
        const step = await this.requestWithSession(server, renewUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            days,
            dias: days,
            username,
            externalId: resolvedExternalId || externalId || undefined,
            planId: resolvedPlanExternalId,
          }),
        });
        const interpreted = interpretWritePanelResponse(
          step.response.status,
          step.response.headers,
          step.bodyText,
          false,
        );
        if (interpreted.ok) {
          const newExp =
            interpreted.newExpiresAt ||
            new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
          return {
            ok: true,
            httpStatus: interpreted.httpStatus,
            actionUsed: renewUrl,
            message: `Cliente ${username} renovado com sucesso por +${days} dias.`,
            newExpiresAt: newExp,
            creditsRemaining: interpreted.creditsRemaining,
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
      }
      return {
        ok: false,
        httpStatus: lastFailure?.httpStatus ?? 502,
        message: lastFailure?.message || 'O painel externo recusou a renovação deste cliente.',
      };
    } catch (err) {
      return { ok: false, httpStatus: null, message: this.toFriendlyError(err) };
    }
    });
  }

  public static async blockCustomer(
    server: ServerRecord,
    username: string,
    unblock: boolean,
    externalId?: string | null,
  ): Promise<PanelCallResult> {
    if (server.sandbox) {
      return {
        ok: true,
        httpStatus: 200,
        message: unblock ? `Cliente ${username} desbloqueado.` : `Cliente ${username} bloqueado.`,
      };
    }

    const baseUrl = String(server.url || '').trim().replace(/\/$/, '');
    const clientsRoute = normalizeOptionalRoutePath(server.clientsPath) || '/iptv/clients';
    const clientsBaseUrl = resolveCandidateEndpoint(baseUrl, clientsRoute).replace(/\/$/, '');
    const idOrUser = encodeURIComponent(externalId || username);
    const actionSegment = unblock ? 'unblock' : 'block';
    const candidateUrls = Array.from(
      new Set([
        ...(server.customActions?.block && !unblock
          ? [resolveCandidateEndpoint(baseUrl, server.customActions.block)]
          : []),
        `${clientsBaseUrl}/${idOrUser}/${actionSegment}`,
        `${baseUrl}/api/clients/${idOrUser}/${actionSegment}`,
        `${baseUrl}/clients/${idOrUser}/${actionSegment}`,
      ]),
    );

    try {
      for (const actionUrl of candidateUrls) {
        const step = await this.requestWithSession(server, actionUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, externalId, unblock }),
        });
        const interpreted = interpretWritePanelResponse(
          step.response.status,
          step.response.headers,
          step.bodyText,
          false,
        );
        if (interpreted.ok) {
          return {
            ok: true,
            httpStatus: interpreted.httpStatus,
            message: unblock
              ? `Cliente ${username} desbloqueado com sucesso.`
              : `Cliente ${username} bloqueado com sucesso.`,
          };
        }
      }
      return {
        ok: false,
        httpStatus: 502,
        message: 'Não foi possível alterar o status do cliente no painel externo.',
      };
    } catch (err) {
      return { ok: false, httpStatus: null, message: this.toFriendlyError(err) };
    }
  }

  public static async deleteCustomer(
    server: ServerRecord,
    username: string,
    externalId?: string | null,
  ): Promise<PanelCallResult> {
    if (server.sandbox) {
      return { ok: true, httpStatus: 200, message: `Cliente ${username} excluído (Sandbox).` };
    }

    const baseUrl = String(server.url || '').trim().replace(/\/$/, '');
    const clientsRoute = normalizeOptionalRoutePath(server.clientsPath) || '/iptv/clients';
    const clientsBaseUrl = resolveCandidateEndpoint(baseUrl, clientsRoute).replace(/\/$/, '');
    const idOrUser = encodeURIComponent(externalId || username);
    const candidateDeleteUrls = Array.from(
      new Set([
        `${clientsBaseUrl}/${idOrUser}`,
        `${baseUrl}/api/clients/${idOrUser}`,
      ]),
    );

    try {
      for (const deleteUrl of candidateDeleteUrls) {
        const step = await this.requestWithSession(server, deleteUrl, { method: 'DELETE' });
        const interpreted = interpretWritePanelResponse(
          step.response.status,
          step.response.headers,
          step.bodyText,
          false,
        );
        if (interpreted.ok) {
          return {
            ok: true,
            httpStatus: interpreted.httpStatus,
            message: `Cliente ${username} excluído no painel externo.`,
          };
        }
      }
      return {
        ok: false,
        httpStatus: 502,
        message: 'Painel externo recusou a exclusão.',
      };
    } catch (err) {
      return { ok: false, httpStatus: null, message: this.toFriendlyError(err) };
    }
  }

  public static async createQuickTest(server: ServerRecord): Promise<PanelCallResult> {
    const testUser = `teste_${crypto.randomBytes(3).toString('hex')}`;
    const testPass = crypto.randomBytes(4).toString('hex');
    const expiresAt = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();

    if (server.sandbox) {
      return {
        ok: true,
        httpStatus: 200,
        username: testUser,
        password: testPass,
        newExpiresAt: expiresAt,
        message: `Teste rápido gerado: ${testUser} (Sandbox)`,
      };
    }

    const baseUrl = String(server.url || '').trim().replace(/\/$/, '');
    const candidates = [
      ...(server.customActions?.quickTest ? [resolveCandidateEndpoint(baseUrl, server.customActions.quickTest)] : []),
      `${baseUrl}/api/quick-test`,
      `${baseUrl}/api/test`,
      `${baseUrl}/quick-test`,
    ];

    try {
      for (const endpoint of candidates) {
        const step = await this.requestWithSession(server, endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ durationHours: 4, username: testUser, password: testPass }),
        });
        const interpreted = interpretWritePanelResponse(
          step.response.status,
          step.response.headers,
          step.bodyText,
          false,
        );
        if (interpreted.ok) {
          return {
            ok: true,
            httpStatus: interpreted.httpStatus,
            username: interpreted.username || testUser,
            password: interpreted.password || testPass,
            newExpiresAt: interpreted.newExpiresAt || expiresAt,
            message: 'Usuário de teste gerado com sucesso no painel externo.',
          };
        }
      }
      return {
        ok: false,
        httpStatus: 502,
        message: 'Painel externo não respondeu ao endpoint de teste rápido.',
      };
    } catch (err) {
      return { ok: false, httpStatus: null, message: this.toFriendlyError(err) };
    }
  }
}

export async function testRealServerConnection(server: ServerRecord): Promise<PanelCallResult> {
  return PanelConnectorService.testConnection(server);
}

export async function createRealQuickTest(server: ServerRecord): Promise<PanelCallResult> {
  return PanelConnectorService.createQuickTest(server);
}

export async function renewRealCustomer(
  server: ServerRecord,
  customerUsername: string,
  days: number,
  externalId?: string | null,
): Promise<PanelCallResult> {
  return PanelConnectorService.renewCustomer(server, customerUsername, days, externalId);
}

export async function blockRealCustomer(
  server: ServerRecord,
  customerUsername: string,
  unblock: boolean,
  externalId?: string | null,
): Promise<PanelCallResult> {
  return PanelConnectorService.blockCustomer(server, customerUsername, unblock, externalId);
}

export async function deleteRealCustomer(
  server: ServerRecord,
  customerUsername: string,
  externalId?: string | null,
): Promise<PanelCallResult> {
  return PanelConnectorService.deleteCustomer(server, customerUsername, externalId);
}
