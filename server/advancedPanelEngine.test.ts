import assert from 'node:assert/strict';
import test from 'node:test';
import { executeServerQuickTest, resolveTrialCandidateServers } from './quickTestService.ts';
import {
  buildRemoteBrowserWsCandidates,
  connectAndLearn,
  runAdvancedCascadeConnection,
} from './advancedPanelEngine.ts';
import { processWhatsappChatbotMessage } from './chatbot.ts';
import { encryptSecret } from './crypto.ts';
import { ensureTenantWhatsappConfig, getDb } from './store.ts';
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

function newId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

test('resolveTrialCandidateServers prioriza servidores ONLINE/CONNECTED do tenant e ignora outros tenants', () => {
  const db = getDb();
  const tenantId = newId('tnt');
  const otherTenantId = newId('tnt');
  const now = new Date().toISOString();

  const offlineSrv = makeAdvancedServer({
    id: newId('srv'),
    tenantId,
    name: 'Offline First',
    connectionMode: 'STANDARD',
    status: 'OFFLINE',
    createdAt: now,
    updatedAt: now,
  });
  const connectedAdvSrv = makeAdvancedServer({
    id: newId('srv'),
    tenantId,
    name: 'Connected Advanced',
    connectionMode: 'ADVANCED_AI',
    status: 'CONNECTED',
    createdAt: now,
    updatedAt: now,
  });
  const onlineStdSrv = makeAdvancedServer({
    id: newId('srv'),
    tenantId,
    name: 'Online Standard',
    connectionMode: 'STANDARD',
    status: 'ONLINE',
    createdAt: now,
    updatedAt: now,
  });
  const otherTenantSrv = makeAdvancedServer({
    id: newId('srv'),
    tenantId: otherTenantId,
    name: 'Other Tenant',
    status: 'ONLINE',
    createdAt: now,
    updatedAt: now,
  });

  db.servers.push(offlineSrv, connectedAdvSrv, onlineStdSrv, otherTenantSrv);
  try {
    const ordered = resolveTrialCandidateServers(tenantId);
    assert.equal(ordered[0].id, onlineStdSrv.id);
    assert.equal(ordered[1].id, connectedAdvSrv.id);
    assert.ok(!ordered.some((s: any) => s.tenantId === otherTenantId));
  } finally {
    db.servers = db.servers.filter(
      (s: any) => s.tenantId !== tenantId && s.tenantId !== otherTenantId,
    );
  }
});

test('Opção 3 do Chatbot executa o mesmo serviço de Teste Rápido (Modo Padrão CONNECTED/ONLINE) com pacote e bloqueio de 30 dias', async () => {
  const db = getDb();
  const tenantId = newId('tnt');
  const now = new Date().toISOString();
  const originalFetch = globalThis.fetch;

  db.tenants.push({
    id: tenantId,
    name: 'Tenant Trial Test',
    slug: `slug_${tenantId}`,
    planType: 'PRO',
    maxServers: 5,
    maxClients: 500,
    subscriptionStatus: 'ACTIVE',
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    createdAt: now,
  });

  const wpp = ensureTenantWhatsappConfig(tenantId);
  wpp.botTrialActionName = 'create_test';
  wpp.botTrialPackageId = 'PKG_4H';
  wpp.botTrialBlockDays = 30;
  wpp.botOption3Trial = {
    text: 'Teste: {{usuario}} | {{senha}} | {{url}} | {{dns}} | {{validade}}',
    mediaType: 'text',
  };

  const offlineFirst = makeAdvancedServer({
    id: newId('srv'),
    tenantId,
    name: 'Servidor Offline Antigo',
    connectionMode: 'STANDARD',
    integrationMode: 'REST_API',
    status: 'OFFLINE',
    url: 'https://93.184.216.34/offline',
  });

  const activeStdServer = makeAdvancedServer({
    id: newId('srv'),
    tenantId,
    name: 'Painel Padrão Conectado',
    type: 'CUSTOM',
    connectionMode: 'STANDARD',
    integrationMode: 'REST_API',
    status: 'CONNECTED',
    url: 'https://93.184.216.34/manager-api',
    credentials: {
      usernameEnc: encryptSecret('revenda'),
      passwordEnc: encryptSecret('segredo'),
      apiKeyEnc: encryptSecret('api_key_teste'),
      proxyEnc: '',
    },
  });

  db.servers.push(offlineFirst, activeStdServer);

  let seenPackageId = '';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const bodyText = String(init?.body || '');
    if (url.includes('/manager-api') && (url.includes('create_test') || bodyText.includes('create_test'))) {
      if (bodyText.includes('PKG_4H') || url.includes('PKG_4H')) {
        seenPackageId = 'PKG_4H';
      }
      return new Response(
        JSON.stringify({
          success: true,
          username: 'teste_bot_99',
          password: 'pass_bot_99',
          dns: 'https://tv.painelpadrao.com',
          expires_at: '2026-12-05T12:00:00.000Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  try {
    const btnRes = await executeServerQuickTest(activeStdServer);
    assert.equal(btnRes.ok, true);
    assert.equal(btnRes.username, 'teste_bot_99');

    const botRes = await processWhatsappChatbotMessage({
      tenantId,
      remoteJid: '5571988887777@s.whatsapp.net',
      incomingText: '3',
    });
    assert.equal(botRes.action, 'FREE_TRIAL');
    assert.equal(seenPackageId, 'PKG_4H');
    assert.ok(botRes.replyText?.includes('teste_bot_99'));
    assert.ok(botRes.replyText?.includes('pass_bot_99'));
    assert.ok(botRes.replyText?.includes('https://tv.painelpadrao.com'));
    assert.ok(!botRes.replyText?.includes('{{validade}}'));

    const blockedRes = await processWhatsappChatbotMessage({
      tenantId,
      remoteJid: '5571988887777@s.whatsapp.net',
      incomingText: '3',
    });
    assert.equal(blockedRes.action, 'FREE_TRIAL');
    assert.ok(blockedRes.replyText?.includes('30 dias'));
  } finally {
    globalThis.fetch = originalFetch;
    db.servers = db.servers.filter((s) => s.tenantId !== tenantId);
    db.whatsappConfigs = db.whatsappConfigs.filter((w) => w.tenantId !== tenantId);
    db.whatsappBotSessions = db.whatsappBotSessions.filter((s) => s.tenantId !== tenantId);
    db.logs = db.logs.filter((l) => l.tenantId !== tenantId);
    db.tenants = db.tenants.filter((t) => t.id !== tenantId);
  }
});

test('Opção 3 usa fallback inteligente em ADVANCED_AI e nunca vaza erros técnicos ao cliente quando falha', async () => {
  const db = getDb();
  const tenantId = newId('tnt');
  const now = new Date().toISOString();
  const originalFetch = globalThis.fetch;

  db.tenants.push({
    id: tenantId,
    name: 'Tenant Adv Trial',
    slug: `slug_${tenantId}`,
    planType: 'PRO',
    maxServers: 5,
    maxClients: 500,
    subscriptionStatus: 'ACTIVE',
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    createdAt: now,
  });
  ensureTenantWhatsappConfig(tenantId);

  const advServer = makeAdvancedServer({
    id: newId('srv'),
    tenantId,
    name: 'Painel Avançado',
    connectionMode: 'ADVANCED_AI',
    status: 'CONNECTED',
    url: 'https://93.184.216.34',
    advancedSessionEnc: encryptSecret(
      JSON.stringify({
        cookies: [{ name: 'sid', value: 'adv_1' }],
        cookieHeader: 'sid=adv_1',
        origin: 'https://93.184.216.34',
        updatedAt: now,
      }),
    ),
    learnedRecipeEnc: encryptSecret(
      JSON.stringify({
        stageSource: 'STAGE_2_BROWSER_AI',
        authMethod: 'COOKIE_SESSION',
        loginUrl: 'https://93.184.216.34/login',
        loginMethod: 'POST',
        createTestEndpoint: 'https://93.184.216.34/api/tests',
        updatedAt: now,
      }),
    ),
  });
  db.servers.push(advServer);

  globalThis.fetch = (async () =>
    new Response('Internal Stack Trace Error 500 at /var/www/panel.php', {
      status: 500,
    })) as typeof fetch;

  try {
    const res = await processWhatsappChatbotMessage({
      tenantId,
      remoteJid: '5571977776666@s.whatsapp.net',
      incomingText: '3',
    });
    assert.equal(res.action, 'FREE_TRIAL');
    assert.ok(res.replyText?.includes('Digite *0* para falar com um atendente'));
    assert.ok(!res.replyText?.includes('500'));
    assert.ok(!res.replyText?.includes('Stack Trace'));
    assert.ok(!res.replyText?.includes('/var/www'));
  } finally {
    globalThis.fetch = originalFetch;
    db.servers = db.servers.filter((s) => s.tenantId !== tenantId);
    db.whatsappConfigs = db.whatsappConfigs.filter((w) => w.tenantId !== tenantId);
    db.whatsappBotSessions = db.whatsappBotSessions.filter((s) => s.tenantId !== tenantId);
    db.logs = db.logs.filter((l) => l.tenantId !== tenantId);
    db.tenants = db.tenants.filter((t) => t.id !== tenantId);
  }
});

test('buildRemoteBrowserWsCandidates prioriza /chromium em endpoints do browserless.io', () => {
  const candidates = buildRemoteBrowserWsCandidates('wss://production-sfo.browserless.io?token=abc_123');
  assert.equal(candidates[0], 'wss://production-sfo.browserless.io/chromium?token=abc_123');
  assert.ok(candidates.includes('wss://production-sfo.browserless.io/?token=abc_123'));

  const explicit = buildRemoteBrowserWsCandidates('wss://production-sfo.browserless.io/chromium?token=abc_123');
  assert.equal(explicit[0], 'wss://production-sfo.browserless.io/chromium?token=abc_123');
});

test('runAdvancedCascadeConnection escala para Estágio 2 em HTTP 403 e expõe erro real do WebSocket remoto sem mascarar com 403', async () => {
  const db = getDb();
  const tenantId = newId('tnt');
  const now = new Date().toISOString();
  const originalFetch = globalThis.fetch;

  // Mock fetch to simulate Cloudflare 403 on landing page
  globalThis.fetch = (async () => {
    return new Response('<html><head><title>Attention Required! | Cloudflare</title></head><body>cf-browser-verification</body></html>', {
      status: 403,
      headers: { 'cf-ray': 'ray_123456', server: 'cloudflare' },
    });
  }) as typeof fetch;

  const server = makeAdvancedServer({
    id: newId('srv'),
    tenantId,
    name: 'Fuzil Teste',
    url: 'https://93.184.216.34',
    connectionMode: 'ADVANCED_AI',
    status: 'CONNECTING',
    credentials: {
      usernameEnc: encryptSecret('operador_teste'),
      passwordEnc: encryptSecret('senha_123'),
      apiKeyEnc: '',
      proxyEnc: '',
      remoteBrowserWsEnc: encryptSecret('wss://production-sfo.browserless.io/chromium?token=bad_token_test'),
    },
    createdAt: now,
    updatedAt: now,
  });
  db.servers.push(server);

  try {
    const result = await runAdvancedCascadeConnection(server, { forceRefresh: true });
    assert.equal(result.ok, false);
    // Should NOT be masked as generic Cloudflare 403 guidance when remote browser fails with auth/WS error
    assert.ok(
      result.message.includes('Token inválido') ||
      result.message.includes('plano Enterprise') ||
      result.message.includes('Falha ao conectar no navegador remoto') ||
      result.message.includes('WebSocket') ||
      result.message.includes('Timeout'),
      `Esperado erro real de conexão WebSocket, mas recebeu: "${result.message}"`,
    );
    assert.ok(
      result.stageLabel.includes('Browser Remoto') ||
      result.stageLabel.includes('Estágio 2') ||
      result.stageLabel.includes('WebSocket'),
      `Esperado rótulo do Estágio 2, mas recebeu: "${result.stageLabel}"`,
    );
  } finally {
    globalThis.fetch = originalFetch;
    db.servers = db.servers.filter((s) => s.id !== server.id);
  }
});

test('connectAndLearn executa o fluxo síncrono, atualiza status do servidor e retorna latência > 0ms', async () => {
  const db = getDb();
  const tenantId = newId('tnt');
  const now = new Date().toISOString();
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async () => {
    return new Response('<html><head><title>Attention Required! | Cloudflare</title></head><body>cf-browser-verification</body></html>', {
      status: 403,
      headers: { 'cf-ray': 'ray_123456', server: 'cloudflare' },
    });
  }) as typeof fetch;

  const server = makeAdvancedServer({
    id: newId('srv'),
    tenantId,
    name: 'Power Teste',
    url: 'https://93.184.216.34',
    connectionMode: 'ADVANCED_AI',
    status: 'UNVERIFIED',
    credentials: {
      usernameEnc: encryptSecret('operador_power'),
      passwordEnc: encryptSecret('senha_power_123'),
      apiKeyEnc: '',
      proxyEnc: '',
      remoteBrowserWsEnc: encryptSecret('wss://production-sfo.browserless.io/chromium?token=bad_token_test'),
    },
    createdAt: now,
    updatedAt: now,
  });
  db.servers.push(server);

  try {
    const result = await connectAndLearn(server, tenantId, { forceRefresh: true });
    assert.ok(typeof result.latencyMs === 'number');
    assert.ok(result.latencyMs >= 1, `Latência deve ser >= 1ms, obteve: ${result.latencyMs}`);
    assert.equal(server.status, 'ERROR');
    assert.equal(server.lastLatencyMs, result.latencyMs);
    assert.ok((server.lastStageSummary?.length ?? 0) > 0);
  } finally {
    globalThis.fetch = originalFetch;
    db.servers = db.servers.filter((s) => s.id !== server.id);
  }
});

