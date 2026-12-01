import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractCustomerName,
  extractPhoneFromText,
  extrairNomePessoa,
  isValidBrWhatsapp,
  normalizeBrWhatsapp,
} from './nameExtractor.ts';

test('extrai nome completo de string mista com telas, telefone e pix', () => {
  const result = extractCustomerName('Carlos Eduardo - 2 telas - 71988887777 - pix ok');
  assert.equal(result.extractedName, 'Carlos Eduardo');
  assert.equal(result.pendingReview, false);
});

test('extrairNomePessoa isola nome de observação de homologação', () => {
  const result = extrairNomePessoa('Marcos Vinícius - 2 telas - 71988887777 - Pago');
  assert.equal(result.extractedName, 'Marcos Vinícius');
  assert.equal(result.pendingReview, false);
});

test('extrai nome preservando partículas em minúsculas e ignorando termos de sistema', () => {
  const result = extractCustomerName('Mensal IPTV | Maria da Silva | Pago 15/11/2026 | R$ 35,00');
  assert.equal(result.extractedName, 'Maria da Silva');
  assert.equal(result.pendingReview, false);
});

test('remove URLs, emails e observações técnicas antes de isolar o nome', () => {
  const result = extractCustomerName('https://painel.exemplo.com / João Pedro Souza (Smart TV Samsung) - VOD');
  assert.equal(result.extractedName, 'João Pedro Souza');
  assert.equal(result.pendingReview, false);
});

test('aciona fallback para login_externo com pendingReview=true quando texto só tem números/ruído', () => {
  const result = extractCustomerName('71999998888 - 2 telas - pix ok', {
    username: 'cli_9988',
    externalId: '452',
  });
  assert.equal(result.extractedName, 'cli_9988');
  assert.equal(result.pendingReview, true);
});

test('aciona fallback para Cliente #ID quando campo está vazio e sem username', () => {
  const result = extractCustomerName('', {
    externalId: '8821',
  });
  assert.equal(result.extractedName, 'Cliente #8821');
  assert.equal(result.pendingReview, true);
});

test('padroniza e valida WhatsApp no formato 55+DDD+Número', () => {
  assert.equal(normalizeBrWhatsapp('(71) 98888-7777'), '5571988887777');
  assert.equal(normalizeBrWhatsapp('55 71 98888 7777'), '5571988887777');
  assert.equal(isValidBrWhatsapp('5571988887777'), true);
  assert.equal(isValidBrWhatsapp('71988887777'), false);
  assert.equal(
    extractPhoneFromText('Marcos Vinícius - 2 telas - 71988887777 - Pago'),
    '5571988887777',
  );
});
