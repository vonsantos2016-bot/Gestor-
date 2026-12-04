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

  db.pagbankConnections = db.pagbankConnections || [];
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

