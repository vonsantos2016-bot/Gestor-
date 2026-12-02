import assert from 'node:assert/strict';
import test from 'node:test';
import puppeteer from 'puppeteer';
import {
  extractCreditsFromJson,
  getByDotPath,
  getPanelAdapter,
  parseCustomersWithMapping,
  parsePlans,
} from './PanelAdapter.ts';
import {
  applyStealthToPage,
  buildStealthLaunchOptions,
  extractExactCreditsFromPayloads,
  RPA_BROWSER_ARGS,
  RPA_STEALTH_USER_AGENT,
  RPA_VIEWPORT,
} from './rpaBrowser.ts';
import { extractCreditsFromHtml, parseHtmlCustomers, parseHtmlPlans } from './xuiParser.ts';
import { encryptSecret } from '../crypto.ts';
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

test('RPA Stealth Browser: inicia com flags Linux anti-detecção, UA Windows Chrome 131, viewport 1366x768 e oculta navigator.webdriver', async () => {
  const launchOpts = buildStealthLaunchOptions();
  for (const flag of RPA_BROWSER_ARGS) {
    assert.ok(launchOpts.args?.includes(flag), `Flag obrigatória ausente: ${flag}`);
  }
  assert.deepEqual(launchOpts.args, [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-blink-features=AutomationControlled',
  ]);
  assert.equal(
    RPA_STEALTH_USER_AGENT,
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  );
  assert.deepEqual(RPA_VIEWPORT, { width: 1366, height: 768 });

  const browser = await puppeteer.launch(launchOpts);
  try {
    const page = await browser.newPage();
    await applyStealthToPage(page);
    await page.goto(
      'data:text/html,<html><body><header><span class="badge-credits">250</span></header><main>Painel Ok</main></body></html>',
      { waitUntil: 'domcontentloaded' },
    );

    const envCheck = await page.evaluate(() => ({
      webdriver: navigator.webdriver,
      userAgent: navigator.userAgent,
      width: window.innerWidth,
      height: window.innerHeight,
      text: document.body.innerText.slice(0, 1000),
    }));

    assert.equal(envCheck.webdriver, undefined);
    assert.equal(envCheck.userAgent, RPA_STEALTH_USER_AGENT);
    assert.equal(envCheck.width, 1366);
    assert.equal(envCheck.height, 768);
    assert.ok(envCheck.text.includes('Painel Ok'));
  } finally {
    await browser.close();
  }
});

