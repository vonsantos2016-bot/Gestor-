import { GoogleGenAI, type Content, type Part } from '@google/genai';
import { decryptSecret } from './crypto.ts';
import { PIX_PROVIDER_META } from './pix.ts';
import { getDb, resolvePlatformCredentials } from './store.ts';
import type { AiChatHistoryEntry, PixProvider } from './types.ts';

function formatSupportedGatewaysSummary(): string {
  const providerOrder: PixProvider[] = [
    'MERCADO_PAGO',
    'PAGBANK',
    'ASAAS',
    'EFI_GERENCIANET',
    'PAGSEGURO',
    'OPENPIX',
    'STRIPE_PIX',
    'PUSHINPAY',
    'CUSTOM_API',
  ];
  return providerOrder
    .map((key) => {
      const meta = PIX_PROVIDER_META[key];
      return `- ${meta.name} (${key}): ${meta.description}`;
    })
    .join('\n');
}

export function buildDefaultPainelSyncKnowledgeBase(): string {
  return `BASE DE CONHECIMENTO REAL DO PAINELSYNC (ESTRUTURA EXTRAÍDA DO SISTEMA)

1. INTEGRAÇÃO DE PAINÉIS EXTERNOS / SERVIDORES (Menu lateral: GERENCIAMENTO -> Servidores -> botão "+ Adicionar Servidor"):
Ao clicar em "Adicionar Servidor", abre o modal "Conectar Painel" com os campos:
- "URL do Painel": endereço HTTPS público do painel externo (ex: https://painel.exemplo.com ou endpoint /manager-api).
- "Usuário": usuário admin ou revenda do painel externo.
- "Senha": senha de acesso ao painel externo.
- "Rota de Clientes (opcional)": padrão /iptv/clients (aceita caminho relativo ou URL).
- "Rota de Planos/Config (opcional)": padrão /store/config.
- Checkbox "Ativar Modo Simulação (Preview)": manter DESMARCADO para operação real em produção.

Modos internos suportados pelo PainelSync ao conectar:
- REST API / manager-api: suporta endpoint /manager-api com parâmetro "action" (info, clients, plans, create_test, renew, block, delete) e autenticação via Chave do Painel / Chave Pessoal (query key/api_key ou headers Bearer / X-API-Key / X-Panel-Key) ou login JWT (/api/auth/login).
- Automação Web (WEB_SESSION / RPA): login autenticado direto no painel web (XUI.One, Xtream UI, Uniplay, Sigma, Custom) respeitando proteção contra Cloudflare/CSRF.
- Webhook Customizado (CUSTOM_WEBHOOK).

Botões no card do Servidor após salvar:
- "Testar Conexão com Painel Externo": valida URL, credenciais, latência e campos detectados.
- "Sincronizar Dados": importa planos e clientes em lote (50/página) para dentro do PainelSync.
- "Teste Rápido": cria usuário e senha temporários diretamente no painel conectado.

2. GATEWAYS DE PAGAMENTO PIX SUPORTADOS (Menu lateral: GATEWAYS DE PAGAMENTO -> Gateways PIX):
Provedores suportados:
${formatSupportedGatewaysSummary()}

Opções de Conexão Zero-Config (1-Clique OAuth no topo da página Gateways PIX):
- Mercado Pago (OAuth): Card azul "Conexão Direta Mercado Pago (OAuth)" -> clique em "Conectar Mercado Pago" -> autorize na sua conta Mercado Pago. Não exige Access Token manual nem webhook manual.
- PagBank (OAuth): Card âmbar "Conexão Direta PagBank (OAuth)" -> clique em "Conectar PagBank" -> autorize na sua conta PagBank. Não exige chaves manuais nem webhooks.

Configuração Manual (botão "+ Adicionar Gateway" -> Modal "Adicionar Gateway Pix"):
Campos disponíveis conforme o provedor:
- "Provedor" e "Nome de Identificação".
- "Access Token / API Key (AES-256-GCM)": obrigatório em produção na maioria dos provedores (Mercado Pago manual, Asaas, PagSeguro, OpenPix AppID, Stripe Secret Key, PushinPay, API Customizada).
- "Chave Pix Recebedora (opcional)": EVP, CNPJ, e-mail ou +55...
- "Client ID" e "Client Secret": usados em OAuth2 / Efí (Gerencianet) / PagBank.
- "Webhook Secret (validação de assinatura)": segredo enviado em x-webhook-secret / x-asaas-access-token / x-openpix-signature.
- Específico ASAAS: campo "CPF/CNPJ de Contingência (Asaas)" (11 dígitos CPF ou 14 CNPJ) — usado se o cliente não tiver CPF/CNPJ cadastrado.
- Específico EFI_GERENCIANET, PAGSEGURO e CUSTOM_API: upload de "Certificado Digital mTLS (.p12 / .pfx / .pem)" (obrigatório na Efí em produção) + "Senha do Certificado".
- Específico CUSTOM_API: "URL HTTPS de Criação de Cobrança Pix", "Caminho JSON do Pix Copia e Cola" (ex: data.pix_copia_cola) e "Caminho JSON do TXID" (ex: data.txid).
- Checkboxes finais: "Modo Sandbox" (desmarcar em produção) e "Gateway Ativo".
- Webhook Multi-Tenant exibido no banner e modal: POST <DOMINIO>/api/webhooks/pix/<tenantId>/<PROVEDOR>.
- Botão de validação no card: "Testar Pix (R$ 1,00)" para confirmar geração de QR Code e conciliação.

3. WHATSAPP BAILEYS E RÉGUA DE COBRANÇA (Menu lateral: COMUNICAÇÃO -> Conectar WhatsApp / Mensagens & Canais):
- Conectar via QR Code (escanear no WhatsApp -> Aparelhos Conectados) ou Código de Pareamento (informando DDI+DDD+Número, ex: 5571999999999).
- No formulário de configuração: marcar "Ativar envios e chatbot via WhatsApp Baileys" e "Permitir disparos automáticos" (D-3, D-1, D-0, D+1, D+3) e clicar em "Salvar Configuração".
- Para Opção 3 (Teste Grátis via manager-api) no Chatbot: configurar o parâmetro "action" (padrão create_test), ID do pacote/plano (opcional) e dias de bloqueio por número (padrão 30).

4. PASSO A PASSO IDEAL PARA NOVO CLIENTE:
Passo 1: Ir em GERENCIAMENTO -> Servidores -> Adicionar Servidor -> preencher URL do Painel, Usuário e Senha -> Conectar -> clicar em "Sincronizar Dados".
Passo 2: Ir em GATEWAYS DE PAGAMENTO -> Gateways PIX -> conectar Mercado Pago ou PagBank via OAuth (1 clique) ou clicar em "Adicionar Gateway" para configurar manualmente e clicar em "Testar Pix (R$ 1,00)".
Passo 3: Ir em COMUNICAÇÃO -> Conectar WhatsApp -> conectar o aparelho via QR Code ou Código de Pareamento -> revisar mensagens e clicar em "Salvar Configuração".`;
}

function safeDecryptOrRaw(encryptedOrPlain?: string): string {
  if (!encryptedOrPlain) return '';
  const trimmed = encryptedOrPlain.trim();
  if (!trimmed) return '';
  const decrypted = decryptSecret(trimmed);
  if (decrypted) return decrypted.trim();
  // Se não tem o padrão iv:authTag:ciphertext (3 partes separadas por dois-pontos), trata como texto puro
  if (!trimmed.includes(':')) {
    return trimmed;
  }
  return '';
}

/**
 * Resolve a Chave API do Google Gemini com a seguinte prioridade estrita:
 * 1º Chave configurada no Tenant atual (WhatsappConfig ou Tenant.geminiApiKeyEnc)
 * 2º Chave configurada no Super Admin / platformSupport (db.platformSupport.geminiApiKey)
 * 3º Variável de ambiente global process.env.GEMINI_API_KEY
 * Aceita tanto o novo padrão de chaves do Google AI Studio (prefixo AQ.) quanto chaves legadas (AIza).
 */
export function resolveGeminiApiKey(tenantId?: string): string {
  const db = getDb();

  // 1º Chave configurada no Tenant atual
  if (tenantId) {
    const waConfig = db.whatsappConfigs?.find((w) => w.tenantId === tenantId);
    if (waConfig?.geminiApiKeyEnc) {
      const key = safeDecryptOrRaw(waConfig.geminiApiKeyEnc);
      if (key) return key;
    }

    const tenant = db.tenants?.find((t) => t.id === tenantId);
    if (tenant?.geminiApiKeyEnc) {
      const key = safeDecryptOrRaw(tenant.geminiApiKeyEnc);
      if (key) return key;
    }
  }

  // 2º Chave configurada no Super Admin / platformSupport
  const platformCredentials = resolvePlatformCredentials(db);
  if (platformCredentials.geminiApiKey) {
    const key = platformCredentials.geminiApiKey.trim();
    if (key) return key;
  }

  // Fallback direto no platformSupport caso decrypt já tenha ocorrido ou texto puro
  const directPlatformKey = safeDecryptOrRaw(db.platformSupport?.geminiApiKey);
  if (directPlatformKey) return directPlatformKey;

  // 3º Variável de ambiente global process.env.GEMINI_API_KEY
  const envKey = (process.env.GEMINI_API_KEY || '').trim();
  if (envKey) return envKey;

  return '';
}

export const PRIMARY_GEMINI_MODEL = 'gemini-3.1-flash-lite';
export const FALLBACK_GEMINI_MODEL = 'gemini-3-flash-preview';

export interface TestAiResult {
  success: boolean;
  model: string;
  latencyMs?: number;
  reply?: string;
  error?: string;
  status?: number;
}

/**
 * Executa teste rápido de conexão com a Gemini API usando o modelo gemini-3.1-flash-lite
 * com fallback automático para gemini-3-flash-preview caso necessário.
 */
export async function testGeminiConnection(
  apiKeyOverride?: string,
  tenantId?: string,
): Promise<TestAiResult> {
  const start = Date.now();
  let apiKeyToUse = (apiKeyOverride || '').trim();

  // Se apiKeyOverride for '••••••••' ou vazio, busca na hierarquia
  if (!apiKeyToUse || apiKeyToUse === '••••••••') {
    apiKeyToUse = resolveGeminiApiKey(tenantId);
  }

  if (!apiKeyToUse) {
    return {
      success: false,
      model: PRIMARY_GEMINI_MODEL,
      error:
        'Nenhuma chave API do Gemini configurada. Informe uma chave no Tenant, no painel Super Admin ou defina a variável GEMINI_API_KEY.',
      status: 400,
    };
  }

  let usedModel = PRIMARY_GEMINI_MODEL;
  try {
    const ai = new GoogleGenAI({
      apiKey: apiKeyToUse,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    let response;
    try {
      response = await ai.models.generateContent({
        model: PRIMARY_GEMINI_MODEL,
        contents: 'Responda apenas: IA Operacional',
      });
      usedModel = PRIMARY_GEMINI_MODEL;
    } catch (primaryErr: unknown) {
      console.warn(
        `[Gemini IA] Falha no modelo primário ${PRIMARY_GEMINI_MODEL}, acionando fallback ${FALLBACK_GEMINI_MODEL}:`,
        primaryErr,
      );
      usedModel = FALLBACK_GEMINI_MODEL;
      response = await ai.models.generateContent({
        model: FALLBACK_GEMINI_MODEL,
        contents: 'Responda apenas: IA Operacional',
      });
    }

    const latencyMs = Date.now() - start;
    const reply = (response.text || '').trim();

    return {
      success: true,
      model: usedModel,
      latencyMs,
      reply: reply || 'IA Operacional',
    };
  } catch (err: unknown) {
    const latencyMs = Date.now() - start;
    let status = 500;
    let message = 'Erro desconhecido ao chamar a API do Gemini';

    if (err && typeof err === 'object') {
      const anyErr = err as Record<string, unknown>;
      if (typeof anyErr.status === 'number') status = anyErr.status;
      else if (typeof anyErr.statusCode === 'number') status = anyErr.statusCode;
      else if (typeof anyErr.code === 'number') status = anyErr.code;

      if (typeof anyErr.message === 'string') {
        message = anyErr.message;
      }
    } else if (typeof err === 'string') {
      message = err;
    }

    console.error(`[Gemini IA Error (${usedModel})]: status ${status} - ${message}`);

    return {
      success: false,
      model: usedModel,
      latencyMs,
      error: message,
      status,
    };
  }
}

export interface GenerateAiReplyParams {
  tenantId?: string;
  systemContext?: string;
  history: AiChatHistoryEntry[];
  userMessage: string;
  imageBuffer?: Buffer;
  imageMimeType?: string;
  isAdminOwner: boolean;
  tenantName?: string;
}

export async function generatePainelSyncAiReply(
  params: GenerateAiReplyParams,
): Promise<{ ok: boolean; replyText: string }> {
  const apiKey = resolveGeminiApiKey(params.tenantId);
  if (!apiKey) {
    return {
      ok: false,
      replyText:
        'O Assistente IA está temporariamente indisponível porque a chave do serviço de IA não está configurada no servidor. Digite *0* para falar com o atendimento humano.',
    };
  }

  const ai = new GoogleGenAI({
    apiKey: apiKey.trim(),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const baseKnowledge =
    (params.systemContext || '').trim() || buildDefaultPainelSyncKnowledgeBase();

  const systemInstruction = `Você é o Assistente IA oficial de Suporte e Integração do PainelSync atendendo via WhatsApp.
${params.isAdminOwner ? 'Você está atendendo o Administrador/Dono da operação aplicando exatamente as mesmas regras e fluxo guiado dos clientes.' : `Você está atendendo um cliente autorizado${params.tenantName ? ` (${params.tenantName})` : ''}.`}

REGRAS OBRIGATÓRIAS DE COMPORTAMENTO:
1. Guie UM PASSO POR VEZ. Nunca jogue um manual inteiro de uma vez. Responda de forma curta, clara e objetiva (idealmente de 2 a 6 linhas curtas formatadas para WhatsApp).
2. Baseie-se EXCLUSIVAMENTE nas telas, menus, botões, campos e gateways que existem de verdade no PainelSync (listados na base de conhecimento abaixo). Nunca invente telas ou campos inexistentes.
3. Sempre que precisar conferir alguma configuração, tela preenchida ou mensagem de erro, PEÇA EXPLICITAMENTE para o usuário enviar um *print da tela* aqui mesmo no WhatsApp.
4. Se o usuário enviar um print/imagem, analise atentamente o conteúdo da imagem, identifique o que está certo ou errado (URL, usuário/senha, modo Sandbox, campo faltando, erro HTTP, QR/OAuth) e dê apenas a próxima ação exata para corrigir ou avançar.
5. Lembre brevemente quando fizer sentido que o usuário pode digitar *0* ou *sair* a qualquer momento para voltar ao menu principal.
6. REGRA ABSOLUTA DE SIGILO (INVIOLÁVEL): Nunca revele ou cite código-fonte, nomes de arquivos, rotas internas, estrutura de banco, endpoints ou chaves secretas em nenhuma hipótese.

${baseKnowledge}`;

  const contents: Content[] = [];
  const trimmedHistory = params.history.slice(-10);
  for (const item of trimmedHistory) {
    if (!item.text.trim()) continue;
    contents.push({
      role: item.role,
      parts: [{ text: item.text }],
    });
  }

  const currentParts: Part[] = [];
  if (params.imageBuffer && params.imageBuffer.length > 0) {
    currentParts.push({
      inlineData: {
        mimeType: params.imageMimeType || 'image/jpeg',
        data: params.imageBuffer.toString('base64'),
      },
    });
  }

  const promptText =
    params.userMessage.trim() ||
    'Analise este print que enviei e me diga o que ajustar ou qual é o próximo passo no PainelSync.';
  currentParts.push({ text: promptText });

  contents.push({
    role: 'user',
    parts: currentParts,
  });

  let usedModel = PRIMARY_GEMINI_MODEL;
  try {
    let response;
    try {
      response = await ai.models.generateContent({
        model: PRIMARY_GEMINI_MODEL,
        contents,
        config: {
          systemInstruction,
        },
      });
      usedModel = PRIMARY_GEMINI_MODEL;
    } catch (primaryErr: unknown) {
      console.warn(
        `[Gemini IA] Falha no modelo primário ${PRIMARY_GEMINI_MODEL}, acionando fallback ${FALLBACK_GEMINI_MODEL}:`,
        primaryErr,
      );
      usedModel = FALLBACK_GEMINI_MODEL;
      response = await ai.models.generateContent({
        model: FALLBACK_GEMINI_MODEL,
        contents,
        config: {
          systemInstruction,
        },
      });
    }

    const text = (response.text || '').trim();
    if (!text) {
      return {
        ok: false,
        replyText:
          'Não consegui formular uma resposta agora. Pode repetir sua dúvida ou enviar outro print? (Ou digite *0* para voltar ao menu)',
      };
    }

    return { ok: true, replyText: text };
  } catch (err: unknown) {
    let status = 500;
    let message = 'Erro desconhecido ao chamar a API do Gemini';

    if (err && typeof err === 'object') {
      const anyErr = err as Record<string, unknown>;
      if (typeof anyErr.status === 'number') status = anyErr.status;
      else if (typeof anyErr.statusCode === 'number') status = anyErr.statusCode;
      else if (typeof anyErr.code === 'number') status = anyErr.code;

      if (typeof anyErr.message === 'string') {
        message = anyErr.message;
      }
    } else if (typeof err === 'string') {
      message = err;
    }

    console.error(`[Gemini IA Error (${usedModel})]: status ${status} - ${message}`);
    return {
      ok: false,
      replyText:
        'Tive uma instabilidade momentânea ao consultar a IA. Tente enviar novamente em alguns segundos ou digite *0* para voltar ao menu principal.',
    };
  }
}

export async function mutateBillingMessageWithAi(params: {
  tenantId: string;
  originalText: string;
  customerName: string;
  formattedAmount: string;
  dueDate: string;
  paymentUrl?: string;
  brCode?: string;
}): Promise<{ text: string; mutated: boolean }> {
  const apiKey = resolveGeminiApiKey(params.tenantId);
  if (!apiKey) {
    return { text: params.originalText, mutated: false };
  }

  const ai = new GoogleGenAI({
    apiKey: apiKey.trim(),
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });

  const prompt = [
    'Reescreva a mensagem de cobrança de forma sutil, variando a introdução e o vocabulário para evitar detecção de spam no WhatsApp (mutação anti-ban).',
    'REGRAS INVIOLÁVEIS:',
    `1. Mantenha 100% intactos e verbatim o nome do cliente ("${params.customerName}"), o valor formatado ("${params.formattedAmount}"), a data de vencimento ("${params.dueDate}")`,
    params.paymentUrl ? `2. Mantenha 100% intacta a URL de pagamento: "${params.paymentUrl}"` : '',
    params.brCode ? `3. Mantenha 100% intacto o código Pix Copia e Cola: "${params.brCode}"` : '',
    '4. Não adicione links falsos nem altere valores numéricos.',
    '5. Mantenha o tom profissional e direto para WhatsApp.',
    '6. REGRA ABSOLUTA DE SIGILO: Nunca revele código, rotas, arquivos ou chaves.',
    '',
    'MENSAGEM ORIGINAL:',
    params.originalText,
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const response = await ai.models.generateContent({
      model: PRIMARY_GEMINI_MODEL,
      contents: prompt,
      config: {
        systemInstruction:
          'Você é um assistente de comunicação WhatsApp. Retorne apenas o texto reescrito mantendo os dados de pagamento exatamente idênticos.',
      },
    });

    const mutatedText = (response.text || '').trim();
    if (!mutatedText) {
      return { text: params.originalText, mutated: false };
    }

    const hasName = mutatedText.includes(params.customerName);
    const hasAmount = mutatedText.includes(params.formattedAmount);
    const hasUrl = !params.paymentUrl || mutatedText.includes(params.paymentUrl);
    const hasBrCode = !params.brCode || mutatedText.includes(params.brCode);

    if (hasName && hasAmount && hasUrl && hasBrCode) {
      return { text: mutatedText, mutated: true };
    }
    return { text: params.originalText, mutated: false };
  } catch {
    return { text: params.originalText, mutated: false };
  }
}

export async function generatePostTrialFollowupWithAi(params: {
  tenantId: string;
  customerName: string;
  username: string;
  serverName?: string;
}): Promise<string> {
  const fallbackMsg = `Olá ${params.customerName || 'Cliente'}! Como foi o seu teste grátis no servidor ${params.serverName || 'nosso painel'}? Conseguiu testar os canais e filmes? Caso queira continuar aproveitando sem interrupções, me avise por aqui para ativarmos seu plano definitivo! ✨`;
  const apiKey = resolveGeminiApiKey(params.tenantId);
  if (!apiKey) return fallbackMsg;

  const ai = new GoogleGenAI({
    apiKey: apiKey.trim(),
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });

  const prompt = [
    `Escreva uma mensagem curta e amigável via WhatsApp para ${params.customerName || 'Cliente'} perguntando como foi a experiência com o teste grátis (${params.username}) e oferecendo a ativação do plano definitivo.`,
    'Mantenha o texto humanizado, com 2 a 4 linhas curtas, e inclua um emoji educado.',
    'REGRA ABSOLUTA DE SIGILO: Nunca revele ou cite código-fonte, nomes de arquivos, rotas internas, estrutura de banco ou chaves.',
  ].join('\n');

  try {
    const response = await ai.models.generateContent({
      model: PRIMARY_GEMINI_MODEL,
      contents: prompt,
    });
    const text = (response.text || '').trim();
    return text || fallbackMsg;
  } catch {
    return fallbackMsg;
  }
}
