import crypto from 'node:crypto';
import { PIX_PROVIDER_META } from './pix.ts';
import { decryptSecret } from './crypto.ts';
import { getExternalPanelAdapter } from './adapters/PanelAdapter.ts';
import { generateMutatedBillingMessage } from './aiBillingController.ts';
import {
  addIntegrationLog,
  ensureTenantWhatsappConfig,
  getDb,
  isCustomerNotDeleted,
  newId,
  persistStore,
  resetBotSessionForNewCharge,
} from './store.ts';
import { getPaymentGatewayStrategy } from './strategies/PaymentGatewayStrategy.ts';
import type {
  Customer,
  Invoice,
  InvoiceStage,
  PixCharge,
  PixProvider,
  StoreOrder,
} from './types.ts';
import {
  buildPublicPayUrl,
  formatBillingMessage,
  formatBrl,
  formatInvoiceCanceledMessage,
  formatRenewalReceiptMessage,
  sendWhatsappText,
} from './whatsapp.ts';

const reconcilingPixChargeLocks = new Set<string>();

const BRT_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function getBrtDateKey(input: Date | string = new Date()): string {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    return BRT_DATE_FORMATTER.format(new Date());
  }
  return BRT_DATE_FORMATTER.format(date);
}

export function determineCollectionStage(
  expiresAtIso: string,
  reminderDaysBefore = 3,
  referenceDate: Date = new Date(),
): 'D_MINUS_3' | 'D_MINUS_1' | 'D_ZERO' | 'D_PLUS_1' | 'D_PLUS_3' | null {
  const expDate = new Date(expiresAtIso);
  if (Number.isNaN(expDate.getTime())) return null;

  const expKey = getBrtDateKey(expDate);
  const refKey = getBrtDateKey(referenceDate);

  const expMidnight = Date.parse(`${expKey}T00:00:00Z`);
  const refMidnight = Date.parse(`${refKey}T00:00:00Z`);
  const diffDays = Math.round((expMidnight - refMidnight) / (24 * 60 * 60 * 1000));

  const clampedReminder = Math.max(1, Math.min(15, reminderDaysBefore || 3));
  if (diffDays === clampedReminder) return 'D_MINUS_3';
  if (diffDays === 1) return 'D_MINUS_1';
  if (diffDays === 0) return 'D_ZERO';
  if (diffDays === -1) return 'D_PLUS_1';
  if (diffDays <= -3) return 'D_PLUS_3';
  return null;
}

export function upsertInvoiceForCharge(params: {
  tenantId: string;
  customer: Customer;
  planId: string;
  charge: PixCharge;
  stage: InvoiceStage;
  whatsappSent?: boolean;
  dispatchDateKey?: string;
}): Invoice {
  const db = getDb();
  const nowIso = new Date().toISOString();
  const existing = db.invoices.find(
    (inv) => inv.tenantId === params.tenantId && inv.txid === params.charge.txid,
  );

  if (existing) {
    existing.whatsappSent = existing.whatsappSent || Boolean(params.whatsappSent);
    existing.updatedAt = nowIso;
    persistStore();
    return existing;
  }

  const invoice: Invoice = {
    id: newId('inv'),
    tenantId: params.tenantId,
    customerId: params.customer.id,
    customerName: params.customer.name,
    serverId: params.customer.serverId,
    planId: params.planId,
    pixChargeId: params.charge.id,
    txid: params.charge.txid,
    amountCents: params.charge.amountCents,
    status: params.charge.status === 'PAID' ? 'PAID' : 'PENDING',
    stage: params.stage,
    dueDate: params.customer.expiresAt,
    brCode: params.charge.brCode,
    qrCodeDataUrl: params.charge.qrCodeDataUrl,
    paidAt: params.charge.paidAt,
    remoteRenewed: false,
    remoteRenewMessage: null,
    whatsappSent: Boolean(params.whatsappSent),
    dispatchDateKey: params.dispatchDateKey,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  db.invoices.unshift(invoice);
  if (db.invoices.length > 2000) {
    db.invoices = db.invoices.slice(0, 2000);
  }
  persistStore();
  return invoice;
}

export interface WebhookReconcileResult {
  matched: boolean;
  reconciled: boolean;
  charge: PixCharge | null;
  invoice: Invoice | null;
  renewedCustomerName: string | null;
  remoteRenewed: boolean;
  whatsappReceiptSent: boolean;
}

export async function reconcilePaidPixAndRenew(params: {
  tenantId: string;
  provider: PixProvider;
  txid: string;
  customerId?: string;
  statusRaw: string;
  sandboxFallback: boolean;
}): Promise<WebhookReconcileResult> {
  const start = Date.now();
  const db = getDb();
  const { tenantId, provider, txid, customerId, statusRaw, sandboxFallback } = params;

  const isPaid =
    statusRaw === 'PAID' ||
    statusRaw === 'CONFIRMED' ||
    statusRaw === 'APPROVED' ||
    statusRaw === 'RECEIVED' ||
    statusRaw === 'COMPLETED';

  if (!txid || !txid.trim()) {
    addIntegrationLog({
      tenantId,
      action: 'WEBHOOK_RECEIVED',
      engine: 'PIX_WEBHOOK',
      status: 'ERROR',
      summary: `Webhook recebido de ${provider} sem txid obrigatório.`,
      durationMs: Date.now() - start,
      sandbox: sandboxFallback,
      errorScreenshot: null,
      metadata: { gateway: provider },
    });
    return {
      matched: false,
      reconciled: false,
      charge: null,
      invoice: null,
      renewedCustomerName: null,
      remoteRenewed: false,
      whatsappReceiptSent: false,
    };
  }

  let charge = db.pixCharges.find(
    (c) =>
      c.tenantId === tenantId &&
      c.provider === provider &&
      (c.txid === txid || c.providerReferenceId === txid),
  );

  if (!charge) {
    addIntegrationLog({
      tenantId,
      action: 'WEBHOOK_RECEIVED',
      engine: 'PIX_WEBHOOK',
      status: 'SUCCESS',
      summary: `Webhook recebido de ${provider} (txid: ${txid || 'não informado'}) sem cobrança pendente correspondente.`,
      durationMs: Date.now() - start,
      sandbox: sandboxFallback,
      errorScreenshot: null,
      metadata: { gateway: provider, txid: txid || null, status: statusRaw },
    });
    return {
      matched: false,
      reconciled: false,
      charge: null,
      invoice: null,
      renewedCustomerName: null,
      remoteRenewed: false,
      whatsappReceiptSent: false,
    };
  }

  let invoice =
    db.invoices.find(
      (inv) =>
        inv.tenantId === tenantId &&
        (inv.txid === charge!.txid || inv.pixChargeId === charge!.id),
    ) || null;

  if (charge.status === 'CANCELED' || invoice?.status === 'CANCELED') {
    addIntegrationLog({
      tenantId,
      action: 'WEBHOOK_IGNORED_CANCELED',
      engine: 'PIX_WEBHOOK',
      status: charge.sandbox ? 'SANDBOX' : 'ERROR',
      summary: `Webhook recebido de ${provider} para ${charge.txid}, mas a fatura/cobrança foi cancelada (baixa automática bloqueada).`,
      durationMs: Date.now() - start,
      sandbox: charge.sandbox,
      errorScreenshot: null,
      metadata: {
        gateway: provider,
        txid: charge.txid,
        chargeStatus: charge.status,
        invoiceStatus: invoice?.status || null,
      },
    });
    return {
      matched: true,
      reconciled: false,
      charge,
      invoice,
      renewedCustomerName: null,
      remoteRenewed: false,
      whatsappReceiptSent: false,
    };
  }

  if (reconcilingPixChargeLocks.has(charge.id)) {
    return {
      matched: true,
      reconciled: false,
      charge,
      invoice,
      renewedCustomerName: null,
      remoteRenewed: invoice?.remoteRenewed ?? false,
      whatsappReceiptSent: false,
    };
  }

  if (!isPaid) {
    addIntegrationLog({
      tenantId,
      action: 'WEBHOOK_RECEIVED',
      engine: 'PIX_WEBHOOK',
      status: statusRaw === 'UNVERIFIED' ? 'ERROR' : charge.sandbox ? 'SANDBOX' : 'SUCCESS',
      summary: `Webhook recebido de ${provider} para ${charge.txid} com status "${statusRaw || 'DESCONHECIDO'}" (não conciliado).`,
      durationMs: Date.now() - start,
      sandbox: charge.sandbox,
      errorScreenshot: null,
      metadata: {
        gateway: provider,
        txid: charge.txid,
        status: statusRaw || null,
      },
    });
    return {
      matched: true,
      reconciled: false,
      charge,
      invoice,
      renewedCustomerName: null,
      remoteRenewed: invoice?.remoteRenewed ?? false,
      whatsappReceiptSent: false,
    };
  }

  if (charge.status === 'PAID' && (!invoice || invoice.status === 'PAID')) {
    return {
      matched: true,
      reconciled: false,
      charge,
      invoice,
      renewedCustomerName: null,
      remoteRenewed: invoice?.remoteRenewed ?? true,
      whatsappReceiptSent: false,
    };
  }

  let renewedCustomerName: string | null = null;
  let remoteRenewed = invoice?.remoteRenewed ?? false;
  let whatsappReceiptSent = false;

  if (charge.status !== 'PAID' || invoice?.status !== 'PAID') {
    reconcilingPixChargeLocks.add(charge.id);
    try {
    const nowIso = new Date().toISOString();
    charge.status = 'PAID';
    charge.paidAt = charge.paidAt || nowIso;

    // Store Order reconciliation & auto voucher delivery
    const storeOrder: StoreOrder | undefined =
      (charge.storeOrderId
        ? db.storeOrders.find((o) => o.id === charge!.storeOrderId && o.tenantId === tenantId)
        : undefined) ||
      db.storeOrders.find(
        (o) =>
          o.tenantId === tenantId &&
          (o.txid === charge!.txid || o.pixChargeId === charge!.id),
      );

    if (storeOrder && storeOrder.status !== 'DELIVERED') {
      const storeItem = db.storeItems.find(
        (it) => it.id === storeOrder.itemId && it.tenantId === tenantId,
      );
      const deliveredCodes: string[] = [];
      const qty = Math.max(1, storeOrder.quantity || 1);

      if (storeItem) {
        if (storeItem.deliveryMode === 'VOUCHER_STOCK') {
          const takeCount = Math.min(qty, storeItem.vouchers.length);
          for (let i = 0; i < takeCount; i += 1) {
            const code = storeItem.vouchers.shift();
            if (code) deliveredCodes.push(code);
          }
        } else {
          const prefix = (storeItem.dynamicPrefix || 'PS').trim().toUpperCase();
          for (let i = 0; i < qty; i += 1) {
            deliveredCodes.push(
              `${prefix}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
            );
          }
        }
        storeItem.updatedAt = nowIso;
      }

      storeOrder.deliveredVouchers = deliveredCodes;
      storeOrder.status = deliveredCodes.length > 0 ? 'DELIVERED' : 'PAID';
      storeOrder.paidAt = charge.paidAt;
      storeOrder.updatedAt = nowIso;

      // Register income transaction automatically
      db.transactions.unshift({
        id: newId('trn'),
        tenantId,
        type: 'INCOME',
        category: 'Loja',
        description: `Venda Loja: ${storeOrder.itemName} x${qty} (${storeOrder.buyerName})`,
        amountCents: storeOrder.totalCents,
        date: nowIso.slice(0, 10),
        createdAt: nowIso,
      });

      const wpp = ensureTenantWhatsappConfig(tenantId);
      if (storeOrder.buyerWhatsapp && wpp.active) {
        const codesBlock =
          deliveredCodes.length > 0
            ? deliveredCodes.map((c, idx) => `${idx + 1}. ${c}`).join('\n')
            : 'Pedido confirmado! Nosso operador concluirá a liberação em instantes.';
        const deliveryMsg = [
          `Pagamento PIX confirmado! Olá ${storeOrder.buyerName}, aqui está a entrega do seu pedido na loja:`,
          `Produto: ${storeOrder.itemName} (Qtd: ${qty})`,
          `Valor: ${formatBrl(storeOrder.totalCents)}`,
          '',
          `Seus códigos/vouchers:`,
          codesBlock,
        ].join('\n');

        const delivery = await sendWhatsappText({
          config: wpp,
          toWhatsapp: storeOrder.buyerWhatsapp,
          text: deliveryMsg,
        });
        storeOrder.whatsappDelivered = delivery.delivered;
        whatsappReceiptSent = delivery.delivered;
      }

      renewedCustomerName = storeOrder.buyerName;
      remoteRenewed = true;
      addIntegrationLog({
        tenantId,
        action: 'STORE_ORDER_DELIVERED',
        engine: 'STORE_FULFILLMENT',
        status: storeOrder.whatsappDelivered ? 'SUCCESS' : 'SANDBOX',
        summary: `Pedido da loja "${storeOrder.itemName}" pago por ${storeOrder.buyerName}. ${deliveredCodes.length} código(s) entregue(s).`,
        durationMs: Date.now() - start,
        sandbox: charge.sandbox,
        errorScreenshot: null,
        metadata: {
          orderId: storeOrder.id,
          txid: charge.txid,
          deliveredCount: deliveredCodes.length,
          whatsappDelivered: storeOrder.whatsappDelivered,
        },
      });
    }

    const customer = charge.customerId
      ? db.customers.find(
          (c) => c.id === charge!.customerId && c.tenantId === tenantId && isCustomerNotDeleted(c),
        )
      : undefined;

    if (!invoice && customer) {
      invoice = upsertInvoiceForCharge({
        tenantId,
        customer,
        planId: customer.planId,
        charge,
        stage: 'WEBHOOK',
      });
    }

    if (invoice) {
      invoice.status = 'PAID';
      invoice.paidAt = charge.paidAt;
      invoice.updatedAt = nowIso;
    }

    if (customer) {
      const plan = db.plans.find((p) => p.id === customer.planId && p.tenantId === tenantId);
      const server = db.servers.find((s) => s.id === customer.serverId && s.tenantId === tenantId);
      const days = plan?.durationDays || 30;
      let externalExpiresAt: string | undefined;

      const wasBlockedBeforeRenewal = customer.status === 'BLOCKED';
      const alreadyRemotelyRenewed = Boolean(invoice?.remoteRenewed);

      if (alreadyRemotelyRenewed) {
        remoteRenewed = true;
      } else if (server && !server.sandbox) {
        try {
          const adapter = getExternalPanelAdapter(server);
          const remoteResult = await adapter.renovarCliente(
            server,
            customer.externalId,
            days,
            customer.username,
          );
          if (remoteResult.ok) {
            remoteRenewed = true;
            externalExpiresAt = remoteResult.newExpiresAt;
            if (remoteResult.creditsRemaining !== undefined) {
              server.creditsRemaining = remoteResult.creditsRemaining;
              server.updatedAt = nowIso;
            }
            if (wasBlockedBeforeRenewal) {
              try {
                await adapter.blockCustomer(server, {
                  externalId: customer.externalId,
                  username: customer.username,
                  unblock: true,
                });
              } catch {
                // non-fatal if external panel renew already unblocks or lacks separate unblock
              }
            }
            if (invoice) {
              invoice.remoteRenewed = true;
              invoice.remoteRenewMessage = remoteResult.message;
            }
          } else {
            remoteRenewed = false;
            customer.syncError = true;
            if (invoice) {
              invoice.remoteRenewed = false;
              invoice.remoteRenewMessage = remoteResult.message;
            }
            addIntegrationLog({
              tenantId,
              action: 'WEBHOOK_REMOTE_RENEW',
              engine: server.integrationMode,
              status: 'ERROR',
              summary: `Pagamento ${charge.txid} confirmado, mas renovação remota de "${customer.name}" falhou: ${remoteResult.message}`,
              durationMs: Date.now() - start,
              sandbox: false,
              errorScreenshot: null,
              metadata: {
                customerId: customer.id,
                serverId: server.id,
                txid: charge.txid,
                httpStatus: remoteResult.httpStatus ?? null,
              },
            });
          }
        } catch (err) {
          remoteRenewed = false;
          customer.syncError = true;
          const msg = err instanceof Error ? err.message : 'Erro ao renovar no servidor remoto.';
          if (invoice) {
            invoice.remoteRenewed = false;
            invoice.remoteRenewMessage = msg;
          }
        }
      } else {
        remoteRenewed = true;
        if (invoice) {
          invoice.remoteRenewed = true;
          invoice.remoteRenewMessage = server?.sandbox
            ? 'Renovado em modo Sandbox.'
            : 'Renovado localmente.';
        }
      }

      if (remoteRenewed && !alreadyRemotelyRenewed) {
        const baseTime = Math.max(Date.now(), new Date(customer.expiresAt).getTime());
        customer.expiresAt =
          externalExpiresAt || new Date(baseTime + days * 24 * 60 * 60 * 1000).toISOString();
        customer.status = 'ACTIVE';
        customer.syncError = false;
        customer.lastSyncedAt = nowIso;
      }
      customer.updatedAt = nowIso;
      renewedCustomerName = customer.name;

      // Dispatch WhatsApp confirmation receipt when customer has WhatsApp and integration is active
      const wpp = ensureTenantWhatsappConfig(tenantId);
      if (customer.whatsapp && wpp.active) {
        const receiptText = formatRenewalReceiptMessage({
          template: wpp.renewalReceiptTemplate,
          customerName: customer.name,
          username: customer.username,
          planName: plan?.name || 'Mensal',
          amountCents: charge.amountCents,
          newExpiresAtIso: customer.expiresAt,
          durationDays: days,
          txid: charge.txid,
        });

        const delivery = await sendWhatsappText({
          config: wpp,
          toWhatsapp: customer.whatsapp,
          text: receiptText,
        });

        whatsappReceiptSent = delivery.delivered;
        if (invoice && delivery.delivered) {
          invoice.whatsappSent = true;
        }

        addIntegrationLog({
          tenantId,
          action: 'RENEWAL_RECEIPT_WHATSAPP',
          engine: 'WHATSAPP_BAILEYS',
          status: delivery.delivered ? 'SUCCESS' : 'SANDBOX',
          summary: delivery.delivered
            ? `Comprovante de renovação enviado via WhatsApp para ${customer.name} (${customer.whatsapp}).`
            : `Comprovante de renovação preparado para ${customer.name} (${delivery.reason}).`,
          durationMs: Date.now() - start,
          sandbox: !delivery.delivered,
          errorScreenshot: null,
          metadata: {
            customerId: customer.id,
            txid: charge.txid,
            delivered: delivery.delivered,
          },
        });
      }
    }

    persistStore();
    } finally {
      reconcilingPixChargeLocks.delete(charge.id);
    }
  }

  addIntegrationLog({
    tenantId,
    action: 'WEBHOOK_RECONCILED',
    engine: 'PIX_WEBHOOK',
    status: charge.sandbox ? 'SANDBOX' : 'SUCCESS',
    summary: renewedCustomerName
      ? `Pagamento Pix ${charge.txid} confirmado via ${provider}. Cliente ${renewedCustomerName} ${remoteRenewed ? 'renovado automaticamente' : 'pago (pendência na renovação remota)'}.`
      : `Cobrança Pix ${charge.txid} conciliada via webhook (${provider}).`,
    durationMs: Date.now() - start,
    sandbox: charge.sandbox,
    errorScreenshot: null,
    metadata: {
      gateway: provider,
      txid: charge.txid,
      amountCents: charge.amountCents,
      customer: renewedCustomerName,
      remoteRenewed,
      whatsappReceiptSent,
    },
  });

  return {
    matched: true,
    reconciled: true,
    charge,
    invoice,
    renewedCustomerName,
    remoteRenewed,
    whatsappReceiptSent,
  };
}

export interface CollectionSequenceSummary {
  ok: boolean;
  dispatchDateKey: string;
  evaluated: number;
  sentCount: number;
  dMinus3Sent: number;
  dMinus1Sent: number;
  dZeroSent: number;
  dPlus1Sent: number;
  dPlus3Sent: number;
  skippedDuplicate: number;
  skippedNoGateway: number;
  skippedOptOut: number;
  errors: number;
  invoices: Invoice[];
}

export function isBillingCronTargetTime(date: Date = new Date()): {
  isTarget: boolean;
  dateKey: string;
  hour: number;
  minute: number;
} {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(date);

  const year = parts.find((p) => p.type === 'year')?.value || '1970';
  const month = parts.find((p) => p.type === 'month')?.value || '01';
  const day = parts.find((p) => p.type === 'day')?.value || '01';
  const hour = Number.parseInt(parts.find((p) => p.type === 'hour')?.value || '0', 10);
  const minute = Number.parseInt(parts.find((p) => p.type === 'minute')?.value || '0', 10);
  const dateKey = `${year}-${month}-${day}`;

  // Executa exclusivamente às 09:00 (America/Sao_Paulo) uma única vez ao dia (tolerância 09:00..09:30)
  const isTarget = hour === 9 && minute <= 30;

  return { isTarget, dateKey, hour, minute };
}

export async function runBillingCollectionSequence(options?: {
  tenantId?: string;
  referenceDate?: Date;
  respectAutoToggle?: boolean;
  baseHostUrl?: string;
  dispatchDelayRangeMs?: [number, number];
}): Promise<CollectionSequenceSummary> {
  const db = getDb();
  const referenceDate = options?.referenceDate || new Date();
  const dispatchDateKey = getBrtDateKey(referenceDate);
  const [minDelayMs, maxDelayMs] = options?.dispatchDelayRangeMs ?? [8000, 18000];

  const targetTenants = options?.tenantId
    ? db.tenants.filter((t) => t.id === options.tenantId)
    : db.tenants.filter(
        (t) => t.subscriptionStatus === 'ACTIVE' || t.subscriptionStatus === 'TRIAL',
      );

  let evaluated = 0;
  let sentCount = 0;
  let dMinus3Sent = 0;
  let dMinus1Sent = 0;
  let dZeroSent = 0;
  let dPlus1Sent = 0;
  let dPlus3Sent = 0;
  let skippedDuplicate = 0;
  let skippedNoGateway = 0;
  let skippedOptOut = 0;
  let errors = 0;
  const createdInvoices: Invoice[] = [];

  for (const tenant of targetTenants) {
    const wpp = ensureTenantWhatsappConfig(tenant.id);
    if (options?.respectAutoToggle && wpp.autoCollectionEnabled === false) {
      continue;
    }

    const gateway =
      db.gateways.find((g) => g.tenantId === tenant.id && g.active) ||
      db.gateways.find((g) => g.tenantId === tenant.id);

    const eligibleCustomers = db.customers.filter(
      (c) =>
        c.tenantId === tenant.id &&
        isCustomerNotDeleted(c) &&
        c.status !== 'BLOCKED' &&
        Boolean(c.whatsapp),
    );

    for (const customer of eligibleCustomers) {
      const stage = determineCollectionStage(
        customer.expiresAt,
        wpp.reminderDaysBefore || 3,
        referenceDate,
      );
      if (!stage) continue;

      evaluated += 1;

      const alreadySent = db.invoices.some(
        (inv) =>
          inv.tenantId === tenant.id &&
          inv.customerId === customer.id &&
          inv.stage === stage &&
          inv.dispatchDateKey === dispatchDateKey &&
          inv.status !== 'CANCELED',
      );
      if (alreadySent) {
        skippedDuplicate += 1;
        continue;
      }

      if (!gateway) {
        skippedNoGateway += 1;
        continue;
      }

      try {
        const server = db.servers.find((s) => s.id === customer.serverId && s.tenantId === tenant.id);
        const plan = db.plans.find((p) => p.id === customer.planId && p.tenantId === tenant.id);
        const amountCents = customer.planPriceCents || plan?.priceCents || 3500;
        const webhookUrl = options?.baseHostUrl
          ? `${options.baseHostUrl}/api/webhooks/pix/${tenant.id}/${gateway.provider}`
          : undefined;

        // Auto-block ONLY when tenant explicitly configured autoBlockAfterDays > 0 (0 or undefined disables auto-block)
        const configuredAutoBlockDays =
          typeof tenant.autoBlockAfterDays === 'number' && Number.isFinite(tenant.autoBlockAfterDays)
            ? tenant.autoBlockAfterDays
            : 0;
        const expDate = new Date(customer.expiresAt);
        if (configuredAutoBlockDays > 0 && !Number.isNaN(expDate.getTime())) {
          const expKey = getBrtDateKey(expDate);
          const refKey = getBrtDateKey(referenceDate);
          const diffDays = Math.round(
            (Date.parse(`${expKey}T00:00:00Z`) - Date.parse(`${refKey}T00:00:00Z`)) /
              (24 * 60 * 60 * 1000),
          );
          if (diffDays <= -configuredAutoBlockDays && customer.status !== 'BLOCKED') {
            if (server && !server.sandbox) {
              try {
                const adapter = getExternalPanelAdapter(server);
                await adapter.blockCustomer(server, {
                  externalId: customer.externalId,
                  username: customer.username,
                  unblock: false,
                });
              } catch {
                // ignore remote failure during automated block sweep
              }
            }
            customer.status = 'BLOCKED';
            customer.updatedAt = new Date().toISOString();
            addIntegrationLog({
              tenantId: tenant.id,
              action: 'AUTO_BLOCK_CUSTOMER',
              engine: server?.integrationMode || 'BILLING_CRON',
              status: server?.sandbox ? 'SANDBOX' : 'SUCCESS',
              summary: `Auto-bloqueio (D+${configuredAutoBlockDays}) aplicado em "${customer.name}" (${customer.username}).`,
              durationMs: 25,
              sandbox: server?.sandbox ?? true,
              errorScreenshot: null,
              metadata: {
                customerId: customer.id,
                serverId: server?.id || null,
                autoBlockAfterDays: configuredAutoBlockDays,
                diffDays,
                stage,
              },
            });
          }
        }

        // Filtro de Opt-Out: pula disparo no WhatsApp se cliente optou por não receber avisos
        if (customer.optOutBilling === true) {
          skippedOptOut += 1;
          continue;
        }

        const generated = await getPaymentGatewayStrategy(gateway.provider).gerarCobranca({
          gateway,
          amountCents,
          merchantName: tenant.name,
          description: `${plan?.name || 'Renovação'} (${stage}) - ${customer.name}`,
          customerName: customer.name,
          customerEmail: customer.email || undefined,
          customerPhone: customer.whatsapp || undefined,
          customerId: customer.id,
          customerCpfCnpj: customer.cpfCnpj || undefined,
          webhookUrl,
          txidPrefix:
            stage === 'D_MINUS_3'
              ? 'D3'
              : stage === 'D_MINUS_1'
                ? 'M1'
                : stage === 'D_ZERO'
                  ? 'D0'
                  : stage === 'D_PLUS_3'
                    ? 'P3'
                    : 'D1',
        });

        const chargeToken = crypto.randomBytes(12).toString('hex');
        const charge: PixCharge = {
          id: newId('pix'),
          tenantId: tenant.id,
          gatewayId: gateway.id,
          provider: gateway.provider,
          customerId: customer.id,
          description: `${plan?.name || 'Renovação'} (${stage})`,
          chargeToken,
          txid: generated.txid,
          providerReferenceId: generated.providerReferenceId,
          amountCents,
          brCode: generated.brCode,
          qrCodeDataUrl: generated.qrCodeDataUrl,
          status: 'PENDING',
          sandbox: gateway.sandbox,
          expiresAt: new Date(referenceDate.getTime() + 24 * 60 * 60 * 1000).toISOString(),
          paidAt: null,
          createdAt: new Date().toISOString(),
        };

        db.pixCharges.unshift(charge);

        const paymentUrl = buildPublicPayUrl(chargeToken, options?.baseHostUrl);
        const baseFormattedMsg = formatBillingMessage({
          template: wpp.billingMessageTemplate,
          customerName: customer.name,
          username: customer.username,
          password: decryptSecret(customer.passwordEnc),
          serverName: server?.name,
          whatsapp: customer.whatsapp,
          planName: plan?.name || 'Mensal',
          amountCents,
          expiresAtIso: customer.expiresAt,
          durationDays: plan?.durationDays || 30,
          brCode: generated.brCode,
          paymentUrl,
          stage,
        });

        let msgText = baseFormattedMsg;
        if (wpp.aiBillingMutationEnabled) {
          const dueDatePt = new Date(customer.expiresAt).toLocaleDateString('pt-BR', {
            timeZone: 'America/Sao_Paulo',
          });
          const mutated = await generateMutatedBillingMessage({
            tenantId: tenant.id,
            baseTemplate: wpp.billingMessageTemplate,
            formattedFallbackText: baseFormattedMsg,
            stage,
            customerName: customer.name,
            planName: plan?.name || 'Mensal',
            amountBrl: formatBrl(amountCents),
            dueDatePt,
            paymentUrl,
            brCode: generated.brCode,
          });
          msgText = mutated.text;
        }

        resetBotSessionForNewCharge(tenant.id, customer.whatsapp);

        const delivery = await sendWhatsappText({
          config: wpp,
          toWhatsapp: customer.whatsapp,
          text: msgText,
        });

        const invoice = upsertInvoiceForCharge({
          tenantId: tenant.id,
          customer,
          planId: customer.planId,
          charge,
          stage,
          whatsappSent: delivery.delivered,
          dispatchDateKey,
        });

        createdInvoices.push(invoice);
        sentCount += 1;
        if (stage === 'D_MINUS_3') dMinus3Sent += 1;
        else if (stage === 'D_MINUS_1') dMinus1Sent += 1;
        else if (stage === 'D_ZERO') dZeroSent += 1;
        else if (stage === 'D_PLUS_1') dPlus1Sent += 1;
        else if (stage === 'D_PLUS_3') dPlus3Sent += 1;

        addIntegrationLog({
          tenantId: tenant.id,
          action: 'COLLECTION_SEQUENCE_DISPATCH',
          engine: `PIX_${gateway.provider}+BAILEYS`,
          status: delivery.delivered ? 'SUCCESS' : 'SANDBOX',
          summary: `[${stage}] Fatura ${invoice.txid} (${formatBrl(amountCents)}) gerada para ${customer.name} via ${PIX_PROVIDER_META[gateway.provider]?.name || gateway.provider}.`,
          durationMs: 95,
          sandbox: gateway.sandbox || !delivery.delivered,
          errorScreenshot: null,
          metadata: {
            invoiceId: invoice.id,
            customerId: customer.id,
            stage,
            txid: charge.txid,
            whatsappDelivered: delivery.delivered,
          },
        });

        // Random delay between 8000ms and 18000ms to prevent WhatsApp ban
        if (maxDelayMs > 0) {
          const span = Math.max(0, maxDelayMs - minDelayMs);
          const randomDelay = Math.floor(Math.random() * span) + minDelayMs;
          await new Promise((resolve) => setTimeout(resolve, randomDelay));
        }
      } catch (err) {
        errors += 1;
        const msg = err instanceof Error ? err.message : 'Erro na régua de cobrança.';
        addIntegrationLog({
          tenantId: tenant.id,
          action: 'COLLECTION_SEQUENCE_DISPATCH',
          engine: `PIX_${gateway.provider}`,
          status: 'ERROR',
          summary: `[${stage}] Falha ao faturar "${customer.name}": ${msg}`,
          durationMs: 40,
          sandbox: gateway.sandbox,
          errorScreenshot: null,
          metadata: { customerId: customer.id, stage },
        });
      }
    }
  }

  persistStore();

  return {
    ok: true,
    dispatchDateKey,
    evaluated,
    sentCount,
    dMinus3Sent,
    dMinus1Sent,
    dZeroSent,
    dPlus1Sent,
    dPlus3Sent,
    skippedDuplicate,
    skippedNoGateway,
    skippedOptOut,
    errors,
    invoices: createdInvoices,
  };
}

export interface MarkInvoicePaidParams {
  tenantId: string;
  invoiceId: string;
  paymentMethod?: string;
  renewCustomer?: boolean;
  sendWhatsappReceipt?: boolean;
  notes?: string;
}

export interface MarkInvoicePaidResult {
  ok: boolean;
  invoice?: Invoice;
  customer?: Customer;
  remoteRenewed: boolean;
  whatsappReceiptSent: boolean;
  message: string;
}

export async function markInvoiceAsPaidManually(
  params: MarkInvoicePaidParams,
): Promise<MarkInvoicePaidResult> {
  const start = Date.now();
  const db = getDb();
  const { tenantId, invoiceId, paymentMethod = 'PIX_MANUAL', notes } = params;
  const renewCustomer = params.renewCustomer !== false;
  const sendWhatsappReceipt = params.sendWhatsappReceipt !== false;

  const invoice = db.invoices.find((inv) => inv.id === invoiceId && inv.tenantId === tenantId);
  if (!invoice) {
    return {
      ok: false,
      remoteRenewed: false,
      whatsappReceiptSent: false,
      message: 'Fatura não encontrada.',
    };
  }

  if (invoice.status === 'PAID') {
    return {
      ok: false,
      invoice,
      remoteRenewed: invoice.remoteRenewed,
      whatsappReceiptSent: false,
      message: 'Esta fatura já está marcada como paga.',
    };
  }

  const nowIso = new Date().toISOString();
  invoice.status = 'PAID';
  invoice.paidAt = invoice.paidAt || nowIso;
  invoice.updatedAt = nowIso;

  // Mark linked PixCharge as PAID
  for (const ch of db.pixCharges) {
    if (
      ch.tenantId === tenantId &&
      (ch.id === invoice.pixChargeId || (invoice.txid && ch.txid === invoice.txid))
    ) {
      ch.status = 'PAID';
      ch.paidAt = ch.paidAt || invoice.paidAt;
    }
  }

  const customer = db.customers.find(
    (c) => c.id === invoice.customerId && c.tenantId === tenantId && isCustomerNotDeleted(c),
  );

  let remoteRenewed = false;
  let whatsappReceiptSent = false;

  if (customer && renewCustomer) {
    const plan = db.plans.find((p) => p.id === customer.planId && p.tenantId === tenantId);
    const server = db.servers.find((s) => s.id === customer.serverId && s.tenantId === tenantId);
    const days = plan?.durationDays || 30;
    const wasBlockedBeforeRenewal = customer.status === 'BLOCKED';
    let externalExpiresAt: string | undefined;

    if (server && !server.sandbox) {
      try {
        const adapter = getExternalPanelAdapter(server);
        const remoteResult = await adapter.renovarCliente(
          server,
          customer.externalId,
          days,
          customer.username,
        );
        if (remoteResult.ok) {
          remoteRenewed = true;
          externalExpiresAt = remoteResult.newExpiresAt;
          if (remoteResult.creditsRemaining !== undefined) {
            server.creditsRemaining = remoteResult.creditsRemaining;
            server.updatedAt = nowIso;
          }
          if (wasBlockedBeforeRenewal) {
            try {
              await adapter.blockCustomer(server, {
                externalId: customer.externalId,
                username: customer.username,
                unblock: true,
              });
            } catch {
              // non-fatal if external panel renew already unblocks or lacks separate unblock
            }
          }
          invoice.remoteRenewed = true;
          invoice.remoteRenewMessage = remoteResult.message;
        } else {
          remoteRenewed = false;
          customer.syncError = true;
          invoice.remoteRenewed = false;
          invoice.remoteRenewMessage = remoteResult.message;
          addIntegrationLog({
            tenantId,
            action: 'INVOICE_REMOTE_RENEW',
            engine: server.integrationMode,
            status: 'ERROR',
            summary: `Baixa manual da fatura ${invoice.txid} confirmada, mas renovação remota de "${customer.name}" falhou: ${remoteResult.message}`,
            durationMs: Date.now() - start,
            sandbox: false,
            errorScreenshot: null,
            metadata: {
              customerId: customer.id,
              serverId: server.id,
              txid: invoice.txid,
              httpStatus: remoteResult.httpStatus ?? null,
            },
          });
        }
      } catch (err) {
        remoteRenewed = false;
        customer.syncError = true;
        const msg = err instanceof Error ? err.message : 'Erro ao renovar no servidor remoto.';
        invoice.remoteRenewed = false;
        invoice.remoteRenewMessage = msg;
      }
    } else {
      remoteRenewed = true;
      invoice.remoteRenewed = true;
      invoice.remoteRenewMessage = server?.sandbox
        ? 'Renovado em modo Sandbox.'
        : 'Renovado localmente.';
    }

    if (remoteRenewed) {
      const baseTime = Math.max(Date.now(), new Date(customer.expiresAt).getTime());
      customer.expiresAt =
        externalExpiresAt || new Date(baseTime + days * 24 * 60 * 60 * 1000).toISOString();
      customer.status = 'ACTIVE';
      customer.syncError = false;
      customer.lastSyncedAt = nowIso;
    }
    customer.updatedAt = nowIso;

    if (sendWhatsappReceipt && customer.whatsapp) {
      const wpp = ensureTenantWhatsappConfig(tenantId);
      if (wpp.active) {
        const receiptText = formatRenewalReceiptMessage({
          template: wpp.renewalReceiptTemplate,
          customerName: customer.name,
          username: customer.username,
          planName: plan?.name || 'Mensal',
          amountCents: invoice.amountCents,
          newExpiresAtIso: customer.expiresAt,
          durationDays: days,
          txid: invoice.txid,
        });

        const delivery = await sendWhatsappText({
          config: wpp,
          toWhatsapp: customer.whatsapp,
          text: receiptText,
        });
        whatsappReceiptSent = delivery.delivered;
      }
    }
  } else if (customer && !renewCustomer && sendWhatsappReceipt && customer.whatsapp) {
    const wpp = ensureTenantWhatsappConfig(tenantId);
    if (wpp.active) {
      const plan = db.plans.find((p) => p.id === customer.planId && p.tenantId === tenantId);
      const receiptText = formatRenewalReceiptMessage({
        template: wpp.renewalReceiptTemplate,
        customerName: customer.name,
        username: customer.username,
        planName: plan?.name || 'Mensal',
        amountCents: invoice.amountCents,
        newExpiresAtIso: customer.expiresAt,
        durationDays: plan?.durationDays || 30,
        txid: invoice.txid,
      });

      const delivery = await sendWhatsappText({
        config: wpp,
        toWhatsapp: customer.whatsapp,
        text: receiptText,
      });
      whatsappReceiptSent = delivery.delivered;
    }
  }

  addIntegrationLog({
    tenantId,
    action: 'INVOICE_MARKED_PAID_MANUAL',
    engine: 'BILLING_MANUAL',
    status: 'SUCCESS',
    summary: `Fatura ${invoice.txid} (${invoice.customerName} - ${formatBrl(invoice.amountCents)}) marcada como paga manualmente [${paymentMethod}].${renewCustomer ? (remoteRenewed ? ' Cliente renovado.' : ' Falha ao renovar no servidor.') : ' Sem renovação.'}${whatsappReceiptSent ? ' Comprovante enviado via WhatsApp.' : ''}`,
    durationMs: Math.max(10, Date.now() - start),
    sandbox: false,
    errorScreenshot: null,
    metadata: {
      invoiceId: invoice.id,
      txid: invoice.txid,
      customerId: invoice.customerId,
      paymentMethod,
      renewCustomer,
      remoteRenewed,
      whatsappReceiptSent,
      notes: notes || null,
    },
  });

  persistStore();

  return {
    ok: true,
    invoice,
    customer,
    remoteRenewed,
    whatsappReceiptSent,
    message: `Fatura ${invoice.txid} marcada como paga com sucesso.${renewCustomer ? (remoteRenewed ? ' Cliente renovado.' : ' (Aviso: falha na renovação remota).') : ''}${whatsappReceiptSent ? ' Comprovante enviado via WhatsApp.' : ''}`,
  };
}

export interface CreateManualInvoiceParams {
  tenantId: string;
  customerId: string;
  planId?: string;
  amountCents?: number;
  dueDate?: string;
  sendWhatsapp?: boolean;
  notes?: string;
  baseHostUrl?: string;
}

export interface CreateManualInvoiceResult {
  ok: boolean;
  invoice: Invoice;
  charge: PixCharge;
  whatsappSent: boolean;
  whatsappReason?: string;
  message: string;
}

export async function createManualInvoice(
  params: CreateManualInvoiceParams,
): Promise<CreateManualInvoiceResult> {
  const start = Date.now();
  const db = getDb();
  const { tenantId, customerId } = params;
  const sendWhatsapp = params.sendWhatsapp !== false;

  const tenant = db.tenants.find((t) => t.id === tenantId);
  const customer = db.customers.find(
    (c) => c.id === customerId && c.tenantId === tenantId && isCustomerNotDeleted(c),
  );

  if (!customer) {
    throw new Error('Cliente não encontrado.');
  }

  const plan =
    (params.planId && db.plans.find((p) => p.id === params.planId && p.tenantId === tenantId)) ||
    db.plans.find((p) => p.id === customer.planId && p.tenantId === tenantId);

  const server = db.servers.find((s) => s.id === customer.serverId && s.tenantId === tenantId);
  const gateway =
    db.gateways.find((g) => g.tenantId === tenantId && g.active) ||
    db.gateways.find((g) => g.tenantId === tenantId);

  const amountCents =
    params.amountCents && params.amountCents > 0
      ? Math.round(params.amountCents)
      : customer.planPriceCents || plan?.priceCents || 3500;

  const dueDate =
    params.dueDate ||
    customer.expiresAt ||
    new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();

  const chargeToken = crypto.randomBytes(12).toString('hex');
  const fallbackTxid = `MAN${Date.now()}${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

  let generatedTxid = fallbackTxid;
  let generatedBrCode = `00020126580014br.gov.bcb.pix0136${crypto.randomUUID()}520400005303986540${(amountCents / 100).toFixed(2)}5802BR5913PAINELSYNC6009SAOPAULO62070503***6304`;
  let generatedQrCode = '';
  let providerRefId: string | undefined;
  let isSandbox = !gateway || gateway.sandbox;

  if (gateway) {
    try {
      const webhookUrl = params.baseHostUrl
        ? `${params.baseHostUrl}/api/webhooks/pix/${tenantId}/${gateway.provider}`
        : undefined;

      const generated = await getPaymentGatewayStrategy(gateway.provider).gerarCobranca({
        gateway,
        amountCents,
        merchantName: tenant?.name || 'PainelSync',
        description: `${plan?.name || 'Assinatura'} - ${customer.name}`,
        customerName: customer.name,
        customerEmail: customer.email || undefined,
        customerPhone: customer.whatsapp || undefined,
        customerId: customer.id,
        customerCpfCnpj: customer.cpfCnpj || undefined,
        webhookUrl,
        txidPrefix: 'MAN',
      });

      generatedTxid = generated.txid;
      generatedBrCode = generated.brCode;
      generatedQrCode = generated.qrCodeDataUrl || '';
      providerRefId = generated.providerReferenceId;
      isSandbox = gateway.sandbox;
    } catch {
      // Fallback to manual sandbox PIX if provider API fails
      isSandbox = true;
    }
  }

  const charge: PixCharge = {
    id: newId('pix'),
    tenantId,
    gatewayId: gateway?.id || 'manual',
    provider: gateway?.provider || 'MERCADO_PAGO',
    customerId: customer.id,
    description: `${plan?.name || 'Fatura Manual'} - ${customer.name}`,
    chargeToken,
    txid: generatedTxid,
    providerReferenceId: providerRefId,
    amountCents,
    brCode: generatedBrCode,
    qrCodeDataUrl: generatedQrCode,
    status: 'PENDING',
    sandbox: isSandbox,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    paidAt: null,
    createdAt: new Date().toISOString(),
  };

  db.pixCharges.unshift(charge);

  const invoice = upsertInvoiceForCharge({
    tenantId,
    customer,
    planId: plan?.id || customer.planId,
    charge,
    stage: 'MANUAL',
    whatsappSent: false,
  });
  invoice.dueDate = dueDate;

  let whatsappDelivered = false;
  let whatsappReason = sendWhatsapp
    ? 'WhatsApp (Baileys) não conectado.'
    : 'Envio no WhatsApp desmarcado.';

  if (sendWhatsapp && customer.whatsapp) {
    const wpp = ensureTenantWhatsappConfig(tenantId);
    if (wpp.active) {
      const paymentUrl = buildPublicPayUrl(chargeToken, params.baseHostUrl);
      const baseFormattedMsg = formatBillingMessage({
        template: wpp.billingMessageTemplate,
        customerName: customer.name,
        username: customer.username,
        password: decryptSecret(customer.passwordEnc),
        serverName: server?.name,
        whatsapp: customer.whatsapp,
        planName: plan?.name || 'Mensal',
        amountCents,
        expiresAtIso: dueDate,
        durationDays: plan?.durationDays || 30,
        brCode: generatedBrCode,
        paymentUrl,
        stage: 'MANUAL',
      });

      resetBotSessionForNewCharge(tenantId, customer.whatsapp);

      const delivery = await sendWhatsappText({
        config: wpp,
        toWhatsapp: customer.whatsapp,
        text: baseFormattedMsg,
      });

      whatsappDelivered = delivery.delivered;
      whatsappReason = delivery.reason;
      if (delivery.delivered) {
        invoice.whatsappSent = true;
      }
    }
  }

  addIntegrationLog({
    tenantId,
    action: 'INVOICE_MANUAL_CREATED',
    engine: gateway ? `PIX_${gateway.provider}` : 'PIX_MANUAL',
    status: 'SUCCESS',
    summary: `Fatura manual ${invoice.txid} criada para "${customer.name}" (${formatBrl(amountCents)}).${sendWhatsapp ? (whatsappDelivered ? ' Enviada no WhatsApp.' : ` WhatsApp: ${whatsappReason}`) : ''}`,
    durationMs: Math.max(15, Date.now() - start),
    sandbox: isSandbox,
    errorScreenshot: null,
    metadata: {
      invoiceId: invoice.id,
      txid: invoice.txid,
      customerId: customer.id,
      amountCents,
      whatsappSent: whatsappDelivered,
    },
  });

  persistStore();

  return {
    ok: true,
    invoice,
    charge,
    whatsappSent: whatsappDelivered,
    whatsappReason,
    message: `Fatura criada com sucesso.${sendWhatsapp ? (whatsappDelivered ? ' Cobrança enviada no WhatsApp!' : ` (Aviso: ${whatsappReason})`) : ''}`,
  };
}

export async function sendInvoiceViaWhatsapp(params: {
  tenantId: string;
  invoiceId: string;
  baseHostUrl?: string;
}): Promise<{ ok: boolean; whatsappSent: boolean; message: string }> {
  const start = Date.now();
  const db = getDb();
  const { tenantId, invoiceId, baseHostUrl } = params;

  const invoice = db.invoices.find((inv) => inv.id === invoiceId && inv.tenantId === tenantId);
  if (!invoice) {
    return { ok: false, whatsappSent: false, message: 'Fatura não encontrada.' };
  }

  const customer = db.customers.find(
    (c) => c.id === invoice.customerId && c.tenantId === tenantId && isCustomerNotDeleted(c),
  );
  if (!customer) {
    return { ok: false, whatsappSent: false, message: 'Cliente da fatura não encontrado.' };
  }

  if (!customer.whatsapp) {
    return {
      ok: false,
      whatsappSent: false,
      message: 'Cliente não possui WhatsApp cadastrado.',
    };
  }

  const wpp = ensureTenantWhatsappConfig(tenantId);
  if (!wpp.active) {
    return {
      ok: false,
      whatsappSent: false,
      message: 'WhatsApp (Baileys) não está ativo ou conectado.',
    };
  }

  const plan = db.plans.find((p) => p.id === invoice.planId && p.tenantId === tenantId);
  const server = db.servers.find((s) => s.id === customer.serverId && s.tenantId === tenantId);
  const charge = db.pixCharges.find(
    (ch) =>
      ch.tenantId === tenantId &&
      (ch.id === invoice.pixChargeId || (invoice.txid && ch.txid === invoice.txid)),
  );

  let messageText = '';
  if (invoice.status === 'PAID') {
    messageText = formatRenewalReceiptMessage({
      template: wpp.renewalReceiptTemplate,
      customerName: customer.name,
      username: customer.username,
      planName: plan?.name || 'Mensal',
      amountCents: invoice.amountCents,
      newExpiresAtIso: customer.expiresAt,
      durationDays: plan?.durationDays || 30,
      txid: invoice.txid,
    });
  } else if (invoice.status === 'CANCELED') {
    messageText = formatInvoiceCanceledMessage({
      template: wpp.invoiceCanceledTemplate,
      customerName: customer.name,
      planName: plan?.name || 'Mensal',
      amountCents: invoice.amountCents,
      dueDateIso: invoice.dueDate,
    });
  } else {
    // PENDING or EXPIRED
    const paymentUrl = buildPublicPayUrl(charge?.chargeToken || invoice.txid, baseHostUrl);
    messageText = formatBillingMessage({
      template: wpp.billingMessageTemplate,
      customerName: customer.name,
      username: customer.username,
      password: decryptSecret(customer.passwordEnc),
      serverName: server?.name,
      whatsapp: customer.whatsapp,
      planName: plan?.name || 'Mensal',
      amountCents: invoice.amountCents,
      expiresAtIso: invoice.dueDate,
      durationDays: plan?.durationDays || 30,
      brCode: invoice.brCode,
      paymentUrl,
      stage: invoice.stage || 'MANUAL',
    });
  }

  resetBotSessionForNewCharge(tenantId, customer.whatsapp);

  const delivery = await sendWhatsappText({
    config: wpp,
    toWhatsapp: customer.whatsapp,
    text: messageText,
  });

  if (delivery.delivered) {
    invoice.whatsappSent = true;
    invoice.updatedAt = new Date().toISOString();
    persistStore();
  }

  addIntegrationLog({
    tenantId,
    action: 'INVOICE_WHATSAPP_DISPATCH',
    engine: 'BAILEYS',
    status: delivery.delivered ? 'SUCCESS' : 'ERROR',
    summary: delivery.delivered
      ? `Fatura ${invoice.txid} enviada via WhatsApp para ${customer.name} (${customer.whatsapp}).`
      : `Falha ao enviar fatura ${invoice.txid} via WhatsApp: ${delivery.reason}`,
    durationMs: Math.max(15, Date.now() - start),
    sandbox: !delivery.delivered,
    errorScreenshot: null,
    metadata: {
      invoiceId: invoice.id,
      txid: invoice.txid,
      status: invoice.status,
      delivered: delivery.delivered,
    },
  });

  return {
    ok: delivery.delivered,
    whatsappSent: delivery.delivered,
    message: delivery.delivered
      ? 'Fatura enviada com sucesso no WhatsApp do cliente!'
      : `Não foi possível enviar no WhatsApp: ${delivery.reason}`,
  };
}

