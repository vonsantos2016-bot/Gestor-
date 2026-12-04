import assert from 'node:assert/strict';
import test from 'node:test';
import { encryptSecret } from '../crypto.ts';
import type { GatewayConfig } from '../types.ts';
import {
  extractPixPayloadFromJson,
  getPaymentGatewayStrategy,
  normalizeCpfCnpj,
  resolveAsaasCpfCnpj,
} from './PaymentGatewayStrategy.ts';

function buildGateway(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  const now = new Date().toISOString();
  return {
    id: 'gtw_test',
    tenantId: 'tnt_test',
    provider: 'MERCADO_PAGO',
    label: 'Gateway Teste',
    sandbox: true,
    active: true,
    apiKeyEnc: encryptSecret('token_teste'),
    clientIdEnc: '',
    clientSecretEnc: '',
    webhookSecretEnc: encryptSecret('segredo_webhook_123'),
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test('resolveAsaasCpfCnpj prioriza CPF do cliente e usa contingência do gateway como fallback', () => {
  assert.equal(normalizeCpfCnpj('123.456.789-01'), '12345678901');
  assert.equal(normalizeCpfCnpj('12345'), '');
  assert.equal(resolveAsaasCpfCnpj('123.456.789-01', '99988877766'), '12345678901');
  assert.equal(resolveAsaasCpfCnpj('', '12.345.678/0001-99'), '12345678000199');
  assert.equal(resolveAsaasCpfCnpj('', ''), null);
});

test('Asaas em produção exige CPF do cliente ou CPF/CNPJ de contingência', async () => {
  const gateway = buildGateway({ provider: 'ASAAS', sandbox: false, fallbackCpfCnpj: undefined });
  const strategy = getPaymentGatewayStrategy('ASAAS');

  await assert.rejects(
    () =>
      strategy.gerarCobranca({
        gateway,
        amountCents: 3500,
        merchantName: 'PainelSync',
        description: 'Renovação',
      }),
    /CPF\/CNPJ/,
  );
});

test('extractPixPayloadFromJson lê caminhos customizados com notação de ponto', () => {
  const payload = {
    data: {
      txid: 'TX998877',
      pix_copia_cola: '00020126580014br.gov.bcb.pix0136teste-chave-pix-custom',
    },
  };
  const extracted = extractPixPayloadFromJson(payload, 'data.pix_copia_cola', 'data.txid');
  assert.equal(extracted.txid, 'TX998877');
  assert.equal(extracted.brCode, '00020126580014br.gov.bcb.pix0136teste-chave-pix-custom');
});

test('validarAssinaturaWebhook valida segredo com comparação em tempo constante', () => {
  const gateway = buildGateway();
  const strategy = getPaymentGatewayStrategy('MERCADO_PAGO');

  assert.equal(strategy.validarAssinaturaWebhook({ 'x-webhook-secret': 'segredo_webhook_123' }, gateway), true);
  assert.equal(strategy.validarAssinaturaWebhook({ authorization: 'Bearer segredo_webhook_123' }, gateway), true);
  assert.equal(strategy.validarAssinaturaWebhook({ 'x-webhook-secret': 'errado' }, gateway), false);
  assert.equal(strategy.validarAssinaturaWebhook({}, gateway), false);
});

test('Strategy gera cobrança Pix Sandbox válida com QR Code e BR Code para CUSTOM_API', async () => {
  const gateway = buildGateway({ provider: 'CUSTOM_API', sandbox: true });
  const strategy = getPaymentGatewayStrategy('CUSTOM_API');
  const result = await strategy.gerarCobranca({
    gateway,
    amountCents: 100,
    merchantName: 'PainelSync',
    description: 'Teste R$ 1,00',
  });

  assert.ok(result.txid.length > 5);
  assert.ok(result.brCode.startsWith('000201'));
  assert.ok(result.qrCodeDataUrl.startsWith('data:image/png;base64,'));
  assert.equal(result.liveApiCalled, false);
});

test('gatewayOAuth gerencia state de uso único e constrói URLs OAuth e Webhooks corretamente', async () => {
  const {
    buildGatewayWebhookUrl,
    buildMercadoPagoAuthorizeUrl,
    buildPagBankAuthorizeUrl,
    consumeOAuthState,
    createOAuthState,
  } = await import('../gatewayOAuth.ts');

  const state = createOAuthState({
    tenantId: 'tnt_abc',
    userId: 'usr_123',
    provider: 'MERCADO_PAGO',
    redirectUri: 'https://topgestor.shardweb.app/api/gateway/mercadopago/callback',
    baseOrigin: 'https://topgestor.shardweb.app',
  });

  // Wrong provider must fail and still consume/reject cleanly
  assert.equal(consumeOAuthState('nonexistent', 'MERCADO_PAGO'), null);

  const mpUrl = buildMercadoPagoAuthorizeUrl({
    clientId: 'mp_123',
    redirectUri: 'https://topgestor.shardweb.app/api/gateway/mercadopago/callback',
    state,
  });
  assert.ok(mpUrl.startsWith('https://auth.mercadopago.com/authorization?'));
  assert.ok(mpUrl.includes('client_id=mp_123'));
  assert.ok(mpUrl.includes(`state=${state}`));

  const consumed = consumeOAuthState(state, 'MERCADO_PAGO');
  assert.equal(consumed?.tenantId, 'tnt_abc');
  assert.equal(consumeOAuthState(state, 'MERCADO_PAGO'), null);

  const pbUrl = buildPagBankAuthorizeUrl({
    clientId: 'pbk_123',
    redirectUri: 'https://topgestor.shardweb.app/api/gateway/pagbank/callback',
    state: 'st_pbk',
  });
  assert.ok(pbUrl.startsWith('https://connect.pagbank.com.br/oauth2/authorize?'));
  assert.ok(pbUrl.includes('scope=payments.read+payments.create+accounts.read'));

  // Localhost falls back to APP_URL or default production domain for webhooks
  const prevAppUrl = process.env.APP_URL;
  const prevWebhookBase = process.env.WEBHOOK_BASE_URL;
  const prevPublicUrl = process.env.PUBLIC_URL;
  delete process.env.APP_URL;
  delete process.env.WEBHOOK_BASE_URL;
  delete process.env.PUBLIC_URL;
  try {
    const localFallbackMp = buildGatewayWebhookUrl('MERCADO_PAGO', 'tnt_abc', 'http://localhost:3000');
    assert.equal(
      localFallbackMp,
      'https://topgestor.shardweb.app/api/webhook/mercadopago?tenant_id=tnt_abc',
    );
  } finally {
    if (prevAppUrl !== undefined) process.env.APP_URL = prevAppUrl;
    if (prevWebhookBase !== undefined) process.env.WEBHOOK_BASE_URL = prevWebhookBase;
    if (prevPublicUrl !== undefined) process.env.PUBLIC_URL = prevPublicUrl;
  }

  const prodPagbank = buildGatewayWebhookUrl(
    'PAGBANK',
    'tnt_abc',
    'https://topgestor.shardweb.app',
    'TX123',
  );
  assert.equal(
    prodPagbank,
    'https://topgestor.shardweb.app/api/webhook/pagbank?tenant_id=tnt_abc&txid=TX123',
  );
});

test('Rotas OAuth Zero Configuração exigem Bearer na iniciação e deixam callbacks e webhooks públicos', async () => {
  const express = (await import('express')).default;
  const http = await import('node:http');
  const { createApiRouter } = await import('../routes.ts');
  const { signAccessToken } = await import('../crypto.ts');
  const { getDb, initStore } = await import('../store.ts');

  await initStore();
  const db = getDb();
  const now = new Date().toISOString();
  const tenantId = 'tnt_oauth_test';
  const userId = 'usr_oauth_test';

  if (!db.tenants.some((t) => t.id === tenantId)) {
    db.tenants.push({
      id: tenantId,
      name: 'OAuth Test Workspace',
      slug: 'oauth-test',
      planType: 'PRO',
      maxServers: 5,
      maxClients: 100,
      subscriptionStatus: 'ACTIVE',
      expiresAt: new Date(Date.now() + 86400_000).toISOString(),
      createdAt: now,
    });
  }
  if (!db.users.some((u) => u.id === userId)) {
    db.users.push({
      id: userId,
      tenantId,
      name: 'Tester',
      email: 'oauth-tester@example.com',
      passwordHash: 'hash',
      role: 'TENANT_ADMIN',
      createdAt: now,
    });
  }

  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter());

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Connect routes reject unauthenticated access
    const unauthMp = await fetch(`${baseUrl}/api/gateway/mercadopago/connect`);
    assert.equal(unauthMp.status, 401);
    const unauthPbk = await fetch(`${baseUrl}/api/gateway/pagbank/connect`);
    assert.equal(unauthPbk.status, 401);

    // 2. Connect routes return JSON { url } when Bearer token is provided
    const jwt = signAccessToken({ id: userId, tenantId, role: 'TENANT_ADMIN', email: 'oauth-tester@example.com' });
    const authMp = await fetch(`${baseUrl}/api/gateway/mercadopago/connect`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    assert.equal(authMp.status, 200);
    const mpBody = (await authMp.json()) as { url: string; redirectUri: string; state: string };
    assert.ok(mpBody.url.startsWith('https://auth.mercadopago.com/authorization?'));
    assert.ok(mpBody.redirectUri.endsWith('/api/gateway/mercadopago/callback'));

    const authPbk = await fetch(`${baseUrl}/api/gateway/pagbank/connect`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    assert.equal(authPbk.status, 200);
    const pbkBody = (await authPbk.json()) as { url: string; redirectUri: string; state: string };
    assert.ok(pbkBody.url.startsWith('https://connect.pagbank.com.br/oauth2/authorize?'));
    assert.ok(pbkBody.redirectUri.endsWith('/api/gateway/pagbank/callback'));

    // 3. Callback routes are PUBLIC (no Bearer token, redirect instead of 401)
    for (const cbPath of [
      '/api/gateway/mercadopago/callback?state=invalid',
      '/api/gateway/callback/mercadopago?state=invalid',
      '/api/gateway/pagbank/callback?state=invalid',
      '/api/gateway/callback/pagbank?state=invalid',
    ]) {
      const cbResp = await fetch(`${baseUrl}${cbPath}`, { redirect: 'manual' });
      assert.equal(cbResp.status, 302, `${cbPath} should redirect, not require auth`);
    }

    // 4. Public webhook routes do not require Bearer auth
    const whResp = await fetch(`${baseUrl}/api/webhook/pagbank?tenant_id=${tenantId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reference_id: 'PBK_NONEXISTENT', charges: [{ status: 'PAID' }] }),
    });
    assert.equal(whResp.status, 200);
    const whJson = (await whResp.json()) as { received: boolean; reconciled: boolean };
    assert.equal(whJson.received, true);
    assert.equal(whJson.reconciled, false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('ensureFreshGatewayAccessToken renova tokens OAuth expirando de Mercado Pago e PagBank automaticamente', async () => {
  const { ensureFreshGatewayAccessToken } = await import('../gatewayOAuth.ts');
  const { decryptSecret } = await import('../crypto.ts');
  const { getDb, initStore } = await import('../store.ts');

  await initStore();
  const db = getDb();
  const originalFetch = globalThis.fetch;

  const expiredIso = new Date(Date.now() - 60_000).toISOString();
  const mpGw = buildGateway({
    tenantId: 'tnt_refresh_test',
    provider: 'MERCADO_PAGO',
    sandbox: false,
    oauthConnected: true,
    oauthAccessTokenEnc: encryptSecret('old_mp_access'),
    oauthRefreshTokenEnc: encryptSecret('old_mp_refresh'),
    oauthTokenExpiresAt: expiredIso,
  });

  const pbkGw = buildGateway({
    id: 'gtw_pbk_refresh',
    tenantId: 'tnt_refresh_test',
    provider: 'PAGBANK',
    sandbox: false,
    oauthConnected: true,
    oauthAccessTokenEnc: encryptSecret('old_pbk_access'),
    oauthRefreshTokenEnc: encryptSecret('old_pbk_refresh'),
    oauthTokenExpiresAt: expiredIso,
  });

  db.pagbankConnections = (db.pagbankConnections || []).filter(
    (c) => c.tenantId !== 'tnt_refresh_test',
  );
  db.pagbankConnections.push({
    id: 'pbk_refresh_test',
    tenantId: 'tnt_refresh_test',
    pagbankAccountId: 'acc_test',
    accessTokenEnc: encryptSecret('old_pbk_access'),
    refreshTokenEnc: encryptSecret('old_pbk_refresh'),
    expiresAt: expiredIso,
    isConnected: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('api.mercadopago.com/oauth/token')) {
      return new Response(
        JSON.stringify({
          access_token: 'new_mp_access_999',
          refresh_token: 'new_mp_refresh_999',
          expires_in: 15552000,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('api.pagseguro.com/oauth2/token')) {
      return new Response(
        JSON.stringify({
          access_token: 'new_pbk_access_999',
          refresh_token: 'new_pbk_refresh_999',
          expires_in: 15552000,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    const mpToken = await ensureFreshGatewayAccessToken(mpGw);
    assert.equal(mpToken, 'new_mp_access_999');
    assert.equal(decryptSecret(mpGw.oauthRefreshTokenEnc || ''), 'new_mp_refresh_999');

    const pbkToken = await ensureFreshGatewayAccessToken(pbkGw);
    assert.equal(pbkToken, 'new_pbk_access_999');
    assert.equal(decryptSecret(pbkGw.oauthRefreshTokenEnc || ''), 'new_pbk_refresh_999');
    const conn = db.pagbankConnections.find((c) => c.id === 'pbk_refresh_test');
    assert.equal(decryptSecret(conn?.accessTokenEnc || ''), 'new_pbk_access_999');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('PagbankStrategy em produção lança erro explícito sem fallback para Sandbox quando qr_codes está ausente', async () => {
  const gateway = buildGateway({
    provider: 'PAGBANK',
    sandbox: false,
    oauthConnected: true,
    oauthAccessTokenEnc: encryptSecret('pbk_live_token'),
    oauthTokenExpiresAt: new Date(Date.now() + 86400_000).toISOString(),
  });
  const strategy = getPaymentGatewayStrategy('PAGBANK');
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('api.pagseguro.com/orders')) {
      return new Response(
        JSON.stringify({ id: 'ORDE_EMPTY_QR', qr_codes: [] }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    await assert.rejects(
      () =>
        strategy.gerarCobranca({
          gateway,
          amountCents: 3500,
          merchantName: 'TopGestor',
          description: 'Mensalidade',
        }),
      /código Pix Copia e Cola/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('sanitizeGateway calcula PRODUCTION_CONNECTED, TOKEN_EXPIRED e DISCONNECTED corretamente', async () => {
  const { sanitizeGateway } = await import('../routes.ts');
  const { initStore } = await import('../store.ts');
  await initStore();

  const demoPlaceholderGw = buildGateway({
    sandbox: false,
    active: true,
    apiKeyEnc: encryptSecret('APP_USR_SANDBOX_DEMO_KEY'),
  });
  assert.equal(sanitizeGateway(demoPlaceholderGw).connectionStatus, 'DISCONNECTED');
  assert.equal(sanitizeGateway(demoPlaceholderGw).connectionMode, 'NONE');

  const expiredWithoutRefresh = buildGateway({
    provider: 'MERCADO_PAGO',
    sandbox: false,
    active: true,
    apiKeyEnc: '',
    oauthConnected: true,
    oauthAccessTokenEnc: encryptSecret('expired_token'),
    oauthRefreshTokenEnc: '',
    oauthTokenExpiresAt: new Date(Date.now() - 60_000).toISOString(),
  });
  assert.equal(sanitizeGateway(expiredWithoutRefresh).connectionStatus, 'TOKEN_EXPIRED');

  const prodManual = buildGateway({
    sandbox: false,
    active: true,
    apiKeyEnc: encryptSecret('APP_USR-live-real-token-12345'),
  });
  assert.equal(sanitizeGateway(prodManual).connectionStatus, 'PRODUCTION_CONNECTED');
  assert.equal(sanitizeGateway(prodManual).connectionMode, 'MANUAL');
});

test('Simulação bloqueada sem auth, bloqueada em produção, e webhooks MP/PagBank validam API oficial antifraude', async () => {
  const express = (await import('express')).default;
  const http = await import('node:http');
  const { createApiRouter } = await import('../routes.ts');
  const { signAccessToken } = await import('../crypto.ts');
  const { getDb, initStore } = await import('../store.ts');

  await initStore();
  const db = getDb();
  const now = new Date().toISOString();
  const tenantId = 'tnt_golive_audit';
  const userId = 'usr_golive_audit';

  db.tenants = db.tenants.filter((t) => t.id !== tenantId);
  db.users = db.users.filter((u) => u.id !== userId);
  db.gateways = db.gateways.filter((g) => g.tenantId !== tenantId);
  db.pixCharges = db.pixCharges.filter((c) => c.tenantId !== tenantId);

  db.tenants.push({
    id: tenantId,
    name: 'GoLive Audit Workspace',
    slug: 'golive-audit',
    planType: 'PRO',
    maxServers: 5,
    maxClients: 100,
    subscriptionStatus: 'ACTIVE',
    expiresAt: new Date(Date.now() + 86400_000).toISOString(),
    createdAt: now,
  });
  db.users.push({
    id: userId,
    tenantId,
    name: 'Auditor',
    email: 'auditor@example.com',
    passwordHash: 'hash',
    role: 'TENANT_ADMIN',
    createdAt: now,
  });

  db.gateways.push(
    buildGateway({
      id: 'gtw_audit_mp',
      tenantId,
      provider: 'MERCADO_PAGO',
      sandbox: false,
      active: true,
      webhookSecretEnc: '',
      apiKeyEnc: encryptSecret('APP_USR_LIVE_MP_KEY'),
    }),
    buildGateway({
      id: 'gtw_audit_pbk',
      tenantId,
      provider: 'PAGBANK',
      sandbox: false,
      active: true,
      webhookSecretEnc: '',
      apiKeyEnc: encryptSecret('PBK_LIVE_KEY'),
    }),
  );

  db.pixCharges.push(
    {
      id: 'pix_audit_mp',
      tenantId,
      gatewayId: 'gtw_audit_mp',
      provider: 'MERCADO_PAGO',
      customerId: null,
      chargeToken: 'tok_audit_prod_mp',
      txid: 'CUS_MP_REAL_01',
      providerReferenceId: '9988776655',
      amountCents: 3500,
      brCode: '000201',
      qrCodeDataUrl: 'data:image/png;base64,abc',
      status: 'PENDING',
      sandbox: false,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      paidAt: null,
      createdAt: now,
    },
    {
      id: 'pix_audit_pbk',
      tenantId,
      gatewayId: 'gtw_audit_pbk',
      provider: 'PAGBANK',
      customerId: null,
      chargeToken: 'tok_audit_prod_pbk',
      txid: 'CUS_PBK_REAL_01',
      providerReferenceId: 'ORDE_LIVE_01',
      amountCents: 3500,
      brCode: '000201',
      qrCodeDataUrl: 'data:image/png;base64,abc',
      status: 'PENDING',
      sandbox: false,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      paidAt: null,
      createdAt: now,
    },
    {
      id: 'pix_audit_sandbox',
      tenantId,
      gatewayId: 'gtw_audit_mp',
      provider: 'MERCADO_PAGO',
      customerId: null,
      chargeToken: 'tok_audit_sbx',
      txid: 'SBX_01',
      amountCents: 3500,
      brCode: '000201',
      qrCodeDataUrl: 'data:image/png;base64,abc',
      status: 'PENDING',
      sandbox: true,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      paidAt: null,
      createdAt: now,
    },
  );

  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter());
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const jwt = signAccessToken({ id: userId, tenantId, role: 'TENANT_ADMIN', email: 'auditor@example.com' });

  const originalFetch = globalThis.fetch;
  const prevNodeEnv = process.env.NODE_ENV;
  let mpLiveStatus = 'pending';
  let pbkLiveStatus = 'WAITING';

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('api.mercadopago.com/v1/payments/9988776655')) {
      return new Response(
        JSON.stringify({ id: '9988776655', external_reference: 'CUS_MP_REAL_01', status: mpLiveStatus }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('api.pagseguro.com/orders/ORDE_LIVE_01')) {
      return new Response(
        JSON.stringify({
          id: 'ORDE_LIVE_01',
          reference_id: 'CUS_PBK_REAL_01',
          charges: [{ id: 'CHAR_1', status: pbkLiveStatus }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    // 1. Simulation requires Bearer auth (401 for unauthenticated public visitors)
    const unauthSim = await originalFetch(`${baseUrl}/api/public/pay/tok_audit_sbx/simulate`, {
      method: 'POST',
    });
    assert.equal(unauthSim.status, 401);

    // 2. Simulation rejects production charges (403)
    const prodSim = await originalFetch(`${baseUrl}/api/public/pay/tok_audit_prod_mp/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}` },
    });
    assert.equal(prodSim.status, 403);

    // 3. Simulation rejects even sandbox charges when NODE_ENV === 'production'
    process.env.NODE_ENV = 'production';
    const envProdSim = await originalFetch(`${baseUrl}/api/public/pay/tok_audit_sbx/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}` },
    });
    assert.equal(envProdSim.status, 403);
    process.env.NODE_ENV = prevNodeEnv;

    // 4. Forged webhook with status: 'PAID' does NOT reconcile while MP API says 'pending'
    const forgedMp = await originalFetch(`${baseUrl}/api/webhook/mercadopago?tenant_id=${tenantId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ txid: 'CUS_MP_REAL_01', status: 'PAID' }),
    });
    const forgedMpJson = (await forgedMp.json()) as { reconciled: boolean; status?: string };
    assert.equal(forgedMpJson.reconciled, false);
    assert.equal(db.pixCharges.find((c) => c.id === 'pix_audit_mp')?.status, 'PENDING');

    // 5. Real MP approval reconciles properly
    mpLiveStatus = 'approved';
    const realMp = await originalFetch(`${baseUrl}/api/webhook/mercadopago?tenant_id=${tenantId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'payment', data: { id: '9988776655' } }),
    });
    const realMpJson = (await realMp.json()) as { reconciled: boolean; status?: string };
    assert.equal(realMpJson.reconciled, true);
    assert.equal(db.pixCharges.find((c) => c.id === 'pix_audit_mp')?.status, 'PAID');

    // 6. Forged PagBank webhook with status: 'PAID' does NOT reconcile while PagBank API says 'WAITING'
    const forgedPbk = await originalFetch(`${baseUrl}/api/webhook/pagbank?tenant_id=${tenantId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reference_id: 'CUS_PBK_REAL_01', charges: [{ status: 'PAID' }] }),
    });
    const forgedPbkJson = (await forgedPbk.json()) as { reconciled: boolean };
    assert.equal(forgedPbkJson.reconciled, false);
    assert.equal(db.pixCharges.find((c) => c.id === 'pix_audit_pbk')?.status, 'PENDING');

    // 7. Real PagBank PAID reconciles properly
    pbkLiveStatus = 'PAID';
    const realPbk = await originalFetch(`${baseUrl}/api/webhook/pagbank?tenant_id=${tenantId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'ORDE_LIVE_01', reference_id: 'CUS_PBK_REAL_01' }),
    });
    const realPbkJson = (await realPbk.json()) as { reconciled: boolean };
    assert.equal(realPbkJson.reconciled, true);
    assert.equal(db.pixCharges.find((c) => c.id === 'pix_audit_pbk')?.status, 'PAID');
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('MercadoPagoStrategy em produção envia Bearer APP_USR sem x-test-scope, bloqueia TEST- e sanitiza payer.email contra auto-pagamento', async () => {
  const { resolveMercadoPagoPayerEmail } = await import('./PaymentGatewayStrategy.ts');
  const strategy = getPaymentGatewayStrategy('MERCADO_PAGO');

  // 1. Unit checks for resolveMercadoPagoPayerEmail
  assert.equal(
    resolveMercadoPagoPayerEmail({
      customerEmail: '',
      customerPhone: '5511999887766',
      txid: 'MP01',
      merchantEmail: 'dono@loja.com',
    }),
    'cliente_5511999887766@pagamentos.topgestor.app',
  );
  assert.equal(
    resolveMercadoPagoPayerEmail({
      customerEmail: 'DONO@LOJA.COM',
      customerPhone: '+55 (71) 98888-1122',
      txid: 'MP02',
      merchantEmail: 'dono@loja.com',
    }),
    'cliente_5571988881122@pagamentos.topgestor.app',
  );
  assert.equal(
    resolveMercadoPagoPayerEmail({
      customerEmail: 'comprador@gmail.com',
      customerPhone: '5511999887766',
      txid: 'MP03',
      merchantEmail: 'dono@loja.com',
    }),
    'comprador@gmail.com',
  );

  // 2. Reject TEST- sandbox credentials in production mode
  const testTokenGw = buildGateway({
    provider: 'MERCADO_PAGO',
    sandbox: false,
    apiKeyEnc: encryptSecret('TEST-1234567890-sandbox'),
  });
  await assert.rejects(
    () =>
      strategy.gerarCobranca({
        gateway: testTokenGw,
        amountCents: 3500,
        merchantName: 'TopGestor',
        description: 'Renovação',
      }),
    /Credencial de teste/,
  );

  // 3. Verify live POST /v1/payments has no x-test-scope, uses APP_USR token, and avoids self-payment email
  const prodGw = buildGateway({
    provider: 'MERCADO_PAGO',
    sandbox: false,
    oauthConnected: true,
    oauthAccessTokenEnc: encryptSecret('APP_USR-live-prod-token-abc'),
    oauthTokenExpiresAt: new Date(Date.now() + 86400_000).toISOString(),
    oauthUserEmail: 'vendedor@topgestor.app',
  });

  const capturedRequests: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === 'https://api.mercadopago.com/v1/payments') {
      const hdrs = (init?.headers || {}) as Record<string, string>;
      const parsedBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      capturedRequests.push({ headers: hdrs, body: parsedBody });
      return new Response(
        JSON.stringify({
          id: 123456789,
          point_of_interaction: {
            transaction_data: {
              qr_code: '00020126580014br.gov.bcb.pix0136real-mp-qr-code-123456',
            },
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const res = await strategy.gerarCobranca({
      gateway: prodGw,
      amountCents: 3500,
      merchantName: 'TopGestor',
      description: 'Mensalidade',
      customerName: 'Dono Teste',
      customerEmail: 'vendedor@topgestor.app',
      customerPhone: '5571999990000',
      customerId: 'cus_123',
    });

    assert.equal(res.liveApiCalled, true);
    assert.equal(capturedRequests.length, 1);
    const reqSent = capturedRequests[0];
    assert.equal(reqSent.headers.Authorization, 'Bearer APP_USR-live-prod-token-abc');
    assert.equal(reqSent.headers['x-test-scope'], undefined);
    assert.equal(reqSent.headers['X-Test-Scope'], undefined);
    const payer = reqSent.body.payer as { email: string; first_name: string };
    assert.equal(payer.email, 'cliente_5571999990000@pagamentos.topgestor.app');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
