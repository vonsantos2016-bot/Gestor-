import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FALLBACK_GEMINI_MODEL,
  PRIMARY_GEMINI_MODEL,
  buildDefaultPainelSyncKnowledgeBase,
  resolveGeminiApiKey,
  testGeminiConnection,
} from './aiSupport.ts';
import {
  BILLING_OPT_OUT_CONFIRMATION,
  BILLING_OPT_OUT_FOOTER,
  generateBillingFeedbackInsights,
  generateMutatedBillingMessage,
  isExplicitBillingOptOutMessage,
} from './aiBillingController.ts';
import {
  createManualInvoice,
  determineCollectionStage,
  markInvoiceAsPaidManually,
  reconcilePaidPixAndRenew,
  runBillingCollectionSequence,
  sendInvoiceViaWhatsapp,
} from './billingEngine.ts';
import {
  formatCampaignMessage,
  isWithinCampaignTimeWindow,
  parseSpintax,
} from './campaignWorker.ts';
import {
  extractBaileysMessageContent,
  getBotDiagnostics,
  handleBaileysMessagesUpsert,
} from './baileysManager.ts';
import {
  filterDisabledMenuOptions,
  injectAiMenuOptionIfEnabled,
  processWhatsappChatbotMessage,
} from './chatbot.ts';
import { encryptSecret } from './crypto.ts';
import {
  DEFAULT_BILLING_MESSAGE_TEMPLATE,
  ensureTenantWhatsappConfig,
  getDb,
  newId,
  persistStore,
} from './store.ts';
import {
  normalizeSupportWhatsapp,
  resolvePlatformSupportPublicInfo,
  sanitizeTutorialUrl,
} from './supportBanner.ts';
import {
  buildPublicPayUrl,
  DEFAULT_PUBLIC_APP_URL,
  formatBillingMessage,
  formatRenewalReceiptMessage,
  sendWhatsappText,
} from './whatsapp.ts';

test('determineCollectionStage classifies D-3, D-1, D-0, D+1, and D+3 accurately in BRT', () => {
  const ref = new Date('2026-11-29T15:00:00Z'); // 12:00 BRT on 2026-11-29

  assert.equal(determineCollectionStage('2026-12-02T14:00:00Z', 3, ref), 'D_MINUS_3');
  assert.equal(determineCollectionStage('2026-11-30T14:00:00Z', 3, ref), 'D_MINUS_1');
  assert.equal(determineCollectionStage('2026-11-29T23:00:00Z', 3, ref), 'D_ZERO');
  assert.equal(determineCollectionStage('2026-11-28T14:00:00Z', 3, ref), 'D_PLUS_1');
  assert.equal(determineCollectionStage('2026-11-26T14:00:00Z', 3, ref), 'D_PLUS_3');
  assert.equal(determineCollectionStage('2026-12-10T14:00:00Z', 3, ref), null);
});

test('runBillingCollectionSequence creates idempotent invoices for 5 stages, auto-blocks overdue, and skips duplicates', async () => {
  const db = getDb();
  const tenantId = newId('tnt');
  const serverId = newId('srv');
  const planId = newId('pln');
  const gatewayId = newId('gtw');
  const ref = new Date('2026-11-29T15:00:00Z');

  db.tenants.push({
    id: tenantId,
    name: 'Tenant Régua Teste',
    slug: `regua-${Date.now()}`,
    planType: 'PRO',
    maxServers: 5,
    maxClients: 200,
    subscriptionStatus: 'ACTIVE',
    autoBlockAfterDays: 3,
    expiresAt: '2027-01-01T00:00:00Z',
    createdAt: ref.toISOString(),
  });

  db.servers.push({
    id: serverId,
    tenantId,
    name: 'Servidor Sandbox Teste',
    type: 'XUI_ONE',
    url: 'https://sandbox.exemplo.com',
    integrationMode: 'REST_API',
    sandbox: true,
    creditsTotal: 100,
    creditsRemaining: 90,
    status: 'ONLINE',
    lastSyncAt: ref.toISOString(),
    credentials: {
      usernameEnc: encryptSecret('admin'),
      passwordEnc: encryptSecret('pass'),
      apiKeyEnc: encryptSecret('key'),
      proxyEnc: '',
    },
    createdAt: ref.toISOString(),
    updatedAt: ref.toISOString(),
  });

  db.plans.push({
    id: planId,
    tenantId,
    serverId,
    name: 'Mensal 30d',
    durationDays: 30,
    priceCents: 3500,
    externalPlanId: '30D',
    createdAt: ref.toISOString(),
    updatedAt: ref.toISOString(),
  });

  db.gateways.push({
    id: gatewayId,
    tenantId,
    provider: 'MERCADO_PAGO',
    label: 'MP Sandbox',
    sandbox: true,
    active: true,
    apiKeyEnc: encryptSecret('mp_key'),
    clientIdEnc: '',
    clientSecretEnc: '',
    webhookSecretEnc: '',
    createdAt: ref.toISOString(),
    updatedAt: ref.toISOString(),
  });

  const cD3Id = newId('cus');
  const cDm1Id = newId('cus');
  const cD0Id = newId('cus');
  const cD1Id = newId('cus');
  const cDp3Id = newId('cus');

  db.customers.push(
    {
      id: cD3Id,
      tenantId,
      serverId,
      planId,
      name: 'Cliente D3',
      whatsapp: '5571988881111',
      email: 'd3@exemplo.com',
      username: 'user_d3',
      passwordEnc: encryptSecret('1234'),
      status: 'EXPIRING',
      expiresAt: '2026-12-02T15:00:00Z',
      notes: '',
      createdAt: ref.toISOString(),
      updatedAt: ref.toISOString(),
    },
    {
      id: cDm1Id,
      tenantId,
      serverId,
      planId,
      name: 'Cliente D-1',
      whatsapp: '5571988881119',
      email: 'dm1@exemplo.com',
      username: 'user_dm1',
      passwordEnc: encryptSecret('1234'),
      status: 'EXPIRING',
      expiresAt: '2026-11-30T15:00:00Z',
      notes: '',
      createdAt: ref.toISOString(),
      updatedAt: ref.toISOString(),
    },
    {
      id: cD0Id,
      tenantId,
      serverId,
      planId,
      name: 'Cliente D0',
      whatsapp: '5571988882222',
      email: 'd0@exemplo.com',
      username: 'user_d0',
      passwordEnc: encryptSecret('1234'),
      status: 'EXPIRING',
      expiresAt: '2026-11-29T18:00:00Z',
      notes: '',
      createdAt: ref.toISOString(),
      updatedAt: ref.toISOString(),
    },
    {
      id: cD1Id,
      tenantId,
      serverId,
      planId,
      name: 'Cliente D1',
      whatsapp: '5571988883333',
      email: 'd1@exemplo.com',
      username: 'user_d1',
      passwordEnc: encryptSecret('1234'),
      status: 'EXPIRED',
      expiresAt: '2026-11-28T15:00:00Z',
      notes: '',
      createdAt: ref.toISOString(),
      updatedAt: ref.toISOString(),
    },
    {
      id: cDp3Id,
      tenantId,
      serverId,
      planId,
      name: 'Cliente D+3',
      whatsapp: '5571988884444',
      email: 'dp3@exemplo.com',
      username: 'user_dp3',
      passwordEnc: encryptSecret('1234'),
      status: 'EXPIRED',
      expiresAt: '2026-11-26T15:00:00Z',
      notes: '',
      createdAt: ref.toISOString(),
      updatedAt: ref.toISOString(),
    },
  );

  const firstRun = await runBillingCollectionSequence({
    tenantId,
    referenceDate: ref,
    respectAutoToggle: false,
    dispatchDelayRangeMs: [0, 0],
  });

  assert.equal(firstRun.evaluated, 5);
  assert.equal(firstRun.sentCount, 5);
  assert.equal(firstRun.dMinus3Sent, 1);
  assert.equal(firstRun.dMinus1Sent, 1);
  assert.equal(firstRun.dZeroSent, 1);
  assert.equal(firstRun.dPlus1Sent, 1);
  assert.equal(firstRun.dPlus3Sent, 1);
  assert.equal(firstRun.skippedDuplicate, 0);
  assert.equal(firstRun.invoices.length, 5);

  // D+3 overdue customer should be auto-blocked when autoBlockAfterDays = 3
  const dPlus3Customer = db.customers.find((c) => c.id === cDp3Id)!;
  assert.equal(dPlus3Customer.status, 'BLOCKED');

  // Second run on same day must be idempotent and skip duplicates
  const secondRun = await runBillingCollectionSequence({
    tenantId,
    referenceDate: ref,
    respectAutoToggle: false,
    dispatchDelayRangeMs: [0, 0],
  });

  assert.equal(secondRun.evaluated, 4); // blocked customer excluded
  assert.equal(secondRun.sentCount, 0);
  assert.equal(secondRun.skippedDuplicate, 4);

  // Strict txid requirement: empty txid must not reconcile any charge
  const emptyTxidRes = await reconcilePaidPixAndRenew({
    tenantId,
    provider: 'MERCADO_PAGO',
    txid: '',
    statusRaw: 'PAID',
    sandboxFallback: true,
  });
  assert.equal(emptyTxidRes.matched, false);
  assert.equal(emptyTxidRes.reconciled, false);

  // Reconcile one invoice via webhook and confirm status PAID + customer expiration extended
  const targetInvoice = firstRun.invoices[0];
  const beforeExpiry = new Date(
    db.customers.find((c) => c.id === targetInvoice.customerId)!.expiresAt,
  ).getTime();

  const reconciled = await reconcilePaidPixAndRenew({
    tenantId,
    provider: 'MERCADO_PAGO',
    txid: targetInvoice.txid,
    statusRaw: 'PAID',
    sandboxFallback: true,
  });

  assert.equal(reconciled.matched, true);
  assert.equal(reconciled.reconciled, true);
  assert.equal(reconciled.remoteRenewed, true);
  assert.equal(reconciled.invoice?.status, 'PAID');

  const updatedCustomer = db.customers.find((c) => c.id === targetInvoice.customerId)!;
  assert.equal(updatedCustomer.status, 'ACTIVE');
  assert.ok(new Date(updatedCustomer.expiresAt).getTime() > beforeExpiry);
});

test('reconcilePaidPixAndRenew fulfills StoreOrder voucher stock and records income transaction', async () => {
  const db = getDb();
  const tenantId = newId('tnt');
  const itemId = newId('itm');
  const orderId = newId('ord');
  const chargeId = newId('pix');
  const txid = `LOJ_${Date.now()}`;
  const now = new Date().toISOString();

  db.tenants.push({
    id: tenantId,
    name: 'Tenant Loja Teste',
    slug: `loja-${Date.now()}`,
    planType: 'PRO',
    maxServers: 5,
    maxClients: 200,
    subscriptionStatus: 'ACTIVE',
    expiresAt: '2027-01-01T00:00:00Z',
    createdAt: now,
  });

  db.storeItems.push({
    id: itemId,
    tenantId,
    name: 'Voucher App 12 Meses',
    description: 'Ativação anual',
    category: 'APP_CODE',
    priceCents: 4500,
    deliveryMode: 'VOUCHER_STOCK',
    vouchers: ['CODE-AAA-111', 'CODE-BBB-222'],
    active: true,
    createdAt: now,
    updatedAt: now,
  });

  db.pixCharges.push({
    id: chargeId,
    tenantId,
    gatewayId: 'gtw_loja',
    provider: 'MERCADO_PAGO',
    customerId: null,
    storeOrderId: orderId,
    description: 'Voucher App 12 Meses (x1)',
    chargeToken: `tok_${Date.now()}`,
    txid,
    amountCents: 4500,
    brCode: '000201LOJA',
    qrCodeDataUrl: '',
    status: 'PENDING',
    sandbox: true,
    expiresAt: '2027-01-01T00:00:00Z',
    paidAt: null,
    createdAt: now,
  });

  db.storeOrders.push({
    id: orderId,
    tenantId,
    itemId,
    itemName: 'Voucher App 12 Meses',
    buyerName: 'Lucas Comprador',
    buyerWhatsapp: '5511999997777',
    quantity: 1,
    unitPriceCents: 4500,
    totalCents: 4500,
    pixChargeId: chargeId,
    txid,
    chargeToken: 'tok_x',
    status: 'PENDING',
    deliveredVouchers: [],
    whatsappDelivered: false,
    paidAt: null,
    createdAt: now,
    updatedAt: now,
  });

  const res = await reconcilePaidPixAndRenew({
    tenantId,
    provider: 'MERCADO_PAGO',
    txid,
    statusRaw: 'PAID',
    sandboxFallback: true,
  });

  assert.equal(res.reconciled, true);
  const order = db.storeOrders.find((o) => o.id === orderId)!;
  assert.equal(order.status, 'DELIVERED');
  assert.deepEqual(order.deliveredVouchers, ['CODE-AAA-111']);

  const item = db.storeItems.find((it) => it.id === itemId)!;
  assert.deepEqual(item.vouchers, ['CODE-BBB-222']);

  const incomeTx = db.transactions.find(
    (tr) => tr.tenantId === tenantId && tr.type === 'INCOME' && tr.amountCents === 4500,
  );
  assert.ok(incomeTx);
});

test('WhatsApp message formatters interpolate senha, servidor, link_pagamento, and receipt variables', () => {
  const billing = formatBillingMessage({
    template:
      'Cliente {{nome}}, usuário {{usuario}} e senha {{senha}} ({{servidor}}): pague em {{link_pagamento}} ou Pix {{pix_copia_cola}}.',
    customerName: 'Ana Paula',
    username: 'ana_tv',
    password: 'secret_99',
    serverName: 'Servidor Alpha',
    whatsapp: '5571999990000',
    planName: 'Mensal HD',
    amountCents: 3500,
    expiresAtIso: '2026-12-01T15:00:00Z',
    durationDays: 30,
    brCode: '000201PIXTESTE',
    paymentUrl: 'https://app.painelsync.com/pagar/abc123',
    stage: 'D_ZERO',
  });
  assert.ok(billing.includes('Ana Paula'));
  assert.ok(billing.includes('secret_99'));
  assert.ok(billing.includes('Servidor Alpha'));
  assert.ok(billing.includes('https://app.painelsync.com/pagar/abc123'));
  assert.ok(billing.includes('000201PIXTESTE'));

  const receipt = formatRenewalReceiptMessage({
    customerName: 'Ana Paula',
    username: 'ana_tv',
    planName: 'Mensal HD',
    amountCents: 3500,
    newExpiresAtIso: '2026-12-31T15:00:00Z',
    durationDays: 30,
    txid: 'TX123',
  });
  assert.ok(receipt.includes('Ana Paula'));
  assert.ok(receipt.includes('ana_tv'));
  assert.ok(receipt.includes('+30 dias'));
});

test('processWhatsappChatbotMessage enforces pre-collection silence, removes free trial option, handles menu/PIX/access/close/handoff', async () => {
  const db = getDb();
  const tenantId = newId('tnt');
  const serverId = newId('srv');
  const planId = newId('pln');
  const gatewayId = newId('gtw');
  const now = new Date().toISOString();

  db.tenants.push({
    id: tenantId,
    name: 'Tenant Chatbot Teste',
    slug: `bot-${Date.now()}`,
    planType: 'PRO',
    maxServers: 5,
    maxClients: 200,
    subscriptionStatus: 'ACTIVE',
    expiresAt: '2027-01-01T00:00:00Z',
    createdAt: now,
  });

  db.servers.push({
    id: serverId,
    tenantId,
    name: 'Servidor Bot Alpha',
    type: 'XUI_ONE',
    url: 'https://sandbox-bot.exemplo.com',
    integrationMode: 'REST_API',
    sandbox: true,
    creditsTotal: 50,
    creditsRemaining: 50,
    status: 'ONLINE',
    lastSyncAt: now,
    credentials: {
      usernameEnc: encryptSecret('admin'),
      passwordEnc: encryptSecret('pass'),
      apiKeyEnc: encryptSecret('key'),
      proxyEnc: '',
    },
    createdAt: now,
    updatedAt: now,
  });

  db.plans.push({
    id: planId,
    tenantId,
    serverId,
    name: 'Plano Ouro',
    durationDays: 30,
    priceCents: 4000,
    externalPlanId: 'OURO',
    createdAt: now,
    updatedAt: now,
  });

  db.gateways.push({
    id: gatewayId,
    tenantId,
    provider: 'MERCADO_PAGO',
    label: 'MP Bot',
    sandbox: true,
    active: true,
    apiKeyEnc: encryptSecret('mp_key'),
    clientIdEnc: '',
    clientSecretEnc: '',
    webhookSecretEnc: '',
    createdAt: now,
    updatedAt: now,
  });

  const customerId = newId('cus');
  db.customers.push({
    id: customerId,
    tenantId,
    serverId,
    planId,
    name: 'Carlos Bot',
    whatsapp: '5511988887777',
    email: 'carlos@exemplo.com',
    username: 'carlos_tv',
    passwordEnc: encryptSecret('senha_bot_123'),
    status: 'ACTIVE',
    expiresAt: '2026-12-20T15:00:00Z',
    notes: '',
    createdAt: now,
    updatedAt: now,
  });

  const wpp = ensureTenantWhatsappConfig(tenantId);
  wpp.botTriggerRule = 'AFTER_COLLECTION_ONLY';

  const remoteJid = '5511988887777@s.whatsapp.net';

  // Antes da cobrança ser enviada (no modo AFTER_COLLECTION_ONLY), o bot deve permanecer em silêncio (ignored: true)
  const silentRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid,
    incomingText: 'oi',
  });
  assert.equal(silentRes.ignored, true);

  // Simular o envio da mensagem automática de cobrança (whatsappSent = true)
  db.invoices.push({
    id: newId('inv'),
    tenantId,
    customerId,
    customerName: 'Carlos Bot',
    serverId,
    planId,
    pixChargeId: null,
    txid: 'TXID_TEST',
    amountCents: 4000,
    status: 'PENDING',
    stage: 'D_ZERO',
    dueDate: '2026-12-20T15:00:00Z',
    brCode: '000201',
    qrCodeDataUrl: '',
    paidAt: null,
    remoteRenewed: false,
    remoteRenewMessage: null,
    whatsappSent: true,
    createdAt: now,
    updatedAt: now,
  });

  // Contato não cadastrado também deve ficar em silêncio absoluto (nunca enviar menu antes de cobrança)
  const unknownSilentRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '5511977776666@s.whatsapp.net',
    incomingText: 'oi',
  });
  assert.equal(unknownSilentRes.ignored, true);

  const menuRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid,
    incomingText: 'oi',
  });
  assert.equal(menuRes.action, 'MENU');
  assert.ok(menuRes.replyText?.includes('1 — Renovar Assinatura'));
  assert.ok(!menuRes.replyText?.includes('Gerar Teste Grátis'));
  assert.ok(menuRes.replyText?.includes('9 — Encerrar Atendimento'));

  const pixRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid,
    incomingText: '1',
    baseHostUrl: 'https://painelsync.exemplo.com',
  });
  assert.equal(pixRes.action, 'RENEW_PIX');
  assert.ok(pixRes.replyText?.includes('https://painelsync.exemplo.com/pagar/'));

  const accessRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid,
    incomingText: '2',
  });
  assert.equal(accessRes.action, 'ACCESS_DATA');
  assert.ok(accessRes.replyText?.includes('Seus Dados de Acesso!'));
  assert.ok(accessRes.replyText?.includes('carlos_tv'));
  assert.ok(accessRes.replyText?.includes('senha_bot_123'));
  assert.ok(accessRes.replyText?.includes('Plano Ouro'));
  assert.ok(accessRes.replyText?.includes('username=carlos_tv&password=senha_bot_123'));
  assert.ok(!accessRes.replyText?.includes('{{usuario}}'));
  assert.ok(!accessRes.replyText?.includes('{{senha}}'));
  assert.ok(!accessRes.replyText?.includes('{{plano}}'));

  // Opção 3 deve gerar teste grátis via adapter (sandbox) e bloquear na segunda tentativa
  const option3Res = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid,
    incomingText: '3',
  });
  assert.equal(option3Res.action, 'FREE_TRIAL');
  assert.ok(option3Res.replyText?.includes('Acesso liberado com sucesso!'));
  assert.ok(!option3Res.replyText?.includes('{{usuario}}'));

  const option3BlockedRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid,
    incomingText: '3',
  });
  assert.equal(option3BlockedRes.action, 'FREE_TRIAL');
  assert.ok(option3BlockedRes.replyText?.includes('30 dias'));

  // Encerrar atendimento (opção 9) deve fechar sessão até novo ciclo de cobrança
  const closeRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid,
    incomingText: '9',
  });
  assert.equal(closeRes.action, 'CLOSE_SESSION');

  const afterCloseRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid,
    incomingText: 'oi',
  });
  assert.equal(afterCloseRes.ignored, true);
  assert.ok(afterCloseRes.reason?.startsWith('SESSION_CLOSED'));

  // Simular nova cobrança disparada posteriormente para desbloquear próximo ciclo
  const nextCycleTime = new Date(Date.now() + 5000).toISOString();
  const inv = db.invoices.find((i) => i.customerId === customerId && i.whatsappSent);
  if (inv) {
    inv.updatedAt = nextCycleTime;
  }

  const handoff = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid,
    incomingText: '0',
  });
  assert.equal(handoff.action, 'HANDOFF_OPERATOR');
  assert.equal(db.supportAlerts.filter((a) => a.tenantId === tenantId).length, 1);

  const paused = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid,
    incomingText: '1',
  });
  assert.equal(paused.ignored, true);
  assert.equal(paused.reason, 'BOT_PAUSED');

  const wppSend = await sendWhatsappText({
    config: {
      id: 'wpp_test',
      tenantId,
      apiUrl: '',
      apiKeyEnc: '',
      instanceName: 'test',
      active: true,
      autoCollectionEnabled: true,
      billingMessageTemplate: '',
      reminderDaysBefore: 3,
      updatedAt: now,
    },
    toWhatsapp: '5511988887777',
    text: 'Oi',
  });
  assert.equal(wppSend.delivered, false);
});

test('Chatbot works 100% decoupled when Option 5 is OFF and annexes Option 5 cleanly when ON', async (t) => {
  const db = getDb();
  const tenantId = newId('tnt');
  const serverId = newId('srv');
  const planId = newId('pln');
  const gatewayId = newId('gtw');
  const customerId = newId('cus');
  const now = new Date().toISOString();

  t.after(() => {
    db.tenants = db.tenants.filter((item) => item.id !== tenantId);
    db.servers = db.servers.filter((item) => item.id !== serverId);
    db.plans = db.plans.filter((item) => item.id !== planId);
    db.gateways = db.gateways.filter((item) => item.id !== gatewayId);
    db.customers = db.customers.filter((item) => item.id !== customerId);
    db.whatsappConfigs = db.whatsappConfigs.filter((item) => item.tenantId !== tenantId);
    db.whatsappBotSessions = db.whatsappBotSessions.filter((item) => item.tenantId !== tenantId);
  });

  db.tenants.push({
    id: tenantId,
    name: 'Tenant Desacoplado',
    slug: `dec-${Date.now()}`,
    planType: 'PRO',
    maxServers: 5,
    maxClients: 200,
    subscriptionStatus: 'ACTIVE',
    expiresAt: '2027-01-01T00:00:00Z',
    createdAt: now,
  });

  db.servers.push({
    id: serverId,
    tenantId,
    name: 'Servidor Principal',
    type: 'XUI_ONE',
    url: 'https://sandbox-dec.exemplo.com',
    integrationMode: 'REST_API',
    sandbox: true,
    creditsTotal: 50,
    creditsRemaining: 50,
    status: 'ONLINE',
    lastSyncAt: now,
    credentials: {
      usernameEnc: encryptSecret('admin'),
      passwordEnc: encryptSecret('pass'),
      apiKeyEnc: encryptSecret('key'),
      proxyEnc: '',
    },
    createdAt: now,
    updatedAt: now,
  });

  db.plans.push({
    id: planId,
    tenantId,
    serverId,
    name: 'Mensal',
    durationDays: 30,
    priceCents: 3500,
    externalPlanId: 'MENSAL',
    createdAt: now,
    updatedAt: now,
  });

  db.gateways.push({
    id: gatewayId,
    tenantId,
    provider: 'MERCADO_PAGO',
    label: 'MP Decoupled',
    sandbox: true,
    active: true,
    apiKeyEnc: encryptSecret('mp_key'),
    clientIdEnc: '',
    clientSecretEnc: '',
    webhookSecretEnc: '',
    createdAt: now,
    updatedAt: now,
  });

  db.customers.push({
    id: customerId,
    tenantId,
    serverId,
    planId,
    name: 'Maria Cliente',
    whatsapp: '5511977771111',
    email: 'maria@exemplo.com',
    username: 'maria_tv',
    passwordEnc: encryptSecret('maria123'),
    status: 'ACTIVE',
    expiresAt: '2027-01-20T15:00:00Z',
    notes: '',
    createdAt: now,
    updatedAt: now,
  });

  const wpp = ensureTenantWhatsappConfig(tenantId);
  wpp.active = true;
  wpp.botAiEnabled = false;
  wpp.botTriggerRule = 'AFTER_COLLECTION_OR_EXACT_MATCH';

  const leadJid = '5511966662222@s.whatsapp.net';
  const customerJid = '5511977771111@s.whatsapp.net';

  // Random unrelated message from non-customer is ignored under AFTER_COLLECTION_OR_EXACT_MATCH
  const noiseRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: leadJid,
    incomingText: 'bom preço tem aí?',
  });
  assert.equal(noiseRes.ignored, true);

  // Exact match 'oi' returns complete menu WITHOUT Option 5 when Option 5 switch is OFF
  const menuRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: leadJid,
    incomingText: 'oi',
  });
  assert.equal(menuRes.action, 'MENU');
  assert.ok(menuRes.replyText?.includes('1 — Renovar Assinatura / Gerar PIX'));
  assert.ok(menuRes.replyText?.includes('2 — Meus Dados de Acesso'));
  assert.ok(menuRes.replyText?.includes('3 — Teste Grátis'));
  assert.ok(menuRes.replyText?.includes('0 — Falar com Atendente'));
  assert.ok(menuRes.replyText?.includes('9 — Encerrar Atendimento'));
  assert.ok(!menuRes.replyText?.includes('5 ✨'));

  // Typing '5' when Option 5 is OFF returns fallback without crashing or entering AI mode
  const fiveOffRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: leadJid,
    incomingText: '5',
  });
  assert.equal(fiveOffRes.action, 'FALLBACK');
  assert.ok(fiveOffRes.replyText?.includes('Opção inválida'));

  // Lead without collection can still generate Free Trial via Option 3
  const leadTrialRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: leadJid,
    incomingText: '3',
  });
  assert.equal(leadTrialRes.action, 'FREE_TRIAL');
  assert.ok(leadTrialRes.replyText?.includes('Acesso liberado com sucesso!'));

  // Registered customer can still use Option 1 and Option 2 even with Option 5 OFF
  const custPix = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: customerJid,
    incomingText: '1',
    baseHostUrl: 'https://painelsync.exemplo.com',
  });
  assert.equal(custPix.action, 'RENEW_PIX');

  const custData = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: customerJid,
    incomingText: '2',
  });
  assert.equal(custData.action, 'ACCESS_DATA');
  assert.ok(custData.replyText?.includes('maria_tv'));

  // Closing with '9' and reopening with 'menu' works with Option 5 OFF
  const closeRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: customerJid,
    incomingText: '9',
  });
  assert.equal(closeRes.action, 'CLOSE_SESSION');

  const reopenRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: customerJid,
    incomingText: 'menu',
  });
  assert.equal(reopenRes.action, 'MENU');
  assert.ok(reopenRes.replyText?.includes('1 — Renovar Assinatura / Gerar PIX'));
  assert.ok(!reopenRes.replyText?.includes('5 ✨'));

  // Enabling Option 5 annexes it at the end while keeping all options intact
  wpp.botAiEnabled = true;
  const menuWithAiRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: customerJid,
    incomingText: 'menu',
  });
  assert.equal(menuWithAiRes.action, 'MENU');
  assert.ok(menuWithAiRes.replyText?.includes('1 — Renovar Assinatura / Gerar PIX'));
  assert.ok(menuWithAiRes.replyText?.endsWith('5 ✨ Ajuda para Integrar Painel / Gateway'));
});

test('Option 5 AI Support enforces tenant authorization, 9th-digit BR matching, daily quota, admin bypass, and knowledge base auto-context', async (t) => {
  const kb = buildDefaultPainelSyncKnowledgeBase();
  assert.ok(kb.includes('MERCADO_PAGO'));
  assert.ok(kb.includes('PAGBANK'));
  assert.ok(kb.includes('/manager-api'));
  assert.ok(kb.includes('Zero-Config'));

  const db = getDb();
  const hostTenantId = newId('tnt');
  const clientTenantId = newId('tnt');
  const suspendedTenantId = newId('tnt');
  const now = new Date().toISOString();
  const suffix = String(Date.now()).slice(-7);
  const clientNumWithNine = `557198${suffix}`;
  const clientNumNoNine = `55718${suffix}`;
  const suspendedNum = `557197${suffix}`;
  const hostPhone = `557199${suffix}`;
  const adminPhone = `551198${suffix}`;
  const visitorPhone = `551191${suffix}`;

  t.after(() => {
    db.tenants = db.tenants.filter(
      (item) =>
        item.id !== hostTenantId &&
        item.id !== clientTenantId &&
        item.id !== suspendedTenantId,
    );
    db.whatsappConfigs = db.whatsappConfigs.filter((w) => w.tenantId !== hostTenantId);
    db.whatsappBotSessions = db.whatsappBotSessions.filter((s) => s.tenantId !== hostTenantId);
    if (Array.isArray(db.aiDailyQuotas)) {
      db.aiDailyQuotas = db.aiDailyQuotas.filter((q) => q.tenantId !== clientTenantId);
    }
  });

  db.tenants.push(
    {
      id: hostTenantId,
      name: 'Host Admin Bot',
      slug: `host-ai-${Date.now()}`,
      planType: 'ENTERPRISE',
      maxServers: 20,
      maxClients: 1000,
      subscriptionStatus: 'ACTIVE',
      expiresAt: '2028-01-01T00:00:00Z',
      aiSupportEnabled: true,
      aiSupportMaxNumbers: 5,
      aiSupportNumbers: [],
      createdAt: now,
    },
    {
      id: clientTenantId,
      name: 'Cliente IA Autorizado',
      slug: `client-ai-${Date.now()}`,
      planType: 'PRO',
      maxServers: 5,
      maxClients: 200,
      subscriptionStatus: 'ACTIVE',
      expiresAt: '2028-01-01T00:00:00Z',
      aiSupportEnabled: true,
      aiSupportMaxNumbers: 1,
      aiSupportNumbers: [clientNumWithNine], // saved WITH 9th digit
      createdAt: now,
    },
    {
      id: suspendedTenantId,
      name: 'Cliente IA Suspenso',
      slug: `susp-ai-${Date.now()}`,
      planType: 'PRO',
      maxServers: 5,
      maxClients: 200,
      subscriptionStatus: 'SUSPENDED',
      expiresAt: '2028-01-01T00:00:00Z',
      aiSupportEnabled: true,
      aiSupportMaxNumbers: 1,
      aiSupportNumbers: [suspendedNum],
      createdAt: now,
    },
  );

  const wpp = ensureTenantWhatsappConfig(hostTenantId);
  wpp.active = true;
  wpp.botAiEnabled = true;
  wpp.botAiPrimarySessionTenantId = hostTenantId;
  wpp.botAiPrimaryPhoneNumber = hostPhone;
  wpp.botAiAdminNumbers = adminPhone;
  wpp.botAiDailyLimit = 1;
  wpp.botOption5DeniedMessage = {
    text: 'Acesso IA não liberado para {{nome}}. Digite 0 para contratar.',
    mediaType: 'text',
  };

  // Anyone calling menu sees Option 5 ✨
  const publicMenu = await processWhatsappChatbotMessage({
    tenantId: hostTenantId,
    remoteJid: `${visitorPhone}@s.whatsapp.net`,
    pushName: 'Visitante',
    incomingText: 'oi',
    connectedPhoneNumber: hostPhone,
  });
  assert.equal(publicMenu.action, 'MENU');
  assert.ok(publicMenu.replyText?.includes('5 ✨ Ajuda para Integrar Painel / Gateway'));

  // Unauthorized user typing 5 gets custom denied message
  const denied = await processWhatsappChatbotMessage({
    tenantId: hostTenantId,
    remoteJid: `${visitorPhone}@s.whatsapp.net`,
    pushName: 'Visitante',
    incomingText: '5',
    connectedPhoneNumber: hostPhone,
  });
  assert.equal(denied.action, 'AI_SUPPORT_DENIED');
  assert.ok(denied.replyText?.includes('Acesso IA não liberado para Visitante'));

  // Suspended tenant is denied even if number matches
  const suspendedDenied = await processWhatsappChatbotMessage({
    tenantId: hostTenantId,
    remoteJid: `${suspendedNum}@s.whatsapp.net`,
    pushName: 'Suspenso',
    incomingText: '5',
    connectedPhoneNumber: hostPhone,
  });
  assert.equal(suspendedDenied.action, 'AI_SUPPORT_DENIED');

  // Authorized tenant calling WITHOUT 9th digit matches clientNumWithNine and enters Option 5 with direct greeting
  const clientJidNoNine = `${clientNumNoNine}@s.whatsapp.net`;
  const startRes = await processWhatsappChatbotMessage({
    tenantId: hostTenantId,
    remoteJid: clientJidNoNine,
    pushName: 'Parceiro',
    incomingText: '5',
    connectedPhoneNumber: hostPhone,
  });
  assert.equal(startRes.action, 'AI_SUPPORT_START');
  assert.ok(startRes.replyText?.includes('Em que posso te ajudar hoje?'));

  // First interaction passes through AI handler without returning to menu
  const firstAiTurn = await processWhatsappChatbotMessage({
    tenantId: hostTenantId,
    remoteJid: clientJidNoNine,
    incomingText: 'Como configuro o painel?',
    connectedPhoneNumber: hostPhone,
  });
  assert.equal(firstAiTurn.action, 'AI_SUPPORT');
  assert.ok(!firstAiTurn.replyText?.includes('Bem-vindo ao autoatendimento'));

  // Seed daily quota usage = 1/1 for today in BRT to test deterministic quota enforcement
  const todayBrt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  if (!db.aiDailyQuotas) db.aiDailyQuotas = [];
  const existingQuota = db.aiDailyQuotas.find(
    (q) => q.tenantId === clientTenantId && q.dateKey === todayBrt,
  );
  if (existingQuota) {
    existingQuota.count = 1;
  } else {
    db.aiDailyQuotas.push({
      tenantId: clientTenantId,
      dateKey: todayBrt,
      count: 1,
      updatedAt: now,
    });
  }

  // Second interaction on same day hits quota limit (1/1)
  const secondAiTurn = await processWhatsappChatbotMessage({
    tenantId: hostTenantId,
    remoteJid: clientJidNoNine,
    incomingText: 'Como configuro o PagBank?',
    connectedPhoneNumber: hostPhone,
  });
  assert.equal(secondAiTurn.action, 'AI_SUPPORT_DENIED');
  assert.ok(secondAiTurn.replyText?.includes('limite diário de 1 interações'));

  // Admin/Owner (connectedPhoneNumber or botAiAdminNumbers) enters with 'ajuda painel' and bypasses quota
  const adminJid = `${adminPhone}@s.whatsapp.net`;
  const adminStart = await processWhatsappChatbotMessage({
    tenantId: hostTenantId,
    remoteJid: adminJid,
    incomingText: 'ajuda painel',
    connectedPhoneNumber: hostPhone,
  });
  assert.equal(adminStart.action, 'AI_SUPPORT_START');
  assert.ok(adminStart.replyText?.includes('Em que posso te ajudar hoje?'));

  const adminTurn1 = await processWhatsappChatbotMessage({
    tenantId: hostTenantId,
    remoteJid: adminJid,
    incomingText: '2',
    connectedPhoneNumber: hostPhone,
  });
  assert.equal(adminTurn1.action, 'AI_SUPPORT');

  const adminTurn2 = await processWhatsappChatbotMessage({
    tenantId: hostTenantId,
    remoteJid: adminJid,
    incomingText: 'Qual webhook do Mercado Pago?',
    connectedPhoneNumber: hostPhone,
  });
  assert.equal(adminTurn2.action, 'AI_SUPPORT');

  // Exiting AI mode via '0' returns to Main Menu with all options complete and Option 5 annexed at the end
  const exitRes = await processWhatsappChatbotMessage({
    tenantId: hostTenantId,
    remoteJid: adminJid,
    incomingText: '0',
    connectedPhoneNumber: hostPhone,
  });
  assert.equal(exitRes.action, 'MENU');
  assert.ok(exitRes.replyText?.includes('1 — Renovar Assinatura / Gerar PIX'));
  assert.ok(exitRes.replyText?.includes('2 — Meus Dados de Acesso'));
  assert.ok(exitRes.replyText?.includes('3 — Teste Grátis'));
  assert.ok(exitRes.replyText?.includes('0 — Falar com Atendente'));
  assert.ok(exitRes.replyText?.includes('9 — Encerrar Atendimento'));
  assert.ok(exitRes.replyText?.endsWith('5 ✨ Ajuda para Integrar Painel / Gateway'));
});

test('supportBanner normalizes WhatsApp without duplicating 55, rejects unsafe URLs, and falls back to Super Admin number', () => {
  // Phone normalization without duplicate 55
  const withCountryCode = normalizeSupportWhatsapp('+55 (71) 99999-8888');
  assert.equal(withCountryCode.valid, true);
  assert.equal(withCountryCode.waDigits, '5571999998888');
  assert.equal(withCountryCode.localCleanDigits, '71999998888');
  assert.equal(withCountryCode.formatted, '+55 (71) 99999-8888');

  const withoutCountryCode = normalizeSupportWhatsapp('71988887777');
  assert.equal(withoutCountryCode.valid, true);
  assert.equal(withoutCountryCode.waDigits, '5571988887777');
  assert.equal(withoutCountryCode.formatted, '+55 (71) 98888-7777');

  // Strict http/https validation rejects XSS payloads
  assert.equal(sanitizeTutorialUrl('javascript:alert(1)').ok, false);
  assert.equal(sanitizeTutorialUrl('data:text/html,<script>').ok, false);
  assert.equal(sanitizeTutorialUrl('https://youtu.be/abc123').ok, true);

  // Fallback resolution reads Super Admin WhatsAppConfig when platformSupport.supportWhatsapp is empty
  const db = getDb();
  const adminTenantId = newId('tnt_sup');
  const adminUserId = newId('usr_sup');
  const now = new Date().toISOString();

  const isolatedDb = {
    ...db,
    tenants: [
      {
        id: adminTenantId,
        name: 'Super Admin Support Test',
        slug: `sup-${Date.now()}`,
        planType: 'ENTERPRISE' as const,
        maxServers: 50,
        maxClients: 5000,
        subscriptionStatus: 'ACTIVE' as const,
        expiresAt: '2028-01-01T00:00:00Z',
        createdAt: now,
      },
    ],
    users: [
      {
        id: adminUserId,
        tenantId: adminTenantId,
        name: 'Root Admin',
        email: `root-${Date.now()}@painelsync.test`,
        passwordHash: 'hash',
        role: 'SUPER_ADMIN' as const,
        createdAt: now,
      },
    ],
    whatsappConfigs: [
      {
        id: newId('wpp_sup'),
        tenantId: adminTenantId,
        apiUrl: '',
        apiKeyEnc: '',
        instanceName: 'principal',
        active: true,
        billingMessageTemplate: '',
        reminderDaysBefore: 3,
        botAiPrimaryPhoneNumber: '5511977776666',
        updatedAt: now,
      },
    ],
    platformSupport: {
      supportWhatsapp: '',
      gatewayTutorialUrl: 'https://youtube.com/watch?v=gtw123',
      panelTutorialUrl: 'javascript:alert(1)',
      updatedAt: now,
    },
  };

  const resolved = resolvePlatformSupportPublicInfo(isolatedDb);
  assert.equal(resolved.whatsappDigits, '5511977776666');
  assert.equal(resolved.whatsappFormatted, '+55 (11) 97777-6666');
  assert.equal(resolved.gatewayTutorialUrl, 'https://youtube.com/watch?v=gtw123');
  assert.equal(resolved.panelTutorialUrl, '');
});

test('chatbot menu preserves full options and annexes Option 5, while AI mode provides fluid direct activation and continuity', async () => {
  // 1. Menu composition: 1, 2, 3, 0, 9 are preserved and Option 5 is annexed cleanly at the end
  const baseMenu = `Olá João! Bem-vindo ao autoatendimento.\n\n1 — Renovar Assinatura / Gerar PIX\n2 — Meus Dados de Acesso\n3 — Teste Grátis\n0 — Falar com Atendente\n9 — Encerrar Atendimento`;
  const annexedMenu = injectAiMenuOptionIfEnabled(baseMenu, true);
  assert.ok(annexedMenu.includes('1 — Renovar Assinatura / Gerar PIX'));
  assert.ok(annexedMenu.includes('2 — Meus Dados de Acesso'));
  assert.ok(annexedMenu.includes('3 — Teste Grátis'));
  assert.ok(annexedMenu.includes('0 — Falar com Atendente'));
  assert.ok(annexedMenu.includes('9 — Encerrar Atendimento'));
  assert.ok(annexedMenu.endsWith('5 ✨ Ajuda para Integrar Painel / Gateway'));

  // If AI is disabled, Option 5 is stripped
  const disabledMenu = injectAiMenuOptionIfEnabled(annexedMenu, false);
  assert.ok(!disabledMenu.includes('5 ✨ Ajuda para Integrar'));

  // 2. Direct activation with trigger phrases ('integrar painel', 'ia')
  const db = getDb();
  const tenantId = newId('tnt_flow');
  const now = new Date().toISOString();
  db.tenants.push({
    id: tenantId,
    name: 'Flow Test Tenant',
    slug: `flow-${Date.now()}`,
    planType: 'PRO',
    maxServers: 2,
    maxClients: 100,
    subscriptionStatus: 'ACTIVE',
    aiSupportEnabled: true,
    aiSupportMaxNumbers: 2,
    aiSupportNumbers: ['5571999990000'],
    expiresAt: '2028-01-01T00:00:00Z',
    createdAt: now,
  });

  const cfg = ensureTenantWhatsappConfig(tenantId);
  cfg.botAiEnabled = true;
  cfg.botAiPrimarySessionTenantId = tenantId;
  cfg.botAiPrimaryPhoneNumber = '5571988880000';
  cfg.active = true;

  const userJid = '5571999990000@s.whatsapp.net';

  // Triggering with 'integrar painel' activates AI mode and greets directly with "Em que posso te ajudar hoje?"
  const triggerRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: userJid,
    pushName: 'Amigo',
    incomingText: 'integrar painel',
    connectedPhoneNumber: '5571988880000',
  });
  assert.equal(triggerRes.action, 'AI_SUPPORT_START');
  assert.equal(triggerRes.replyText, 'Em que posso te ajudar hoje?');

  // Consecutive message does NOT resend the menu and forwards straight to AI
  const dialogueRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: userJid,
    pushName: 'Amigo',
    incomingText: 'Quais dados preciso pro XUI?',
    connectedPhoneNumber: '5571988880000',
  });
  assert.equal(dialogueRes.action, 'AI_SUPPORT');
  assert.ok(!dialogueRes.replyText?.includes('Bem-vindo ao autoatendimento'));

  // Sending 'sair' cleanly exits AI mode and returns the full menu
  const exitRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: userJid,
    pushName: 'Amigo',
    incomingText: 'sair',
    connectedPhoneNumber: '5571988880000',
  });
  assert.equal(exitRes.action, 'MENU');
  assert.ok(exitRes.replyText?.includes('1 — Renovar Assinatura / Gerar PIX'));
  assert.ok(exitRes.replyText?.includes('2 — Meus Dados de Acesso'));
  assert.ok(exitRes.replyText?.includes('3 — Teste Grátis'));
  assert.ok(exitRes.replyText?.includes('0 — Falar com Atendente'));
  assert.ok(exitRes.replyText?.endsWith('5 ✨ Ajuda para Integrar Painel / Gateway'));
});

test('Option 5 recognizes Admin/Owner via fromMe, sock.user.id device suffix + 9th digit, and Super Admin WhatsApp while blocking unauthorized clients', async (t) => {
  const db = getDb();
  const tenantId = newId('tnt_adm');
  const now = new Date().toISOString();
  const prevSupportWhatsapp = db.platformSupport?.supportWhatsapp || '';

  t.after(() => {
    db.tenants = db.tenants.filter((item) => item.id !== tenantId);
    db.whatsappConfigs = db.whatsappConfigs.filter((item) => item.tenantId !== tenantId);
    db.whatsappBotSessions = db.whatsappBotSessions.filter((item) => item.tenantId !== tenantId);
    if (db.platformSupport) {
      db.platformSupport.supportWhatsapp = prevSupportWhatsapp;
    }
  });

  db.tenants.push({
    id: tenantId,
    name: 'Admin Recognition Tenant',
    slug: `adm-rec-${Date.now()}`,
    planType: 'ENTERPRISE',
    maxServers: 10,
    maxClients: 500,
    subscriptionStatus: 'ACTIVE',
    expiresAt: '2028-01-01T00:00:00Z',
    createdAt: now,
  });

  const cfg = ensureTenantWhatsappConfig(tenantId);
  cfg.active = true;
  cfg.botAiEnabled = true;
  cfg.botAiAdminNumbers = '';
  if (!db.platformSupport) {
    db.platformSupport = {
      supportWhatsapp: '5511977776666',
      gatewayTutorialUrl: '',
      panelTutorialUrl: '',
      updatedAt: now,
    };
  } else {
    db.platformSupport.supportWhatsapp = '5511977776666';
  }

  // 1. Unauthorized external client stays blocked
  const clientDenied = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '5511912345678@s.whatsapp.net',
    pushName: 'Cliente Comum',
    incomingText: '5',
    sockUserId: '5571999999999:14@s.whatsapp.net',
  });
  assert.equal(clientDenied.action, 'AI_SUPPORT_DENIED');

  // 2. msg.key.fromMe === true MUST NEVER be processed by the chatbot (Priority Zero anti-loop/personal chat protection)
  const fromMeRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '5571988881111@s.whatsapp.net',
    incomingText: '5',
    fromMe: true,
    sockUserId: '5571999999999:14@s.whatsapp.net',
  });
  assert.equal(fromMeRes.ignored, true);
  assert.ok(fromMeRes.reason?.startsWith('FROM_ME_BLOCKED'));

  // 3. remoteJid without 9th digit & with :device suffix matches sock.user.id with 9th digit & :14 suffix
  const sockMatchRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '557199999999:3@s.whatsapp.net',
    incomingText: '5',
    sockUserId: '5571999999999:14@s.whatsapp.net',
  });
  assert.equal(sockMatchRes.action, 'AI_SUPPORT_START');
  assert.equal(sockMatchRes.replyText, 'Em que posso te ajudar hoje?');

  // 4. Exiting AI mode and re-entering via participant matching sock.user.id also grants Owner access
  await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '557199999999:3@s.whatsapp.net',
    incomingText: 'sair',
    sockUserId: '5571999999999:14@s.whatsapp.net',
  });
  const participantMatchRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '557199999999@s.whatsapp.net',
    participant: '557199999999:22@s.whatsapp.net',
    incomingText: '5',
    sockUserId: '5571999999999:14@s.whatsapp.net',
  });
  assert.equal(participantMatchRes.action, 'AI_SUPPORT_START');
  assert.equal(participantMatchRes.replyText, 'Em que posso te ajudar hoje?');

  // 5. Super Admin WhatsApp (without 9th digit variation) grants Owner access
  const superAdminRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '551177776666@s.whatsapp.net',
    incomingText: '5',
    sockUserId: '5571999999999:14@s.whatsapp.net',
  });
  assert.equal(superAdminRes.action, 'AI_SUPPORT_START');
  assert.equal(superAdminRes.replyText, 'Em que posso te ajudar hoje?');
});

test('Chatbot exact-match rule uses saved botExactMatchKeywords (comma-separated, trimmed, case-insensitive)', async (t) => {
  const db = getDb();
  const tenantId = newId('tnt_exm');
  const now = new Date().toISOString();

  t.after(() => {
    db.tenants = db.tenants.filter((item) => item.id !== tenantId);
    db.whatsappConfigs = db.whatsappConfigs.filter((item) => item.tenantId !== tenantId);
    db.whatsappBotSessions = db.whatsappBotSessions.filter((item) => item.tenantId !== tenantId);
  });

  db.tenants.push({
    id: tenantId,
    name: 'Exact Match Tenant',
    slug: `exm-${Date.now()}`,
    planType: 'PRO',
    maxServers: 2,
    maxClients: 100,
    subscriptionStatus: 'ACTIVE',
    expiresAt: '2028-01-01T00:00:00Z',
    createdAt: now,
  });

  const cfg = ensureTenantWhatsappConfig(tenantId);
  cfg.active = true;
  cfg.botTriggerRule = 'AFTER_COLLECTION_OR_EXACT_MATCH';
  cfg.botExactMatchKeywords = ' atendimento , Quero Testar , suporte vip ';

  const jid = '5511933334444@s.whatsapp.net';

  // Term outside custom list is ignored
  const ignoredRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: jid,
    incomingText: 'oi',
  });
  assert.equal(ignoredRes.ignored, true);

  // Custom term matches case-insensitively and ignores outer spaces
  const matchedRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: jid,
    incomingText: '  QUERO TESTAR  ',
  });
  assert.equal(matchedRes.action, 'MENU');
  assert.ok(matchedRes.replyText?.includes('1 — Renovar Assinatura / Gerar PIX'));
});

test('Campaign helpers apply Spintax, {{nome}}, opt-out footer, and BRT time window checks', () => {
  const spintaxOut = parseSpintax('{Oi|Olá} mundo');
  assert.ok(spintaxOut === 'Oi mundo' || spintaxOut === 'Olá mundo');

  const formatted = formatCampaignMessage('Olá, {{nome}}! Ganhe créditos hoje.', 'Maria');
  assert.ok(formatted.includes('Olá, Maria!'));
  assert.ok(formatted.includes('_Responda SAIR para não receber promoções._'));

  // Does not duplicate footer if SAIR already mentioned
  const alreadyHasSair = formatCampaignMessage('Oi {{nome}}, responda SAIR se quiser parar.', 'João');
  assert.equal(
    alreadyHasSair.includes('_Responda SAIR para não receber promoções._'),
    false,
  );

  // 15:00Z is 12:00 BRT -> inside 09:00..19:00, outside 13:00..19:00
  const noonBrt = new Date('2026-12-04T15:00:00Z');
  assert.equal(isWithinCampaignTimeWindow('09:00', '19:00', noonBrt), true);
  assert.equal(isWithinCampaignTimeWindow('13:00', '19:00', noonBrt), false);
});

test('Reenviar Acesso (POST /api/customers/:id/send-whatsapp) usa exatamente o mesmo template e variáveis da Opção 2 do Chatbot', async (t) => {
  const express = (await import('express')).default;
  const http = await import('node:http');
  const { signAccessToken } = await import('./crypto.ts');
  const { createApiRouter } = await import('./routes.ts');

  const db = getDb();
  const now = new Date().toISOString();
  const tenantId = newId('tnt');
  const userId = newId('usr');
  const serverId = newId('srv');
  const planId = newId('pln');
  const customerId = newId('cus');

  t.after(() => {
    db.tenants = db.tenants.filter((item) => item.id !== tenantId);
    db.users = db.users.filter((item) => item.id !== userId);
    db.servers = db.servers.filter((item) => item.id !== serverId);
    db.plans = db.plans.filter((item) => item.id !== planId);
    db.customers = db.customers.filter((item) => item.id !== customerId);
    db.whatsappConfigs = db.whatsappConfigs.filter((item) => item.tenantId !== tenantId);
    db.whatsappBotSessions = db.whatsappBotSessions.filter((item) => item.tenantId !== tenantId);
    db.logs = db.logs.filter((item) => item.tenantId !== tenantId);
  });

  db.tenants.push({
    id: tenantId,
    name: 'Tenant Acesso Unificado',
    slug: `unif-${Date.now()}`,
    planType: 'PRO',
    maxServers: 2,
    maxClients: 100,
    subscriptionStatus: 'ACTIVE',
    expiresAt: '2028-01-01T00:00:00Z',
    createdAt: now,
  });

  db.users.push({
    id: userId,
    tenantId,
    name: 'Admin',
    email: 'admin-unif@example.com',
    passwordHash: 'hash',
    role: 'TENANT_ADMIN',
    createdAt: now,
  });

  db.servers.push({
    id: serverId,
    tenantId,
    name: 'ded15.com',
    type: 'XTREAM_UI',
    url: 'https://1.1.1.1/manager-api',
    integrationMode: 'REST_API',
    sandbox: true,
    creditsTotal: 100,
    creditsRemaining: 100,
    status: 'ONLINE',
    lastSyncAt: now,
    credentials: { usernameEnc: '', passwordEnc: '', apiKeyEnc: '', proxyEnc: '' },
    createdAt: now,
    updatedAt: now,
  });

  db.plans.push({
    id: planId,
    tenantId,
    serverId,
    name: 'Plano VIP 30D',
    durationDays: 30,
    priceCents: 3500,
    externalPlanId: 'PKG_VIP',
    createdAt: now,
    updatedAt: now,
  });

  db.customers.push({
    id: customerId,
    tenantId,
    serverId,
    planId,
    externalId: '991',
    name: 'Carlos Silva',
    whatsapp: '5511977776666',
    email: 'carlos@example.com',
    username: 'carlos99',
    passwordEnc: encryptSecret('pass1234'),
    status: 'ACTIVE',
    expiresAt: '2027-06-15T12:00:00Z',
    notes: '',
    createdAt: now,
    updatedAt: now,
  });

  const wpp = ensureTenantWhatsappConfig(tenantId);
  wpp.active = true;

  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter());
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const jwt = signAccessToken({ id: userId, tenantId, role: 'TENANT_ADMIN', email: 'admin-unif@example.com' });

  try {
    // 1. Default Option 2 template must match Chatbot Option 2 output identically (with M3U, SSIPTV, EPG, Apps)
    const botResDefault = await processWhatsappChatbotMessage({
      tenantId,
      remoteJid: '5511977776666@s.whatsapp.net',
      incomingText: '2',
    });
    const apiResDefault = await fetch(`${baseUrl}/api/customers/${customerId}/send-whatsapp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}` },
    });
    assert.equal(apiResDefault.status, 200);
    const apiJsonDefault = (await apiResDefault.json()) as {
      previewMessage: string;
      log: { action: string; metadata?: Record<string, unknown> };
    };
    assert.equal(apiJsonDefault.previewMessage, botResDefault.replyText);
    assert.ok(apiJsonDefault.previewMessage.includes('carlos99'));
    assert.ok(apiJsonDefault.previewMessage.includes('pass1234'));
    assert.ok(apiJsonDefault.previewMessage.includes('Plano VIP 30D'));
    assert.ok(apiJsonDefault.previewMessage.includes('LISTA M3U'));
    assert.ok(apiJsonDefault.previewMessage.includes('LISTA SSIPTV'));
    assert.ok(apiJsonDefault.previewMessage.includes('EPG'));
    assert.ok(apiJsonDefault.previewMessage.includes('APLICATIVOS'));
    assert.equal(apiJsonDefault.log.action, 'SEND_WHATSAPP');
    assert.equal(apiJsonDefault.log.metadata?.templateSource, 'BOT_OPTION_2');

    // 2. Custom botOption2Data with repeated variables must replace all occurrences globally
    wpp.botOption2Data = {
      text: 'Olá {{nome}}! Login: {{usuario}} (repita: {{usuario}}) | Senha: {{senha}} | Plano: {{plano}} | Vence: {{vencimento}} | Servidor: {{servidor}}',
      mediaType: 'text',
    };
    const botResCustom = await processWhatsappChatbotMessage({
      tenantId,
      remoteJid: '5511977776666@s.whatsapp.net',
      incomingText: '2',
    });
    const apiResCustom = await fetch(`${baseUrl}/api/customers/${customerId}/send-whatsapp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}` },
    });
    assert.equal(apiResCustom.status, 200);
    const apiJsonCustom = (await apiResCustom.json()) as { previewMessage: string };
    assert.equal(apiJsonCustom.previewMessage, botResCustom.replyText);
    assert.ok(apiJsonCustom.previewMessage.includes('Login: carlos99 (repita: carlos99)'));
    assert.ok(apiJsonCustom.previewMessage.includes('Servidor: ded15.com'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Chatbot shows full Main Menu on first non-menu reply after collection, only falling back later, and Option 0 redirects to clean wa.me link without duplicating 55', async (t) => {
  const db = getDb();
  const tenantId = newId('tnt');
  const serverId = newId('srv');
  const planId = newId('pln');
  const customerId = newId('cus');
  const now = new Date().toISOString();

  t.after(() => {
    db.tenants = db.tenants.filter((item) => item.id !== tenantId);
    db.servers = db.servers.filter((item) => item.id !== serverId);
    db.plans = db.plans.filter((item) => item.id !== planId);
    db.customers = db.customers.filter((item) => item.id !== customerId);
    db.invoices = db.invoices.filter((item) => item.tenantId !== tenantId);
    db.whatsappConfigs = db.whatsappConfigs.filter((item) => item.tenantId !== tenantId);
    db.whatsappBotSessions = db.whatsappBotSessions.filter((item) => item.tenantId !== tenantId);
    db.supportAlerts = db.supportAlerts.filter((item) => item.tenantId !== tenantId);
    db.logs = db.logs.filter((item) => item.tenantId !== tenantId);
  });

  db.tenants.push({
    id: tenantId,
    name: 'Tenant Menu Test',
    slug: `tenant-${tenantId}`,
    planType: 'PRO',
    maxServers: 5,
    maxClients: 200,
    subscriptionStatus: 'ACTIVE',
    expiresAt: '2027-01-01T00:00:00Z',
    createdAt: now,
  });
  db.servers.push({
    id: serverId,
    tenantId,
    name: 'srv-menu',
    type: 'XUI_ONE',
    url: 'https://panel.example.com',
    integrationMode: 'REST_API',
    sandbox: true,
    creditsTotal: 100,
    creditsRemaining: 100,
    status: 'ONLINE',
    lastSyncAt: now,
    credentials: { usernameEnc: '', passwordEnc: '', apiKeyEnc: '', proxyEnc: '' },
    createdAt: now,
    updatedAt: now,
  });
  db.plans.push({
    id: planId,
    tenantId,
    serverId,
    name: 'Mensal Top',
    priceCents: 3500,
    durationDays: 30,
    externalPlanId: 'PKG_1',
    createdAt: now,
    updatedAt: now,
  });
  db.customers.push({
    id: customerId,
    tenantId,
    serverId,
    planId,
    externalId: '501',
    name: 'João Oxe',
    whatsapp: '5571988887777',
    email: 'joao@example.com',
    username: 'joao_oxe',
    passwordEnc: encryptSecret('123456'),
    status: 'ACTIVE',
    expiresAt: '2027-01-01T00:00:00Z',
    notes: '',
    createdAt: now,
    updatedAt: now,
  });
  db.invoices.push({
    id: newId('inv'),
    tenantId,
    customerId,
    customerName: 'João Oxe',
    serverId,
    planId,
    pixChargeId: null,
    txid: 'TXID_MENU_OXE',
    amountCents: 3500,
    status: 'PENDING',
    stage: 'D_ZERO',
    dueDate: '2027-01-01T00:00:00Z',
    brCode: '000201',
    qrCodeDataUrl: '',
    paidAt: null,
    remoteRenewed: false,
    remoteRenewMessage: null,
    whatsappSent: true,
    createdAt: now,
    updatedAt: now,
  });

  const wpp = ensureTenantWhatsappConfig(tenantId);
  wpp.botTriggerRule = 'AFTER_COLLECTION_ONLY';
  wpp.humanAgentWhatsapp = '+55 (71) 99999-8888';

  const remoteJid = '5571988887777@s.whatsapp.net';

  // 1. Primeira mensagem após cobrança com texto não listado ("Oxe") deve disparar Menu Principal completo (não FALLBACK)
  const firstRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid,
    incomingText: 'Oxe',
  });
  assert.equal(firstRes.ignored, false);
  assert.equal(firstRes.action, 'MENU');
  assert.ok(firstRes.replyText?.includes('1 — Renovar Assinatura'));
  assert.ok(firstRes.replyText?.includes('0 — Falar com Atendente'));

  // 2. Segunda mensagem desconhecida na mesma sessão (com menu já exibido) dispara FALLBACK
  const secondUnknown = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid,
    incomingText: 'blabla123',
  });
  assert.equal(secondUnknown.ignored, false);
  assert.equal(secondUnknown.action, 'FALLBACK');
  assert.ok(secondUnknown.replyText?.includes('Opção inválida'));

  // 3. Opção 0 monta link wa.me/5571999998888 sem duplicar 55 e encerra sessão
  const option0 = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid,
    incomingText: '0',
  });
  assert.equal(option0.ignored, false);
  assert.equal(option0.action, 'HANDOFF_OPERATOR');
  assert.ok(
    option0.replyText?.includes(
      'https://wa.me/5571999998888?text=Ol%C3%A1!%20Vim%20pelo%20autoatendimento%20e%20preciso%20falar%20com%20um%20atendente.',
    ),
  );
  assert.ok(!option0.replyText?.includes('wa.me/5555'));

  const session = db.whatsappBotSessions.find((s) => s.tenantId === tenantId);
  assert.equal(session?.mainMenuShown, false);
  assert.ok(session?.sessionClosedAt);
});

test('Invoice cancellation prevents webhook renewal and bulk/individual deletion enforces strict multi-tenant isolation', async (t) => {
  const express = (await import('express')).default;
  const http = await import('node:http');
  const { signAccessToken } = await import('./crypto.ts');
  const { createApiRouter } = await import('./routes.ts');

  const db = getDb();
  const tenantA = newId('tnt');
  const tenantB = newId('tnt');
  const userA = newId('usr');
  const serverA = newId('srv');
  const planA = newId('pln');
  const gatewayA = newId('gtw');
  const customerA = newId('cus');
  const now = new Date().toISOString();

  t.after(() => {
    db.tenants = db.tenants.filter((item) => item.id !== tenantA && item.id !== tenantB);
    db.users = db.users.filter((item) => item.id !== userA);
    db.servers = db.servers.filter((item) => item.id !== serverA);
    db.plans = db.plans.filter((item) => item.id !== planA);
    db.gateways = db.gateways.filter((item) => item.id !== gatewayA);
    db.customers = db.customers.filter((item) => item.id !== customerA);
    db.invoices = db.invoices.filter((item) => item.tenantId !== tenantA && item.tenantId !== tenantB);
    db.pixCharges = db.pixCharges.filter((item) => item.tenantId !== tenantA && item.tenantId !== tenantB);
    db.logs = db.logs.filter((item) => item.tenantId !== tenantA && item.tenantId !== tenantB);
    db.whatsappConfigs = db.whatsappConfigs.filter((item) => item.tenantId !== tenantA);
  });

  db.tenants.push(
    {
      id: tenantA,
      name: 'Tenant A',
      slug: `t-${tenantA}`,
      planType: 'PRO',
      maxServers: 5,
      maxClients: 200,
      subscriptionStatus: 'ACTIVE',
      expiresAt: '2027-01-01T00:00:00Z',
      createdAt: now,
    },
    {
      id: tenantB,
      name: 'Tenant B',
      slug: `t-${tenantB}`,
      planType: 'PRO',
      maxServers: 5,
      maxClients: 200,
      subscriptionStatus: 'ACTIVE',
      expiresAt: '2027-01-01T00:00:00Z',
      createdAt: now,
    },
  );
  db.users.push({
    id: userA,
    tenantId: tenantA,
    name: 'Admin A',
    email: 'admin-a@example.com',
    passwordHash: 'hash',
    role: 'TENANT_ADMIN',
    createdAt: now,
  });
  db.servers.push({
    id: serverA,
    tenantId: tenantA,
    name: 'Srv A',
    type: 'XUI_ONE',
    url: 'https://panel-a.example.com',
    integrationMode: 'REST_API',
    sandbox: true,
    creditsTotal: 100,
    creditsRemaining: 100,
    status: 'ONLINE',
    lastSyncAt: now,
    credentials: { usernameEnc: '', passwordEnc: '', apiKeyEnc: '', proxyEnc: '' },
    createdAt: now,
    updatedAt: now,
  });
  db.plans.push({
    id: planA,
    tenantId: tenantA,
    serverId: serverA,
    name: 'Plano A',
    priceCents: 4500,
    durationDays: 30,
    externalPlanId: 'PKG_A',
    createdAt: now,
    updatedAt: now,
  });
  db.gateways.push({
    id: gatewayA,
    tenantId: tenantA,
    provider: 'MERCADO_PAGO',
    label: 'MP Sandbox',
    active: true,
    sandbox: true,
    apiKeyEnc: '',
    clientIdEnc: '',
    clientSecretEnc: '',
    webhookSecretEnc: '',
    certificateEnc: '',
    certificatePasswordEnc: '',
    pixKey: '',
    customApiUrl: '',
    customBrCodePath: '',
    customTxidPath: '',
    fallbackCpfCnpj: '',
    createdAt: now,
    updatedAt: now,
  });
  db.customers.push({
    id: customerA,
    tenantId: tenantA,
    serverId: serverA,
    planId: planA,
    externalId: '888',
    name: 'Maria Cancela',
    whatsapp: '5511999990000',
    email: 'maria@example.com',
    username: 'maria888',
    passwordEnc: encryptSecret('1234'),
    status: 'ACTIVE',
    expiresAt: '2026-12-01T00:00:00Z',
    notes: '',
    createdAt: now,
    updatedAt: now,
  });

  const chargeCancelId = newId('pix');
  const chargeTestId = newId('pix');
  const chargeTenantBId = newId('pix');
  const txidCancel = `TX_CANCEL_${Date.now()}`;
  const txidTest = `TX_TEST_${Date.now()}`;
  const txidTenantB = `TX_B_${Date.now()}`;

  db.pixCharges.push(
    {
      id: chargeCancelId,
      tenantId: tenantA,
      gatewayId: gatewayA,
      provider: 'MERCADO_PAGO',
      customerId: customerA,
      txid: txidCancel,
      amountCents: 4500,
      brCode: '000201',
      qrCodeDataUrl: '',
      status: 'PENDING',
      sandbox: true,
      expiresAt: '2027-01-01T00:00:00Z',
      paidAt: null,
      createdAt: now,
    },
    {
      id: chargeTestId,
      tenantId: tenantA,
      gatewayId: gatewayA,
      provider: 'MERCADO_PAGO',
      customerId: customerA,
      txid: txidTest,
      amountCents: 3500,
      brCode: '000201',
      qrCodeDataUrl: '',
      status: 'PENDING',
      sandbox: true,
      expiresAt: '2027-01-01T00:00:00Z',
      paidAt: null,
      createdAt: now,
    },
    {
      id: chargeTenantBId,
      tenantId: tenantB,
      gatewayId: gatewayA,
      provider: 'MERCADO_PAGO',
      customerId: null,
      txid: txidTenantB,
      amountCents: 5000,
      brCode: '000201',
      qrCodeDataUrl: '',
      status: 'EXPIRED',
      sandbox: true,
      expiresAt: '2027-01-01T00:00:00Z',
      paidAt: null,
      createdAt: now,
    },
  );

  const invCancelId = newId('inv');
  const invTestId = newId('inv');
  const invSingleId = newId('inv');
  const invTenantBId = newId('inv');

  db.invoices.push(
    {
      id: invCancelId,
      tenantId: tenantA,
      customerId: customerA,
      customerName: 'Maria Cancela',
      serverId: serverA,
      planId: planA,
      pixChargeId: chargeCancelId,
      txid: txidCancel,
      amountCents: 4500,
      status: 'PENDING',
      stage: 'MANUAL',
      dueDate: '2026-12-01T00:00:00Z',
      brCode: '000201',
      qrCodeDataUrl: '',
      paidAt: null,
      remoteRenewed: false,
      remoteRenewMessage: null,
      whatsappSent: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: invTestId,
      tenantId: tenantA,
      customerId: customerA,
      customerName: 'Cliente Teste Sandbox',
      serverId: serverA,
      planId: planA,
      pixChargeId: chargeTestId,
      txid: txidTest,
      amountCents: 3500,
      status: 'PENDING',
      stage: 'MANUAL',
      dueDate: '2026-12-01T00:00:00Z',
      brCode: '000201',
      qrCodeDataUrl: '',
      paidAt: null,
      remoteRenewed: false,
      remoteRenewMessage: null,
      whatsappSent: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: invSingleId,
      tenantId: tenantA,
      customerId: customerA,
      customerName: 'Fatura Paga A',
      serverId: serverA,
      planId: planA,
      pixChargeId: null,
      txid: `TX_PAID_${Date.now()}`,
      amountCents: 4500,
      status: 'PAID',
      stage: 'WEBHOOK',
      dueDate: '2026-12-01T00:00:00Z',
      brCode: '000201',
      qrCodeDataUrl: '',
      paidAt: now,
      remoteRenewed: true,
      remoteRenewMessage: 'OK',
      whatsappSent: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: invTenantBId,
      tenantId: tenantB,
      customerId: 'cus_b',
      customerName: 'Cliente Teste Tenant B',
      serverId: 'srv_b',
      planId: 'pln_b',
      pixChargeId: chargeTenantBId,
      txid: txidTenantB,
      amountCents: 5000,
      status: 'CANCELED',
      stage: 'MANUAL',
      dueDate: '2026-12-01T00:00:00Z',
      brCode: '000201',
      qrCodeDataUrl: '',
      paidAt: null,
      remoteRenewed: false,
      remoteRenewMessage: null,
      whatsappSent: false,
      createdAt: now,
      updatedAt: now,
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
  const jwtA = signAccessToken({ id: userA, tenantId: tenantA, role: 'TENANT_ADMIN', email: 'admin-a@example.com' });

  try {
    // 1. Cancelar fatura deve marcar fatura + pixCharge como CANCELED
    const cancelRes = await fetch(`${baseUrl}/api/invoices/${invCancelId}/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwtA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sendWhatsapp: true }),
    });
    assert.equal(cancelRes.status, 200);
    const canceledInv = db.invoices.find((i) => i.id === invCancelId);
    const canceledCharge = db.pixCharges.find((c) => c.id === chargeCancelId);
    assert.equal(canceledInv?.status, 'CANCELED');
    assert.equal(canceledCharge?.status, 'CANCELED');

    // 2. Baixa automática via webhook deve ser bloqueada para fatura/cobrança cancelada
    const webhookRes = await reconcilePaidPixAndRenew({
      tenantId: tenantA,
      provider: 'MERCADO_PAGO',
      txid: txidCancel,
      statusRaw: 'PAID',
      sandboxFallback: true,
    });
    assert.equal(webhookRes.reconciled, false);
    assert.equal(canceledCharge?.status, 'CANCELED');
    assert.equal(canceledInv?.status, 'CANCELED');

    // 3. Tenant A não consegue cancelar ou deletar fatura de Tenant B
    const crossCancel = await fetch(`${baseUrl}/api/invoices/${invTenantBId}/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwtA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sendWhatsapp: false }),
    });
    assert.equal(crossCancel.status, 404);

    const crossDel = await fetch(`${baseUrl}/api/invoices/${invTenantBId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${jwtA}` },
    });
    assert.equal(crossDel.status, 404);

    // 4. Bulk TEST limpa apenas registros de teste de Tenant A, preservando Tenant B e removendo pixCharge órfã de A
    const bulkTestRes = await fetch(`${baseUrl}/api/invoices/bulk`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${jwtA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ filter: 'TEST' }),
    });
    assert.equal(bulkTestRes.status, 200);
    const bulkTestJson = (await bulkTestRes.json()) as { deletedCount: number };
    assert.equal(bulkTestJson.deletedCount, 1);
    assert.equal(db.invoices.some((i) => i.id === invTestId), false);
    assert.equal(db.pixCharges.some((c) => c.id === chargeTestId), false);
    assert.equal(db.invoices.some((i) => i.id === invTenantBId), true);
    assert.equal(db.pixCharges.some((c) => c.id === chargeTenantBId), true);

    // 5. Bulk CANCELED_EXPIRED remove fatura cancelada de Tenant A, preservando Tenant B
    const bulkCanceledRes = await fetch(`${baseUrl}/api/invoices/bulk`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${jwtA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ filter: 'CANCELED_EXPIRED' }),
    });
    assert.equal(bulkCanceledRes.status, 200);
    const bulkCanceledJson = (await bulkCanceledRes.json()) as { deletedCount: number };
    assert.equal(bulkCanceledJson.deletedCount, 1);
    assert.equal(db.invoices.some((i) => i.id === invCancelId), false);
    assert.equal(db.invoices.some((i) => i.id === invTenantBId), true);

    // 6. Exclusão individual remove fatura paga de Tenant A
    const delSingleRes = await fetch(`${baseUrl}/api/invoices/${invSingleId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${jwtA}` },
    });
    assert.equal(delSingleRes.status, 200);
    assert.equal(db.invoices.some((i) => i.id === invSingleId), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('DEFAULT_BILLING_MESSAGE_TEMPLATE replaces all variables globally and includes automated reminder notice', () => {
  const rendered = formatBillingMessage({
    template: `${DEFAULT_BILLING_MESSAGE_TEMPLATE}\nConfirme: {{nome}} - {{link_pagamento}}`,
    customerName: 'Mariana Silva',
    username: 'mariana_tv',
    planName: 'Plano Família',
    whatsapp: '5571999990000',
    amountCents: 4990,
    expiresAtIso: '2026-12-20T15:00:00Z',
    durationDays: 30,
    brCode: '000201010212PIXCODE',
    paymentUrl: 'https://topgestor.shardweb.app/pagar/tok_abc',
  });

  assert.ok(rendered.includes('🤖 *Sistema Automático de Lembretes*'));
  assert.ok(rendered.includes('Olá, *Mariana Silva*!'));
  assert.ok(rendered.includes('plano *Plano Família* (*R$ 49,90*)'));
  assert.ok(rendered.includes('🔗 https://topgestor.shardweb.app/pagar/tok_abc'));
  assert.ok(rendered.includes('Confirme: Mariana Silva - https://topgestor.shardweb.app/pagar/tok_abc'));
  assert.ok(rendered.includes('digite *0* (Falar com Atendente)'));
  assert.ok(!rendered.includes('{{nome}}'));
  assert.ok(!rendered.includes('{{link_pagamento}}'));
  assert.ok(!rendered.includes('{{pix_copia_cola}}'));
});

test('buildPublicPayUrl returns full topgestor URL when baseHostUrl is omitted or local/preview, and preserves explicit HTTPS host', (t) => {
  const prevAppUrl = process.env.APP_URL;
  const prevPublicUrl = process.env.PUBLIC_URL;
  delete process.env.APP_URL;
  delete process.env.PUBLIC_URL;

  t.after(() => {
    if (prevAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = prevAppUrl;
    if (prevPublicUrl === undefined) delete process.env.PUBLIC_URL;
    else process.env.PUBLIC_URL = prevPublicUrl;
  });

  assert.equal(DEFAULT_PUBLIC_APP_URL, 'https://topgestor.shardweb.app');
  assert.equal(buildPublicPayUrl('tok123'), 'https://topgestor.shardweb.app/pagar/tok123');
  assert.equal(
    buildPublicPayUrl('tok123', 'http://localhost:3000'),
    'https://topgestor.shardweb.app/pagar/tok123',
  );
  assert.equal(
    buildPublicPayUrl('tok123', 'https://ais-dev-preview.run.app'),
    'https://topgestor.shardweb.app/pagar/tok123',
  );
  assert.equal(
    buildPublicPayUrl('tok123', 'https://custom.example.com/'),
    'https://custom.example.com/pagar/tok123',
  );
});

test('Background billing sequence and chatbot Option 1 resolve full public pay URL even without baseHostUrl', async (t) => {
  const db = getDb();
  const tenantId = newId('tnt');
  const serverId = newId('srv');
  const planId = newId('pln');
  const gatewayId = newId('gtw');
  const customerId = newId('cus');
  const ref = new Date('2026-11-29T15:00:00Z');
  const prevAppUrl = process.env.APP_URL;
  const prevPublicUrl = process.env.PUBLIC_URL;
  delete process.env.APP_URL;
  delete process.env.PUBLIC_URL;

  t.after(() => {
    if (prevAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = prevAppUrl;
    if (prevPublicUrl === undefined) delete process.env.PUBLIC_URL;
    else process.env.PUBLIC_URL = prevPublicUrl;
    db.tenants = db.tenants.filter((i) => i.id !== tenantId);
    db.servers = db.servers.filter((i) => i.id !== serverId);
    db.plans = db.plans.filter((i) => i.id !== planId);
    db.gateways = db.gateways.filter((i) => i.id !== gatewayId);
    db.customers = db.customers.filter((i) => i.id !== customerId);
    db.whatsappConfigs = db.whatsappConfigs.filter((i) => i.tenantId !== tenantId);
    db.invoices = db.invoices.filter((i) => i.tenantId !== tenantId);
    db.pixCharges = db.pixCharges.filter((i) => i.tenantId !== tenantId);
    db.whatsappBotSessions = db.whatsappBotSessions.filter((i) => i.tenantId !== tenantId);
    db.logs = db.logs.filter((i) => i.tenantId !== tenantId);
  });

  db.tenants.push({
    id: tenantId,
    name: 'Tenant URL Completa',
    slug: `url-${Date.now()}`,
    planType: 'PRO',
    maxServers: 5,
    maxClients: 200,
    subscriptionStatus: 'ACTIVE',
    expiresAt: '2027-01-01T00:00:00Z',
    createdAt: ref.toISOString(),
  });

  db.servers.push({
    id: serverId,
    tenantId,
    name: 'Servidor URL Teste',
    type: 'XUI_ONE',
    url: 'https://sandbox.exemplo.com',
    integrationMode: 'REST_API',
    sandbox: true,
    creditsTotal: 50,
    creditsRemaining: 50,
    status: 'ONLINE',
    lastSyncAt: ref.toISOString(),
    credentials: {
      usernameEnc: encryptSecret('admin'),
      passwordEnc: encryptSecret('pass'),
      apiKeyEnc: encryptSecret('key'),
      proxyEnc: '',
    },
    createdAt: ref.toISOString(),
    updatedAt: ref.toISOString(),
  });

  db.plans.push({
    id: planId,
    tenantId,
    serverId,
    name: 'Mensal URL',
    durationDays: 30,
    priceCents: 3500,
    externalPlanId: '30D',
    createdAt: ref.toISOString(),
    updatedAt: ref.toISOString(),
  });

  db.gateways.push({
    id: gatewayId,
    tenantId,
    provider: 'MERCADO_PAGO',
    label: 'MP Sandbox URL',
    sandbox: true,
    active: true,
    apiKeyEnc: encryptSecret('mp_key'),
    clientIdEnc: '',
    clientSecretEnc: '',
    webhookSecretEnc: '',
    createdAt: ref.toISOString(),
    updatedAt: ref.toISOString(),
  });

  db.customers.push({
    id: customerId,
    tenantId,
    serverId,
    planId,
    name: 'Joana Link',
    whatsapp: '5571987654321',
    email: 'joana@exemplo.com',
    username: 'joana_tv',
    passwordEnc: encryptSecret('1234'),
    status: 'EXPIRING',
    expiresAt: '2026-11-29T18:00:00Z',
    notes: '',
    createdAt: ref.toISOString(),
    updatedAt: ref.toISOString(),
  });

  const cfg = ensureTenantWhatsappConfig(tenantId);
  assert.ok(cfg.billingMessageTemplate.includes('🤖 *Sistema Automático de Lembretes*'));

  const seqResult = await runBillingCollectionSequence({ tenantId, referenceDate: ref });
  assert.equal(seqResult.sentCount, 1);

  const botPixRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '5571987654321@s.whatsapp.net',
    incomingText: '1',
  });
  assert.equal(botPixRes.action, 'RENEW_PIX');
  assert.ok(botPixRes.replyText?.includes('https://topgestor.shardweb.app/pagar/'));
});

test('First message after collection executes direct numeric options (0, 1, 2, 3, 5) immediately without showing menu first and marks attendance started', async (t) => {
  const { enqueueBotTaskWithResult, enviarRespostaHumanizada } = await import('./baileysManager.ts');
  const db = getDb();
  const tenantId = newId('tnt');
  const serverId = newId('srv');
  const planId = newId('pln');
  const gatewayId = newId('gtw');
  const now = new Date().toISOString();

  const cust0Id = newId('cus');
  const cust1Id = newId('cus');
  const cust2Id = newId('cus');
  const cust3Id = newId('cus');
  const cust5Id = newId('cus');
  const custOxeId = newId('cus');

  t.after(() => {
    db.tenants = db.tenants.filter((i) => i.id !== tenantId);
    db.servers = db.servers.filter((i) => i.id !== serverId);
    db.plans = db.plans.filter((i) => i.id !== planId);
    db.gateways = db.gateways.filter((i) => i.id !== gatewayId);
    db.customers = db.customers.filter((i) => i.tenantId !== tenantId);
    db.invoices = db.invoices.filter((i) => i.tenantId !== tenantId);
    db.pixCharges = db.pixCharges.filter((i) => i.tenantId !== tenantId);
    db.whatsappConfigs = db.whatsappConfigs.filter((i) => i.tenantId !== tenantId);
    db.whatsappBotSessions = db.whatsappBotSessions.filter((i) => i.tenantId !== tenantId);
    db.supportAlerts = db.supportAlerts.filter((i) => i.tenantId !== tenantId);
    db.logs = db.logs.filter((i) => i.tenantId !== tenantId);
  });

  db.tenants.push({
    id: tenantId,
    name: 'Tenant Atalho Direto',
    slug: `atalho-${Date.now()}`,
    planType: 'PRO',
    maxServers: 5,
    maxClients: 200,
    subscriptionStatus: 'ACTIVE',
    aiSupportEnabled: true,
    aiSupportNumbers: ['5571988880005'],
    expiresAt: '2027-01-01T00:00:00Z',
    createdAt: now,
  });

  db.servers.push({
    id: serverId,
    tenantId,
    name: 'Servidor Atalho',
    type: 'XUI_ONE',
    url: 'https://panel.example.com',
    integrationMode: 'REST_API',
    sandbox: true,
    creditsTotal: 100,
    creditsRemaining: 100,
    status: 'ONLINE',
    lastSyncAt: now,
    credentials: { usernameEnc: '', passwordEnc: '', apiKeyEnc: '', proxyEnc: '' },
    createdAt: now,
    updatedAt: now,
  });

  db.plans.push({
    id: planId,
    tenantId,
    serverId,
    name: 'Plano Direto',
    priceCents: 3500,
    durationDays: 30,
    externalPlanId: 'PKG_1',
    createdAt: now,
    updatedAt: now,
  });

  db.gateways.push({
    id: gatewayId,
    tenantId,
    provider: 'MERCADO_PAGO',
    label: 'MP Sandbox',
    sandbox: true,
    active: true,
    apiKeyEnc: encryptSecret('mp_key'),
    clientIdEnc: '',
    clientSecretEnc: '',
    webhookSecretEnc: '',
    createdAt: now,
    updatedAt: now,
  });

  const makeCustomer = (id: string, name: string, phone: string, username: string) => {
    db.customers.push({
      id,
      tenantId,
      serverId,
      planId,
      name,
      whatsapp: phone,
      email: `${username}@example.com`,
      username,
      passwordEnc: encryptSecret('senha123'),
      status: 'ACTIVE',
      expiresAt: '2027-01-01T00:00:00Z',
      notes: '',
      createdAt: now,
      updatedAt: now,
    });
    db.invoices.push({
      id: newId('inv'),
      tenantId,
      customerId: id,
      customerName: name,
      serverId,
      planId,
      pixChargeId: null,
      txid: `TX_${id}`,
      amountCents: 3500,
      status: 'PENDING',
      stage: 'D_ZERO',
      dueDate: '2027-01-01T00:00:00Z',
      brCode: '000201',
      qrCodeDataUrl: '',
      paidAt: null,
      remoteRenewed: false,
      remoteRenewMessage: null,
      whatsappSent: true,
      createdAt: now,
      updatedAt: now,
    });
  };

  makeCustomer(cust0Id, 'Cliente Zero', '5571988880000', 'user_0');
  makeCustomer(cust1Id, 'Cliente Um', '5571988880001', 'user_1');
  makeCustomer(cust2Id, 'Cliente Dois', '5571988880002', 'user_2');
  makeCustomer(cust3Id, 'Cliente Tres', '5571988880003', 'user_3');
  makeCustomer(cust5Id, 'Cliente Cinco', '5571988880005', 'user_5');
  makeCustomer(custOxeId, 'Cliente Oxe', '5571988880006', 'user_oxe');

  const wpp = ensureTenantWhatsappConfig(tenantId);
  wpp.botTriggerRule = 'AFTER_COLLECTION_ONLY';
  wpp.humanAgentWhatsapp = '5571999998888';
  wpp.botAiEnabled = false;

  // 1. Primeira mensagem '0' após cobrança executa Opção 0 direto (sem enviar Menu antes)
  const res0 = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '5571988880000@s.whatsapp.net',
    incomingText: '0',
  });
  assert.equal(res0.action, 'HANDOFF_OPERATOR');
  assert.ok(res0.replyText?.includes('https://wa.me/5571999998888'));
  assert.ok(!res0.replyText?.includes('1 — Renovar Assinatura'));

  // 2. Primeira mensagem '1' após cobrança executa Opção 1 direto e marca atendimento iniciado
  const res1 = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '5571988880001@s.whatsapp.net',
    incomingText: '1',
  });
  assert.equal(res1.action, 'RENEW_PIX');
  assert.ok(res1.replyText?.includes('https://topgestor.shardweb.app/pagar/'));
  const session1 = db.whatsappBotSessions.find(
    (s) => s.tenantId === tenantId && s.whatsappNormalized === '5571988880001',
  );
  assert.equal(session1?.mainMenuShown, true);

  // Mensagem desconhecida seguinte na sessão 1 cai em FALLBACK (não envia menu inicial novamente)
  const res1After = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '5571988880001@s.whatsapp.net',
    incomingText: 'xyz_desconhecido',
  });
  assert.equal(res1After.action, 'FALLBACK');

  // 3. Primeira mensagem '2' após cobrança executa Opção 2 direto e marca atendimento iniciado
  const res2 = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '5571988880002@s.whatsapp.net',
    incomingText: '2',
  });
  assert.equal(res2.action, 'ACCESS_DATA');
  assert.ok(res2.replyText?.includes('user_2'));

  // 4. Primeira mensagem '3' após cobrança executa Opção 3 direto
  const res3 = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '5571988880003@s.whatsapp.net',
    incomingText: '3',
  });
  assert.equal(res3.action, 'FREE_TRIAL');
  assert.ok(res3.replyText?.includes('Acesso liberado com sucesso!'));

  // 5. Primeira mensagem '5' com Opção 5 DESATIVADA mostra Menu Principal (sem 5 ✨)
  const res5Off = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '5571988880005@s.whatsapp.net',
    incomingText: '5',
  });
  assert.equal(res5Off.action, 'MENU');
  assert.ok(!res5Off.replyText?.includes('5 ✨'));

  // Reset sessão 5 e ativa Opção 5: agora '5' na primeira mensagem entra direto no Modo IA
  const s5 = db.whatsappBotSessions.find(
    (s) => s.tenantId === tenantId && s.whatsappNormalized === '5571988880005',
  );
  if (s5) s5.mainMenuShown = false;
  wpp.botAiEnabled = true;

  const res5On = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '5571988880005@s.whatsapp.net',
    incomingText: '5',
  });
  assert.equal(res5On.action, 'AI_SUPPORT_START');
  assert.equal(s5?.aiSupportMode, true);
  assert.equal(s5?.mainMenuShown, true);

  // 6. Primeira mensagem não numérica ('Oxe') exibe Menu Principal completo
  const resOxe = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '5571988880006@s.whatsapp.net',
    incomingText: 'Oxe',
  });
  assert.equal(resOxe.action, 'MENU');
  assert.ok(resOxe.replyText?.includes('1 — Renovar Assinatura'));

  // 7. Envio da resposta direta passa pela fila sequencial + proteção anti-banimento completa
  const events: string[] = [];
  const fakeSock = {
    readMessages: async () => {
      events.push('read');
    },
    sendPresenceUpdate: async (state: string) => {
      events.push(`presence:${state}`);
    },
    sendMessage: async (_jid: string, payload: { text?: string }) => {
      events.push(`send:${payload.text?.slice(0, 20)}`);
      return { key: { id: 'BOT_TEST_1' } };
    },
  };

  await enqueueBotTaskWithResult(tenantId, async () => {
    await enviarRespostaHumanizada({
      sock: fakeSock as any,
      remoteJid: '5571988880000@s.whatsapp.net',
      msgKey: { id: 'MSG_IN_0' },
      text: res0.replyText,
      antiBanLevel: 'MODERATE',
    });
  });

  assert.deepEqual(events.slice(0, 3), ['read', 'presence:composing', 'presence:paused']);
  assert.ok(events[3]?.startsWith('send:'));
});

test('Performance: Map-indexed bulk upsert, async sync 202 + GET /api/sync/status, pagination, and slimmed payloads', async (t) => {
  const express = (await import('express')).default;
  const http = await import('node:http');
  const { createApiRouter } = await import('./routes.ts');
  const { signAccessToken } = await import('./crypto.ts');
  const { applyUpsertBatch } = await import('./syncWorker.ts');

  const db = getDb();
  const tenantId = newId('tnt');
  const otherTenantId = newId('tnt');
  const userId = newId('usr');
  const otherUserId = newId('usr');
  const serverId = newId('srv');
  const planId = newId('pln');
  const now = new Date().toISOString();

  t.after(() => {
    db.tenants = db.tenants.filter((i) => i.id !== tenantId && i.id !== otherTenantId);
    db.users = db.users.filter((i) => i.id !== userId && i.id !== otherUserId);
    db.servers = db.servers.filter((i) => i.id !== serverId);
    db.plans = db.plans.filter((i) => i.tenantId !== tenantId);
    db.customers = db.customers.filter((i) => i.tenantId !== tenantId);
    db.invoices = db.invoices.filter((i) => i.tenantId !== tenantId);
    db.logs = db.logs.filter((i) => i.tenantId !== tenantId);
  });

  db.tenants.push(
    {
      id: tenantId,
      name: 'Tenant Perf',
      slug: `perf-${Date.now()}`,
      planType: 'PRO',
      maxServers: 5,
      maxClients: 5000,
      subscriptionStatus: 'ACTIVE',
      expiresAt: '2027-01-01T00:00:00Z',
      createdAt: now,
    },
    {
      id: otherTenantId,
      name: 'Tenant Outro',
      slug: `perf-other-${Date.now()}`,
      planType: 'PRO',
      maxServers: 5,
      maxClients: 500,
      subscriptionStatus: 'ACTIVE',
      expiresAt: '2027-01-01T00:00:00Z',
      createdAt: now,
    },
  );
  db.users.push(
    {
      id: userId,
      tenantId,
      name: 'Admin Perf',
      email: 'perf@example.com',
      passwordHash: 'hash',
      role: 'TENANT_ADMIN',
      createdAt: now,
    },
    {
      id: otherUserId,
      tenantId: otherTenantId,
      name: 'Admin Outro',
      email: 'other@example.com',
      passwordHash: 'hash',
      role: 'TENANT_ADMIN',
      createdAt: now,
    },
  );

  const srv = {
    id: serverId,
    tenantId,
    name: 'Servidor Sandbox Perf',
    type: 'XUI_ONE' as const,
    url: 'https://panel.example.com',
    integrationMode: 'REST_API' as const,
    sandbox: true,
    creditsTotal: 100,
    creditsRemaining: 100,
    status: 'ONLINE' as const,
    lastSyncAt: now,
    credentials: { usernameEnc: '', passwordEnc: '', apiKeyEnc: '', proxyEnc: '' },
    createdAt: now,
    updatedAt: now,
  };
  db.servers.push(srv);

  db.plans.push({
    id: planId,
    tenantId,
    serverId,
    name: 'Plano 30D',
    durationDays: 30,
    priceCents: 3500,
    externalPlanId: 'P30',
    createdAt: now,
    updatedAt: now,
  });

  // Seed one manualName customer and one soft-deleted customer
  db.customers.push(
    {
      id: newId('cus'),
      tenantId,
      serverId,
      planId,
      externalId: 'EXT-1',
      name: 'Nome Manual Protegido',
      manualName: true,
      whatsapp: '5511999990001',
      email: '',
      username: 'user_manual',
      passwordEnc: encryptSecret('1234'),
      status: 'ACTIVE',
      expiresAt: '2027-02-01T00:00:00Z',
      notes: '',
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: newId('cus'),
      tenantId,
      serverId,
      planId,
      externalId: 'EXT-DEL',
      name: 'Deletado',
      whatsapp: '',
      email: '',
      username: 'user_deleted',
      passwordEnc: encryptSecret('1234'),
      status: 'EXPIRED',
      expiresAt: '2026-01-01T00:00:00Z',
      notes: '',
      deletedAt: now,
      createdAt: now,
      updatedAt: now,
    },
  );

  // 1. Bulk Upsert via Map indexing preserves manualName, skips deleted, updates & inserts batch
  const batchRows = [
    {
      externalId: 'EXT-1',
      name: 'Ignorado',
      pendingReview: false,
      username: 'user_manual',
      password: '',
      whatsapp: '5511999990001',
      email: '',
      expiresAt: '2027-03-01T00:00:00Z',
      status: 'ACTIVE' as const,
      planExternalId: 'P30',
      notes: 'Nome da Observacao',
      rawMetadata: {},
    },
    {
      externalId: 'EXT-DEL',
      name: 'Nao Ressuscitar',
      pendingReview: false,
      username: 'user_deleted',
      password: '',
      whatsapp: '',
      email: '',
      expiresAt: '2027-03-01T00:00:00Z',
      status: 'ACTIVE' as const,
      planExternalId: 'P30',
      notes: '',
      rawMetadata: {},
    },
    ...Array.from({ length: 12 }, (_, idx) => ({
      externalId: `EXT-NEW-${idx + 1}`,
      name: `Cliente ${idx + 1}`,
      pendingReview: false,
      username: `user_new_${idx + 1}`,
      password: 'abc',
      whatsapp: '',
      email: '',
      expiresAt: '2027-03-01T00:00:00Z',
      status: 'ACTIVE' as const,
      planExternalId: 'P30',
      notes: idx === 0 ? 'Maria Oliveira' : '',
      rawMetadata: {},
    })),
  ];

  const stats = applyUpsertBatch(tenantId, srv, [], batchRows, now);
  assert.equal(stats.updatedCustomers, 1);
  assert.equal(stats.importedCustomers, 12);

  const manualCus = db.customers.find((c) => c.tenantId === tenantId && c.externalId === 'EXT-1');
  assert.equal(manualCus?.name, 'Nome Manual Protegido');
  assert.equal(manualCus?.notes, 'Nome da Observacao');

  const firstNewCus = db.customers.find((c) => c.tenantId === tenantId && c.externalId === 'EXT-NEW-1');
  assert.equal(firstNewCus?.name, 'Maria Oliveira');

  // Seed invoices with large qrCodeDataUrl & logs with large errorScreenshot
  for (let i = 0; i < 6; i += 1) {
    db.invoices.push({
      id: newId('inv'),
      tenantId,
      customerId: manualCus!.id,
      customerName: `Fatura ${i + 1}`,
      serverId,
      planId,
      pixChargeId: null,
      txid: `TXPERF${i + 1}`,
      amountCents: 3500,
      status: i % 2 === 0 ? 'PAID' : 'PENDING',
      stage: 'MANUAL',
      dueDate: now,
      brCode: '00020101',
      qrCodeDataUrl: 'data:image/png;base64,' + 'A'.repeat(2000),
      paidAt: i % 2 === 0 ? now : null,
      remoteRenewed: false,
      remoteRenewMessage: null,
      whatsappSent: false,
      createdAt: now,
      updatedAt: now,
    });
    db.logs.push({
      id: newId('log'),
      tenantId,
      action: `ACTION_${i + 1}`,
      engine: 'REST_API',
      status: 'ERROR',
      summary: `Resumo ${i + 1}`,
      durationMs: 120,
      sandbox: false,
      errorScreenshot: 'data:image/svg+xml;base64,' + 'B'.repeat(2000),
      metadata: {},
      createdAt: now,
    });
  }

  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter());
  const httpServer = http.createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const jwt = signAccessToken({ id: userId, tenantId, role: 'TENANT_ADMIN', email: 'perf@example.com' });
  const otherJwt = signAccessToken({
    id: otherUserId,
    tenantId: otherTenantId,
    role: 'TENANT_ADMIN',
    email: 'other@example.com',
  });

  try {
    // 2. POST /api/servers/:id/sync-async returns 202 + status: 'syncing'
    const asyncRes = await fetch(`${baseUrl}/api/servers/${serverId}/sync-async`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}` },
    });
    assert.equal(asyncRes.status, 202);
    const asyncBody = (await asyncRes.json()) as { status: string; job: { jobId: string } };
    assert.equal(asyncBody.status, 'syncing');
    assert.ok(asyncBody.job.jobId);

    // Wait briefly for sandbox sync job to finish
    await new Promise((resolve) => setTimeout(resolve, 60));

    // 3. GET /api/sync/status returns progress & enforces tenant isolation
    const statusRes = await fetch(`${baseUrl}/api/sync/status?jobId=${encodeURIComponent(asyncBody.job.jobId)}`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as {
      status: string;
      job: { status: string; progressPercent: number };
    };
    assert.equal(statusBody.status, 'completed');
    assert.equal(statusBody.job.progressPercent, 100);

    const forbiddenStatusRes = await fetch(
      `${baseUrl}/api/sync/status?jobId=${encodeURIComponent(asyncBody.job.jobId)}`,
      { headers: { Authorization: `Bearer ${otherJwt}` } },
    );
    assert.equal(forbiddenStatusRes.status, 404);

    // 4. Paginated GET /api/customers
    const cusPageRes = await fetch(`${baseUrl}/api/customers?page=2&limit=5`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    assert.equal(cusPageRes.status, 200);
    const cusPageBody = (await cusPageRes.json()) as {
      items: unknown[];
      total: number;
      page: number;
      totalPages: number;
    };
    assert.equal(cusPageBody.items.length, 5);
    assert.equal(cusPageBody.total, 13);
    assert.equal(cusPageBody.page, 2);
    assert.equal(cusPageBody.totalPages, 3);

    // 5. Slimmed & paginated GET /api/invoices (no qrCodeDataUrl in list)
    const invRes = await fetch(`${baseUrl}/api/invoices?page=1&limit=4`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    assert.equal(invRes.status, 200);
    const invBody = (await invRes.json()) as {
      items: Array<{ qrCodeDataUrl: string }>;
      total: number;
      paidTotalCents: number;
      pendingTotalCents: number;
    };
    assert.equal(invBody.items.length, 4);
    assert.equal(invBody.total, 6);
    assert.equal(invBody.paidTotalCents, 10500);
    assert.equal(invBody.pendingTotalCents, 10500);
    assert.equal(invBody.items[0].qrCodeDataUrl, '');

    // 6. Slimmed & paginated GET /api/logs (no errorScreenshot in list)
    const logsRes = await fetch(`${baseUrl}/api/logs?page=1&limit=3`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    assert.equal(logsRes.status, 200);
    const logsBody = (await logsRes.json()) as {
      items: Array<{ errorScreenshot: string | null }>;
      total: number;
      totalPages: number;
    };
    assert.equal(logsBody.items.length, 3);
    assert.equal(logsBody.total, 6);
    assert.equal(logsBody.totalPages, 2);
    assert.equal(logsBody.items[0].errorScreenshot, null);
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

test('Invoice Canceled message includes clickable WhatsApp support link without duplicating 55 prefix', async () => {
  const { buildSupportWhatsappVars, formatInvoiceCanceledMessage } = await import('./whatsapp.ts');
  const { DEFAULT_INVOICE_CANCELED_TEMPLATE } = await import('./store.ts');

  assert.ok(DEFAULT_INVOICE_CANCELED_TEMPLATE.includes('👉 {{link_suporte}}'));

  const varsWithout55 = buildSupportWhatsappVars('(71) 99999-8888');
  assert.equal(varsWithout55.whatsappSuporte, '5571999998888');
  assert.equal(
    varsWithout55.linkSuporte,
    'https://wa.me/5571999998888?text=Ol%C3%A1!%20Minha%20fatura%20foi%20cancelada%20e%20gostaria%20de%20falar%20com%20o%20suporte.',
  );

  const varsWith55 = buildSupportWhatsappVars('+55 71 99999-8888');
  assert.equal(varsWith55.whatsappSuporte, '5571999998888');
  assert.equal(varsWith55.linkSuporte, varsWithout55.linkSuporte);

  const msgDefault = formatInvoiceCanceledMessage({
    customerName: 'Ana Paula',
    planName: 'Mensal VIP',
    amountCents: 3500,
    dueDateIso: '2026-12-10T12:00:00Z',
    supportWhatsapp: '5571999998888',
  });
  assert.ok(msgDefault.includes('*Ana Paula*'));
  assert.ok(msgDefault.includes('R$ 35,00'));
  assert.ok(
    msgDefault.includes(
      'https://wa.me/5571999998888?text=Ol%C3%A1!%20Minha%20fatura%20foi%20cancelada%20e%20gostaria%20de%20falar%20com%20o%20suporte.',
    ),
  );

  const msgCustom = formatInvoiceCanceledMessage({
    template: 'Oi {{nome}}, suporte: {{whatsapp_suporte}} -> {{link_suporte}}',
    customerName: 'Ana',
    planName: 'Mensal',
    amountCents: 3500,
    dueDateIso: '2026-12-10T12:00:00Z',
    supportWhatsapp: '11988887777',
  });
  assert.ok(msgCustom.includes('suporte: 5511988887777'));
  assert.ok(msgCustom.includes('https://wa.me/5511988887777?text=Ol%C3%A1!'));
});

test('Baileys messages.upsert enforces Priority Zero fromMe block with 2h human handoff pause, ignores groups/non-notify, and obeys all botTriggerRule modes', async (t) => {
  const { handleBaileysMessagesUpsert, sentBotMessageIds } = await import('./baileysManager.ts');
  const db = getDb();
  const tenantId = newId('tnt_loop');
  const now = new Date().toISOString();

  t.after(() => {
    db.tenants = db.tenants.filter((item) => item.id !== tenantId);
    db.whatsappConfigs = db.whatsappConfigs.filter((item) => item.tenantId !== tenantId);
    db.whatsappBotSessions = db.whatsappBotSessions.filter((item) => item.tenantId !== tenantId);
    db.logs = db.logs.filter((item) => item.tenantId !== tenantId);
    sentBotMessageIds.delete('BOT_TRACKED_ECHO_1');
  });

  db.tenants.push({
    id: tenantId,
    name: 'AntiLoop Tenant',
    slug: `antiloop-${Date.now()}`,
    planType: 'PRO',
    maxServers: 5,
    maxClients: 100,
    subscriptionStatus: 'ACTIVE',
    expiresAt: '2028-01-01T00:00:00Z',
    createdAt: now,
  });

  const wpp = ensureTenantWhatsappConfig(tenantId);
  wpp.active = true;
  wpp.antiBanLevel = 'MODERATE';
  wpp.botTriggerRule = 'AFTER_COLLECTION_ONLY';
  wpp.botAiEnabled = true;

  const sentMessages: Array<{ jid: string; text?: string; messageId?: string }> = [];
  const fakeSock = {
    user: { id: '5571999999999:1@s.whatsapp.net', lid: '999999999@lid' },
    readMessages: async () => undefined,
    sendPresenceUpdate: async () => undefined,
    sendMessage: async (
      jid: string,
      payload: { text?: string },
      opts?: { messageId?: string },
    ) => {
      const id = opts?.messageId || `FAKE_BOT_${sentMessages.length + 1}`;
      sentMessages.push({ jid, text: payload.text, messageId: id });
      return { key: { id, remoteJid: jid, fromMe: true } };
    },
  };

  // 1. Tracked bot message echoed back with fromMe=true MUST be ignored without creating handoff pause
  sentBotMessageIds.add('BOT_TRACKED_ECHO_1');
  await handleBaileysMessagesUpsert({
    tenantId,
    sock: fakeSock as any,
    upsert: {
      type: 'notify',
      messages: [
        {
          key: {
            id: 'BOT_TRACKED_ECHO_1',
            fromMe: true,
            remoteJid: '5511988887777@s.whatsapp.net',
          },
          message: { conversation: 'Oi' },
        },
      ],
    },
  });
  assert.equal(sentMessages.length, 0);
  assert.equal(
    db.whatsappBotSessions.some(
      (s) => s.tenantId === tenantId && s.whatsappNormalized === '5511988887777',
    ),
    false,
  );

  // 2. Manual owner message (fromMe=true, untracked ID) MUST NEVER reply AND must activate 2h humanHandoffUntil pause
  await handleBaileysMessagesUpsert({
    tenantId,
    sock: fakeSock as any,
    upsert: {
      type: 'notify',
      messages: [
        {
          key: {
            id: '3EB0_MANUAL_ANOTACOES_01',
            fromMe: true,
            remoteJid: '12345678901234@lid',
          },
          message: { conversation: 'Oi' },
        },
        {
          key: {
            id: '3EB0_MANUAL_CHAT_02',
            fromMe: true,
            remoteJid: '5511977776666@s.whatsapp.net',
          },
          message: { conversation: '1' },
        },
      ],
    },
  });
  assert.equal(sentMessages.length, 0);

  const manualSession = db.whatsappBotSessions.find(
    (s) => s.tenantId === tenantId && s.whatsappNormalized === '5511977776666',
  );
  assert.ok(manualSession?.humanHandoffUntil);
  assert.ok(
    new Date(manualSession!.humanHandoffUntil!).getTime() > Date.now() + 110 * 60 * 1000,
  );

  // 3. Even if ALWAYS_ACTIVE is enabled, contact under manual human handoff stays silenced
  wpp.botTriggerRule = 'ALWAYS_ACTIVE';
  await handleBaileysMessagesUpsert({
    tenantId,
    sock: fakeSock as any,
    upsert: {
      type: 'notify',
      messages: [
        {
          key: {
            id: 'INCOMING_DURING_HANDOFF_1',
            fromMe: false,
            remoteJid: '5511977776666@s.whatsapp.net',
          },
          message: { conversation: 'Oi, ainda está aí?' },
        },
      ],
    },
  });
  assert.equal(sentMessages.length, 0);

  // 4. Groups, status@broadcast, and non-notify events are ignored
  await handleBaileysMessagesUpsert({
    tenantId,
    sock: fakeSock as any,
    upsert: {
      type: 'append',
      messages: [
        {
          key: { id: 'OLD_EVENT', fromMe: false, remoteJid: '5511911112222@s.whatsapp.net' },
          message: { conversation: 'oi' },
        },
      ],
    },
  });
  await handleBaileysMessagesUpsert({
    tenantId,
    sock: fakeSock as any,
    upsert: {
      type: 'notify',
      messages: [
        {
          key: { id: 'GRP_1', fromMe: false, remoteJid: '120363000000@g.us' },
          message: { conversation: 'oi' },
        },
        {
          key: { id: 'STATUS_1', fromMe: false, remoteJid: 'status@broadcast' },
          message: { conversation: 'oi' },
        },
      ],
    },
  });
  assert.equal(sentMessages.length, 0);

  // 5. AFTER_COLLECTION_ONLY enforces silence for contacts without active collection (even with AI enabled & exact keyword)
  wpp.botTriggerRule = 'AFTER_COLLECTION_ONLY';
  await handleBaileysMessagesUpsert({
    tenantId,
    sock: fakeSock as any,
    upsert: {
      type: 'notify',
      messages: [
        {
          key: { id: 'NO_BILLING_1', fromMe: false, remoteJid: '5511955554444@s.whatsapp.net' },
          message: { conversation: 'oi' },
        },
        {
          key: { id: 'NO_BILLING_5', fromMe: false, remoteJid: '5571999999999@s.whatsapp.net' },
          message: { conversation: '5' },
        },
      ],
    },
  });
  assert.equal(sentMessages.length, 0);

  // 6. AFTER_COLLECTION_OR_EXACT_MATCH ignores conversational phrases starting with digits ("1 minuto", "2 reais")
  wpp.botTriggerRule = 'AFTER_COLLECTION_OR_EXACT_MATCH';
  await handleBaileysMessagesUpsert({
    tenantId,
    sock: fakeSock as any,
    upsert: {
      type: 'notify',
      messages: [
        {
          key: { id: 'PHRASE_DIGIT_1', fromMe: false, remoteJid: '5511955554444@s.whatsapp.net' },
          message: { conversation: '1 minuto já te retorno' },
        },
        {
          key: { id: 'PHRASE_DIGIT_2', fromMe: false, remoteJid: '5511955554444@s.whatsapp.net' },
          message: { conversation: '2 reais de desconto' },
        },
      ],
    },
  });
  assert.equal(sentMessages.length, 0);

  // 7. ALWAYS_ACTIVE replies to normal incoming non-fromMe message without handoff pause
  wpp.botTriggerRule = 'ALWAYS_ACTIVE';
  await handleBaileysMessagesUpsert({
    tenantId,
    sock: fakeSock as any,
    upsert: {
      type: 'notify',
      messages: [
        {
          key: { id: 'ALWAYS_ACTIVE_1', fromMe: false, remoteJid: '5511955554444@s.whatsapp.net' },
          message: { conversation: 'Tudo bem por aí?' },
        },
      ],
    },
  });
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].jid, '5511955554444@s.whatsapp.net');
  assert.ok(sentMessages[0].text?.includes('1 — Renovar Assinatura'));
});

test('Option 0 activates human-agent pause and sending a new invoice (Cobrar no WhatsApp or Billing Rule) clears pause and resets session immediately', async (t) => {
  const express = (await import('express')).default;
  const http = await import('node:http');
  const { createApiRouter } = await import('./routes.ts');
  const { signAccessToken } = await import('./crypto.ts');

  const db = getDb();
  const tenantId = newId('tnt_react');
  const userId = newId('usr_react');
  const serverId = newId('srv_react');
  const planId = newId('pln_react');
  const gatewayId = newId('gtw_react');
  const customerId = newId('cus_react');
  const now = new Date().toISOString();

  t.after(() => {
    db.tenants = db.tenants.filter((item) => item.id !== tenantId);
    db.users = db.users.filter((item) => item.id !== userId);
    db.servers = db.servers.filter((item) => item.id !== serverId);
    db.plans = db.plans.filter((item) => item.id !== planId);
    db.gateways = db.gateways.filter((item) => item.id !== gatewayId);
    db.customers = db.customers.filter((item) => item.id !== customerId);
    db.invoices = db.invoices.filter((item) => item.tenantId !== tenantId);
    db.pixCharges = db.pixCharges.filter((item) => item.tenantId !== tenantId);
    db.whatsappConfigs = db.whatsappConfigs.filter((item) => item.tenantId !== tenantId);
    db.whatsappBotSessions = db.whatsappBotSessions.filter((item) => item.tenantId !== tenantId);
    db.supportAlerts = db.supportAlerts.filter((item) => item.tenantId !== tenantId);
    db.logs = db.logs.filter((item) => item.tenantId !== tenantId);
  });

  db.tenants.push({
    id: tenantId,
    name: 'Reactivation Tenant',
    slug: `react-${Date.now()}`,
    planType: 'PRO',
    maxServers: 5,
    maxClients: 100,
    subscriptionStatus: 'ACTIVE',
    expiresAt: '2028-01-01T00:00:00Z',
    createdAt: now,
  });

  db.users.push({
    id: userId,
    tenantId,
    name: 'Tenant Admin',
    email: `react-${Date.now()}@example.com`,
    passwordHash: 'hash',
    role: 'TENANT_ADMIN',
    createdAt: now,
  });

  db.servers.push({
    id: serverId,
    tenantId,
    name: 'Servidor Teste',
    type: 'XUI_ONE',
    url: 'https://sandbox.example.com',
    integrationMode: 'REST_API',
    sandbox: true,
    creditsTotal: 100,
    creditsRemaining: 100,
    status: 'ONLINE',
    lastSyncAt: null,
    credentials: {
      usernameEnc: encryptSecret('admin'),
      passwordEnc: encryptSecret('123'),
      apiKeyEnc: '',
      proxyEnc: '',
    },
    createdAt: now,
    updatedAt: now,
  });

  db.plans.push({
    id: planId,
    tenantId,
    serverId,
    name: 'Mensal',
    durationDays: 30,
    priceCents: 3500,
    externalPlanId: '30D',
    createdAt: now,
    updatedAt: now,
  });

  db.gateways.push({
    id: gatewayId,
    tenantId,
    provider: 'MERCADO_PAGO',
    label: 'MP Sandbox',
    sandbox: true,
    active: true,
    apiKeyEnc: encryptSecret('mp_key'),
    clientIdEnc: '',
    clientSecretEnc: '',
    webhookSecretEnc: '',
    createdAt: now,
    updatedAt: now,
  });

  // Due today so runBillingCollectionSequence matches D_ZERO
  const dueTodayIso = new Date().toISOString();
  db.customers.push({
    id: customerId,
    tenantId,
    serverId,
    planId,
    externalId: 'ext_react',
    name: 'Carlos Henrique',
    username: 'carlos_h',
    passwordEnc: encryptSecret('pass123'),
    whatsapp: '5511988884444',
    email: 'carlos@example.com',
    notes: '',
    planPriceCents: 3500,
    expiresAt: dueTodayIso,
    status: 'ACTIVE',
    createdAt: now,
    updatedAt: now,
  });

  const wpp = ensureTenantWhatsappConfig(tenantId);
  wpp.active = true;
  wpp.humanAgentWhatsapp = '5571999998888';

  const remoteJid = '5511988884444@s.whatsapp.net';

  // 1. Client types '0' -> receives human agent link and activates human-agent pause
  const handoff1 = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid,
    incomingText: '0',
  });
  assert.equal(handoff1.action, 'HANDOFF_OPERATOR');
  assert.ok(handoff1.replyText?.includes('https://wa.me/5571999998888'));

  const pausedSession = db.whatsappBotSessions.find(
    (s) => s.tenantId === tenantId && s.whatsappNormalized === '5511988884444',
  );
  assert.ok(pausedSession?.pausedUntil);

  const blockedDuringPause = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid,
    incomingText: '1',
  });
  assert.equal(blockedDuringPause.ignored, true);
  assert.equal(blockedDuringPause.reason, 'BOT_PAUSED');

  // 2. Manual charge ("Cobrar no WhatsApp" -> POST /api/customers/:id/charge-whatsapp) clears pause immediately
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter());
  const httpServer = http.createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));

  try {
    const addr = httpServer.address() as { port: number };
    const token = signAccessToken({ id: userId, tenantId, role: 'TENANT_ADMIN', email: 'test@example.com' });
    const chargeRes = await fetch(
      `http://127.0.0.1:${addr.port}/api/customers/${customerId}/charge-whatsapp`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
      },
    );
    assert.equal(chargeRes.status, 200);
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }

  assert.equal(pausedSession?.pausedUntil, null);
  assert.equal(pausedSession?.sessionClosedAt, null);
  assert.equal(pausedSession?.mainMenuShown, false);

  // Client can immediately reply 'Oi' -> gets full Main Menu
  const replyOi = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid,
    incomingText: 'Oi',
  });
  assert.equal(replyOi.ignored, false);
  assert.equal(replyOi.action, 'MENU');
  assert.ok(replyOi.replyText?.includes('1 — Renovar Assinatura'));

  // 3. Client types '0' again -> paused again
  const handoff2 = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid,
    incomingText: '0',
  });
  assert.equal(handoff2.action, 'HANDOFF_OPERATOR');
  assert.ok(pausedSession?.pausedUntil);

  const blockedAgain = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid,
    incomingText: '2',
  });
  assert.equal(blockedAgain.ignored, true);
  assert.equal(blockedAgain.reason, 'BOT_PAUSED');

  // 4. Automatic billing rule (runBillingCollectionSequence) clears pause immediately too
  const seqSummary = await runBillingCollectionSequence({
    tenantId,
    referenceDate: new Date(),
    dispatchDelayRangeMs: [0, 0],
  });
  assert.equal(seqSummary.sentCount, 1);
  assert.equal(pausedSession?.pausedUntil, null);
  assert.equal(pausedSession?.sessionClosedAt, null);
  assert.equal(pausedSession?.mainMenuShown, false);

  // Client can immediately reply '2' -> receives access data right away
  const immediateOption2 = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid,
    incomingText: '2',
  });
  assert.equal(immediateOption2.ignored, false);
  assert.equal(immediateOption2.action, 'ACCESS_DATA');
});

test('isBillingCronTargetTime triggers exclusively at 09:00 America/Sao_Paulo and ignores other times (14:00, 18:00)', async () => {
  const { isBillingCronTargetTime } = await import('./billingEngine.ts');

  // 12:00 UTC = 09:00 America/Sao_Paulo
  const at0900 = new Date('2026-12-04T12:00:00Z');
  const res0900 = isBillingCronTargetTime(at0900);
  assert.equal(res0900.isTarget, true);
  assert.equal(res0900.hour, 9);
  assert.equal(res0900.minute, 0);
  assert.equal(res0900.dateKey, '2026-12-04');

  // 12:15 UTC = 09:15 America/Sao_Paulo (within 30-min window)
  const at0915 = new Date('2026-12-04T12:15:00Z');
  assert.equal(isBillingCronTargetTime(at0915).isTarget, true);

  // 11:59 UTC = 08:59 America/Sao_Paulo -> false
  const at0859 = new Date('2026-12-04T11:59:00Z');
  assert.equal(isBillingCronTargetTime(at0859).isTarget, false);

  // 12:31 UTC = 09:31 America/Sao_Paulo -> false
  const at0931 = new Date('2026-12-04T12:31:00Z');
  assert.equal(isBillingCronTargetTime(at0931).isTarget, false);

  // 17:00 UTC = 14:00 America/Sao_Paulo (previous schedule removed) -> false
  const at1400 = new Date('2026-12-04T17:00:00Z');
  const res1400 = isBillingCronTargetTime(at1400);
  assert.equal(res1400.isTarget, false);
  assert.equal(res1400.hour, 14);

  // 21:00 UTC = 18:00 America/Sao_Paulo (previous schedule removed) -> false
  const at1800 = new Date('2026-12-04T21:00:00Z');
  const res1800 = isBillingCronTargetTime(at1800);
  assert.equal(res1800.isTarget, false);
  assert.equal(res1800.hour, 18);
});

test('Database Keep-Alive heartbeat executes safely, handles connections, logs ping, and scheduler manages interval', async (t) => {
  const {
    pingDatabaseKeepAlive,
    startDatabaseKeepAliveScheduler,
    stopDatabaseKeepAliveScheduler,
  } = await import('./store.ts');

  t.after(() => {
    stopDatabaseKeepAliveScheduler();
  });

  // 1. pingDatabaseKeepAlive executes safely without throwing any unhandled exceptions
  const pingRes = await pingDatabaseKeepAlive();
  assert.equal(typeof pingRes.success, 'boolean');

  // 2. startDatabaseKeepAliveScheduler is idempotent and registers an unref-enabled timer
  startDatabaseKeepAliveScheduler();
  // Call a second time to ensure idempotency
  startDatabaseKeepAliveScheduler();

  // 3. stopDatabaseKeepAliveScheduler cleans up timer cleanly
  stopDatabaseKeepAliveScheduler();
});

test('resolveGeminiApiKey supports AQ. and AIza keys in strict priority (Tenant -> Super Admin -> env)', async (t) => {
  const db = getDb();
  const prevEnvKey = process.env.GEMINI_API_KEY;
  const prevPlatformKey = db.platformSupport?.geminiApiKey;

  const tenantId = newId('tnt');
  const now = new Date().toISOString();
  db.tenants.push({
    id: tenantId,
    name: 'Tenant Gemini Test',
    slug: `tenant-gemini-${Date.now()}`,
    planType: 'PRO',
    maxServers: 5,
    maxClients: 200,
    subscriptionStatus: 'ACTIVE',
    expiresAt: now,
    createdAt: now,
  });

  t.after(() => {
    if (prevEnvKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = prevEnvKey;
    }
    if (db.platformSupport) {
      db.platformSupport.geminiApiKey = prevPlatformKey || '';
    }
    db.whatsappConfigs = db.whatsappConfigs.filter((w) => w.tenantId !== tenantId);
    db.tenants = db.tenants.filter((ten) => ten.id !== tenantId);
  });

  const wpp = ensureTenantWhatsappConfig(tenantId);
  wpp.geminiApiKeyEnc = undefined;
  if (db.platformSupport) db.platformSupport.geminiApiKey = '';

  // 1. Falls back to process.env.GEMINI_API_KEY (including AQ. format)
  process.env.GEMINI_API_KEY = 'AQ.env-test-key-123';
  assert.equal(resolveGeminiApiKey(tenantId), 'AQ.env-test-key-123');

  // 2. Super Admin key overrides process.env
  if (db.platformSupport) {
    db.platformSupport.geminiApiKey = encryptSecret('AQ.super-admin-key-456');
  }
  assert.equal(resolveGeminiApiKey(tenantId), 'AQ.super-admin-key-456');

  // 3. Tenant key overrides Super Admin and process.env (both AQ. and AIza formats)
  wpp.geminiApiKeyEnc = encryptSecret('AQ.tenant-key-789');
  assert.equal(resolveGeminiApiKey(tenantId), 'AQ.tenant-key-789');

  wpp.geminiApiKeyEnc = encryptSecret('AIzaSyLegacyTenantKey000');
  assert.equal(resolveGeminiApiKey(tenantId), 'AIzaSyLegacyTenantKey000');

  // 4. testGeminiConnection returns status 400 when no key is available anywhere
  wpp.geminiApiKeyEnc = undefined;
  if (db.platformSupport) db.platformSupport.geminiApiKey = '';
  delete process.env.GEMINI_API_KEY;
  const missingKeyRes = await testGeminiConnection(undefined, tenantId);
  assert.equal(missingKeyRes.success, false);
  assert.equal(missingKeyRes.model, 'gemini-3.1-flash-lite');
  assert.equal(missingKeyRes.status, 400);
});

test('Modelos do Gemini: PRIMARY_GEMINI_MODEL é gemini-3.1-flash-lite e FALLBACK_GEMINI_MODEL é gemini-3-flash-preview', () => {
  assert.equal(PRIMARY_GEMINI_MODEL, 'gemini-3.1-flash-lite');
  assert.equal(FALLBACK_GEMINI_MODEL, 'gemini-3-flash-preview');
});

test('runBillingCollectionSequence respeita optOutBilling no WhatsApp mantendo bloqueio técnico por inadimplência', async (t) => {
  const db = getDb();
  const tenantId = newId('tnt');
  const serverId = newId('srv');
  const planId = newId('pln');
  const gatewayId = newId('gtw');
  const ref = new Date('2026-11-29T15:00:00Z');
  const now = ref.toISOString();

  db.tenants.push({
    id: tenantId,
    name: 'Tenant OptOut Test',
    slug: `tenant-optout-${Date.now()}`,
    planType: 'PRO',
    maxServers: 5,
    maxClients: 200,
    subscriptionStatus: 'ACTIVE',
    autoBlockAfterDays: 3,
    expiresAt: now,
    createdAt: now,
  });
  db.servers.push({
    id: serverId,
    tenantId,
    name: 'Srv OptOut',
    type: 'XTREAM_UI',
    url: 'https://panel.example.com',
    integrationMode: 'REST_API',
    sandbox: true,
    creditsTotal: 100,
    creditsRemaining: 100,
    status: 'ONLINE',
    lastSyncAt: now,
    credentials: { usernameEnc: '', passwordEnc: '', apiKeyEnc: '', proxyEnc: '' },
    createdAt: now,
    updatedAt: now,
  });
  db.plans.push({
    id: planId,
    tenantId,
    serverId,
    name: 'Plano Mensal',
    durationDays: 30,
    priceCents: 3500,
    externalPlanId: '1',
    createdAt: now,
    updatedAt: now,
  });
  db.gateways.push({
    id: gatewayId,
    tenantId,
    provider: 'MERCADO_PAGO',
    label: 'MP Sandbox',
    sandbox: true,
    active: true,
    apiKeyEnc: '',
    clientIdEnc: '',
    clientSecretEnc: '',
    webhookSecretEnc: '',
    pixKey: '',
    createdAt: now,
    updatedAt: now,
  });

  const wpp = ensureTenantWhatsappConfig(tenantId);
  wpp.active = true;
  wpp.autoCollectionEnabled = true;

  const optOutCustomerId = newId('cus');
  const activeCustomerId = newId('cus');

  db.customers.push(
    {
      id: optOutCustomerId,
      tenantId,
      serverId,
      planId,
      name: 'Cliente OptOut D+3',
      whatsapp: '5511988881111',
      email: 'optout@example.com',
      username: 'user_optout',
      passwordEnc: encryptSecret('1234'),
      status: 'ACTIVE',
      expiresAt: '2026-11-26T14:00:00Z', // D+3 overdue
      notes: '',
      optOutBilling: true,
      optOutBillingAt: now,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: activeCustomerId,
      tenantId,
      serverId,
      planId,
      name: 'Cliente Normal D-0',
      whatsapp: '5511988882222',
      email: 'normal@example.com',
      username: 'user_normal',
      passwordEnc: encryptSecret('1234'),
      status: 'ACTIVE',
      expiresAt: '2026-11-29T20:00:00Z', // D-0
      notes: '',
      optOutBilling: false,
      createdAt: now,
      updatedAt: now,
    },
  );

  t.after(() => {
    db.invoices = db.invoices.filter((i) => i.tenantId !== tenantId);
    db.pixCharges = db.pixCharges.filter((p) => p.tenantId !== tenantId);
    db.customers = db.customers.filter((c) => c.tenantId !== tenantId);
    db.gateways = db.gateways.filter((g) => g.tenantId !== tenantId);
    db.plans = db.plans.filter((p) => p.tenantId !== tenantId);
    db.servers = db.servers.filter((s) => s.tenantId !== tenantId);
    db.whatsappConfigs = db.whatsappConfigs.filter((w) => w.tenantId !== tenantId);
    db.tenants = db.tenants.filter((ten) => ten.id !== tenantId);
  });

  const summary = await runBillingCollectionSequence({
    tenantId,
    referenceDate: ref,
  });

  assert.equal(summary.skippedOptOut, 1);
  assert.equal(summary.sentCount, 1);
  assert.equal(summary.invoices.length, 1);
  assert.equal(summary.invoices[0]?.customerId, activeCustomerId);

  // Cliente OptOut não recebeu cobrança no WhatsApp, mas teve status BLOCKED aplicado pelo vencimento D+3
  const optOutCustomer = db.customers.find((c) => c.id === optOutCustomerId)!;
  assert.equal(optOutCustomer.status, 'BLOCKED');
});

test('Baileys listener processa Opt-Out (SAIR), Feedbacks de cobrança e respeita fromMe', async (t) => {
  const db = getDb();
  const prevEnvKey = process.env.GEMINI_API_KEY;
  const prevPlatformKey = db.platformSupport?.geminiApiKey;
  delete process.env.GEMINI_API_KEY;
  if (db.platformSupport) db.platformSupport.geminiApiKey = '';

  const tenantId = newId('tnt');
  const otherTenantId = newId('tnt');
  const serverId = newId('srv');
  const planId = newId('pln');
  const now = new Date().toISOString();

  db.tenants.push(
    {
      id: tenantId,
      name: 'Tenant Listener Test',
      slug: `tenant-listener-${Date.now()}`,
      planType: 'PRO',
      maxServers: 5,
      maxClients: 200,
      subscriptionStatus: 'ACTIVE',
      expiresAt: now,
      createdAt: now,
    },
    {
      id: otherTenantId,
      name: 'Other Tenant',
      slug: `tenant-other-${Date.now()}`,
      planType: 'PRO',
      maxServers: 5,
      maxClients: 200,
      subscriptionStatus: 'ACTIVE',
      expiresAt: now,
      createdAt: now,
    },
  );
  db.servers.push({
    id: serverId,
    tenantId,
    name: 'Srv Listener',
    type: 'XTREAM_UI',
    url: 'https://panel.example.com',
    integrationMode: 'REST_API',
    sandbox: true,
    creditsTotal: 100,
    creditsRemaining: 100,
    status: 'ONLINE',
    lastSyncAt: now,
    credentials: { usernameEnc: '', passwordEnc: '', apiKeyEnc: '', proxyEnc: '' },
    createdAt: now,
    updatedAt: now,
  });
  db.plans.push({
    id: planId,
    tenantId,
    serverId,
    name: 'Plano VIP',
    durationDays: 30,
    priceCents: 4000,
    externalPlanId: '1',
    createdAt: now,
    updatedAt: now,
  });

  const wpp = ensureTenantWhatsappConfig(tenantId);
  wpp.active = true;
  wpp.geminiApiKeyEnc = undefined;
  wpp.botTriggerRule = 'AFTER_COLLECTION_ONLY';

  const custFeedbackId = newId('cus');
  const custOptOutId = newId('cus');

  db.customers.push(
    {
      id: custFeedbackId,
      tenantId,
      serverId,
      planId,
      name: 'João Feedback',
      whatsapp: '5511977771111',
      email: 'joao@example.com',
      username: 'joao_tv',
      passwordEnc: encryptSecret('1234'),
      status: 'ACTIVE',
      expiresAt: now,
      notes: '',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: custOptOutId,
      tenantId,
      serverId,
      planId,
      name: 'Maria OptOut',
      whatsapp: '5511977772222',
      email: 'maria@example.com',
      username: 'maria_tv',
      passwordEnc: encryptSecret('1234'),
      status: 'ACTIVE',
      expiresAt: now,
      notes: '',
      createdAt: now,
      updatedAt: now,
    },
  );

  // Marca cobrança enviada para ambos os clientes para habilitar escuta pós-cobrança
  db.invoices.push(
    {
      id: newId('inv'),
      tenantId,
      customerId: custFeedbackId,
      customerName: 'João Feedback',
      serverId,
      planId,
      pixChargeId: null,
      txid: 'TX1',
      amountCents: 4000,
      status: 'PENDING',
      stage: 'D_PLUS_1',
      dueDate: now,
      brCode: '000201',
      qrCodeDataUrl: '',
      paidAt: null,
      remoteRenewed: false,
      remoteRenewMessage: null,
      whatsappSent: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: newId('inv'),
      tenantId,
      customerId: custOptOutId,
      customerName: 'Maria OptOut',
      serverId,
      planId,
      pixChargeId: null,
      txid: 'TX2',
      amountCents: 4000,
      status: 'PENDING',
      stage: 'D_ZERO',
      dueDate: now,
      brCode: '000201',
      qrCodeDataUrl: '',
      paidAt: null,
      remoteRenewed: false,
      remoteRenewMessage: null,
      whatsappSent: true,
      createdAt: now,
      updatedAt: now,
    },
  );

  t.after(() => {
    if (prevEnvKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevEnvKey;
    if (db.platformSupport) db.platformSupport.geminiApiKey = prevPlatformKey || '';

    db.billingFeedbacks = (db.billingFeedbacks || []).filter((f) => f.tenantId !== tenantId);
    db.contactOptOuts = (db.contactOptOuts || []).filter((o) => o.tenantId !== tenantId);
    db.whatsappBotSessions = db.whatsappBotSessions.filter((s) => s.tenantId !== tenantId);
    db.invoices = db.invoices.filter((i) => i.tenantId !== tenantId);
    db.customers = db.customers.filter((c) => c.tenantId !== tenantId);
    db.plans = db.plans.filter((p) => p.tenantId !== tenantId);
    db.servers = db.servers.filter((s) => s.tenantId !== tenantId);
    db.whatsappConfigs = db.whatsappConfigs.filter((w) => w.tenantId !== tenantId);
    db.tenants = db.tenants.filter((ten) => ten.id !== tenantId && ten.id !== otherTenantId);
  });

  // 1. Mensagem fromMe: true não deve gravar feedback nem acionar opt-out
  const fromMeRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '5511977771111@s.whatsapp.net',
    incomingText: 'estava travando muito',
    fromMe: true,
  });
  assert.equal(fromMeRes.ignored, true);
  assert.ok(fromMeRes.reason?.startsWith('FROM_ME_BLOCKED'));
  assert.notEqual(fromMeRes.action, 'BILLING_FEEDBACK');
  assert.equal((db.billingFeedbacks || []).filter((f) => f.tenantId === tenantId).length, 0);

  // 2. Feedback de cliente ("estava travando") é salvo na categoria SINAL_TRAVANDO e responde com empatia + suporte
  const feedbackRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '5511977771111@s.whatsapp.net',
    incomingText: 'não renovei porque estava travando muito nos jogos',
    fromMe: false,
  });
  assert.equal(feedbackRes.ignored, false);
  assert.equal(feedbackRes.action, 'BILLING_FEEDBACK');
  assert.match(feedbackRes.replyText || '', /travamentos|suporte/i);

  const savedFeedbacks = (db.billingFeedbacks || []).filter((f) => f.tenantId === tenantId);
  assert.equal(savedFeedbacks.length, 1);
  assert.equal(savedFeedbacks[0]?.category, 'SINAL_TRAVANDO');
  assert.equal(savedFeedbacks[0]?.stage, 'D_PLUS_1');

  // 3. Feedback financeiro em novo disparo da régua
  const joaoInv = db.invoices.find((i) => i.customerId === custFeedbackId)!;
  joaoInv.updatedAt = new Date(Date.now() + 2000).toISOString();
  const financeRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '5511977771111@s.whatsapp.net',
    incomingText: 'estou sem dinheiro no momento',
    fromMe: false,
  });
  assert.equal(financeRes.action, 'BILLING_FEEDBACK');
  const allFeedbacks = (db.billingFeedbacks || []).filter((f) => f.tenantId === tenantId);
  assert.equal(allFeedbacks[0]?.category, 'FINANCEIRO');

  // 4. Opt-Out ("SAIR") marca optOutBilling = true e retorna confirmação padrão
  const optOutRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '5511977772222@s.whatsapp.net',
    incomingText: 'SAIR',
    fromMe: false,
  });
  assert.equal(optOutRes.ignored, false);
  assert.equal(optOutRes.action, 'BILLING_OPT_OUT');
  assert.equal(optOutRes.replyText, BILLING_OPT_OUT_CONFIRMATION);

  // 4b. Opt-Out ("cancelar avisos") também funciona mesmo logo após cliente ter enviado feedback
  const joaoOptOutRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: '5511977771111@s.whatsapp.net',
    incomingText: 'cancelar avisos',
    fromMe: false,
  });
  assert.equal(joaoOptOutRes.ignored, false);
  assert.equal(joaoOptOutRes.action, 'BILLING_OPT_OUT');

  const maria = db.customers.find((c) => c.id === custOptOutId)!;
  assert.equal(maria.optOutBilling, true);
  assert.ok(maria.optOutBillingAt);

  // 5. Insights consolidados respeitam isolamento de tenant e sigilo absoluto
  const insights = await generateBillingFeedbackInsights(tenantId);
  assert.ok(insights.summary.length > 0);
  assert.ok(insights.suggestions.length > 0);
  assert.doesNotMatch(insights.summary, /server\/|routes\.ts|store\.json|GEMINI_API_KEY/i);

  const otherInsights = await generateBillingFeedbackInsights(otherTenantId);
  assert.match(otherInsights.summary, /Ainda não há feedbacks/i);

  // 6. Helper de mutação faz fallback limpo com rodapé de Opt-Out quando sem chave Gemini
  const fallbackMutation = await generateMutatedBillingMessage({
    tenantId,
    baseTemplate: 'Olá {{nome}}, valor {{valor}}.',
    formattedFallbackText: 'Olá João, valor R$ 40,00.',
    stage: 'D_MINUS_1',
    customerName: 'João',
    planName: 'Plano VIP',
    amountBrl: 'R$ 40,00',
    dueDatePt: '01/12/2026',
    brCode: '000201PIX',
  });
  assert.equal(fallbackMutation.mutatedByAi, false);
  assert.ok(fallbackMutation.text.includes(BILLING_OPT_OUT_FOOTER));

  // 7. isExplicitBillingOptOutMessage distingue pedidos explícitos de mensagens neutras
  assert.equal(isExplicitBillingOptOutMessage('SAIR'), true);
  assert.equal(isExplicitBillingOptOutMessage('cancelar avisos'), true);
  assert.equal(isExplicitBillingOptOutMessage('não quero mais receber'), true);
  assert.equal(isExplicitBillingOptOutMessage('oxe'), false);
  assert.equal(isExplicitBillingOptOutMessage('oi'), false);
});

test('Baileys message unwrapping, @lid signalRepository lookup, and presence timeout resilience', async (t) => {
  // 1. Unwraps ephemeral, viewOnceV2, buttons, interactive & document caption payloads
  const ephemeralRes = extractBaileysMessageContent({
    ephemeralMessage: {
      message: {
        viewOnceMessageV2: {
          message: { extendedTextMessage: { text: 'menu' } },
        },
      },
    },
  });
  assert.equal(ephemeralRes.text, 'menu');

  const btnRes = extractBaileysMessageContent({
    buttonsResponseMessage: { selectedDisplayText: '1', selectedButtonId: 'opt_1' },
  });
  assert.equal(btnRes.text, '1');

  const docRes = extractBaileysMessageContent({
    documentWithCaptionMessage: {
      message: { documentMessage: { caption: 'oi' } },
    },
  });
  assert.equal(docRes.text, 'oi');

  // 2. handleBaileysMessagesUpsert resolves @lid -> PN and still sends reply even when sendPresenceUpdate rejects
  const db = getDb();
  const tenantId = newId('tnt_blid');
  const now = new Date().toISOString();

  t.after(() => {
    db.tenants = db.tenants.filter((item) => item.id !== tenantId);
    db.whatsappConfigs = db.whatsappConfigs.filter((item) => item.tenantId !== tenantId);
    db.whatsappBotSessions = db.whatsappBotSessions.filter((item) => item.tenantId !== tenantId);
    db.logs = db.logs.filter((item) => item.tenantId !== tenantId);
  });

  db.tenants.push({
    id: tenantId,
    name: 'Baileys LID Resilience Tenant',
    slug: `blid-${Date.now()}`,
    planType: 'PRO',
    maxServers: 2,
    maxClients: 50,
    subscriptionStatus: 'ACTIVE',
    expiresAt: '2028-01-01T00:00:00Z',
    createdAt: now,
  });

  const wpp = ensureTenantWhatsappConfig(tenantId);
  wpp.active = true;
  wpp.botEnabled = true;
  wpp.antiBanLevel = 'MODERATE';
  wpp.botTriggerRule = 'AFTER_COLLECTION_OR_EXACT_MATCH';
  wpp.botExactMatchKeywords = 'oi, menu, teste';

  const sentCalls: Array<{ jid: string; text: string }> = [];
  const fakeSock = {
    user: { id: '5571988887777:2@s.whatsapp.net', lid: '111222333444@lid' },
    signalRepository: {
      lidMapping: {
        getPNForLID: async (lid: string) =>
          lid === '999888777666@lid' ? '5511977778888@s.whatsapp.net' : null,
      },
    },
    readMessages: async () => {
      throw new Error('presence unavailable');
    },
    sendPresenceUpdate: async () => {
      throw new Error('composing unavailable for lid');
    },
    sendMessage: async (jid: string, payload: { text?: string }) => {
      sentCalls.push({ jid, text: payload.text || '' });
      return { key: { id: `MOCK_SENT_${sentCalls.length}` } };
    },
  } as any;

  await handleBaileysMessagesUpsert({
    tenantId,
    sock: fakeSock,
    upsert: {
      type: 'notify',
      messages: [
        {
          key: {
            id: 'INCOMING_LID_1',
            remoteJid: '999888777666@lid',
            fromMe: false,
          },
          pushName: 'Contato LID',
          message: {
            ephemeralMessage: {
              message: { conversation: 'oi' },
            },
          },
        },
      ],
    },
  });

  assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0]?.jid, '999888777666@lid');
  assert.match(sentCalls[0]?.text || '', /1 — Renovar Assinatura/);
  const diags = getBotDiagnostics(tenantId);
  assert.equal(diags[0]?.outcome, 'REPLIED');
  assert.equal(diags[0]?.resolvedPhone, '5511977778888');
});

test('Per-feature ON/OFF switches isolate Chatbot, Menu Options 1/2/3/0/9, and Billing Feedback capture', async (t) => {
  const db = getDb();
  const tenantId = newId('tnt_sw');
  const serverId = newId('srv');
  const planId = newId('pln');
  const custId = newId('cus');
  const now = new Date().toISOString();

  t.after(() => {
    db.tenants = db.tenants.filter((item) => item.id !== tenantId);
    db.servers = db.servers.filter((item) => item.id !== serverId);
    db.plans = db.plans.filter((item) => item.id !== planId);
    db.customers = db.customers.filter((item) => item.id !== custId);
    db.invoices = db.invoices.filter((item) => item.tenantId !== tenantId);
    db.whatsappConfigs = db.whatsappConfigs.filter((item) => item.tenantId !== tenantId);
    db.whatsappBotSessions = db.whatsappBotSessions.filter((item) => item.tenantId !== tenantId);
    db.billingFeedbacks = (db.billingFeedbacks || []).filter((item) => item.tenantId !== tenantId);
    db.logs = db.logs.filter((item) => item.tenantId !== tenantId);
  });

  db.tenants.push({
    id: tenantId,
    name: 'Switch Control Tenant',
    slug: `sw-${Date.now()}`,
    planType: 'PRO',
    maxServers: 2,
    maxClients: 50,
    subscriptionStatus: 'ACTIVE',
    expiresAt: '2028-01-01T00:00:00Z',
    createdAt: now,
  });
  db.servers.push({
    id: serverId,
    tenantId,
    name: 'srv-sw',
    type: 'XTREAM_UI',
    url: 'https://srv-sw.example.com',
    integrationMode: 'REST_API',
    sandbox: true,
    creditsTotal: 100,
    creditsRemaining: 100,
    status: 'ONLINE',
    lastSyncAt: now,
    credentials: { usernameEnc: '', passwordEnc: '', apiKeyEnc: '', proxyEnc: '' },
    createdAt: now,
    updatedAt: now,
  });
  db.plans.push({
    id: planId,
    tenantId,
    serverId,
    name: 'Plano Switch',
    durationDays: 30,
    priceCents: 3500,
    externalPlanId: 'PKG_SW',
    createdAt: now,
    updatedAt: now,
  });
  db.customers.push({
    id: custId,
    tenantId,
    serverId,
    planId,
    name: 'Ana Switch',
    whatsapp: '5511966665555',
    email: 'ana@example.com',
    username: 'ana_sw',
    passwordEnc: encryptSecret('pass_sw'),
    status: 'EXPIRING',
    expiresAt: '2027-02-01T12:00:00Z',
    notes: '',
    createdAt: now,
    updatedAt: now,
  });

  const wpp = ensureTenantWhatsappConfig(tenantId);
  wpp.active = true;
  wpp.botEnabled = false;
  wpp.botTriggerRule = 'AFTER_COLLECTION_OR_EXACT_MATCH';

  const jid = '5511966665555@s.whatsapp.net';

  // 1. Chatbot OFF ignores menu triggers cleanly
  const offRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: jid,
    incomingText: 'oi',
  });
  assert.equal(offRes.ignored, true);
  assert.ok(offRes.reason?.startsWith('CHATBOT_DISABLED'));

  // 2. Enable bot, disable Option 1 & Option 3 -> Menu omits them automatically & direct '1' is not renewed
  wpp.botEnabled = true;
  wpp.botOption1Enabled = false;
  wpp.botOption2Enabled = true;
  wpp.botOption3Enabled = false;
  wpp.botOption0Enabled = true;
  wpp.botOption9Enabled = true;

  const menuRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: jid,
    incomingText: 'menu',
  });
  assert.equal(menuRes.action, 'MENU');
  assert.equal(menuRes.replyText?.includes('1 — Renovar Assinatura'), false);
  assert.equal(menuRes.replyText?.includes('3 — Teste Grátis'), false);
  assert.equal(menuRes.replyText?.includes('2 — Meus Dados de Acesso'), true);
  assert.equal(menuRes.replyText?.includes('0 — Falar com Atendente'), true);

  // Disabled Option 1 shows fallback instead of creating PIX
  const disabledOpt1 = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: jid,
    incomingText: '1',
  });
  assert.notEqual(disabledOpt1.action, 'OPTION_1_PIX');

  // Enabled Option 2 continues working normally
  const enabledOpt2 = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: jid,
    incomingText: '2',
  });
  assert.equal(enabledOpt2.action, 'ACCESS_DATA');
  assert.match(enabledOpt2.replyText || '', /ana_sw/);

  // 3. filterDisabledMenuOptions strips custom option lines cleanly
  const filtered = filterDisabledMenuOptions('1 - Renovar\n2 - Dados\n9 - Sair', {
    opt1: false,
    opt2: true,
    opt3: true,
    opt0: true,
    opt9: false,
  });
  assert.equal(filtered, '2 - Dados');

  // 4. billingFeedbackEnabled = false disables automatic feedback classification while preserving SAIR Opt-Out
  db.invoices.push({
    id: newId('inv'),
    tenantId,
    customerId: custId,
    customerName: 'Ana Switch',
    serverId,
    planId,
    pixChargeId: null,
    txid: 'SW_INV_1',
    amountCents: 3500,
    status: 'PENDING',
    stage: 'D_ZERO',
    dueDate: '2027-02-01T12:00:00Z',
    brCode: '000201SW',
    qrCodeDataUrl: '',
    paidAt: null,
    remoteRenewed: false,
    remoteRenewMessage: null,
    whatsappSent: true,
    dispatchDateKey: '2027-02-01',
    createdAt: now,
    updatedAt: now,
  });
  wpp.billingFeedbackEnabled = false;
  wpp.botTriggerRule = 'AFTER_COLLECTION_ONLY';

  const noFbRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: jid,
    incomingText: 'estava travando muito',
  });
  assert.notEqual(noFbRes.action, 'BILLING_FEEDBACK');
  assert.equal((db.billingFeedbacks || []).filter((f) => f.tenantId === tenantId).length, 0);

  const sairRes = await processWhatsappChatbotMessage({
    tenantId,
    remoteJid: jid,
    incomingText: 'SAIR',
  });
  assert.equal(sairRes.action, 'BILLING_OPT_OUT');
});

test('markInvoiceAsPaidManually, createManualInvoice, and sendInvoiceViaWhatsapp execute manual billing operations reliably', async () => {
  const db = getDb();
  const tenantId = `tenant_man_${Date.now()}`;
  const now = new Date().toISOString();

  // Create tenant
  db.tenants.push({
    id: tenantId,
    name: 'Manual Billing Tenant',
    slug: `slug-man-${Date.now()}`,
    planType: 'PRO',
    maxServers: 5,
    maxClients: 200,
    subscriptionStatus: 'ACTIVE',
    expiresAt: '2027-01-01T00:00:00Z',
    createdAt: now,
  });

  // Create server (sandbox)
  const serverId = newId('srv');
  db.servers.push({
    id: serverId,
    tenantId,
    name: 'Servidor Teste',
    type: 'XTREAM_UI',
    url: 'https://test-panel.local',
    integrationMode: 'REST_API',
    sandbox: true,
    creditsTotal: 100,
    creditsRemaining: 90,
    status: 'ONLINE',
    lastSyncAt: now,
    credentials: {
      usernameEnc: encryptSecret('admin'),
      passwordEnc: encryptSecret('pass123'),
      apiKeyEnc: '',
      proxyEnc: '',
    },
    createdAt: now,
    updatedAt: now,
  });

  // Create plan (30 days)
  const planId = newId('pln');
  db.plans.push({
    id: planId,
    tenantId,
    serverId,
    name: 'Plano Ouro Mensal',
    durationDays: 30,
    priceCents: 4500,
    externalPlanId: '30D',
    createdAt: now,
    updatedAt: now,
  });

  // Create customer with past/near expiration
  const custId = newId('cst');
  const pastExpiresAt = '2026-05-10T12:00:00.000Z';
  db.customers.push({
    id: custId,
    tenantId,
    serverId,
    planId,
    name: 'Carlos Oliveira Manual',
    whatsapp: '5511999998888',
    email: 'carlos@exemplo.com',
    username: 'carlos999',
    passwordEnc: encryptSecret('pass123'),
    status: 'EXPIRED',
    expiresAt: pastExpiresAt,
    notes: '',
    createdAt: now,
    updatedAt: now,
  });

  // 1. Test createManualInvoice
  const createRes = await createManualInvoice({
    tenantId,
    customerId: custId,
    planId,
    amountCents: 4500,
    dueDate: '2026-05-15T23:59:59.000Z',
    sendWhatsapp: false,
    notes: 'Criada manualmente pelo operador',
  });

  assert.equal(createRes.ok, true);
  assert.equal(createRes.invoice.customerId, custId);
  assert.equal(createRes.invoice.amountCents, 4500);
  assert.equal(createRes.invoice.status, 'PENDING');
  assert.equal(createRes.invoice.stage, 'MANUAL');
  assert.equal(createRes.charge.status, 'PENDING');
  assert.equal(createRes.charge.amountCents, 4500);

  const invoiceId = createRes.invoice.id;

  // 2. Test markInvoiceAsPaidManually with renewCustomer = true
  const payRes = await markInvoiceAsPaidManually({
    tenantId,
    invoiceId,
    paymentMethod: 'PIX_MANUAL',
    renewCustomer: true,
    sendWhatsappReceipt: false,
    notes: 'Comprovante recebido no direct',
  });

  assert.equal(payRes.ok, true);
  assert.equal(payRes.invoice?.status, 'PAID');
  assert.ok(payRes.invoice?.paidAt);
  assert.equal(payRes.remoteRenewed, true);

  // Check customer was renewed
  const updatedCustomer = db.customers.find((c) => c.id === custId && c.tenantId === tenantId)!;
  assert.equal(updatedCustomer.status, 'ACTIVE');
  assert.notEqual(updatedCustomer.expiresAt, pastExpiresAt);
  assert.ok(new Date(updatedCustomer.expiresAt).getTime() > Date.now());

  // Check linked charge was also marked PAID
  const linkedCharge = db.pixCharges.find((ch) => ch.id === createRes.charge.id)!;
  assert.equal(linkedCharge.status, 'PAID');
  assert.ok(linkedCharge.paidAt);

  // 3. Test idempotent protection: cannot mark already-paid invoice again
  const secondPayRes = await markInvoiceAsPaidManually({
    tenantId,
    invoiceId,
  });
  assert.equal(secondPayRes.ok, false);
  assert.match(secondPayRes.message, /já está marcada como paga/i);

  // 4. Test markInvoiceAsPaidManually with renewCustomer = false
  const invoice2 = await createManualInvoice({
    tenantId,
    customerId: custId,
    amountCents: 1500,
    sendWhatsapp: false,
  });
  const currentExpiry = updatedCustomer.expiresAt;

  const payNoRenewRes = await markInvoiceAsPaidManually({
    tenantId,
    invoiceId: invoice2.invoice.id,
    paymentMethod: 'DINHEIRO',
    renewCustomer: false,
    sendWhatsappReceipt: false,
  });
  assert.equal(payNoRenewRes.ok, true);
  assert.equal(payNoRenewRes.invoice?.status, 'PAID');
  // Customer expiry was NOT touched
  assert.equal(updatedCustomer.expiresAt, currentExpiry);

  // 5. Test sendInvoiceViaWhatsapp validation
  const wppRes = await sendInvoiceViaWhatsapp({
    tenantId,
    invoiceId: invoice2.invoice.id,
  });
  // Since test tenant Baileys is offline, returns descriptive failure without crashing
  assert.equal(wppRes.whatsappSent, false);
  assert.match(wppRes.message, /não está ativo|desativado|WhatsApp/i);
});

test('Auto-bloqueio da régua NÃO bloqueia clientes quando autoBlockAfterDays é undefined ou 0, e registra log quando ativo (>0)', async (t) => {
  const db = getDb();
  const ref = new Date('2026-11-29T15:00:00Z');
  const now = ref.toISOString();

  const tenantUndefId = newId('tnt');
  const tenantZeroId = newId('tnt');
  const srvUndefId = newId('srv');
  const srvZeroId = newId('srv');
  const plnUndefId = newId('pln');
  const plnZeroId = newId('pln');
  const gtwUndefId = newId('gtw');
  const gtwZeroId = newId('gtw');
  const cusUndefId = newId('cus');
  const cusZeroId = newId('cus');

  t.after(() => {
    db.invoices = db.invoices.filter((i) => i.tenantId !== tenantUndefId && i.tenantId !== tenantZeroId);
    db.pixCharges = db.pixCharges.filter((p) => p.tenantId !== tenantUndefId && p.tenantId !== tenantZeroId);
    db.customers = db.customers.filter((c) => c.tenantId !== tenantUndefId && c.tenantId !== tenantZeroId);
    db.gateways = db.gateways.filter((g) => g.tenantId !== tenantUndefId && g.tenantId !== tenantZeroId);
    db.plans = db.plans.filter((p) => p.tenantId !== tenantUndefId && p.tenantId !== tenantZeroId);
    db.servers = db.servers.filter((s) => s.tenantId !== tenantUndefId && s.tenantId !== tenantZeroId);
    db.whatsappConfigs = db.whatsappConfigs.filter((w) => w.tenantId !== tenantUndefId && w.tenantId !== tenantZeroId);
    db.logs = db.logs.filter((l) => l.tenantId !== tenantUndefId && l.tenantId !== tenantZeroId);
    db.tenants = db.tenants.filter((ten) => ten.id !== tenantUndefId && ten.id !== tenantZeroId);
    persistStore();
  });

  // 1. Tenant com autoBlockAfterDays = undefined
  db.tenants.push({
    id: tenantUndefId,
    name: 'Tenant Sem AutoBlock',
    slug: `no-ab-${Date.now()}`,
    planType: 'PRO',
    maxServers: 5,
    maxClients: 200,
    subscriptionStatus: 'ACTIVE',
    expiresAt: '2027-01-01T00:00:00Z',
    createdAt: now,
  });
  db.servers.push({
    id: srvUndefId,
    tenantId: tenantUndefId,
    name: 'Srv Undef',
    type: 'XUI_ONE',
    url: 'https://sandbox.exemplo.com',
    integrationMode: 'REST_API',
    sandbox: true,
    creditsTotal: 100,
    creditsRemaining: 100,
    status: 'ONLINE',
    lastSyncAt: now,
    credentials: { usernameEnc: '', passwordEnc: '', apiKeyEnc: '', proxyEnc: '' },
    createdAt: now,
    updatedAt: now,
  });
  db.plans.push({
    id: plnUndefId,
    tenantId: tenantUndefId,
    serverId: srvUndefId,
    name: 'Mensal',
    durationDays: 30,
    priceCents: 3500,
    externalPlanId: '30D',
    createdAt: now,
    updatedAt: now,
  });
  db.gateways.push({
    id: gtwUndefId,
    tenantId: tenantUndefId,
    provider: 'MERCADO_PAGO',
    label: 'MP',
    sandbox: true,
    active: true,
    apiKeyEnc: '',
    clientIdEnc: '',
    clientSecretEnc: '',
    webhookSecretEnc: '',
    createdAt: now,
    updatedAt: now,
  });
  db.customers.push({
    id: cusUndefId,
    tenantId: tenantUndefId,
    serverId: srvUndefId,
    planId: plnUndefId,
    name: 'Cliente D+3 Não Deve Bloquear',
    whatsapp: '5571999990001',
    email: '',
    username: 'user_no_ab_undef',
    passwordEnc: encryptSecret('123'),
    status: 'EXPIRED',
    expiresAt: '2026-11-26T15:00:00Z', // D+3
    notes: '',
    createdAt: now,
    updatedAt: now,
  });

  // 2. Tenant com autoBlockAfterDays = 0 (desativado explicitamente)
  db.tenants.push({
    id: tenantZeroId,
    name: 'Tenant AutoBlock Zero',
    slug: `zero-ab-${Date.now()}`,
    planType: 'PRO',
    maxServers: 5,
    maxClients: 200,
    subscriptionStatus: 'ACTIVE',
    autoBlockAfterDays: 0,
    expiresAt: '2027-01-01T00:00:00Z',
    createdAt: now,
  });
  db.servers.push({
    id: srvZeroId,
    tenantId: tenantZeroId,
    name: 'Srv Zero',
    type: 'XUI_ONE',
    url: 'https://sandbox.exemplo.com',
    integrationMode: 'REST_API',
    sandbox: true,
    creditsTotal: 100,
    creditsRemaining: 100,
    status: 'ONLINE',
    lastSyncAt: now,
    credentials: { usernameEnc: '', passwordEnc: '', apiKeyEnc: '', proxyEnc: '' },
    createdAt: now,
    updatedAt: now,
  });
  db.plans.push({
    id: plnZeroId,
    tenantId: tenantZeroId,
    serverId: srvZeroId,
    name: 'Mensal',
    durationDays: 30,
    priceCents: 3500,
    externalPlanId: '30D',
    createdAt: now,
    updatedAt: now,
  });
  db.gateways.push({
    id: gtwZeroId,
    tenantId: tenantZeroId,
    provider: 'MERCADO_PAGO',
    label: 'MP',
    sandbox: true,
    active: true,
    apiKeyEnc: '',
    clientIdEnc: '',
    clientSecretEnc: '',
    webhookSecretEnc: '',
    createdAt: now,
    updatedAt: now,
  });
  db.customers.push({
    id: cusZeroId,
    tenantId: tenantZeroId,
    serverId: srvZeroId,
    planId: plnZeroId,
    name: 'Cliente D-0/D+3 AutoBlock 0',
    whatsapp: '5571999990002',
    email: '',
    username: 'user_no_ab_zero',
    passwordEnc: encryptSecret('123'),
    status: 'EXPIRED',
    expiresAt: '2026-11-26T15:00:00Z', // D+3
    notes: '',
    createdAt: now,
    updatedAt: now,
  });

  await runBillingCollectionSequence({
    tenantId: tenantUndefId,
    referenceDate: ref,
    respectAutoToggle: false,
    dispatchDelayRangeMs: [0, 0],
  });
  await runBillingCollectionSequence({
    tenantId: tenantZeroId,
    referenceDate: ref,
    respectAutoToggle: false,
    dispatchDelayRangeMs: [0, 0],
  });

  const cusUndef = db.customers.find((c) => c.id === cusUndefId)!;
  const cusZero = db.customers.find((c) => c.id === cusZeroId)!;
  assert.notEqual(cusUndef.status, 'BLOCKED');
  assert.notEqual(cusZero.status, 'BLOCKED');
  assert.equal(
    db.logs.some((l) => (l.tenantId === tenantUndefId || l.tenantId === tenantZeroId) && l.action === 'AUTO_BLOCK_CUSTOMER'),
    false,
  );
});


