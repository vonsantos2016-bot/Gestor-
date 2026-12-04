# Relatório Estruturado de Revisão — Fluxo PIX → Webhook → Renovação Automática

**Data da Auditoria:** 04/12/2026  
**Escopo:** Módulo de Pagamentos PIX (Mercado Pago / PagBank), Webhook Antifraude, Renovação Automática (`manager-api` / Painel Externo) e Notificação WhatsApp (Baileys).

---

## 1. Causa Raiz Encontrada (`"Unauthorized use of live credentials"`)

Na auditoria do módulo Mercado Pago (`POST https://api.mercadopago.com/v1/payments`), foram identificadas e corrigidas as seguintes causas que disparavam erro de credencial/pagador inválido em produção:

1. **Validação incompleta de credencial em produção:**
   - Anteriormente, o backend apenas bloqueava tokens iniciados com `TEST-`, permitindo salvar ou enviar **Public Keys** (formato UUID `APP_USR-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`) ou chaves sem prefixo `APP_USR-` de produção.
   - **Correção aplicada:** A função `validateMercadoPagoProductionToken` bloqueia explicitamente tokens `TEST-`, UUIDs de Public Key e chaves fora do padrão `APP_USR-...` tanto na geração do PIX (`gerarCobranca`) quanto ao salvar/ativar o gateway (`POST /api/gateways` e `PUT /api/gateways/:id`).

2. **E-mails proibidos no `payer.email`:**
   - Domínios de teste (`@testuser.com`, `@mercadopago.com`, `@exemplo.com`, etc.) passavam pela sanitização e, combinados a um token `APP_USR-` de produção, provocam recusa `"Unauthorized use of live credentials"` / bloqueio de conta de teste na API do Mercado Pago.
   - **Correção aplicada:** Domínios proibidos e o próprio e-mail do lojista (obtido via `/users/me` e persistido) são substituídos automaticamente por um e-mail pagador neutro válido (`cliente_<telefone_ou_id>@pagamentos.topgestor.app`), evitando auto-pagamento e recusa da API.

3. **Divergência na `notification_url` em ambientes de preview/local:**
   - Quando a cobrança era disparada de preview (`ais-dev-` / `ais-pre-`) ou `localhost`, `MercadoPagoStrategy` e `PagbankStrategy` sobrescreviam `/api/webhooks/pix/:tenantId/:provider` com a rota legada `/api/webhook/mercadopago`.
   - **Correção aplicada:** `resolvePublicPixWebhookUrl` normaliza a origem pública para `https://topgestor.shardweb.app` mantendo a rota unificada `/api/webhooks/pix/:tenantId/:provider`.

4. **Falta de diagnóstico detalhado no servidor:**
   - Falhas em `POST /v1/payments` e nas rotas de geração de PIX de clientes agora registram status HTTP, `message`, `cause`, `payerEmail`, `notificationUrl` e token mascarado (`APP_USR-...`) no log do servidor e em `IntegrationLog`.

---

## 2. Mapa dos Arquivos e Rotas Auditados

| Etapa do Fluxo | Arquivos / Funções Auditadas | Rotas / Endpoints | Comportamento Validado |
| :--- | :--- | :--- | :--- |
| **a) Gerar PIX** | `server/strategies/PaymentGatewayStrategy.ts` (`MercadoPagoStrategy.gerarCobranca`, `validateMercadoPagoProductionToken`, `resolveMercadoPagoPayerEmail`, `PagbankStrategy.gerarCobranca`) e `server/gatewayOAuth.ts` (`ensureFreshGatewayAccessToken`, `resolveWebhookOrigin`) | `POST /api/gateways/:id/test-pix`<br>`POST /api/customers/:id/generate-pix`<br>`POST /api/customers/:id/charge-whatsapp`<br>Chatbot Opção 1 (`server/chatbot.ts`) e Régua (`server/billingEngine.ts`) | Descriptografa `oauthAccessTokenEnc` / `apiKeyEnc` (`AES-256-GCM`), renova OAuth se expirando, bloqueia `TEST-`/Public Key, remove qualquer `x-test-scope`, sanitiza `payer.email` + `payer.first_name` + `payer.identification` (CPF/CNPJ) e envia `notification_url` pública em `POST https://api.mercadopago.com/v1/payments`. |
| **b) Receber Webhook** | `server/routes.ts` (`handlePaymentWebhook`) | `ALL /api/webhooks/pix/:tenantId/:provider` (JSON Webhook v2 `POST` e IPN `GET/POST`)<br>`ALL /api/webhook/mercadopago`<br>`ALL /api/webhook/pagbank` | Reconsulta obrigatoriamente a API oficial (`GET /v1/payments/{id}` no MP ou `GET /orders/{id}` no PagBank, com retry automático em `401` via refresh OAuth) antes de aceitar `APPROVED`/`PAID`. |
| **c) Renovar na `manager-api`** | `server/billingEngine.ts` (`reconcilePaidPixAndRenew`) e `server/adapters/PanelAdapter.ts` (`RestApiPanelAdapter.renovarCliente`, `WebSessionPanelAdapter.renovarCliente`) | Chamada interna pós-conciliação para o servidor configurado (`REST_API` / `WEB_SESSION`) | Bloqueia duplicidade por lock em memória (`reconcilingPixChargeLocks`), por status `PAID` em `pixCharges`/`invoices` e por `invoice.remoteRenewed`; localiza cobrança por `txid` ou `providerReferenceId`, marca `PAID` e renova pelos dias do plano (`plan.durationDays || 30`). |
| **d) Notificar no WhatsApp** | `server/billingEngine.ts` (`reconcilePaidPixAndRenew`), `server/whatsapp.ts` (`formatRenewalReceiptMessage`, `sendWhatsappText`) e `server/baileysManager.ts` (`sendBaileysText`, `enqueueBotTaskWithResult`) | Fila Baileys do tenant (`whatsapp.active === true`) | Envia o comprovante formatado pela fila anti-banimento do Baileys (com presença `composing`/`paused` e delay humanizado) e registra `RENEWAL_RECEIPT_WHATSAPP` nos logs. |

---

## 3. Tabela de Status de Solidez

| Item Auditado | Status | Observação |
| :--- | :--- | :--- |
| Token de produção Mercado Pago (`APP_USR-`, bloqueio de `TEST-` e Public Key UUID) | **[OK / Corrigido]** | Validado tanto no envio (`gerarCobranca`) quanto ao salvar/ativar produção em `/api/gateways`. |
| Remoção estrita de `x-test-scope` e modo sandbox em produção | **[OK / Corrigido]** | Cabeçalho removido explicitamente; modo sandbox nunca é acionado com `sandbox: false`. |
| Sanitização de `payer` (`email`, `first_name`, `CPF/CNPJ`, bloqueio de `@testuser.com` e auto-pagamento) | **[OK / Corrigido]** | Domínios de teste e e-mail do lojista (`/users/me`) são substituídos por e-mail pagador neutro válido. |
| Alinhamento `notification_url` ↔ `/api/webhooks/pix/:tenantId/:provider` (v2 + IPN) | **[OK / Corrigido]** | Rota aceita `POST`/`GET` e `notification_url` aponta para `https://topgestor.shardweb.app/api/webhooks/pix/...`. |
| Verificação antifraude na API do gateway com retry de refresh OAuth (`401`) | **[OK / Corrigido]** | Webhooks forjados sem confirmação `approved`/`PAID` na API oficial são rejeitados (`UNVERIFIED`). |
| Idempotência de webhook duplicado + renovação na `manager-api` + persistência | **[OK / Corrigido]** | Segunda entrega do mesmo pagamento retorna `reconciled: false` sem re-renovar nem reenviar WhatsApp. |
| Log diagnóstico detalhado de recusas do Mercado Pago | **[OK / Corrigido]** | Log no console do servidor (token mascarado) e em `IntegrationLog` nas falhas de PIX do cliente. |
| Credenciais reais de Produção da conta Mercado Pago / PagBank e chave PIX ativa na conta recebedora | **[Requer Ação Manual no Painel]** | Conectar via **Zero Configuração (OAuth)** com conta de produção verificada ou colar o **Access Token de Produção** (`APP_USR-...`, não a Public Key) e garantir chave PIX cadastrada no banco/MP. |
| URL HTTPS pública válida e `ENCRYPTION_KEY` fixa em produção | **[Requer Ação Manual no Painel]** | Garantir `ENCRYPTION_KEY` consistente nas variáveis de ambiente da hospedagem (para não invalidar tokens criptografados entre deploys) e URL pública acessível para o webhook do Mercado Pago/PagBank. |

---

## 4. Verificação Executada

- **Testes automatizados (`npx tsx --test server/strategies/PaymentGatewayStrategy.test.ts server/billingEngine.test.ts`):** 25/25 aprovados (incluindo rejeição de `TEST-`/Public Key, bloqueio de `@testuser.com`/auto-pagamento, inclusão de CPF/CNPJ, rota `/api/webhooks/pix/...`, verificação antifraude via API oficial, renovação na `manager-api` e idempotência de webhook duplicado).
- **Build & Typecheck (`npm run build` e `tsc --noEmit`):** Concluídos sem erros.
