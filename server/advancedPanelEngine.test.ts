import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AdvancedAiPanelAdapter,
  BROWSERLESS_AUTH_ERROR_MESSAGE,
  buildRemoteBrowserVersionCheckUrls,
  buildRemoteBrowserWsCandidates,
  CLOUDFLARE_403_GUIDANCE,
  checkRamForHeadlessBrowser,
  isAdvancedConnectionJobRunning,
  parseManualSessionInput,
  resolveRemoteBrowserWsEndpoint,
  resolveServerProxyUrl,
  runAdvancedCascadeConnection,
  startAdvancedConnectionJob,
  testRemoteBrowserWsConnection,
} from './advancedPanelEngine.ts';
import { getPanelAdapter } from './adapters/PanelAdapter.ts';
import { decryptSecret, encryptSecret } from './crypto.ts';
import { validateProxyUrl, validateRemoteBrowserWsUrl } from './ssrf.ts';
import { getDb, persistStore } from './store.ts';
import { resolvePlatformSupportPublicInfo } from './supportBanner.ts';
import type { ServerRecord } from './types.ts';

function makeAdvancedServer(overrides: Partial<ServerRecord> = {}): ServerRecord {
  const now = new Date().toISOString();
  return {
    id: 'srv_adv_test',
    tenantId: 'tnt_test',
    name: 'Painel Avançado Teste',
    type: 'CUSTOM',
    url: 'https://93.184.216.34',
    integrationMode: 'WEB_SESSION',
    connectionMode: 'ADVANCED_AI',
    sandbox: false,
    creditsTotal: 500,
    creditsRemaining: 500,
    status: 'UNVERIFIED',
    lastSyncAt: null,
    credentials: {
      usernameEnc: encryptSecret('revenda_teste'),
      passwordEnc: encryptSecret('senha_super_segura'),
      apiKeyEnc: '',
      proxyEnc: '',
    },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test('getPanelAdapter roteia ADVANCED_AI para AdvancedAiPanelAdapter e preserva STANDARD + SANDBOX', () => {
  const adv = makeAdvancedServer();
  const std = makeAdvancedServer({ connectionMode: 'STANDARD', integrationMode: 'REST_API' });
  const sb = makeAdvancedServer({ sandbox: true });

  assert.ok(getPanelAdapter(adv) instanceof AdvancedAiPanelAdapter);
  assert.notEqual(getPanelAdapter(std) instanceof AdvancedAiPanelAdapter, true);
  assert.equal(getPanelAdapter(sb).mode, 'SANDBOX');
});

test('checkRamForHeadlessBrowser retorna métricas coerentes de RAM e respeita piso de 1.5 GB', () => {
  const status = checkRamForHeadlessBrowser();
  assert.equal(status.minRequiredGb, 1.5);
  assert.ok(status.totalBytes > 0);
  assert.ok(status.totalGb > 0);
  assert.equal(typeof status.allowed, 'boolean');
  if (!status.allowed) {
    assert.ok(status.reason && status.reason.includes('Estágio 2'));
  }
});

test('runAdvancedCascadeConnection bloqueia URLs privadas/locais via proteção SSRF', async () => {
  const localServer = makeAdvancedServer({ url: 'https://127.0.0.1' });
  const res = await runAdvancedCascadeConnection(localServer);
  assert.equal(res.ok, false);
  assert.equal(res.stage, 'FAILED');
  assert.ok(res.message.toLowerCase().includes('ssrf'));
});

test('Estágio 1 (HTTP Stealth) autentica, criptografa sessão/receita em AES-256 e Estágio 3 reutiliza cache', async () => {
  const server = makeAdvancedServer();
  const originalFetch = globalThis.fetch;
  let loginCalls = 0;
  let clientsCalls = 0;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === 'https://93.184.216.34') {
      return new Response('<html><body><form><input name="username"/><input type="password"/></form></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html', 'set-cookie': 'cf_sess=abc123; Path=/; HttpOnly' },
      });
    }
    if (url.includes('/api/auth/login') || url === 'https://93.184.216.34') {
      loginCalls += 1;
      return new Response(
        JSON.stringify({ ok: true, token: 'jwt_stealth_token_999', credits: 320 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('/api/clients')) {
      clientsCalls += 1;
      return new Response(
        JSON.stringify({
          data: [
            { id: 101, username: 'cliente01', name: 'João Silva', expires_at: '2027-01-01T00:00:00Z' },
          ],
          credits: 320,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ error: 'not_found' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    // Primeiro teste executa Estágio 1
    const res1 = await runAdvancedCascadeConnection(server);
    assert.equal(res1.ok, true);
    assert.equal(res1.stage, 'STAGE_1_HTTP');
    assert.equal(res1.stageLabel, 'Conectado via Estágio 1: HTTP Stealth');
    assert.equal(res1.recordsFound, 1);
    assert.ok(server.advancedSessionEnc, 'Sessão deve ser criptografada e salva');
    assert.ok(server.learnedRecipeEnc, 'Receita deve ser criptografada e salva');

    const decryptedSession = JSON.parse(decryptSecret(server.advancedSessionEnc!));
    assert.equal(decryptedSession.bearerToken, 'jwt_stealth_token_999');

    // Segundo teste reutiliza Estágio 3 sem chamar login novamente
    const loginBefore = loginCalls;
    const res2 = await runAdvancedCascadeConnection(server);
    assert.equal(res2.ok, true);
    assert.equal(res2.stage, 'STAGE_3_CACHED');
    assert.equal(loginCalls, loginBefore);
    assert.ok(clientsCalls >= 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Estágio 1 bloqueado por Cloudflare/403 exibe orientação acionável anti-Cloudflare sem quebrar', async () => {
  const server = makeAdvancedServer();
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async () => {
    return new Response('<html><title>Just a moment...</title></html>', {
      status: 403,
      headers: { 'content-type': 'text/html', server: 'cloudflare', 'cf-ray': 'abc-123' },
    });
  }) as typeof fetch;

  try {
    const res = await runAdvancedCascadeConnection(server);
    assert.equal(res.ok, false);
    assert.equal(res.stage, 'FAILED');
    assert.equal(res.httpStatus, 403);
    assert.ok(res.ramStatus);
    assert.ok(res.message.includes(CLOUDFLARE_403_GUIDANCE));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Estágio 1.5 (Fetch Avançado + CSRF) autentica quando Estágio 1/2 não concluem e container está sem Chromium', async () => {
  const server = makeAdvancedServer({ id: 'srv_stage15_test' });
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    // Estágio 1 tenta GET baseUrl (retorna 404 HTML sem form) e depois /login (retorna 404), forçando escalada;
    // Estágio 1.5 busca /login com headers de navegador e recebe o form com CSRF hidden!
    const accept =
      init?.headers && typeof init.headers === 'object' && !Array.isArray(init.headers)
        ? String((init.headers as Record<string, string>).Accept || '')
        : '';

    if (url === 'https://93.184.216.34' && method === 'GET' && !accept.includes('Upgrade-Insecure-Requests')) {
      return new Response('<html><body>Loading...</body></html>', { status: 404 });
    }
    if (url.endsWith('/login') && method === 'GET') {
      return new Response(
        '<html><body><form action="/custom-csrf-signin" method="POST"><input type="hidden" name="_token" value="csrf_tok_777"/><input type="text" name="login_user"/><input type="password" name="login_pass"/><button type="submit">Entrar</button></form></body></html>',
        {
          status: 200,
          headers: { 'content-type': 'text/html', 'set-cookie': 'xsrf=ok; Path=/' },
        },
      );
    }
    if (url.endsWith('/custom-csrf-signin') && method === 'POST') {
      const bodyStr = String(init?.body || '');
      if (bodyStr.includes('_token=csrf_tok_777') && bodyStr.includes('login_user=revenda_teste')) {
        return new Response('<html><body><h1>Dashboard</h1></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html', 'set-cookie': 'painel_session=sess_15_ok; Path=/; HttpOnly' },
        });
      }
      return new Response('Invalid CSRF', { status: 403 });
    }
    if (url.includes('/api/clients')) {
      return new Response(
        JSON.stringify({ data: [{ id: 1, username: 'c1', name: 'Maria' }], credits: 250 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  try {
    const res = await runAdvancedCascadeConnection(server);
    assert.equal(res.ok, true);
    assert.equal(res.stage, 'STAGE_1_5_FETCH_AI');
    assert.ok(res.stageLabel.includes('Estágio 1.5'));
    assert.equal(res.recordsFound, 1);
    assert.ok(server.advancedSessionEnc);
    assert.ok(server.learnedRecipeEnc);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('validateProxyUrl e validateRemoteBrowserWsUrl aplicam proteção SSRF em proxies e WebSockets remotos', async () => {
  const localProxy = await validateProxyUrl('http://127.0.0.1:8080');
  assert.equal(localProxy.valid, false);

  const badPortProxy = await validateProxyUrl('http://93.184.216.34:22');
  assert.equal(badPortProxy.valid, false);

  const okProxy = await validateProxyUrl('socks5://user:pass@93.184.216.34:1080');
  assert.equal(okProxy.valid, true);

  const insecureWs = await validateRemoteBrowserWsUrl('ws://93.184.216.34:3000');
  assert.equal(insecureWs.valid, false);

  const localWs = await validateRemoteBrowserWsUrl('wss://127.0.0.1:3000?token=abc');
  assert.equal(localWs.valid, false);

  const okWs = await validateRemoteBrowserWsUrl('wss://93.184.216.34?token=browserless_secret');
  assert.equal(okWs.valid, true);
});

test('parseManualSessionInput extrai cookies, Bearer token, User-Agent e CSRF de comando cURL', () => {
  const curlCmd = `curl 'https://painel.exemplo.com/api/clients' \\
    -H 'accept: application/json' \\
    -H 'authorization: Bearer tok_manual_999' \\
    -H 'user-agent: Mozilla/5.0 CustomBrowser/1.0' \\
    -H 'x-csrf-token: csrf_abc' \\
    -b 'cf_clearance=cf_val_123; session_id=sess_456'`;

  const parsed = parseManualSessionInput(curlCmd);
  assert.equal(parsed.cookies.length, 2);
  assert.ok(parsed.cookieHeader.includes('cf_clearance=cf_val_123'));
  assert.equal(parsed.bearerToken, 'tok_manual_999');
  assert.equal(parsed.userAgent, 'Mozilla/5.0 CustomBrowser/1.0');
  assert.equal(parsed.extraHeaders?.['x-csrf-token'], 'csrf_abc');

  const rawCookie = parseManualSessionInput('Cookie: cf_clearance=abc; PHPSESSID=xyz');
  assert.equal(rawCookie.cookies.length, 2);
  assert.equal(rawCookie.cookieHeader, 'cf_clearance=abc; PHPSESSID=xyz');
});

test('Sessão Manual (Cookie / cURL) conecta via MANUAL_SESSION preservando User-Agent e cookies criptografados', async () => {
  const curlInput = `curl 'https://93.184.216.34/api/clients' -H 'user-agent: CustomUA/2.0' -b 'cf_clearance=ok_cf; painel_sess=ok_99'`;
  const server = makeAdvancedServer({
    id: 'srv_manual_cookie_test',
    credentials: {
      usernameEnc: encryptSecret('revenda_teste'),
      passwordEnc: encryptSecret('senha_super_segura'),
      apiKeyEnc: '',
      proxyEnc: '',
      manualSessionCookieEnc: encryptSecret(curlInput),
    },
  });

  const originalFetch = globalThis.fetch;
  let seenUserAgent = '';
  let seenCookie = '';

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const hdrs = (init?.headers || {}) as Record<string, string>;
    if (url.includes('/api/clients')) {
      seenUserAgent = hdrs['User-Agent'] || hdrs['user-agent'] || '';
      seenCookie = hdrs.Cookie || hdrs.cookie || '';
      return new Response(
        JSON.stringify({
          data: [{ id: 1, username: 'cli_manual', name: 'Carlos Manual' }],
          credits: 410,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('forbidden', { status: 403 });
  }) as typeof fetch;

  try {
    const res = await runAdvancedCascadeConnection(server);
    assert.equal(res.ok, true);
    assert.equal(res.stage, 'MANUAL_SESSION');
    assert.equal(res.recordsFound, 1);
    assert.equal(res.creditsRemaining, 410);
    assert.equal(seenUserAgent, 'CustomUA/2.0');
    assert.ok(seenCookie.includes('cf_clearance=ok_cf'));
    assert.ok(server.advancedSessionEnc);
    assert.ok(server.learnedRecipeEnc);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('startAdvancedConnectionJob inicia como CONNECTING e atualiza para CONNECTED ou ERROR em segundo plano', async () => {
  const db = getDb();
  const testIds = new Set(['srv_async_job_test', 'srv_async_job_fail']);
  db.servers = db.servers.filter((s) => !testIds.has(s.id));
  const server = makeAdvancedServer({ id: 'srv_async_job_test', tenantId: 'tnt_job_test' });
  const failServer = makeAdvancedServer({ id: 'srv_async_job_fail', tenantId: 'tnt_job_test', url: 'https://127.0.0.1' });
  db.servers.push(server, failServer);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = (typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url).replace(/\/+$/, '');
    if (url === 'https://93.184.216.34') {
      return new Response(JSON.stringify({ ok: true, token: 'tok_bg_123', credits: 150 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  try {
    const job = startAdvancedConnectionJob(server, { forceRefresh: true });
    assert.equal(job.started, true);
    assert.equal(server.status, 'CONNECTING');
    assert.equal(server.lastStageSummary, 'Conectando via IA (Estágios 1/2)...');

    const failJob = startAdvancedConnectionJob(failServer, { forceRefresh: true });
    assert.equal(failJob.started, true);
    assert.equal(failServer.status, 'CONNECTING');

    const deadline = Date.now() + 5000;
    while (
      (isAdvancedConnectionJobRunning(server.id) || isAdvancedConnectionJobRunning(failServer.id)) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 30));
    }

    assert.equal(server.status, 'CONNECTED');
    assert.equal(server.lastConnectionStage, 'STAGE_1_HTTP');
    assert.equal(failServer.status, 'ERROR');
    assert.ok(failServer.lastStageSummary && failServer.lastStageSummary.toLowerCase().includes('ssrf'));
  } finally {
    globalThis.fetch = originalFetch;
    db.servers = db.servers.filter((s) => !testIds.has(s.id));
    db.logs = db.logs.filter((l) => l.tenantId !== 'tnt_job_test');
    persistStore();
  }
});

test('Herança global SaaS resolve SUPER_ADMIN -> process.env com override por servidor sem vazar segredos', () => {
  const db = getDb();
  const prevSupport = db.platformSupport ? { ...db.platformSupport } : undefined;
  const prevEnvWs = process.env.BROWSER_WS_ENDPOINT;
  const prevEnvProxy = process.env.GLOBAL_PROXY_URL;

  try {
    db.platformSupport = {
      supportWhatsapp: '',
      gatewayTutorialUrl: '',
      panelTutorialUrl: '',
      geminiApiKey: '',
      remoteBrowserWsEnc: encryptSecret('wss://browserless.exemplo.com?token=global_secret'),
      globalProxyEnc: encryptSecret('http://user:pass@proxy-global.exemplo.com:8080'),
      updatedAt: new Date().toISOString(),
    };
    process.env.BROWSER_WS_ENDPOINT = 'wss://env-fallback.exemplo.com?token=env_tok';
    process.env.GLOBAL_PROXY_URL = 'http://env-proxy.exemplo.com:8080';

    const cleanServer = makeAdvancedServer({ id: 'srv_inherit_global' });
    assert.equal(
      resolveRemoteBrowserWsEndpoint(cleanServer),
      'wss://browserless.exemplo.com?token=global_secret',
    );
    assert.equal(
      resolveServerProxyUrl(cleanServer),
      'http://user:pass@proxy-global.exemplo.com:8080',
    );

    const overrideServer = makeAdvancedServer({
      id: 'srv_inherit_override',
      credentials: {
        usernameEnc: encryptSecret('u'),
        passwordEnc: encryptSecret('p'),
        apiKeyEnc: '',
        proxyEnc: encryptSecret('socks5://custom:pass@93.184.216.34:1080'),
        remoteBrowserWsEnc: encryptSecret('wss://custom-ws.exemplo.com?token=override_tok'),
      },
    });
    assert.equal(
      resolveRemoteBrowserWsEndpoint(overrideServer),
      'wss://custom-ws.exemplo.com?token=override_tok',
    );
    assert.equal(
      resolveServerProxyUrl(overrideServer),
      'socks5://custom:pass@93.184.216.34:1080',
    );

    const publicInfo = resolvePlatformSupportPublicInfo(db);
    assert.equal(publicInfo.globalAntiBlockActive, true);
    const serialized = JSON.stringify(publicInfo);
    assert.equal(serialized.includes('global_secret'), false);
    assert.equal(serialized.includes('proxy-global.exemplo.com'), false);
  } finally {
    db.platformSupport = prevSupport;
    if (prevEnvWs === undefined) delete process.env.BROWSER_WS_ENDPOINT;
    else process.env.BROWSER_WS_ENDPOINT = prevEnvWs;
    if (prevEnvProxy === undefined) delete process.env.GLOBAL_PROXY_URL;
    else process.env.GLOBAL_PROXY_URL = prevEnvProxy;
  }
});

test('Estágio 1 Multi-Arquitetura cobre SPA /api/v1/login (data.token) e PHP /login.php com CSRF', async () => {
  const spaServer = makeAdvancedServer({ id: 'srv_spa_v1_test' });
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/api/v1/login')) {
      const parsedBody = JSON.parse(String(init?.body || '{}')) as { email?: string; username?: string };
      if (parsedBody.username !== undefined) {
        return new Response(JSON.stringify({ message: 'Use only email field' }), {
          status: 422,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ data: { token: 'sanctum_v1_jwt_ok' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/v1/clients')) {
      return new Response(
        JSON.stringify({ data: [{ id: 5, username: 'vip_spa', name: 'Ana SPA' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  try {
    const spaRes = await runAdvancedCascadeConnection(spaServer);
    assert.equal(spaRes.ok, true);
    assert.equal(spaRes.stage, 'STAGE_1_HTTP');
    assert.equal(spaRes.recordsFound, 1);
    const session = JSON.parse(decryptSecret(spaServer.advancedSessionEnc!));
    assert.equal(session.bearerToken, 'sanctum_v1_jwt_ok');
  } finally {
    globalThis.fetch = originalFetch;
  }

  const phpServer = makeAdvancedServer({ id: 'srv_php_login_test' });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    if (url.endsWith('/login.php') && method === 'GET') {
      return new Response(
        '<form action="/login.php" method="POST"><input type="hidden" name="csrf_token" value="php_csrf_99"/><input name="username"/><input type="password" name="password"/></form>',
        { status: 200, headers: { 'content-type': 'text/html', 'set-cookie': 'PHPSESSID=php_ok_1; Path=/' } },
      );
    }
    if (url.endsWith('/login.php') && method === 'POST') {
      const bodyStr = String(init?.body || '');
      if (bodyStr.includes('csrf_token=php_csrf_99')) {
        return new Response('<html><h1>Xtream Dashboard</h1></html>', {
          status: 200,
          headers: { 'content-type': 'text/html', 'set-cookie': 'auth_php=logged_in; Path=/' },
        });
      }
      return new Response('Bad CSRF', { status: 403 });
    }
    if (url.endsWith('/api/clients')) {
      return new Response(
        JSON.stringify({ data: [{ id: 9, username: 'cli_php', name: 'Pedro PHP' }], credits: 90 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  try {
    const phpRes = await runAdvancedCascadeConnection(phpServer);
    assert.equal(phpRes.ok, true);
    assert.equal(phpRes.stage, 'STAGE_1_HTTP');
    assert.equal(phpRes.recordsFound, 1);
    assert.equal(phpRes.creditsRemaining, 90);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('testRemoteBrowserWsConnection bloqueia endpoints inválidos/SSRF e trata ausência sem quebrar', async () => {
  const emptyRes = await testRemoteBrowserWsConnection('');
  assert.equal(emptyRes.ok, false);

  const ssrfRes = await testRemoteBrowserWsConnection('wss://127.0.0.1:3000?token=local');
  assert.equal(ssrfRes.ok, false);
  assert.ok(ssrfRes.message.toLowerCase().includes('ssrf'));

  const wsPlainRes = await testRemoteBrowserWsConnection('ws://93.184.216.34:3000');
  assert.equal(wsPlainRes.ok, false);
  assert.ok(wsPlainRes.message.toLowerCase().includes('ssrf'));
});

test('buildRemoteBrowserWsCandidates e buildRemoteBrowserVersionCheckUrls geram rotas Browserless v2 e fallback /chromium', () => {
  const versionUrls = buildRemoteBrowserVersionCheckUrls(
    'wss://production-sfo.browserless.io/chromium?token=tok123&stealth=true',
  );
  assert.equal(
    versionUrls[0],
    'https://production-sfo.browserless.io/json/version?token=tok123&stealth=true',
  );

  const wsNoChromium = buildRemoteBrowserWsCandidates(
    'wss://production-sfo.browserless.io?token=tok123&stealth=true',
  );
  assert.deepEqual(wsNoChromium, [
    'wss://production-sfo.browserless.io/?token=tok123&stealth=true',
    'wss://production-sfo.browserless.io/chromium?token=tok123&stealth=true',
  ]);

  const wsWithChromium = buildRemoteBrowserWsCandidates(
    'wss://production-sfo.browserless.io/chromium?token=tok123',
  );
  assert.deepEqual(wsWithChromium, [
    'wss://production-sfo.browserless.io/chromium?token=tok123',
  ]);
});

test('testRemoteBrowserWsConnection valida /json/version 200 OK com versão Chrome e retorna mensagem exata para 401/403', async () => {
  const originalFetch = globalThis.fetch;

  try {
    let requestedUrl = '';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requestedUrl = String(input);
      return new Response(
        JSON.stringify({
          Browser: 'Chrome/131.0.6778.85',
          webSocketDebuggerUrl: 'ws://93.184.216.34/devtools/browser/abc',
          'User-Agent': 'HeadlessChrome/131.0.6778.85',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const okRes = await testRemoteBrowserWsConnection('wss://93.184.216.34/chromium?token=valid_tok');
    assert.equal(requestedUrl, 'https://93.184.216.34/json/version?token=valid_tok');
    assert.equal(okRes.ok, true);
    assert.equal(okRes.engine, 'puppeteer');
    assert.equal(okRes.browserVersion, 'Chrome/131.0.6778.85');
    assert.ok(okRes.message.includes('Chrome/131.0.6778.85'));
    assert.ok(typeof okRes.latencyMs === 'number');

    globalThis.fetch = (async () => new Response('Unauthorized', { status: 401 })) as typeof fetch;
    const unauthRes = await testRemoteBrowserWsConnection('wss://93.184.216.34?token=bad_tok');
    assert.equal(unauthRes.ok, false);
    assert.equal(unauthRes.message, BROWSERLESS_AUTH_ERROR_MESSAGE);

    globalThis.fetch = (async () => new Response('Forbidden', { status: 403 })) as typeof fetch;
    const forbiddenRes = await testRemoteBrowserWsConnection('wss://93.184.216.34?token=ent_only');
    assert.equal(forbiddenRes.ok, false);
    assert.equal(forbiddenRes.message, BROWSERLESS_AUTH_ERROR_MESSAGE);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

