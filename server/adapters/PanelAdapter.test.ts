import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearRpaSessionCache,
  enqueuePanelOperation,
  extractCreditsFromJson,
  getByDotPath,
  getPanelAdapter,
  parseCustomersWithMapping,
  parsePlans,
} from './PanelAdapter.ts';
import {
  extractApiKeyFromContent,
  extractDataTableConfigFromHtml,
  extractExactCreditsFromPayloads,
  extractApiEndpointsFromJs,
  extractHpToken,
  extractScriptUrlsFromHtml,
  inspectPanelWithHttp,
  isHoneypotOrCsrfToken,
  isLoginHtml,
  renewCustomerViaHttp,
} from './rpaHttp.ts';
import { extractCreditsFromHtml, parseBrDateTimeToIso, parseHtmlCustomers, parseHtmlPlans, scrubRawMetadata } from './xuiParser.ts';
import { encryptSecret } from '../crypto.ts';
import { getDb, persistStore } from '../store.ts';
import { createSyncJob, runServerSyncJob } from '../syncWorker.ts';
import type { ServerRecord } from '../types.ts';

test('getByDotPath resolve caminhos aninhados e bloqueia chaves de protótipo', () => {
  const payload = {
    payload: {
      records: [{ meta: { ext_id: '901' } }],
    },
  };
  assert.equal(getByDotPath(payload, 'payload.records.0.meta.ext_id'), '901');
  assert.equal(getByDotPath(payload, '__proto__.polluted'), undefined);
  assert.equal(getByDotPath(payload, 'constructor.prototype'), undefined);
});

test('parseCustomersWithMapping extrai clientes de estrutura JSON customizada via fieldMapping', () => {
  const rawResponse = {
    payload: {
      records: [
        {
          meta: { ext_id: 7741 },
          auth: { login: 'joao_tv' },
          info: { titulo: 'João Pedro Almeida - 2 telas - Pago' },
          contato: { cel: '(11) 97777-6655' },
          assinatura: {
            vence_em: '2027-01-15T23:59:59Z',
            estado: 'active',
          },
          secret_token: 'nao_expor',
        },
      ],
    },
  };

  const { customers, detectedFields } = parseCustomersWithMapping(rawResponse, {
    listRootPath: 'payload.records',
    idField: 'meta.ext_id',
    usernameField: 'auth.login',
    nameField: 'info.titulo',
    whatsappField: 'contato.cel',
    expiresAtField: 'assinatura.vence_em',
    statusField: 'assinatura.estado',
  });

  assert.equal(customers.length, 1);
  assert.equal(customers[0].externalId, '7741');
  assert.equal(customers[0].username, 'joao_tv');
  assert.equal(customers[0].name, 'João Pedro Almeida');
  assert.equal(customers[0].whatsapp, '5511977776655');
  assert.equal(customers[0].expiresAt, '2027-01-15T23:59:59.000Z');
  assert.equal(customers[0].status, 'ACTIVE');
  assert.equal(customers[0].rawMetadata.secret_token, '[REDACTED]');
  assert.ok(detectedFields.includes('meta'));
});

test('parseCustomersWithMapping mantém autodetecção quando fieldMapping não é informado', () => {
  const rawResponse = {
    clientes: [
      {
        id: 12,
        username: 'maria_vip',
        name: 'Maria Clara Souza - 71988887777',
        expires_at: '2027-02-10T12:00:00Z',
        status: 'blocked',
      },
    ],
  };

  const { customers } = parseCustomersWithMapping(rawResponse);
  assert.equal(customers.length, 1);
  assert.equal(customers[0].externalId, '12');
  assert.equal(customers[0].name, 'Maria Clara Souza');
  assert.equal(customers[0].whatsapp, '5571988887777');
  assert.equal(customers[0].status, 'BLOCKED');
});

test('XUI_ONE: extractCreditsFromJson e extractCreditsFromHtml leem múltiplas variações', () => {
  assert.equal(extractCreditsFromJson({ user_info: { credits: '185.50' } }), 185.5);
  assert.equal(extractCreditsFromJson({ data: { credit: 92 } }), 92);
  assert.equal(extractCreditsFromJson({ balance: '44,25' }), 44.25);

  const html = `
    <html>
      <body>
        <nav><span class="badge badge-credits">Créditos: 312.75</span></nav>
        <div>Painel XUI One</div>
      </body>
    </html>
  `;
  assert.equal(extractCreditsFromHtml(html), 312.75);
  assert.equal(extractCreditsFromHtml('<div data-credits="77"></div>'), 77);
});

test('XUI_ONE: parseCustomersWithMapping interpreta lines/users, exp_date Unix (s), enabled e bouquet', () => {
  const unixSec = 1798761600; // 2027-01-01T00:00:00.000Z
  const payload = {
    lines: [
      {
        id: 501,
        user: 'carlos_xui',
        password: 'pass_secret',
        exp_date: unixSec,
        enabled: 1,
        bouquet: '[12, 15]',
        reseller_notes: 'Carlos Mendes 71991234567',
      },
      {
        id: 502,
        username: 'ana_bloq',
        password: 'abc',
        exp_date: 0,
        enabled: 0,
        package_id: 99,
      },
    ],
  };

  const { customers } = parseCustomersWithMapping(payload);
  assert.equal(customers.length, 2);
  assert.equal(customers[0].username, 'carlos_xui');
  assert.equal(customers[0].expiresAt, new Date(unixSec * 1000).toISOString());
  assert.equal(customers[0].status, 'ACTIVE');
  assert.equal(customers[0].planExternalId, '12');
  assert.equal(customers[0].whatsapp, '5571991234567');
  assert.equal(customers[0].rawMetadata.password, '[REDACTED]');

  assert.equal(customers[1].status, 'BLOCKED');
  assert.equal(customers[1].planExternalId, '99');
});

test('XUI_ONE: parsePlans interpreta packages e bouquets com package_name e credits/duration', () => {
  const plans = parsePlans({
    packages: [
      {
        id: 10,
        package_name: 'Completo + VOD',
        official_credits: 1.5,
        official_duration: 1,
        official_duration_in: 'months',
      },
      {
        id: 20,
        name: 'Trimestral Premium',
        credits: 45,
        duration_days: 90,
      },
    ],
  });

  assert.equal(plans.length, 2);
  assert.equal(plans[0].externalPlanId, '10');
  assert.equal(plans[0].name, 'Completo + VOD');
  assert.equal(plans[0].durationDays, 30);
  assert.equal(plans[0].priceCents, 150);
  assert.equal(plans[1].priceCents, 4500);
  assert.equal(plans[1].durationDays, 90);
});

test('XUI_ONE: parseHtmlCustomers e parseHtmlPlans leem tabelas HTML com cabeçalhos', () => {
  const clientsHtml = `
    <table>
      <thead>
        <tr><th>ID</th><th>Username</th><th>Password</th><th>Exp Date</th><th>Status</th><th>Package</th></tr>
      </thead>
      <tbody>
        <tr><td>101</td><td>joao_iptv</td><td>segredo1</td><td>1798761600</td><td>Active</td><td>Mensal HD</td></tr>
      </tbody>
    </table>
  `;
  const parsedClients = parseHtmlCustomers(clientsHtml);
  assert.equal(parsedClients.customers.length, 1);
  assert.equal(parsedClients.customers[0].username, 'joao_iptv');
  assert.equal(parsedClients.customers[0].planName, 'Mensal HD');
  assert.equal(parsedClients.customers[0].expiresAt, new Date(1798761600 * 1000).toISOString());

  const plansHtml = `
    <table>
      <thead><tr><th>ID</th><th>Package Name</th><th>Credits</th><th>Days</th></tr></thead>
      <tbody><tr><td>7</td><td>IPTV Full</td><td>35.00</td><td>30</td></tr></tbody>
    </table>
  `;
  const parsedPlans = parseHtmlPlans(plansHtml);
  assert.equal(parsedPlans.length, 1);
  assert.equal(parsedPlans[0].name, 'IPTV Full');
  assert.equal(parsedPlans[0].priceCents, 3500);
});

test('XUI_ONE RestApiPanelAdapter: ignora HTML decoy em endpoint errado, sincroniza saldo/clientes/planos e guarda rawSamples', async () => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    // Simulate XUI_ONE action endpoints
    if (url.includes('action=user_info')) {
      return new Response(JSON.stringify({ user_info: { username: 'revenda_xui', credits: '240.5' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('action=lines')) {
      return new Response(
        JSON.stringify({
          lines: [
            { id: 1, user: 'linha_01', password: '123', exp_date: 1798761600, enabled: 1, package_id: 5 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('action=packages')) {
      return new Response(
        JSON.stringify({
          packages: [{ id: 5, package_name: 'Plano XUI Ouro', price: 39.9, duration_days: 30 }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    // Decoy HTML login shell if another path is probed
    return new Response('<html><body><form><input type="password" name="pass"/></form></body></html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    });
  }) as typeof fetch;

  try {
    const server: ServerRecord = {
      id: 'srv_xui_test',
      tenantId: 'tnt_xui',
      name: 'XUI Acessopainel',
      type: 'XUI_ONE',
      url: 'https://93.184.216.34',
      integrationMode: 'REST_API',
      sandbox: false,
      creditsTotal: 100,
      creditsRemaining: 0,
      status: 'UNVERIFIED',
      lastSyncAt: null,
      credentials: {
        usernameEnc: encryptSecret('revenda_xui'),
        passwordEnc: encryptSecret('senha_xui'),
        apiKeyEnc: encryptSecret('xui_key_abc123'),
        proxyEnc: '',
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const adapter = getPanelAdapter(server);
    const conn = await adapter.testConnection(server);
    assert.equal(conn.ok, true);
    assert.equal(conn.creditsRemaining, 240.5);
    assert.ok(conn.raw);

    const plansRes = await adapter.fetchPlans(server);
    assert.equal(plansRes.ok, true);
    assert.equal(plansRes.plans.length, 1);
    assert.equal(plansRes.plans[0].name, 'Plano XUI Ouro');
    assert.ok(plansRes.rawSample);

    const clientsRes = await adapter.fetchCustomersBatch(server, { page: 1, limit: 50 });
    assert.equal(clientsRes.ok, true);
    assert.equal(clientsRes.customers.length, 1);
    assert.equal(clientsRes.customers[0].username, 'linha_01');
    assert.ok(clientsRes.rawSample);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Leitura Exata de Saldo: ignora números aleatórios (ex: 7) no corpo/tabelas e lê apenas perfil JSON ou cabeçalho', () => {
  const noisyHtml = `
    <html>
      <body>
        <main>
          <div class="alert">Teste válido por 7 dias</div>
          <p>Plano promocional: 7 créditos mensais</p>
          <table><tr><td>7 créditos</td></tr></table>
        </main>
      </body>
    </html>
  `;
  assert.equal(extractCreditsFromHtml(noisyHtml), undefined);

  const headerAndNoiseHtml = `
    <html>
      <body>
        <header>
          <span class="user-credits">Saldo: 142.50</span>
        </header>
        <main><p>Plano: 7 créditos</p></main>
      </body>
    </html>
  `;
  assert.equal(extractCreditsFromHtml(headerAndNoiseHtml), 142.5);

  // List-only JSON with 7 items must not be misread as balance; profile JSON wins
  const exact = extractExactCreditsFromPayloads(
    [
      {
        url: 'https://acessopainel2.com/api/clients',
        maskedUrl: 'https://acessopainel2.com/api/clients',
        status: 200,
        data: { clients: [{ id: 1, credits: 7 }], total: 7 },
      },
      {
        url: 'https://acessopainel2.com/api/me',
        maskedUrl: 'https://acessopainel2.com/api/me',
        status: 200,
        data: { profile: { username: 'revenda', credits: 389.25 } },
      },
    ],
    [noisyHtml],
  );
  assert.equal(exact.credits, 389.25);
  assert.equal(exact.source, 'json:https://acessopainel2.com/api/me');
});

test('HTTP Leve RPA: autentica com Set-Cookie + Bearer, consulta rotas dinâmicas/APIs internas e ignora ruído no saldo', async () => {
  const originalFetch = globalThis.fetch;
  const seenCalls: Array<{ url: string; cookie: string | null; auth: string | null }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers || {});
    seenCalls.push({
      url,
      cookie: headers.get('cookie'),
      auth: headers.get('authorization'),
    });

    if (url.endsWith('/api/auth/login') && init?.method === 'POST') {
      const respHeaders = new Headers({
        'Content-Type': 'application/json',
        'Set-Cookie': 'sid=sess_http_leve_99; Path=/; HttpOnly',
      });
      return new Response(JSON.stringify({ accessToken: 'jwt_leve_123' }), {
        status: 200,
        headers: respHeaders,
      });
    }

    if (url.endsWith('/api/me')) {
      assert.equal(headers.get('authorization'), 'Bearer jwt_leve_123');
      assert.ok((headers.get('cookie') || '').includes('sid=sess_http_leve_99'));
      return new Response(
        JSON.stringify({
          profile: { username: 'admin_p2p', credits: 512.75 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.endsWith('/p2p/config') || url.endsWith('/api/p2p/config')) {
      assert.equal(headers.get('authorization'), 'Bearer jwt_leve_123');
      assert.ok((headers.get('cookie') || '').includes('sid=sess_http_leve_99'));
      return new Response(
        JSON.stringify({
          profile: { username: 'admin_p2p', credits: 512.75 },
          packages: [{ id: 8, package_name: 'P2P Mensal', price: 30, duration_days: 30 }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.endsWith('/p2p/clients') || url.endsWith('/api/p2p/clients')) {
      return new Response(
        JSON.stringify({
          clients: [
            { id: 88, username: 'cliente_leve', exp_date: 1798761600, enabled: 1, package_id: 8 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (
      (url.endsWith('/p2p/clients/88/renew') || url.endsWith('/api/p2p/clients/88/renew')) &&
      init?.method === 'POST'
    ) {
      assert.equal(headers.get('authorization'), 'Bearer jwt_leve_123');
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // SPA shell with noisy number 7 in body
    return new Response(
      '<html><body><div id="root">Painel SPA · 7 dias de teste</div></body></html>',
      { status: 200, headers: { 'Content-Type': 'text/html' } },
    );
  }) as typeof fetch;

  try {
    const server: ServerRecord = {
      id: 'srv_http_rpa_1',
      tenantId: 'tnt_http',
      name: 'Painel HTTP Leve',
      type: 'XUI_ONE',
      url: 'https://93.184.216.34',
      clientsPath: 'p2p/clients',
      configPath: 'p2p/config',
      integrationMode: 'WEB_SESSION',
      sandbox: false,
      creditsTotal: 100,
      creditsRemaining: 0,
      status: 'UNVERIFIED',
      lastSyncAt: null,
      credentials: {
        usernameEnc: encryptSecret('admin_p2p'),
        passwordEnc: encryptSecret('senha_p2p'),
        apiKeyEnc: '',
        proxyEnc: '',
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    clearRpaSessionCache(server.id);
    const inspection = await inspectPanelWithHttp(server, { forceRefresh: true });
    assert.equal(inspection.ok, true);
    assert.equal(inspection.infoDiagnostic.engine, 'HTTP_LIGHTWEIGHT_RPA');
    assert.equal(inspection.creditsRemaining, 512.75);
    assert.equal(inspection.plans.length, 1);
    assert.equal(inspection.plans[0].name, 'P2P Mensal');
    assert.equal(inspection.customers.length, 1);
    assert.equal(inspection.customers[0].username, 'cliente_leve');
    assert.ok(inspection.infoDiagnostic.interceptedApiUrls.some((u) => u.includes('p2p/clients')));
    assert.ok(inspection.infoDiagnostic.interceptedApiUrls.some((u) => u.includes('p2p/config')));
    assert.ok(inspection.infoDiagnostic.clientsHtmlPreview !== undefined);
    assert.ok(inspection.infoDiagnostic.configHtmlPreview !== undefined);

    const renewRes = await renewCustomerViaHttp(server, {
      externalId: '88',
      username: 'cliente_leve',
      days: 30,
    });
    assert.equal(renewRes.ok, true);
    assert.ok(seenCalls.some((c) => c.url.includes('/p2p/clients/88/renew')));
  } finally {
    clearRpaSessionCache('srv_http_rpa_1');
    globalThis.fetch = originalFetch;
  }
});

test('Fila Sequencial: executa múltiplas operações simultâneas 1 por vez sem sobreposição nem deadlock', async () => {
  let active = 0;
  let maxConcurrent = 0;
  const order: number[] = [];

  await Promise.all(
    [1, 2, 3, 4].map((idx) =>
      enqueuePanelOperation(async () => {
        active += 1;
        maxConcurrent = Math.max(maxConcurrent, active);
        // Nested re-entrant call must not deadlock
        await enqueuePanelOperation(async () => {
          await new Promise((r) => setTimeout(r, 10));
        });
        order.push(idx);
        active -= 1;
      }),
    ),
  );

  assert.equal(maxConcurrent, 1);
  assert.deepEqual(order, [1, 2, 3, 4]);
});

test('Passo B SPA Discovery: extractScriptUrlsFromHtml e extractApiEndpointsFromJs localizam rotas no bundle', () => {
  const spaHtml = `
    <!doctype html>
    <html>
      <head>
        <meta name="csrf-token" content="csrf_meta_secret_123" />
        <link rel="stylesheet" href="/assets/style.css" />
        <script type="module" crossorigin src="/assets/index-B7x90.js"></script>
        <script src="/js/vendor.js"></script>
      </head>
      <body><div id="app"></div></body>
    </html>
  `;

  const scriptUrls = extractScriptUrlsFromHtml(spaHtml, 'https://acessopainel2.com/iptv/clients');
  assert.ok(scriptUrls.length >= 2);
  assert.equal(scriptUrls[0], 'https://acessopainel2.com/assets/index-B7x90.js');

  const bundleSample = `
    const a = "/api/iptv/clients";
    const b = "/api/store/config";
    const c = "/api/packages";
    const d = "/manager-api?action=lines";
    const e = "/api/lines";
    const img = "/assets/logo.png";
    const renewUrl = "/api/clients/renew";
  `;

  const endpoints = extractApiEndpointsFromJs(bundleSample);
  assert.ok(endpoints.includes('/api/iptv/clients'));
  assert.ok(endpoints.includes('/api/store/config'));
  assert.ok(endpoints.includes('/api/packages'));
  assert.ok(endpoints.includes('/manager-api?action=lines'));
  assert.ok(endpoints.includes('/api/lines'));
  assert.ok(endpoints.includes('/api/clients/renew'));
  assert.ok(!endpoints.includes('/assets/logo.png'));
});

test('Passo C & D: Envia CSRF + X-Requested-With e expõe diagnóstico transparente completo', async () => {
  const originalFetch = globalThis.fetch;
  const capturedHeadersList: Array<{ url: string; headers: Headers }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers || {});
    capturedHeadersList.push({ url, headers });

    // Initial page with CSRF token and SPA index script
    if (
      url.startsWith('https://93.184.216.34') &&
      !url.includes('/api/') &&
      (url === 'https://93.184.216.34' || url === 'https://93.184.216.34/') &&
      (init?.method === 'GET' || !init?.method)
    ) {
      return new Response(
        `<!doctype html>
         <html>
           <head>
             <meta name="csrf-token" content="csrf_xyz_token_888" />
             <script type="module" src="/assets/index-app.js"></script>
           </head>
           <body><div id="app"></div></body>
         </html>`,
        {
          status: 200,
          headers: {
            'Content-Type': 'text/html',
            'Set-Cookie': 'XSRF-TOKEN=csrf_xyz_token_888; Path=/',
          },
        },
      );
    }

    if (url.endsWith('/api/login') && init?.method === 'POST') {
      assert.equal(headers.get('x-requested-with'), 'XMLHttpRequest');
      assert.equal(headers.get('x-xsrf-token'), 'csrf_xyz_token_888');
      return new Response(
        JSON.stringify({ token: 'jwt_full_session_tok_99', data: { user: 'admin_spa' } }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Set-Cookie': 'session_id=sess_spa_cookie_01; Path=/',
          },
        },
      );
    }

    if (url.endsWith('/iptv/clients') || url.endsWith('/api/iptv/clients')) {
      assert.equal(headers.get('authorization'), 'Bearer jwt_full_session_tok_99');
      assert.equal(headers.get('x-requested-with'), 'XMLHttpRequest');
      return new Response(
        `<!doctype html>
         <html>
           <head>
             <script src="/assets/index-app.js"></script>
             <script>const ep1 = "/api/iptv/clients"; const ep2 = "/api/store/config";</script>
           </head>
           <body>
             <nav><div class="user-info">Saldo: 245.5 Créditos</div></nav>
             <table class="table">
               <thead><tr><th>ID</th><th>Usuário</th><th>Vencimento</th></tr></thead>
               <tbody><tr><td>999</td><td>cliente_spa_vip</td><td>2026-12-31</td></tr></tbody>
             </table>
           </body>
         </html>`,
        { status: 200, headers: { 'Content-Type': 'text/html' } },
      );
    }

    if (url.endsWith('/store/config') || url.endsWith('/api/store/config')) {
      assert.equal(headers.get('authorization'), 'Bearer jwt_full_session_tok_99');
      assert.equal(headers.get('x-requested-with'), 'XMLHttpRequest');
      return new Response(
        `<!doctype html>
         <html>
           <head><script src="/assets/config-app.js"></script></head>
           <body>
             <table class="table">
               <thead><tr><th>Plano</th><th>Preço</th><th>Dias</th></tr></thead>
               <tbody><tr><td>Plano Ouro Full</td><td>R$ 35,00</td><td>30 dias</td></tr></tbody>
             </table>
           </body>
         </html>`,
        { status: 200, headers: { 'Content-Type': 'text/html' } },
      );
    }

    if (url.includes('/manager-api?action=user_info')) {
      assert.ok(url.includes('api_key=jwt_full_session_tok_99'));
      return new Response(
        JSON.stringify({ user_info: { credits: 245.5 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.includes('/manager-api?action=renew') && init?.method === 'GET') {
      assert.ok(url.includes('api_key=jwt_full_session_tok_99'));
      assert.ok(url.includes('username=cliente_spa_vip'));
      return new Response(
        JSON.stringify({ status: true, result: 'success', message: 'Renovado com sucesso' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  try {
    const server: ServerRecord = {
      id: 'srv_spa_test_1',
      tenantId: 'tnt_spa',
      name: 'Painel SPA Teste',
      type: 'XUI_ONE',
      url: 'https://93.184.216.34',
      integrationMode: 'WEB_SESSION',
      sandbox: false,
      creditsTotal: 100,
      creditsRemaining: 0,
      status: 'UNVERIFIED',
      lastSyncAt: null,
      credentials: {
        usernameEnc: encryptSecret('admin_spa'),
        passwordEnc: encryptSecret('senha_spa'),
        apiKeyEnc: '',
        proxyEnc: '',
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    clearRpaSessionCache(server.id);
    const result = await inspectPanelWithHttp(server, { forceRefresh: true });

    assert.equal(result.ok, true);
    assert.equal(result.creditsRemaining, 245.5);
    assert.equal(result.plans.length, 1);
    assert.equal(result.customers.length, 1);

    // Passo D: Diagnóstico Transparente com HTML/scripts preview
    assert.ok(result.infoDiagnostic.capturedTokenMasked);
    assert.ok(result.infoDiagnostic.capturedTokenMasked.includes('***'));
    assert.ok(result.infoDiagnostic.cookiesObtained?.length ?? 0 > 0);
    assert.ok(result.infoDiagnostic.clientsHtmlPreview);
    assert.ok(result.infoDiagnostic.clientsHtmlPreview.includes('<table'));
    assert.ok(result.infoDiagnostic.clientsHtmlPreview.includes('<script'));
    assert.ok(result.infoDiagnostic.configHtmlPreview);
    assert.ok(result.infoDiagnostic.configHtmlPreview.includes('<table'));
    assert.ok(result.infoDiagnostic.clientsHtmlPreview.length <= 3000);
    assert.ok(result.infoDiagnostic.configHtmlPreview.length <= 3000);
    assert.ok(result.infoDiagnostic.extractedJsEndpoints?.includes('/api/iptv/clients'));
    assert.ok(result.infoDiagnostic.extractedJsEndpoints?.includes('/api/store/config'));
    assert.ok((result.infoDiagnostic.testedEndpointsSummary?.length ?? 0) > 0);

    // Renovação instantânea via /manager-api?action=renew
    const renew = await renewCustomerViaHttp(server, {
      username: 'cliente_spa_vip',
      days: 30,
    });
    assert.equal(renew.ok, true);
    assert.ok(renew.message.includes('/manager-api'));
  } finally {
    clearRpaSessionCache('srv_spa_test_1');
    globalThis.fetch = originalFetch;
  }
});

test('HTTP_LIGHTWEIGHT_RPA: executa apenas /iptv/clients e /store/config pós-login e extrai <table>/<script> nos previews <= 3000 chars sem chamar /api/* ou /manager-api', async () => {
  const originalFetch = globalThis.fetch;
  const requestsMade: Array<{ url: string; method: string }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method || 'GET';
    requestsMade.push({ url, method });

    if (url === 'https://acessopainel2.com' || url === 'https://acessopainel2.com/') {
      return new Response(
        `<!doctype html><html><head><meta name="csrf-token" content="tok_123" /></head><body>Login</body></html>`,
        {
          status: 200,
          headers: {
            'Content-Type': 'text/html',
            'Set-Cookie': 'PHPSESSID=phpsess_test_999; Path=/',
          },
        },
      );
    }

    if (url.endsWith('/api/login') || url.endsWith('/login')) {
      return new Response(
        JSON.stringify({ token: 'jwt_acesso_painel_2' }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Set-Cookie': 'PHPSESSID=phpsess_test_999; Path=/',
          },
        },
      );
    }

    if (url === 'https://acessopainel2.com/iptv/clients') {
      return new Response(
        `<!doctype html>
         <html>
           <head>
             <script src="/assets/app.js"></script>
           </head>
           <body>
             <div class="header-credits">Saldo: 14 Créditos</div>
             <table class="table-clients" id="clientsTable">
               <thead><tr><th>ID</th><th>Cliente</th><th>Expira</th></tr></thead>
               <tbody><tr><td>1</td><td>joaosilva</td><td>2027-01-01</td></tr></tbody>
             </table>
             <script>console.log("Clients loaded");</script>
           </body>
         </html>`,
        { status: 200, headers: { 'Content-Type': 'text/html' } },
      );
    }

    if (url === 'https://acessopainel2.com/store/config') {
      return new Response(
        `<!doctype html>
         <html>
           <head>
             <script src="/assets/config.js"></script>
           </head>
           <body>
             <table class="table-packages" id="pkgTable">
               <thead><tr><th>Pacote</th><th>Preço</th></tr></thead>
               <tbody><tr><td>Completo HD</td><td>R$ 35,00</td></tr></tbody>
             </table>
             <script>console.log("Config loaded");</script>
           </body>
         </html>`,
        { status: 200, headers: { 'Content-Type': 'text/html' } },
      );
    }

    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  try {
    const server: ServerRecord = {
      id: 'srv_acessopainel2',
      tenantId: 'tnt_acesso',
      name: 'AcessoPainel2',
      type: 'XUI_ONE',
      url: 'https://acessopainel2.com',
      integrationMode: 'WEB_SESSION',
      sandbox: false,
      creditsTotal: 100,
      creditsRemaining: 0,
      status: 'UNVERIFIED',
      lastSyncAt: null,
      credentials: {
        usernameEnc: encryptSecret('reseller_user'),
        passwordEnc: encryptSecret('reseller_pass'),
        apiKeyEnc: '',
        proxyEnc: '',
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    clearRpaSessionCache(server.id);
    const result = await inspectPanelWithHttp(server, { forceRefresh: true });

    assert.equal(result.ok, true);

    // Verifica que NENHUMA requisição de lista de testes em /api/*, /api.php ou /manager-api foi feita
    const postLoginUrls = requestsMade.filter((r) => !r.url.endsWith('/api/login') && !r.url.endsWith('/login') && r.url !== 'https://acessopainel2.com' && r.url !== 'https://acessopainel2.com/');
    assert.equal(postLoginUrls.length, 2);
    assert.equal(postLoginUrls[0].url, 'https://acessopainel2.com/iptv/clients');
    assert.equal(postLoginUrls[1].url, 'https://acessopainel2.com/store/config');

    // Verifica extração de <table> e <script> nos previews
    assert.ok(result.infoDiagnostic.clientsHtmlPreview);
    assert.ok(result.infoDiagnostic.clientsHtmlPreview.includes('<table'));
    assert.ok(result.infoDiagnostic.clientsHtmlPreview.includes('<script'));
    assert.ok(result.infoDiagnostic.clientsHtmlPreview.length <= 3000);

    assert.ok(result.infoDiagnostic.configHtmlPreview);
    assert.ok(result.infoDiagnostic.configHtmlPreview.includes('<table'));
    assert.ok(result.infoDiagnostic.configHtmlPreview.includes('<script'));
    assert.ok(result.infoDiagnostic.configHtmlPreview.length <= 3000);

    assert.equal(result.customers.length, 1);
    assert.equal(result.customers[0].username, 'joaosilva');
    assert.equal(result.plans.length, 1);
    assert.equal(result.plans[0].name, 'Completo HD');
    assert.equal(result.creditsRemaining, 14);
  } finally {
    clearRpaSessionCache('srv_acessopainel2');
    globalThis.fetch = originalFetch;
  }
});

test('HTTP_LIGHTWEIGHT_RPA: ignora hp_token como API key e detecta HTML de login corretamente', () => {
  const hpTok = '1796213330.cd9b3f94760562bda974fff23aa49da79d9a0d735c1b204ee1b81ed5f44e46a2';
  assert.equal(isHoneypotOrCsrfToken(hpTok), true);
  assert.equal(isHoneypotOrCsrfToken('jwt_valid_token_9988'), false);

  const loginHtml = `
    <!doctype html>
    <html>
      <body>
        <form id="form-1">
          <input type="text" id="username" name="username" />
          <input type="password" id="password" name="password" />
          <input type="hidden" id="website" name="website" value="" />
          <button id="button-login" type="submit">Login</button>
        </form>
        <p>Continuar conectado por 5 horas</p>
        <script>
          $.ajax({
            url: "/sys/api.php",
            type: "POST",
            data: { action: "login", hp_token: "${hpTok}", webdriver: 0 }
          });
        </script>
      </body>
    </html>
  `;

  assert.equal(isLoginHtml(loginHtml), true);
  assert.equal(extractHpToken(loginHtml), hpTok);
  assert.equal(extractApiKeyFromContent(loginHtml), null);
  assert.equal(
    extractApiKeyFromContent(`hp_token: "${hpTok}"`),
    null,
  );
});

test('HTTP_LIGHTWEIGHT_RPA: autentica via POST /sys/api.php com hp_token e busca /iptv/clients e /store/config autenticados', async () => {
  const originalFetch = globalThis.fetch;
  const hpTok = '1796213330.cd9b3f94760562bda974fff23aa49da79d9a0d735c1b204ee1b81ed5f44e46a2';
  let authenticated = false;
  let capturedSysParams = '';

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers || {});

    if (url === 'https://acessopainel2.com' || url === 'https://acessopainel2.com/') {
      return new Response(
        `<!doctype html>
         <html>
           <body>
             <form id="form-1">
               <input type="text" name="username" />
               <input type="password" name="password" />
               <input type="hidden" id="website" name="website" value="check_ok" />
               <button id="button-login">Login</button>
             </form>
             <div>Continuar conectado por 5 horas</div>
             <script>
               $.ajax({
                 url: "/sys/api.php",
                 type: "POST",
                 data: {
                   action: "login",
                   hp_token: "${hpTok}",
                   webdriver: 0,
                   keep_logged: 1
                 }
               });
             </script>
           </body>
         </html>`,
        {
          status: 200,
          headers: {
            'Content-Type': 'text/html',
            'Set-Cookie': 'PHPSESSID=guest_sess_111; Path=/',
          },
        },
      );
    }

    if (url === 'https://acessopainel2.com/sys/api.php' && init?.method === 'POST') {
      capturedSysParams = String(init.body || '');
      const params = new URLSearchParams(capturedSysParams);
      assert.equal(params.get('action'), 'login');
      assert.equal(params.get('username'), 'revendedor_real');
      assert.equal(params.get('password'), 'senha_real');
      assert.equal(params.get('hp_token'), hpTok);
      assert.equal(params.get('webdriver'), '0');
      assert.equal(params.get('keep_logged'), '1');
      assert.equal(params.get('website'), 'check_ok');

      authenticated = true;
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Set-Cookie': 'PHPSESSID=auth_sess_999; Path=/',
        },
      });
    }

    if (url === 'https://acessopainel2.com/iptv/clients') {
      if (!authenticated || !(headers.get('cookie') || '').includes('auth_sess_999')) {
        return new Response('<html><body><form id="form-1">Login</form></body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      return new Response(
        `<!doctype html>
         <html>
           <body>
             <span class="credits">Créditos: 2</span>
             <table id="clients">
               <thead><tr><th>ID</th><th>Usuário</th><th>Vencimento</th></tr></thead>
               <tbody><tr><td>55</td><td>cliente_sysapi</td><td>2027-05-01</td></tr></tbody>
             </table>
           </body>
         </html>`,
        { status: 200, headers: { 'Content-Type': 'text/html' } },
      );
    }

    if (url === 'https://acessopainel2.com/store/config') {
      return new Response(
        `<!doctype html>
         <html>
           <body>
             <table id="plans">
               <thead><tr><th>Pacote</th><th>Valor</th></tr></thead>
               <tbody><tr><td>Plano Mensal XUI</td><td>30.00</td></tr></tbody>
             </table>
           </body>
         </html>`,
        { status: 200, headers: { 'Content-Type': 'text/html' } },
      );
    }

    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const server: ServerRecord = {
      id: 'srv_sysapi_test',
      tenantId: 'tnt_sysapi',
      name: 'Painel SysApi',
      type: 'XUI_ONE',
      url: 'https://acessopainel2.com',
      integrationMode: 'WEB_SESSION',
      sandbox: false,
      creditsTotal: 10,
      creditsRemaining: 0,
      status: 'UNVERIFIED',
      lastSyncAt: null,
      credentials: {
        usernameEnc: encryptSecret('revendedor_real'),
        passwordEnc: encryptSecret('senha_real'),
        apiKeyEnc: encryptSecret(hpTok), // simula hp_token antigo salvo indevidamente
        proxyEnc: '',
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    clearRpaSessionCache(server.id);
    const result = await inspectPanelWithHttp(server, { forceRefresh: true });

    assert.equal(result.ok, true);
    assert.ok(capturedSysParams.includes('action=login'));
    assert.equal(result.infoDiagnostic.capturedTokenMasked, null);
    assert.equal(result.customers.length, 1);
    assert.equal(result.customers[0].username, 'cliente_sysapi');
    assert.equal(result.plans.length, 1);
    assert.equal(result.plans[0].name, 'Plano Mensal XUI');
    assert.equal(result.creditsRemaining, 2);
  } finally {
    clearRpaSessionCache('srv_sysapi_test');
    globalThis.fetch = originalFetch;
  }
});

test('HTTP_LIGHTWEIGHT_RPA: retorna erro amigável quando /sys/api.php responde invalid_user_or_pass', async () => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (url === 'https://acessopainel2.com' || url === 'https://acessopainel2.com/') {
      return new Response(
        '<html><body><form id="form-1"><input type="password"/></form><script>var url="/sys/api.php";</script></body></html>',
        { status: 200, headers: { 'Content-Type': 'text/html', 'Set-Cookie': 'PHPSESSID=guest_222; Path=/' } },
      );
    }

    if (url === 'https://acessopainel2.com/sys/api.php' && init?.method === 'POST') {
      return new Response(JSON.stringify({ success: false, message: 'invalid_user_or_pass' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const server: ServerRecord = {
      id: 'srv_sysapi_err',
      tenantId: 'tnt_sysapi',
      name: 'Painel SysApi Err',
      type: 'XUI_ONE',
      url: 'https://acessopainel2.com',
      integrationMode: 'WEB_SESSION',
      sandbox: false,
      creditsTotal: 10,
      creditsRemaining: 0,
      status: 'UNVERIFIED',
      lastSyncAt: null,
      credentials: {
        usernameEnc: encryptSecret('errado'),
        passwordEnc: encryptSecret('errado'),
        apiKeyEnc: '',
        proxyEnc: '',
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    clearRpaSessionCache(server.id);
    const result = await inspectPanelWithHttp(server, { forceRefresh: true });
    assert.equal(result.ok, false);
    assert.ok(result.message.includes('incorreto'));
  } finally {
    clearRpaSessionCache('srv_sysapi_err');
    globalThis.fetch = originalFetch;
  }
});

test('DataTables XHR + Paginação (70 registros) + HTML Strip + UTC-3 Brasília + /sys/api.php renew', async () => {
  const originalFetch = globalThis.fetch;
  const csrfHex = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const hpTok = '1796213330.cd9b3f94760562bda974fff23aa49da79d9a0d735c1b204ee1b81ed5f44e46a2';
  const dataTableUrlsSeen: string[] = [];

  const allRows = Array.from({ length: 70 }, (_, idx) => ({
    id: 12338000 + idx,
    display_username:
      idx === 0
        ? '<i class="fad fa-clock text-warning" data-original-title="Sou um Teste"></i> 314838759'
        : `user_${String(idx + 1).padStart(3, '0')}`,
    password: `pwd_${idx}`,
    charged_value: idx === 0 ? 'R$ 35,00' : '-',
    created_at: '29/11/2026 20:06',
    exp_date: '30/12/2026 08:10',
    reseller_name: 'vonsantos2016',
    max_connections: idx === 0 ? 2 : 1,
    reseller_notes:
      idx === 0
        ? '<span data-toggle="tooltip" data-original-title="Edivan Silva 11988887777">Edivan Sil...</span>'
        : `<span data-toggle="tooltip" data-original-title="Cliente ${idx + 1}">Cliente ${idx + 1}</span>`,
    status:
      idx === 1
        ? '<span class="badge badge-danger">Bloqueado</span>'
        : idx === 2
          ? '<span class="badge badge-warning">Expirado</span>'
          : '<span class="badge badge-success">Ativo</span>',
    action: '<div class="actions text-center"></div>',
  }));

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (url === 'https://acessopainel2.com' || url === 'https://acessopainel2.com/') {
      return new Response(
        `<html><body><form id="form-1"><input type="password"/></form><script>var hp_token="${hpTok}"; $.ajax({url:"/sys/api.php",data:{action:"login"}});</script></body></html>`,
        { status: 200, headers: { 'Content-Type': 'text/html', 'Set-Cookie': 'PHPSESSID=guest_dt; Path=/' } },
      );
    }

    if (url === 'https://acessopainel2.com/sys/api.php' && init?.method === 'POST') {
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'PHPSESSID=auth_dt_session; Path=/' },
      });
    }

    if (url === 'https://acessopainel2.com/iptv/clients') {
      return new Response(
        `<!doctype html>
         <html>
           <body>
             <header><nav><span class="credits">Créditos: 2.93</span></nav></header>
             <table id="table">
               <thead>
                 <tr>
                   <th>ID</th><th>Usuário</th><th>Senha</th><th>Valor</th><th>Criado</th>
                   <th>Vencimento</th><th>Revendedor</th><th>Conexões</th><th>Obs</th><th>Status</th><th>Ações</th>
                 </tr>
               </thead>
               <tbody></tbody>
             </table>
             <script>
               window._csrf_token = "${csrfHex}";
               $(document).ready(function() {
                 $('#table').DataTable({
                   serverSide: true,
                   pageLength: 50,
                   order: [[0, "desc"]],
                   ajax: "/sys/api.php?action=get_clients&reseller=68177",
                   columns: [
                     { data: "id" },
                     { data: "display_username" },
                     { data: "password" },
                     { data: "charged_value" },
                     { data: "created_at" },
                     { data: "exp_date" },
                     { data: "reseller_name" },
                     { data: "max_connections" },
                     { data: "reseller_notes" },
                     { data: "status" },
                     { data: "action", searchable: false, orderable: false }
                   ]
                 });
               });
             </script>
           </body>
         </html>`,
        { status: 200, headers: { 'Content-Type': 'text/html' } },
      );
    }

    if (url.startsWith('https://acessopainel2.com/sys/api.php?action=get_clients')) {
      dataTableUrlsSeen.push(url);
      const u = new URL(url);
      assert.equal(u.searchParams.get('reseller'), '68177');
      assert.equal(u.searchParams.get('_csrf_token'), csrfHex);
      assert.equal(u.searchParams.get('columns[0][data]'), 'id');
      assert.equal(u.searchParams.get('columns[1][data]'), 'display_username');
      assert.equal(u.searchParams.get('columns[10][searchable]'), 'false');

      const start = Number(u.searchParams.get('start') || '0');
      const length = Number(u.searchParams.get('length') || '50');
      const draw = Number(u.searchParams.get('draw') || '1');
      const slice = allRows.slice(start, start + length);
      return new Response(
        JSON.stringify({
          data: slice,
          recordsTotal: 70,
          recordsFiltered: 70,
          draw,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.startsWith('https://acessopainel2.com/sys/api.php?action=renew_client_plus')) {
      const u = new URL(url);
      assert.equal(u.searchParams.get('client_id'), '12338000');
      assert.equal(u.searchParams.get('months'), '1');
      assert.equal(u.searchParams.get('_csrf_token'), csrfHex);
      return new Response(JSON.stringify({ result: 'success' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url === 'https://acessopainel2.com/store/config') {
      return new Response('<html><body><table><thead><tr><th>Pacote</th></tr></thead><tbody></tbody></table></body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    }

    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const server: ServerRecord = {
      id: 'srv_dt_test',
      tenantId: 'tnt_dt',
      name: 'Painel DataTables',
      type: 'XUI_ONE',
      url: 'https://acessopainel2.com',
      integrationMode: 'WEB_SESSION',
      sandbox: false,
      creditsTotal: 0,
      creditsRemaining: 0,
      status: 'UNVERIFIED',
      lastSyncAt: null,
      credentials: {
        usernameEnc: encryptSecret('vonsantos2016'),
        passwordEnc: encryptSecret('segredo'),
        apiKeyEnc: '',
        proxyEnc: '',
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    clearRpaSessionCache(server.id);
    const result = await inspectPanelWithHttp(server, { forceRefresh: true });

    assert.equal(result.ok, true);
    assert.equal(dataTableUrlsSeen.length, 2);
    assert.equal(result.pagesConsulted, 2);
    assert.equal(result.totalRecordsReported, 70);
    assert.equal(result.customers.length, 70);
    assert.equal(result.creditsRemaining, 2.93);
    assert.equal(result.technicalLog.authStatus, 'AUTHENTICATED');
    assert.equal(result.technicalLog.connectionStatus, 'CONNECTED');
    assert.equal(result.technicalLog.recordsReceived, 70);
    assert.equal(result.technicalLog.pagesConsulted, 2);

    // Verifica limpeza HTML e campos obrigatórios do primeiro registro
    const c0 = result.customers[0];
    assert.equal(c0.externalId, '12338000');
    assert.equal(c0.username, '314838759');
    assert.equal(c0.name, 'Edivan Silva');
    assert.equal(c0.whatsapp, '5511988887777');
    assert.equal(c0.chargedValueCents, 3500);
    assert.equal(c0.resellerName, 'vonsantos2016');
    assert.equal(c0.maxConnections, 2);
    assert.equal(c0.createdAtExternal, '2026-11-29T23:06:00.000Z');
    assert.equal(c0.expiresAt, '2026-12-30T11:10:00.000Z');
    assert.equal(c0.rawMetadata.password, '[REDACTED]');

    // Verifica parsing de status HTML badge
    assert.equal(result.customers[1].status, 'BLOCKED');
    assert.equal(result.customers[2].status, 'EXPIRED');
    assert.equal(parseBrDateTimeToIso('30/12/2026 08:10'), '2026-12-30T11:10:00.000Z');

    // Verifica renovação via /sys/api.php?action=renew_client_plus
    const renewRes = await renewCustomerViaHttp(server, {
      externalId: '12338000',
      username: '314838759',
      days: 30,
    });
    assert.equal(renewRes.ok, true);
    assert.ok(renewRes.message.includes('/sys/api.php'));
  } finally {
    clearRpaSessionCache('srv_dt_test');
    globalThis.fetch = originalFetch;
  }
});

test('Diferencia tabela <tbody> vazia (erro de extração) vs lista vazia confirmada (recordsTotal=0) e preserva clientes em falhas', async () => {
  const originalFetch = globalThis.fetch;
  let scenario: 'EMPTY_TBODY' | 'CONFIRMED_EMPTY' | 'RATE_LIMIT_429' = 'EMPTY_TBODY';

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (url === 'https://acessopainel2.com' || url === 'https://acessopainel2.com/') {
      return new Response('<html><body><form id="form-1"><input type="password"/></form><script>var u="/sys/api.php";</script></body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html', 'Set-Cookie': 'PHPSESSID=s1; Path=/' },
      });
    }
    if (url === 'https://acessopainel2.com/sys/api.php' && init?.method === 'POST') {
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'PHPSESSID=s2; Path=/' },
      });
    }
    if (url === 'https://acessopainel2.com/iptv/clients') {
      if (scenario === 'EMPTY_TBODY') {
        return new Response(
          '<html><body><table id="table"><thead><tr><th>ID</th></tr></thead><tbody></tbody></table></body></html>',
          { status: 200, headers: { 'Content-Type': 'text/html' } },
        );
      }
      return new Response(
        `<html><body><table id="table"><tbody></tbody></table><script>window._csrf_token="csrf_1234567890"; $("#table").DataTable({ajax:"/sys/api.php?action=get_clients&reseller=1"});</script></body></html>`,
        { status: 200, headers: { 'Content-Type': 'text/html' } },
      );
    }
    if (url.startsWith('https://acessopainel2.com/sys/api.php?action=get_clients')) {
      if (scenario === 'RATE_LIMIT_429') {
        return new Response('Too Many Requests', { status: 429, headers: { 'Content-Type': 'text/plain' } });
      }
      return new Response(JSON.stringify({ data: [], recordsTotal: 0, recordsFiltered: 0, draw: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('<html><body></body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
  }) as typeof fetch;

  const db = getDb();
  const testServer: ServerRecord = {
    id: 'srv_sync_safety_test',
    tenantId: 'tnt_safety_test',
    name: 'Safety Server',
    type: 'XUI_ONE',
    url: 'https://acessopainel2.com',
    integrationMode: 'WEB_SESSION',
    sandbox: false,
    creditsTotal: 10,
    creditsRemaining: 5,
    status: 'ONLINE',
    lastSyncAt: '2026-01-01T00:00:00.000Z',
    credentials: {
      usernameEnc: encryptSecret('usr'),
      passwordEnc: encryptSecret('pwd'),
      apiKeyEnc: '',
      proxyEnc: '',
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  db.servers.push(testServer);
  db.customers.push({
    id: 'cus_preserved_1',
    tenantId: 'tnt_safety_test',
    serverId: 'srv_sync_safety_test',
    planId: 'pln_preserved_1',
    externalId: '9001',
    name: 'Cliente Preservado',
    whatsapp: '5511999998888',
    email: '',
    username: 'preservado_01',
    passwordEnc: encryptSecret('123'),
    status: 'ACTIVE',
    expiresAt: '2027-01-01T00:00:00.000Z',
    notes: 'Manter sempre',
    deletedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  try {
    // 1. <tbody> vazio sem DataTables deve FALHAR (não confundir HTTP 200 com sucesso)
    scenario = 'EMPTY_TBODY';
    clearRpaSessionCache(testServer.id);
    const emptyTbodyRes = await inspectPanelWithHttp(testServer, { forceRefresh: true });
    assert.equal(emptyTbodyRes.ok, false);
    assert.equal(emptyTbodyRes.isConfirmedEmptyList, false);
    assert.ok(emptyTbodyRes.message.includes('tbody'));

    // Job de sync com falha NÃO apaga clientes existentes
    clearRpaSessionCache(testServer.id);
    const { job: failJob } = createSyncJob('tnt_safety_test', testServer);
    const finishedFailJob = await runServerSyncJob(failJob, 'tester@example.com');
    assert.equal(finishedFailJob.status, 'FAILED');
    assert.equal(
      db.customers.filter((c) => c.serverId === testServer.id && !c.deletedAt).length,
      1,
    );

    // 2. HTTP 429 rate limit detectado corretamente
    scenario = 'RATE_LIMIT_429';
    clearRpaSessionCache(testServer.id);
    const rateRes = await inspectPanelWithHttp(testServer, { forceRefresh: true });
    assert.equal(rateRes.ok, false);
    assert.equal(rateRes.technicalLog.connectionStatus, 'RATE_LIMITED');

    // 3. Lista realmente vazia (recordsTotal=0) deve retornar ok: true + isConfirmedEmptyList: true
    scenario = 'CONFIRMED_EMPTY';
    clearRpaSessionCache(testServer.id);
    const confirmedRes = await inspectPanelWithHttp(testServer, { forceRefresh: true });
    assert.equal(confirmedRes.ok, true);
    assert.equal(confirmedRes.isConfirmedEmptyList, true);
    assert.equal(confirmedRes.customers.length, 0);
  } finally {
    db.servers = db.servers.filter((s) => s.id !== 'srv_sync_safety_test');
    db.customers = db.customers.filter((c) => c.serverId !== 'srv_sync_safety_test');
    db.plans = db.plans.filter((p) => p.serverId !== 'srv_sync_safety_test');
    db.logs = db.logs.filter((l) => l.tenantId !== 'tnt_safety_test');
    persistStore();
    clearRpaSessionCache('srv_sync_safety_test');
    globalThis.fetch = originalFetch;
  }
});

test('extractDataTableConfigFromHtml ignora funções JS dentro de columns e extrai ajax/columns/order', () => {
  const html = `
    <script>
      $('#table').DataTable({
        ajax: { url: "/sys/api.php?action=get_clients&reseller=999", type: "GET" },
        order: [[0, "desc"]],
        columns: [
          { data: "id" },
          { data: "display_username", render: function(val) { return "<span>" + val + "</span>"; } },
          { data: null, searchable: false, orderable: false }
        ]
      });
    </script>
  `;
  const cfg = extractDataTableConfigFromHtml(html, 'https://acessopainel2.com/iptv/clients');
  assert.ok(cfg);
  assert.equal(cfg.ajaxUrl, 'https://acessopainel2.com/sys/api.php?action=get_clients&reseller=999');
  assert.equal(cfg.columns.length, 3);
  assert.equal(cfg.columns[1].data, 'display_username');
  assert.equal(cfg.columns[2].data, '');
  assert.equal(cfg.columns[2].searchable, false);
});

test('extractDataTableConfigFromHtml ignora Select2 get_resellers_simple anterior e scrubRawMetadata mascara data-pass', () => {
  const html = `
    <script>
      $('#reseller').select2({
        ajax: {
          url: '/sys/api.php?action=get_resellers_simple',
          dataType: 'json',
          delay: 250
        }
      });

      $('#table').DataTable({
        // Comentário dentro do bloco DataTable
        ajax: "/sys/api.php?action=get_clients&reseller=68177",
        order: [[0, "desc"]],
        pageLength: 50,
        createdRow: function(row, data) {
          var m = String(data.exp_date || '').match(/^(\\d{2})\\/(\\d{2})\\/(\\d{4}) (\\d{2}):(\\d{2})$/);
          if (m) { /* comentario */ }
        },
        columns: [
          { data: "id" },
          { data: "display_username" },
          { data: "exp_date" },
          { data: "action", searchable: false, orderable: false }
        ]
      });
    </script>
  `;
  const cfg = extractDataTableConfigFromHtml(html, 'https://acessopainel2.com/iptv/clients');
  assert.ok(cfg);
  assert.equal(cfg.ajaxUrl, 'https://acessopainel2.com/sys/api.php?action=get_clients&reseller=68177');
  assert.equal(cfg.columns.length, 4);
  assert.equal(cfg.columns[1].data, 'display_username');

  const scrubbed = scrubRawMetadata({
    id: 123,
    password: 'secret_pw_123',
    action: '<a href="#" data-user="usr1" data-pass="secret_pw_123">Link</a>',
  });
  assert.equal(scrubbed.password, '[REDACTED]');
  assert.ok(typeof scrubbed.action === 'string');
  assert.ok(!scrubbed.action.includes('secret_pw_123'));
  assert.ok(scrubbed.action.includes('data-pass="[REDACTED]"'));
});


