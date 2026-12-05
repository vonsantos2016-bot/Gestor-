import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AdvancedAiPanelAdapter,
  checkRamForHeadlessBrowser,
  runAdvancedCascadeConnection,
} from './advancedPanelEngine.ts';
import { getPanelAdapter } from './adapters/PanelAdapter.ts';
import { decryptSecret, encryptSecret } from './crypto.ts';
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

test('Estágio 1 bloqueado por Cloudflare/403 escala para Estágio 2 respeitando trava de RAM ou fallback seguro', async () => {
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
    assert.ok(res.stage === 'RAM_GUARD' || res.stage === 'FAILED');
    assert.ok(res.ramStatus);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
