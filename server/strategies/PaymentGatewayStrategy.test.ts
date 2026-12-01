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
