import assert from 'node:assert/strict';
import test from 'node:test';
import { getByDotPath, parseCustomersWithMapping } from './PanelAdapter.ts';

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
