import assert from 'node:assert/strict';
import test from 'node:test';
import * as cheerio from 'cheerio';
import { CookieJar } from 'tough-cookie';
import {
  CLOUDFLARE_FRIENDLY_MESSAGE,
  isCloudflareChallenge,
  PanelConnectorService,
} from './panelConnector.ts';
import {
  extractTokenFromLoginResponse,
  maskHeadersForDiagnostic,
  maskUrlForDiagnostic,
  normalizeOptionalRoutePath,
  normalizeTokenValue,
} from './panelAuthHelpers.ts';
import { getPanelAdapter } from './adapters/PanelAdapter.ts';
import { encryptSecret } from './crypto.ts';
import type { ServerRecord } from './types.ts';

test('PanelConnectorService: Cheerio parses dynamic form and extracts hidden CSRF tokens and user/pass fields', () => {
  const html = `
    <html>
      <body>
        <form action="/auth/login-process" method="POST">
          <input type="hidden" name="_csrf_token" value="sec_token_998877">
          <input type="hidden" name="panel_id" value="p2p_br">
          <input type="text" name="user_login" placeholder="Usuário">
          <input type="password" name="user_password" placeholder="Senha">
          <button type="submit">Entrar no Painel</button>
        </form>
      </body>
    </html>
  `;

  const $ = cheerio.load(html);
  const form = $('form').first();
  const action = form.attr('action');

  assert.equal(action, '/auth/login-process');

  const formData = new URLSearchParams();
  form.find('input').each((_, el) => {
    const name = $(el).attr('name');
    const type = ($(el).attr('type') || 'text').toLowerCase();
    const value = $(el).attr('value') || '';
    if (!name) return;

    if (type === 'hidden') {
      formData.append(name, value);
    } else if (type === 'password') {
      formData.append(name, 'minha_senha_123');
    } else if (type === 'text') {
      formData.append(name, 'admin_joao');
    }
  });

  assert.equal(formData.get('_csrf_token'), 'sec_token_998877');
  assert.equal(formData.get('panel_id'), 'p2p_br');
  assert.equal(formData.get('user_login'), 'admin_joao');
  assert.equal(formData.get('user_password'), 'minha_senha_123');
});

test('PanelConnectorService: toFriendlyError handles Cloudflare, auth, timeout, and SSRF errors', () => {
  assert.equal(
    PanelConnectorService.toFriendlyError(new Error('CLOUDFLARE_BLOCK')),
    CLOUDFLARE_FRIENDLY_MESSAGE,
  );
  assert.equal(
    PanelConnectorService.toFriendlyError(new Error('AUTH_FAILED: password invalid')),
    'Usuário ou senha incorretos.',
  );
  assert.equal(
    PanelConnectorService.toFriendlyError(new Error('HTTP 401 Unauthorized')),
    'Usuário ou senha incorretos.',
  );
  assert.equal(
    PanelConnectorService.toFriendlyError(new Error('connect ETIMEDOUT 192.0.2.1:443')),
    'Painel fora do ar no momento.',
  );
  assert.equal(
    PanelConnectorService.toFriendlyError(new Error('SSRF_BLOCKED: URL inválida')),
    'Endereço do painel inválido ou inacessível.',
  );
});

test('PanelConnectorService: isCloudflareChallenge identifies challenge pages accurately', () => {
  const headers = new Headers({ 'cf-mitigated': 'challenge', server: 'cloudflare' });
  assert.equal(isCloudflareChallenge(403, headers, '<html>Just a moment...</html>'), true);
  assert.equal(isCloudflareChallenge(200, new Headers(), '<html><body>Painel OK</body></html>'), false);
});

test('PanelConnectorService: parseHtmlCustomers extracts table users, expiration dates, and WhatsApp', () => {
  const html = `
    <table>
      <tbody>
        <tr data-id="901">
          <td>901</td>
          <td>joao_iptv</td>
          <td>João Silva (5511988887777)</td>
          <td>31/12/2026</td>
          <td>Ativo</td>
        </tr>
        <tr data-id="902">
          <td>902</td>
          <td>maria_tv</td>
          <td>Maria Oliveira</td>
          <td>01/01/2025</td>
          <td>Bloqueado</td>
        </tr>
      </tbody>
    </table>
  `;
  const parsed = PanelConnectorService.parseHtmlCustomers(html);
  assert.equal(parsed.customers.length, 2);
  assert.equal(parsed.customers[0].externalId, '901');
  assert.equal(parsed.customers[0].username, 'joao_iptv');
  assert.equal(parsed.customers[0].whatsapp, '5511988887777');
  assert.equal(parsed.customers[1].status, 'BLOCKED');
});

test('PanelConnectorService: safeFetchWithJar rejects private/localhost URLs via SSRF protection', async () => {
  const jar = new CookieJar();
  await assert.rejects(
    () => PanelConnectorService.safeFetchWithJar('http://127.0.0.1:3000/admin', { method: 'GET' }, jar),
    /SSRF_BLOCKED/,
  );
  await assert.rejects(
    () => PanelConnectorService.safeFetchWithJar('https://192.168.0.10/login', { method: 'GET' }, jar),
    /SSRF_BLOCKED/,
  );
});

test('PanelConnectorService: login in sandbox mode stores session cookie and marks server online', async () => {
  const server: ServerRecord = {
    id: 'srv_kiss_test',
    tenantId: 'tnt_kiss',
    name: 'Servidor Teste KISS',
    type: 'CUSTOM',
    url: 'https://painel.exemplo.com',
    integrationMode: 'REST_API',
    sandbox: true,
    creditsTotal: 500,
    creditsRemaining: 450,
    status: 'UNVERIFIED',
    lastSyncAt: null,
    credentials: {
      usernameEnc: encryptSecret('operador'),
      passwordEnc: encryptSecret('senha123'),
      apiKeyEnc: '',
      proxyEnc: '',
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const res = await PanelConnectorService.login(server);
  assert.equal(res.ok, true);
  assert.ok(server.sessionCookie?.includes('sandbox_session_srv_kiss_test'));
  assert.equal(server.status, 'ONLINE');

  const testConn = await PanelConnectorService.testConnection(server);
  assert.equal(testConn.ok, true);
  assert.equal(testConn.message, 'Conexão simulada em modo Sandbox com sucesso.');
});

test('panelAuthHelpers: normalizes tokens, masks headers/URLs, and extracts JWTs', () => {
  assert.equal(normalizeTokenValue('  Bearer   abc123token  '), 'abc123token');
  assert.equal(normalizeTokenValue('  bearer xyz_987 '), 'xyz_987');

  const maskedHeaders = maskHeadersForDiagnostic({
    Accept: 'application/json',
    Authorization: 'Bearer super_secret_token_12345',
    'X-API-Key': 'key_secret_9999',
    Cookie: 'sid=abcdef123456',
  });
  assert.equal(maskedHeaders.Accept, 'application/json');
  assert.equal(maskedHeaders.Authorization, 'Bearer supe***2345');
  assert.equal(maskedHeaders['X-API-Key'], 'key_***9999');
  assert.equal(maskedHeaders.Cookie, 'sid=***3456');

  const maskedUrl = maskUrlForDiagnostic('https://93.184.216.34/?action=me&key=secret_token_123&password=minha_senha');
  assert.ok(maskedUrl.includes('password=***'));
  assert.ok(!maskedUrl.includes('minha_senha'));
  assert.ok(!maskedUrl.includes('secret_token_123'));

  assert.equal(
    extractTokenFromLoginResponse({ data: { accessToken: 'Bearer jwt_payload_123' } }, new Headers()),
    'jwt_payload_123',
  );
});

test('RestApiPanelAdapter: trims URL/credentials, authenticates via JWT on 401, and masks error logs', async () => {
  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  const loggedCalls: unknown[][] = [];
  const fetchRequests: Array<{ url: string; method: string; authHeader: string | null }> = [];

  console.error = (...args: unknown[]) => {
    loggedCalls.push(args);
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    const hdrs = new Headers(init?.headers || {});
    const auth = hdrs.get('authorization');
    fetchRequests.push({ url, method, authHeader: auth });

    if (url.endsWith('/api/auth/login') && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, string>;
      assert.equal(body.username, 'revendedor_top');
      assert.equal(body.password, 'SenhaSegura!99');
      return new Response(JSON.stringify({ accessToken: 'fresh_jwt_token_987654' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.includes('/api/plans')) {
      if (auth !== 'Bearer fresh_jwt_token_987654') {
        return new Response(JSON.stringify({ error: 'Token de acesso ausente ou inválido' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify([{ id: 'p1', name: 'Mensal VIP', durationDays: 30, price: 35 }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response(JSON.stringify({ error: 'unknown_action' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const server: ServerRecord = {
      id: 'srv_jwt_retry_test',
      tenantId: 'tnt_jwt',
      name: 'Painel JWT Externo',
      type: 'CUSTOM',
      url: '  https://93.184.216.34/  ',
      integrationMode: 'REST_API',
      sandbox: false,
      creditsTotal: 100,
      creditsRemaining: 50,
      status: 'UNVERIFIED',
      lastSyncAt: null,
      customActions: {
        plans: '  /api/plans  ',
      },
      credentials: {
        usernameEnc: encryptSecret('  revendedor_top  '),
        passwordEnc: encryptSecret('  SenhaSegura!99  '),
        apiKeyEnc: encryptSecret('  Bearer stale_token_0000  '),
        proxyEnc: '',
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const adapter = getPanelAdapter(server);
    const plansRes = await adapter.fetchPlans(server);

    assert.equal(plansRes.ok, true);
    assert.equal(plansRes.plans.length, 1);
    assert.equal(plansRes.plans[0].name, 'Mensal VIP');

    // First attempt sent normalized stale token, got 401, logged masked error, then logged in via /api/auth/login and retried
    assert.equal(fetchRequests[0].authHeader, 'Bearer stale_token_0000');
    assert.ok(fetchRequests.some((r) => r.url.endsWith('/api/auth/login') && r.method === 'POST'));
    assert.equal(fetchRequests[fetchRequests.length - 1].authHeader, 'Bearer fresh_jwt_token_987654');

    const errorLog = loggedCalls.find((args) => String(args[0]).includes('External API Error'));
    assert.ok(errorLog);
    const serializedLog = JSON.stringify(errorLog);
    assert.ok(!serializedLog.includes('stale_token_0000'));
    assert.ok(!serializedLog.includes('SenhaSegura!99'));
    assert.ok(serializedLog.includes('Token de acesso ausente ou inválido'));
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
  }
});

test('PanelConnectorService: requestWithSession logs masked 401, authenticates via JWT login, and retries', async () => {
  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  const loggedCalls: unknown[][] = [];

  console.error = (...args: unknown[]) => {
    loggedCalls.push(args);
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    const hdrs = new Headers(init?.headers || {});
    const auth = hdrs.get('authorization');

    if (url === 'https://93.184.216.34' || url === 'https://93.184.216.34/') {
      return new Response('<html><body><div id="root"></div></body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    }

    if (url.endsWith('/api/auth/login') && method === 'POST') {
      return new Response(JSON.stringify({ token: 'session_jwt_ok_5555' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.endsWith('/api/customers')) {
      if (auth !== 'Bearer session_jwt_ok_5555') {
        return new Response(JSON.stringify({ message: '401: Token de acesso ausente ou inválido' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify([{ id: 'c1', username: 'cli_01', name: 'Carlos', expiresAt: '2027-01-01' }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  try {
    const server: ServerRecord = {
      id: 'srv_websess_jwt',
      tenantId: 'tnt_ws',
      name: 'Painel SPA JWT',
      type: 'CUSTOM',
      url: '  https://93.184.216.34/  ',
      integrationMode: 'WEB_SESSION',
      sandbox: false,
      creditsTotal: 100,
      creditsRemaining: 100,
      status: 'UNVERIFIED',
      lastSyncAt: null,
      credentials: {
        usernameEnc: encryptSecret('  admin_user  '),
        passwordEnc: encryptSecret('  SegredoWeb2026  '),
        apiKeyEnc: encryptSecret('  old_key_9999  '),
        proxyEnc: '',
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const result = await PanelConnectorService.listClientsViaSession(server);
    assert.equal(result.ok, true);
    assert.equal(result.customers.length, 1);
    assert.equal(result.customers[0].username, 'cli_01');
    assert.equal(server.sessionCookie, 'Bearer session_jwt_ok_5555');

    const errorLog = loggedCalls.find((args) => String(args[0]).includes('External API Error'));
    assert.ok(errorLog);
    const serializedLog = JSON.stringify(errorLog);
    assert.ok(!serializedLog.includes('old_key_9999'));
    assert.ok(!serializedLog.includes('SegredoWeb2026'));
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
  }
});

test('panelAuthHelpers & PanelConnectorService: normaliza clientsPath/configPath e usa rotas dinâmicas na sincronização e renovação', async () => {
  assert.equal(normalizeOptionalRoutePath('p2p/clients'), '/p2p/clients');
  assert.equal(normalizeOptionalRoutePath('  ///p2p/clients  '), '/p2p/clients');
  assert.equal(normalizeOptionalRoutePath(''), undefined);
  assert.equal(normalizeOptionalRoutePath(undefined), undefined);

  const originalFetch = globalThis.fetch;
  const calledUrls: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    calledUrls.push(`${method} ${url}`);

    if (url.endsWith('/p2p/clients') && method === 'GET') {
      return new Response(
        JSON.stringify([
          {
            id: '777',
            username: 'cliente_p2p',
            name: 'Cliente P2P',
            expiresAt: '2027-05-01T00:00:00Z',
            package_id: 'pkg_p2p_30',
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.endsWith('/p2p/config') && method === 'GET') {
      return new Response(
        JSON.stringify({
          config: {
            plans: [{ id: 'pkg_p2p_30', name: 'P2P Mensal', durationDays: 30, price: 30 }],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.endsWith('/p2p/clients/777/renew') && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      assert.equal(body.externalId, '777');
      assert.equal(body.days, 30);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  try {
    const server: ServerRecord = {
      id: 'srv_dynamic_routes',
      tenantId: 'tnt_dyn',
      name: 'Painel P2P Dinâmico',
      type: 'CUSTOM',
      url: 'https://93.184.216.34',
      clientsPath: 'p2p/clients',
      configPath: 'p2p/config',
      integrationMode: 'WEB_SESSION',
      sandbox: false,
      creditsTotal: 200,
      creditsRemaining: 100,
      status: 'ONLINE',
      lastSyncAt: null,
      sessionCookie: 'Bearer dynamic_token_ok',
      credentials: {
        usernameEnc: encryptSecret('admin'),
        passwordEnc: encryptSecret('123456'),
        apiKeyEnc: '',
        proxyEnc: '',
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const clientsRes = await PanelConnectorService.listClientsViaSession(server);
    assert.equal(clientsRes.ok, true);
    assert.equal(clientsRes.customers.length, 1);
    assert.equal(clientsRes.customers[0].externalId, '777');

    const plansRes = await PanelConnectorService.listPlansViaSession(server);
    assert.equal(plansRes.ok, true);
    assert.equal(plansRes.plans.length, 1);
    assert.equal(plansRes.plans[0].name, 'P2P Mensal');

    const renewRes = await PanelConnectorService.renewCustomer(server, 'cliente_p2p', 30);
    assert.equal(renewRes.ok, true);
    assert.ok(calledUrls.includes('GET https://93.184.216.34/p2p/clients'));
    assert.ok(calledUrls.includes('GET https://93.184.216.34/p2p/config'));
    assert.ok(calledUrls.includes('POST https://93.184.216.34/p2p/clients/777/renew'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('PanelConnectorService: utiliza padrões /iptv/clients e /store/config quando rotas não são informadas', async () => {
  const originalFetch = globalThis.fetch;
  const calledUrls: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    calledUrls.push(`${method} ${url}`);

    if (url.endsWith('/iptv/clients') && method === 'GET') {
      return new Response(
        JSON.stringify([{ id: '90', username: 'padrao_user', expiresAt: '2027-06-01T00:00:00Z' }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/store/config') && method === 'GET') {
      return new Response(
        JSON.stringify({ plans: [{ id: '1', name: 'IPTV Padrão', durationDays: 30, price: 35 }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  try {
    const server: ServerRecord = {
      id: 'srv_default_routes',
      tenantId: 'tnt_def',
      name: 'Painel Padrão',
      type: 'CUSTOM',
      url: 'https://93.184.216.34',
      integrationMode: 'WEB_SESSION',
      sandbox: false,
      creditsTotal: 100,
      creditsRemaining: 50,
      status: 'ONLINE',
      lastSyncAt: null,
      sessionCookie: 'Bearer default_token_ok',
      credentials: {
        usernameEnc: encryptSecret('admin'),
        passwordEnc: encryptSecret('123456'),
        apiKeyEnc: '',
        proxyEnc: '',
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const clientsRes = await PanelConnectorService.listClientsViaSession(server);
    assert.equal(clientsRes.ok, true);
    assert.equal(clientsRes.customers[0].username, 'padrao_user');

    const plansRes = await PanelConnectorService.listPlansViaSession(server);
    assert.equal(plansRes.ok, true);
    assert.equal(plansRes.plans[0].name, 'IPTV Padrão');

    assert.ok(calledUrls.includes('GET https://93.184.216.34/iptv/clients'));
    assert.ok(calledUrls.includes('GET https://93.184.216.34/store/config'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

