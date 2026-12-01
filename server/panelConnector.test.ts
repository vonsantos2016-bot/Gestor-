import assert from 'node:assert/strict';
import test from 'node:test';
import * as cheerio from 'cheerio';
import { CookieJar } from 'tough-cookie';
import {
  CLOUDFLARE_FRIENDLY_MESSAGE,
  isCloudflareChallenge,
  PanelConnectorService,
} from './panelConnector.ts';
import { encryptSecret } from './crypto.ts';
import type { ServerRecord } from './types.ts';

test('PanelConnectorService: Cheerio parses dynamic form and extracts hidden CSRF tokens and user/pass fields', () => {
  const html = `
    <html>
      <body>
        <form action="/auth/login-process" method="POST">
          <input type="hidden" name="_csrf_token" value="sec_token_998877">
          <input type="hidden" name="panel_id" value="p2p_br">
          <input type="text" name="user_login" placeholder="Usuário">
          <input type="password" name="user_password" placeholder="Senha">
          <button type="submit">Entrar no Painel</button>
        </form>
      </body>
    </html>
  `;

  const $ = cheerio.load(html);
  const form = $('form').first();
  const action = form.attr('action');

  assert.equal(action, '/auth/login-process');

  const formData = new URLSearchParams();
  form.find('input').each((_, el) => {
    const name = $(el).attr('name');
    const type = ($(el).attr('type') || 'text').toLowerCase();
    const value = $(el).attr('value') || '';
    if (!name) return;

    if (type === 'hidden') {
      formData.append(name, value);
    } else if (type === 'password') {
      formData.append(name, 'minha_senha_123');
    } else if (type === 'text') {
      formData.append(name, 'admin_joao');
    }
  });

  assert.equal(formData.get('_csrf_token'), 'sec_token_998877');
  assert.equal(formData.get('panel_id'), 'p2p_br');
  assert.equal(formData.get('user_login'), 'admin_joao');
  assert.equal(formData.get('user_password'), 'minha_senha_123');
});

test('PanelConnectorService: toFriendlyError handles Cloudflare, auth, timeout, and SSRF errors', () => {
  assert.equal(
    PanelConnectorService.toFriendlyError(new Error('CLOUDFLARE_BLOCK')),
    CLOUDFLARE_FRIENDLY_MESSAGE,
  );
  assert.equal(
    PanelConnectorService.toFriendlyError(new Error('AUTH_FAILED: password invalid')),
    'Usuário ou senha incorretos.',
  );
  assert.equal(
    PanelConnectorService.toFriendlyError(new Error('HTTP 401 Unauthorized')),
    'Usuário ou senha incorretos.',
  );
  assert.equal(
    PanelConnectorService.toFriendlyError(new Error('connect ETIMEDOUT 192.0.2.1:443')),
    'Painel fora do ar no momento.',
  );
  assert.equal(
    PanelConnectorService.toFriendlyError(new Error('SSRF_BLOCKED: URL inválida')),
    'Endereço do painel inválido ou inacessível.',
  );
});

test('PanelConnectorService: isCloudflareChallenge identifies challenge pages accurately', () => {
  const headers = new Headers({ 'cf-mitigated': 'challenge', server: 'cloudflare' });
  assert.equal(isCloudflareChallenge(403, headers, '<html>Just a moment...</html>'), true);
  assert.equal(isCloudflareChallenge(200, new Headers(), '<html><body>Painel OK</body></html>'), false);
});

test('PanelConnectorService: parseHtmlCustomers extracts table users, expiration dates, and WhatsApp', () => {
  const html = `
    <table>
      <tbody>
        <tr data-id="901">
          <td>901</td>
          <td>joao_iptv</td>
          <td>João Silva (5511988887777)</td>
          <td>31/12/2026</td>
          <td>Ativo</td>
        </tr>
        <tr data-id="902">
          <td>902</td>
          <td>maria_tv</td>
          <td>Maria Oliveira</td>
          <td>01/01/2025</td>
          <td>Bloqueado</td>
        </tr>
      </tbody>
    </table>
  `;
  const parsed = PanelConnectorService.parseHtmlCustomers(html);
  assert.equal(parsed.customers.length, 2);
  assert.equal(parsed.customers[0].externalId, '901');
  assert.equal(parsed.customers[0].username, 'joao_iptv');
  assert.equal(parsed.customers[0].whatsapp, '5511988887777');
  assert.equal(parsed.customers[1].status, 'BLOCKED');
});

test('PanelConnectorService: safeFetchWithJar rejects private/localhost URLs via SSRF protection', async () => {
  const jar = new CookieJar();
  await assert.rejects(
    () => PanelConnectorService.safeFetchWithJar('http://127.0.0.1:3000/admin', { method: 'GET' }, jar),
    /SSRF_BLOCKED/,
  );
  await assert.rejects(
    () => PanelConnectorService.safeFetchWithJar('https://192.168.0.10/login', { method: 'GET' }, jar),
    /SSRF_BLOCKED/,
  );
});

test('PanelConnectorService: login in sandbox mode stores session cookie and marks server online', async () => {
  const server: ServerRecord = {
    id: 'srv_kiss_test',
    tenantId: 'tnt_kiss',
    name: 'Servidor Teste KISS',
    type: 'CUSTOM',
    url: 'https://painel.exemplo.com',
    integrationMode: 'REST_API',
    sandbox: true,
    creditsTotal: 500,
    creditsRemaining: 450,
    status: 'UNVERIFIED',
    lastSyncAt: null,
    credentials: {
      usernameEnc: encryptSecret('operador'),
      passwordEnc: encryptSecret('senha123'),
      apiKeyEnc: '',
      proxyEnc: '',
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const res = await PanelConnectorService.login(server);
  assert.equal(res.ok, true);
  assert.ok(server.sessionCookie?.includes('sandbox_session_srv_kiss_test'));
  assert.equal(server.status, 'ONLINE');

  const testConn = await PanelConnectorService.testConnection(server);
  assert.equal(testConn.ok, true);
  assert.equal(testConn.message, 'Conexão simulada em modo Sandbox com sucesso.');
});
