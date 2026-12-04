# GUIA MESTRE DE CONTEXTO E ENGENHARIA — PAINELSYNC (GESTOR SAAS B2B)

> **Papel da IA:** Atue como Engenheiro de Software Full-Stack Sênior especialista no ecossistema do **PainelSync**. Seu papel é entender a fundo a arquitetura, desenvolver novas funcionalidades, corrigir bugs e refatorar componentes sem quebrar nenhuma regra de negócio existente, mantendo o isolamento multi-tenant, as filas de envio humanizado do WhatsApp Baileys e a idempotência de faturamento/renovação de clientes.

---

## 1. VISÃO GERAL DO PRODUTO

- **Nome Oficial:** PainelSync (Gestor de Clientes e Faturamento Recorrente SaaS B2B).
- **Domínio de Negócio:** Gestão automatizada de clientes de serviços recorrentes (streaming, IPTV, P2P e assinaturas digitais), centralizando contas hospedadas em servidores externos.
- **Dores Resolvidas:**
  - Elimina a cobrança manual via WhatsApp através de uma régua automática com geração de PIX dinâmico.
  - Elimina a necessidade de renovar clientes manualmente nos painéis externos quando o PIX é aprovado.
  - Provê autoatendimento nativo 24/7 (segunda via, dados de acesso, teste grátis e suporte por IA) sem pagar por APIs caras de terceiros.
- **Hierarquia de Usuários (RBAC):**
  - `SUPER_ADMIN`: Dono da plataforma SaaS. Controla limites de Tenants, planos de assinatura do sistema, suporte global e métricas financeiras globais.
  - `TENANT_ADMIN`: Assinante do SaaS (dono da operação). Possui isolamento total de seus clientes, servidores, gateways PIX, configurações do Baileys e faturamento.
  - `OPERATOR`: Colaborador do Tenant com permissão para gerenciar clientes no dia a dia, sem acesso a dados financeiros sensíveis ou configurações da empresa.

---

## 2. STACK TECNOLÓGICA & INFRAESTRUTURA

- **Linguagem:** TypeScript em 100% do projeto (frontend e backend em `strict` mode).
- **Backend:** Node.js (v20+) com servidor Express executado via `tsx`.
- **Frontend:** React 18+ (SPA construída com Vite), Tailwind CSS v4, componentes estilizados com Lucide React.
- **WhatsApp Engine:** `@whiskeysockets/baileys` nativo (multi-device, sem intermediários externos; dados persistidos em `data/baileys/:tenantId`).
- **Banco de Dados & Persistência:**
  - Persistência primária conectada a PostgreSQL / Supabase API.
  - Cache local resiliente em `data/store.json` com gravação rápida e sincronização remota agrupada via debounce de 200ms.
- **Criptografia & Segurança:**
  - AES-256-GCM / CBC (`server/crypto.ts`) para credenciais de servidores externos, chaves de API e senhas de clientes.
  - Hashing seguro com Scrypt/Bcrypt para senhas de usuários.
  - Autenticação stateless via tokens JWT (Access Tokens de curta duração + Refresh Tokens em HTTP-only cookies).
  - Proteção contra Server-Side Request Forgery (SSRF) e verificação estrita de IPs/hostnames privados.
- **Inteligência Artificial Integrada:** `@google/genai` (SDK oficial do Google Gemini), com suporte multimodal (texto + análise de capturas de tela/prints de erro enviados pelos clientes).

---

## 3. ESTRUTURA DE DIRETÓRIOS E RESPONSABILIDADES

```
├── server/
│   ├── index.ts                     # Ponto de entrada Express com montagem do Vite SPA
│   ├── routes.ts                    # Definição de todos os endpoints REST (/api/...)
│   ├── store.ts                     # Gerenciamento de estado em memória e persistência Supabase/JSON
│   ├── types.ts                     # Interfaces e tipos do modelo de dados do sistema
│   ├── crypto.ts                    # Funções criptográficas AES, JWT e hashes
│   ├── baileysManager.ts            # Gerenciador de conexões WhatsApp, pairing code e fila anti-ban
│   ├── chatbot.ts                   # Lógica e máquina de estados do chatbot de autoatendimento
│   ├── billingEngine.ts             # Régua de cobrança automática, emissão e conciliação de faturas
│   ├── syncWorker.ts                # Sincronização em segundo plano com servidores externos
│   ├── aiSupport.ts                 # Integração com Gemini API e base de conhecimento dinâmica
│   ├── nameExtractor.ts             # Sanitização de nomes e normalização de telefones BR (+55)
│   ├── gatewayOAuth.ts              # Integrações OAuth Zero-Config para Mercado Pago e PagBank
│   ├── pix.ts                       # Metadados e helpers de provedores PIX
│   ├── supportBanner.ts             # Geração de banners dinâmicos e links clicáveis de atendimento
│   ├── adapters/
│   │   ├── PanelAdapter.ts          # Adaptadores para painéis externos (Xtream UI, XUI.one, Sigma, etc.)
│   │   └── rpaHttp.ts               # Cliente HTTP seguro com persistência de cookies e proteção SSRF
│   └── strategies/
│       └── PaymentGatewayStrategy.ts# Implementação de gateways PIX (Mercado Pago, PagBank, Asaas, EFI)
├── src/
│   ├── App.tsx                      # Componente raiz, rotas React e controle de sessão
│   ├── lib/api.ts                   # Cliente HTTP tipado com tratamento unificado de erros
│   ├── pages/                       # Telas do SaaS (Clientes, Faturas, Servidores, WhatsApp, etc.)
│   └── components/                  # Modais, formulários, tabelas paginadas e elementos de UI
└── data/
    ├── store.json                   # Snapshot local do banco de dados
    └── baileys/                     # Sessões salvas de autenticação do WhatsApp por Tenant
```

---

## 4. MÓDULOS CRÍTICOS E REGRAS DE NEGÓCIO INEGOCIÁVEIS

### 4.1. WhatsApp Baileys & Blindagem Anti-Banimento
1. **Fila Sequencial Humanizada Obrigatória:**
   - **NUNCA** faça envios diretos instantâneos com `sock.sendMessage`.
   - Todas as mensagens devem ser enfileiradas através de `sendBaileysText` ou `enviarRespostaHumanizada`.
   - O fluxo obrigatório para cada mensagem enviada compreende:
     1. Marcação como lida (`sock.readMessages`).
     2. Delay aleatório de leitura humana (1.5s a 3.5s).
     3. Presença atualizada para "digitando..." (`composing`) ou "gravando áudio..." (`recording`).
     4. Tempo de digitação calculado dinamicamente de acordo com a quantidade de caracteres do texto.
     5. Pausa de respiração aleatória entre tarefas da fila (2s a 4s).
     6. Resolução de Spintax dinâmico (ex: `{Olá|Oi|Como vai?}`) para evitar detecção de mensagens em massa.
2. **Anti-Loop Inteligente (`sentBotMessageIds`):**
   - Todas as mensagens enviadas pelo sistema têm seus IDs registrados em um `Set` em memória (`sentBotMessageIds`).
   - No evento `messages.upsert`, o sistema **só ignora** `msg.key.fromMe === true` se o ID da mensagem constar em `sentBotMessageIds`.
   - Mensagens digitadas manualmente pelo dono da linha (em anotações ou conversas próprias) que chegam com `fromMe === true` e ID não registrado são processadas normalmente pelo robô.

### 4.2. Chatbot de Autoatendimento Nativo
- **Gatilhos de Ativação:**
  - `AFTER_COLLECTION_OR_EXACT_MATCH` (padrão): ativado após o envio de uma fatura pendente OU por correspondência exata com palavras-chave configuradas (ex: `"menu"`, `"ajuda"`, `"1"`, `"0"`).
- **Atalhos Diretos na Primeira Mensagem:**
  - Se o cliente responder a uma cobrança enviando diretamente uma opção numérica (`"0"`, `"1"`, `"2"`, `"3"`, `"5"`), o robô executa a opção diretamente sem exigir que ele digite novamente.
  - Se enviar uma saudação ou texto aleatório (ex: `"Oi"`, `"Oxe"`), o robô apresenta o **Menu Principal Completo**.
- **Opções do Menu:**
  - **Opção 1 (Renovação PIX):** Gera a cobrança instantânea no gateway ativo do Tenant, vincula à fatura e envia o código PIX Copia e Cola + Link da tela pública `/pagar/:token`.
  - **Opção 2 (Dados de Acesso):** Descriptografa credenciais e envia usuário, senha, servidor, plano e vencimento formatados (incluindo modelos M3U/EPG se configurados).
  - **Opção 3 (Teste Grátis):** Comunica via API REST com o painel externo do Tenant, cria a conta de teste na hora e registra bloqueio de reteste por X dias (padrão: 30 dias).
  - **Opção 5 (Assistente IA ✨):** Assistente contextual com memória de histórico recente, cota diária por Tenant e suporte a análise de comprovantes e telas.
  - **Opção 0 (Atendente Humano):** Envia link oficial wa.me formatado (`https://wa.me/55...`), cria notificação para os operadores no painel e **ativa pausa de atendimento humano por 4 horas** (`pausedUntil`), impedindo que o bot interfira na conversa humana.
  - **Opção 9 (Encerrar):** Finaliza a sessão e coloca o cliente em repouso até o próximo ciclo.
- **Reativação Imediata pós-Cobrança:**
  - Sempre que uma **nova cobrança** for disparada para o cliente (seja pelo botão *"Cobrar no WhatsApp"* no painel ou pela régua automática), a função `resetBotSessionForNewCharge` remove qualquer pausa ativa (`pausedUntil = null`), permitindo resposta imediata do cliente.

### 4.3. Gateways de Pagamento PIX e Webhooks
- **Provedores Homologados:** Mercado Pago, PagBank, Asaas, EFI (Gerencianet) e Custom API.
- **Modos de Conexão:** Suporte a OAuth 2.0 Zero-Config (Mercado Pago e PagBank) e chaves manuais de produção.
- **Fluxo do Webhook de Baixa Automática (`POST /api/webhooks/pix/:tenantId/:provider`):**
  1. Validação de assinatura em tempo constante para evitar ataques de timing.
  2. Localização da fatura pelo `txid` ou `pixChargeId`.
  3. Proteção contra concorrência via `reconcilingPixChargeLocks`.
  4. Bloqueio de baixa caso a fatura tenha sido marcada como `CANCELED`.
  5. Atualização da fatura e cobrança para `PAID`.
  6. **Renovação Remota Automática:** O sistema chama o adaptador do painel externo (`getExternalPanelAdapter`) para estender os dias da conta do cliente no servidor real.
  7. Envio do recibo/comprovante de renovação via WhatsApp pela fila anti-ban.

### 4.4. Régua de Cobrança Automática
- Avaliação diária em horário do Brasil (America/Sao_Paulo):
  - `D_MINUS_3` / `D_MINUS_X`: Lembrete prévio configurável.
  - `D_MINUS_1`: Aviso de vencimento no dia seguinte.
  - `D_ZERO`: Cobrança no dia exato do vencimento.
  - `D_PLUS_1`: Aviso de plano vencido.
  - `D_PLUS_3`: Aviso crítico e bloqueio automático no painel externo se configurado (`autoBlockAfterDays`).
- Cada fatura gerada contém chave única de envio diário (`dispatchDateKey`) para garantir idempotência absoluta.
- Disparo automático do Cron: executado exclusivamente uma vez ao dia, às 09:00 (America/Sao_Paulo), pelo agendador interno do servidor (`server.ts`) ou externamente via `POST /api/cron/regua-cobranca`.

### 4.5. Cancelamento de Faturas
- Rota: `POST /api/invoices/:id/cancel`.
- Marca a fatura e o PIX como `CANCELED` (bloqueando qualquer baixa via webhook retroativo).
- Permite enviar notificação WhatsApp para o cliente com link direto de suporte (`{{whatsapp_suporte}}` e `{{link_suporte}}`), tratando o prefixo 55 sem duplicidades.

---

## 5. REGRAS TÉCNICAS PARA NOVAS IMPLEMENTAÇÕES

Ao escrever ou alterar código no PainelSync, a IA deve seguir estas diretrizes:

1. **Multi-Tenancy Obrigatório:** Todas as operações de leitura e escrita devem filtrar explicitamente por `tenantId` (exceto operações exclusivas de `SUPER_ADMIN`).
2. **Sem Mocks em Produção:** O sistema é 100% funcional. Nunca substitua chamadas de API reais por dados fixos ou mocks.
3. **Tratamento de Telefones BR:**
   - Use as funções de `nameExtractor.ts` (`normalizeBrWhatsapp` e `whatsappNumbersMatch`).
   - Lembre-se que telefones brasileiros com DDD 55 (ex: Santa Maria/RS `55559XXXXXXXX` com 11 dígitos) não devem ter seus dois primeiros dígitos removidos como se fossem o DDI `55`.
4. **Desempenho em Lote:** Em operações que envolvem muitos registros (ex: sincronização de clientes ou importação), use mapas em memória (`Map`) para lookups $O(1)$ e mutações em lote único, evitando loops lentos com escritas consecutivas no disco/banco.
5. **Verificação de Build e Testes:**
   - Testes unitários e de integração são executados com:
     ```bash
     npx tsx --test server/billingEngine.test.ts server/strategies/PaymentGatewayStrategy.test.ts server/panelConnector.test.ts
     ```
   - Checagem estática de tipos:
     ```bash
     npm run lint
     ```
   - Compilação do applet:
     ```bash
     npm run build
     ```
