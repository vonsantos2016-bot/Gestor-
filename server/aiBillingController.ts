import { GoogleGenAI, Type } from '@google/genai';
import {
  FALLBACK_GEMINI_MODEL,
  PRIMARY_GEMINI_MODEL,
  resolveGeminiApiKey,
} from './aiSupport.ts';
import { getDb, isCustomerNotDeleted } from './store.ts';
import type { BillingFeedbackCategory, BillingFeedbackRecord, InvoiceStage } from './types.ts';

export const BILLING_OPT_OUT_FOOTER =
  'Se preferir não receber esses avisos, responda SAIR. Se quiser nos contar o motivo de não ter renovado, sua opinião nos ajuda muito!';

export const BILLING_OPT_OUT_CONFIRMATION =
  'Tudo certo! Você não receberá mais nossos lembretes automáticos por aqui.';

const AI_BILLING_TIMEOUT_MS = 6000;

const SECRECY_SYSTEM_RULE = `REGRA DE SIGILO ABSOLUTO (INVIOLÁVEL):
- Nunca mencione, revele ou cite código-fonte, nomes de arquivos, rotas internas, estrutura de banco de dados, variáveis de ambiente ou chaves de API nas respostas ou resumos.`;

function createGeminiClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey: apiKey.trim(),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function generateWithTimeoutAndFallback(
  apiKey: string,
  buildRequest: (model: string) => Parameters<GoogleGenAI['models']['generateContent']>[0],
  timeoutMs = AI_BILLING_TIMEOUT_MS,
): Promise<string> {
  const ai = createGeminiClient(apiKey);

  const runModel = async (model: string): Promise<string> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const req = buildRequest(model);
      const apiPromise = ai.models.generateContent({
        ...req,
        config: {
          ...req.config,
          abortSignal: controller.signal,
        },
      });
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`Timeout IA (${timeoutMs}ms)`));
        }, timeoutMs);
      });
      const res = await Promise.race([apiPromise, timeoutPromise]);
      return (res.text || '').trim();
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  try {
    return await runModel(PRIMARY_GEMINI_MODEL);
  } catch (primaryErr) {
    console.warn(
      `[AI Billing] Falha/timeout no modelo ${PRIMARY_GEMINI_MODEL}, tentando fallback ${FALLBACK_GEMINI_MODEL}:`,
      primaryErr instanceof Error ? primaryErr.message : primaryErr,
    );
    return await runModel(FALLBACK_GEMINI_MODEL);
  }
}

export function appendBillingOptOutFooter(text: string): string {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  if (lower.includes('responda sair') || lower.includes('não receber esses avisos')) {
    return trimmed;
  }
  return `${trimmed}\n\n_${BILLING_OPT_OUT_FOOTER}_`;
}

function getStageRemarketingGuidance(stage: InvoiceStage): string {
  switch (stage) {
    case 'D_MINUS_3':
    case 'D_MINUS_1':
      return 'Estágio PREVENTIVO (antes do vencimento): use um tom cordial, preventivo e prestativo, ajudando o cliente a renovar com antecedência para evitar qualquer interrupção do entretenimento.';
    case 'D_ZERO':
      return 'Estágio VENCIMENTO HOJE (D-0): use um tom objetivo, educado e direto, destacando a facilidade e agilidade do PIX com ativação automática imediata.';
    case 'D_PLUS_1':
    case 'D_PLUS_3':
      return 'Estágio REMARKETING E RECUPERAÇÃO (após vencimento): use um tom acolhedor de recuperação sem cobrança agressiva, mostrando que o acesso ainda pode ser reativado rapidamente sem burocracia e perguntando de forma amigável se houve alguma dificuldade.';
    default:
      return 'Use um tom claro, cordial e objetivo facilitando o pagamento via PIX.';
  }
}

export async function generateMutatedBillingMessage(params: {
  tenantId: string;
  baseTemplate: string;
  formattedFallbackText: string;
  stage: InvoiceStage;
  customerName: string;
  planName: string;
  amountBrl: string;
  dueDatePt: string;
  paymentUrl?: string;
  brCode: string;
}): Promise<{ text: string; mutatedByAi: boolean }> {
  const fallbackWithFooter = appendBillingOptOutFooter(params.formattedFallbackText);
  const apiKey = resolveGeminiApiKey(params.tenantId);
  if (!apiKey) {
    return { text: fallbackWithFooter, mutatedByAi: false };
  }

  const stageGuidance = getStageRemarketingGuidance(params.stage);
  const linkInfo = params.paymentUrl ? `Link de pagamento: ${params.paymentUrl}` : '';

  const prompt = `Reescreva a mensagem de cobrança abaixo para WhatsApp aplicando Mutação Anti-Ban e Estratégia de Remarketing.

DADOS REAIS DO CLIENTE (PRESERVAR EXATAMENTE COMO INFORMADOS):
- Nome: ${params.customerName}
- Plano: ${params.planName}
- Valor: ${params.amountBrl}
- Vencimento: ${params.dueDatePt}
${linkInfo ? `- ${linkInfo}` : ''}
- PIX Copia e Cola: ${params.brCode}

ESTÁGIO ATUAL: ${params.stage}
DIRETRIZ DO ESTÁGIO: ${stageGuidance}

TEMPLATE BASE DE REFERÊNCIA:
${params.baseTemplate}

REGRAS OBRIGATÓRIAS:
1. Aplique Mutação Anti-Ban: varie a saudação de abertura, conectivos e estrutura das frases para que cada envio tenha redação natural e distinta.
2. Mantenha formatação limpa para WhatsApp (*negrito* moderado, texto curto e fácil de ler).
3. Inclua obrigatoriamente o valor (${params.amountBrl}), vencimento (${params.dueDatePt}), ${params.paymentUrl ? `o link (${params.paymentUrl}) e ` : ''}o código PIX Copia e Cola completo exatamente sem alterar nenhum caractere.
4. Finalize exatamente com esta frase discreta em uma nova linha:
${BILLING_OPT_OUT_FOOTER}
5. Retorne APENAS o texto final da mensagem pronta para envio no WhatsApp, sem aspas extras ou comentários.`;

  try {
    const generated = await generateWithTimeoutAndFallback(
      apiKey,
      (model) => ({
        model,
        contents: prompt,
        config: {
          systemInstruction: `Você é especialista em comunicação humanizada e anti-banimento no WhatsApp para assinaturas digitais.\n${SECRECY_SYSTEM_RULE}`,
        },
      }),
      AI_BILLING_TIMEOUT_MS,
    );

    if (!generated || generated.length < 20) {
      return { text: fallbackWithFooter, mutatedByAi: false };
    }

    // Garante integridade do link/código PIX e da linha de opt-out/feedback
    let finalMessage = generated;
    if (params.paymentUrl && !finalMessage.includes(params.paymentUrl)) {
      finalMessage = `${finalMessage}\n\nLink para pagamento:\n${params.paymentUrl}`;
    }
    if (params.brCode && !finalMessage.includes(params.brCode)) {
      finalMessage = `${finalMessage}\n\nPIX Copia e Cola:\n${params.brCode}`;
    }
    finalMessage = appendBillingOptOutFooter(finalMessage);

    return { text: finalMessage, mutatedByAi: true };
  } catch (err) {
    console.warn(
      '[AI Billing Mutation] Fallback instantâneo para template original:',
      err instanceof Error ? err.message : err,
    );
    return { text: fallbackWithFooter, mutatedByAi: false };
  }
}

export function isExplicitBillingOptOutMessage(text: string): boolean {
  const clean = text
    .replace(/[\u200B-\u200F\uFEFF]/g, '')
    .trim()
    .toLowerCase();
  if (!clean) return false;
  if (/^(sair|parar|pare|stop|cancelar\s+avisos?|remover|descadastrar)[\s!.]*$/i.test(clean)) {
    return true;
  }
  return (
    /(?:n[aã]o\s+quero\s+(?:mais\s+)?receber|pare\s+de\s+(?:me\s+)?mandar|parar\s+de\s+receber|cancelar\s+(?:esses\s+)?avisos|tirar\s+meu\s+n[uú]mero)/i.test(
      clean,
    )
  );
}

function buildFeedbackEmpatheticReply(params: {
  category: BillingFeedbackCategory;
  customerName: string;
  supportLink?: string;
  supportWhatsapp?: string;
  paymentUrl?: string;
}): string {
  const firstName = (params.customerName || 'Cliente').trim().split(/\s+/)[0] || 'Cliente';
  const supportBlock = params.supportLink
    ? `\n\nSe quiser conversar com nossa equipe de suporte técnico para ajustarmos isso agora mesmo:\n👉 ${params.supportLink}`
    : params.supportWhatsapp
      ? `\n\nSe quiser falar com nosso suporte humano para resolvermos isso, chame no WhatsApp: ${params.supportWhatsapp}`
      : '\n\nSe quiser falar com um atendente humano para ajustarmos isso para você, é só digitar *0*.';

  const pixReminder = params.paymentUrl
    ? `\n\nSem pressão: seu link de renovação continua disponível quando você puder ou quiser reativar:\n${params.paymentUrl}`
    : '\n\nSem pressão: quando você quiser ou puder voltar, basta digitar *1* por aqui que geramos seu PIX na hora.';

  switch (params.category) {
    case 'SINAL_TRAVANDO':
      return `Olá ${firstName}, muito obrigado pela sinceridade! Sentimos muito que você tenha enfrentado travamentos ou instabilidade no sinal — esse feedback é muito importante para melhorarmos nossa qualidade.${supportBlock}`;
    case 'ATENDIMENTO':
      return `Olá ${firstName}, agradecemos de verdade pelo seu retorno. Sentimos muito se o atendimento não foi como você esperava.${supportBlock}`;
    case 'FINANCEIRO':
      return `Olá ${firstName}, muito obrigado por nos avisar com sinceridade! Entendemos perfeitamente o momento financeiro e respeitamos sua situação.${pixReminder}`;
    case 'PRECO':
      return `Olá ${firstName}, agradecemos muito por compartilhar sua opinião sobre o valor! Vamos levar seu feedback em conta para buscar opções ainda melhores.${pixReminder}`;
    default:
      return `Olá ${firstName}, muito obrigado pela sinceridade e por compartilhar o motivo conosco! Sua opinião ajuda muito a melhorar nosso serviço. Se precisar de qualquer ajuda no futuro, estaremos por aqui.`;
  }
}

function detectDeterministicFeedbackCategory(
  text: string,
): BillingFeedbackCategory | null {
  const clean = text.trim().toLowerCase();
  if (!clean || clean.length < 4) return null;

  if (
    /(travando|trava|caindo|cai\s+muito|lento|congelando|fora\s+do\s+ar|sem\s+sinal|buffering|pixelando|n[aã]o\s+funciona|n[aã]o\s+abre|erro\s+no\s+app)/i.test(
      clean,
    )
  ) {
    return 'SINAL_TRAVANDO';
  }
  if (
    /(sem\s+dinheiro|sem\s+grana|aperto|apertado|desempregad|sem\s+condi[çc][oõ]es|n[aã]o\s+tenho\s+como\s+pagar|m[eê]s\s+dif[ií]cil|faltou\s+dinheiro|sem\s+limite|fiquei\s+sem)/i.test(
      clean,
    )
  ) {
    return 'FINANCEIRO';
  }
  if (
    /(muito\s+caro|achei\s+caro|t[aá]\s+caro|esta\s+caro|pre[çc]o\s+alto|mais\s+barato|desconto|aumentou\s+o\s+valor)/i.test(
      clean,
    )
  ) {
    return 'PRECO';
  }
  if (
    /(atendimento\s+ruim|ningu[eé]m\s+responde|demora\s+no\s+suporte|mal\s+atendid|suporte\s+demor)/i.test(
      clean,
    )
  ) {
    return 'ATENDIMENTO';
  }
  if (
    /(mudei\s+de\s+operadora|troquei\s+de\s+servi[çc]o|peguei\s+outro|n[aã]o\s+estou\s+usando|parei\s+de\s+assistir|n[aã]o\s+tenho\s+mais\s+tempo|cancelei\s+porque|n[aã]o\s+vou\s+renovar)/i.test(
      clean,
    )
  ) {
    return 'OUTRO';
  }

  return null;
}

export interface BillingReplyClassificationResult {
  intent: 'OPT_OUT' | 'FEEDBACK' | 'OTHER';
  category: BillingFeedbackCategory | null;
  replyText: string;
}

export async function classifyBillingCustomerReply(params: {
  tenantId: string;
  customerName: string;
  incomingText: string;
  stage?: InvoiceStage | null;
  supportLink?: string;
  supportWhatsapp?: string;
  paymentUrl?: string;
}): Promise<BillingReplyClassificationResult> {
  const clean = params.incomingText.trim();
  if (!clean) {
    return { intent: 'OTHER', category: null, replyText: '' };
  }

  // 1. Detecção determinística imediata de Opt-Out
  if (isExplicitBillingOptOutMessage(clean)) {
    return {
      intent: 'OPT_OUT',
      category: null,
      replyText: BILLING_OPT_OUT_CONFIRMATION,
    };
  }

  // 2. Classificação com Gemini 3.1 Flash Lite (quando há chave configurada)
  const apiKey = resolveGeminiApiKey(params.tenantId);
  if (apiKey) {
    try {
      const jsonText = await generateWithTimeoutAndFallback(
        apiKey,
        (model) => ({
          model,
          contents: `Mensagem recebida de um cliente que recebeu lembrete de cobrança (${params.stage || 'COBRANCA'}):
"${clean}"

Classifique a intenção em exatamente uma das opções:
- "OPT_OUT": o cliente pediu explicitamente para parar de receber cobranças, avisos ou mensagens (ex: "não quero mais avisos", "pare de mandar cobrança", "me tira da lista").
- "FEEDBACK": o cliente explicou um motivo de não renovação, cancelamento ou crítica ao serviço/preço/atendimento (ex: "estava travando", "mudei de operadora", "estou sem dinheiro", "achei caro", "não uso mais").
- "OTHER": saudações ("oi", "olá", "bom dia"), dúvidas sobre menu/PIX/teste grátis, expressões curtas neutras ("ok", "oxe", "blz") ou mensagens sem motivo de cancelamento/opt-out.

Se for "FEEDBACK", escolha a categoria:
- "SINAL_TRAVANDO": travamentos, buffering, sinal fora do ar, qualidade técnica.
- "FINANCEIRO": falta de dinheiro, desemprego, aperto financeiro momentâneo.
- "PRECO": achou caro, encontrou mais barato.
- "ATENDIMENTO": demora ou insatisfação com suporte/atendimento.
- "OUTRO": mudou de serviço, sem tempo para assistir, viagem ou outro motivo.`,
          config: {
            systemInstruction: `Você classifica respostas de clientes em cobranças de WhatsApp com precisão e empatia.\n${SECRECY_SYSTEM_RULE}`,
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                intent: {
                  type: Type.STRING,
                  description: 'OPT_OUT, FEEDBACK ou OTHER',
                },
                category: {
                  type: Type.STRING,
                  description:
                    'SINAL_TRAVANDO, FINANCEIRO, PRECO, ATENDIMENTO ou OUTRO (quando intent for FEEDBACK)',
                },
                empatheticReply: {
                  type: Type.STRING,
                  description:
                    'Resposta curta, humana e empática em português para WhatsApp (sem vendas agressivas) quando intent for FEEDBACK',
                },
              },
              required: ['intent'],
            },
          },
        }),
        AI_BILLING_TIMEOUT_MS,
      );

      const parsed = JSON.parse(jsonText || '{}') as {
        intent?: string;
        category?: string;
        empatheticReply?: string;
      };

      const intentUpper = String(parsed.intent || '').toUpperCase();
      if (intentUpper === 'OPT_OUT') {
        return {
          intent: 'OPT_OUT',
          category: null,
          replyText: BILLING_OPT_OUT_CONFIRMATION,
        };
      }

      if (intentUpper === 'FEEDBACK') {
        const validCategories: BillingFeedbackCategory[] = [
          'SINAL_TRAVANDO',
          'FINANCEIRO',
          'PRECO',
          'ATENDIMENTO',
          'OUTRO',
        ];
        const rawCat = String(parsed.category || 'OUTRO').toUpperCase() as BillingFeedbackCategory;
        const category: BillingFeedbackCategory = validCategories.includes(rawCat)
          ? rawCat
          : 'OUTRO';

        const aiReply = (parsed.empatheticReply || '').trim();
        const fallbackReply = buildFeedbackEmpatheticReply({
          category,
          customerName: params.customerName,
          supportLink: params.supportLink,
          supportWhatsapp: params.supportWhatsapp,
          paymentUrl: params.paymentUrl,
        });

        let finalReply = aiReply || fallbackReply;
        if (
          (category === 'SINAL_TRAVANDO' || category === 'ATENDIMENTO') &&
          params.supportLink &&
          !finalReply.includes(params.supportLink)
        ) {
          finalReply = `${finalReply}\n\n👉 Falar com suporte humano: ${params.supportLink}`;
        } else if (
          (category === 'FINANCEIRO' || category === 'PRECO') &&
          params.paymentUrl &&
          !finalReply.includes(params.paymentUrl)
        ) {
          finalReply = `${finalReply}\n\nQuando puder reativar, seu link PIX continua disponível aqui:\n${params.paymentUrl}`;
        }

        return {
          intent: 'FEEDBACK',
          category,
          replyText: finalReply,
        };
      }

      return { intent: 'OTHER', category: null, replyText: '' };
    } catch (err) {
      console.warn(
        '[AI Billing Classifier] Fallback determinístico ativado:',
        err instanceof Error ? err.message : err,
      );
    }
  }

  // 3. Fallback determinístico seguro (apenas para frases claras de feedback)
  const deterministicCategory = detectDeterministicFeedbackCategory(clean);
  if (deterministicCategory) {
    return {
      intent: 'FEEDBACK',
      category: deterministicCategory,
      replyText: buildFeedbackEmpatheticReply({
        category: deterministicCategory,
        customerName: params.customerName,
        supportLink: params.supportLink,
        supportWhatsapp: params.supportWhatsapp,
        paymentUrl: params.paymentUrl,
      }),
    };
  }

  return { intent: 'OTHER', category: null, replyText: '' };
}

export async function generateBillingFeedbackInsights(tenantId: string): Promise<{
  summary: string;
  suggestions: string[];
  generatedByAi: boolean;
}> {
  const db = getDb();
  const feedbacks: BillingFeedbackRecord[] = (db.billingFeedbacks || []).filter(
    (f) => f.tenantId === tenantId,
  );
  const optOutsCount = db.customers.filter(
    (c) => c.tenantId === tenantId && isCustomerNotDeleted(c) && Boolean(c.optOutBilling),
  ).length;

  if (feedbacks.length === 0 && optOutsCount === 0) {
    return {
      summary:
        'Ainda não há feedbacks ou solicitações de opt-out registrados para este painel. Assim que os clientes responderem aos avisos da régua, a IA agrupará os motivos automaticamente aqui.',
      suggestions: [
        'Ative a IA Controladora da Régua para personalizar as mensagens por estágio (D-3 a D+3) e convidar clientes a responderem.',
      ],
      generatedByAi: false,
    };
  }

  const counts: Record<BillingFeedbackCategory, number> = {
    SINAL_TRAVANDO: 0,
    FINANCEIRO: 0,
    PRECO: 0,
    ATENDIMENTO: 0,
    OUTRO: 0,
  };
  for (const fb of feedbacks) {
    counts[fb.category] = (counts[fb.category] || 0) + 1;
  }

  const buildDeterministicInsights = () => {
    const topCategory = (Object.entries(counts) as Array<[BillingFeedbackCategory, number]>)
      .sort((a, b) => b[1] - a[1])[0];
    const suggestions: string[] = [];
    if (counts.SINAL_TRAVANDO > 0) {
      suggestions.push(
        `Revisar estabilidade/rotas dos servidores mais citados (${counts.SINAL_TRAVANDO} relato(s) de sinal travando) e oferecer troca de servidor/DNS no suporte.`,
      );
    }
    if (counts.FINANCEIRO > 0) {
      suggestions.push(
        `Para clientes com aperto financeiro (${counts.FINANCEIRO} relato(s)), ofereça lembretes espaçados ou planos com menor ciclo quando retomarem.`,
      );
    }
    if (counts.PRECO > 0) {
      suggestions.push(
        `Avaliar criação de plano trimestral/semestral com desconto ou combo para reduzir objeções de preço (${counts.PRECO} relato(s)).`,
      );
    }
    if (counts.ATENDIMENTO > 0) {
      suggestions.push(
        `Agilizar o retorno humano na Opção 0 e manter o WhatsApp do atendente sempre atualizado (${counts.ATENDIMENTO} relato(s)).`,
      );
    }
    if (optOutsCount > 0) {
      suggestions.push(
        `${optOutsCount} cliente(s) optaram por pausar avisos automáticos — a régua já os respeita automaticamente evitando bloqueios por spam.`,
      );
    }
    if (suggestions.length === 0) {
      suggestions.push('Acompanhe os motivos listados abaixo para ajustar planos e atendimento.');
    }

    const topLabel =
      topCategory && topCategory[1] > 0
        ? `Principal motivo identificado: ${topCategory[0]} (${topCategory[1]} ocorrência(s)).`
        : '';

    return {
      summary: `Total de ${feedbacks.length} feedback(s) e ${optOutsCount} opt-out(s) registrados. ${topLabel}`.trim(),
      suggestions,
      generatedByAi: false,
    };
  };

  const apiKey = resolveGeminiApiKey(tenantId);
  if (!apiKey || feedbacks.length === 0) {
    return buildDeterministicInsights();
  }

  const sampleItems = feedbacks
    .slice(0, 25)
    .map((f) => `- [${f.category}] (${f.stage || 'GERAL'}): "${f.message.slice(0, 140)}"`)
    .join('\n');

  try {
    const jsonText = await generateWithTimeoutAndFallback(
      apiKey,
      (model) => ({
        model,
        contents: `Analise os feedbacks reais coletados na régua de cobrança de um revendedor de assinaturas digitais:
Total de feedbacks: ${feedbacks.length}
Clientes em Opt-Out (pararam avisos): ${optOutsCount}
Contagem por categoria: SINAL_TRAVANDO=${counts.SINAL_TRAVANDO}, FINANCEIRO=${counts.FINANCEIRO}, PRECO=${counts.PRECO}, ATENDIMENTO=${counts.ATENDIMENTO}, OUTRO=${counts.OUTRO}

Amostra das mensagens dos clientes:
${sampleItems}

Gere um resumo executivo curto (2 a 3 frases) e de 2 a 4 sugestões práticas de melhoria comercial/operacional para o revendedor reduzir cancelamentos.`,
        config: {
          systemInstruction: `Você é um consultor de retenção de clientes e remarketing para revendedores.\n${SECRECY_SYSTEM_RULE}`,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              summary: { type: Type.STRING },
              suggestions: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
            },
            required: ['summary', 'suggestions'],
          },
        },
      }),
      AI_BILLING_TIMEOUT_MS,
    );

    const parsed = JSON.parse(jsonText || '{}') as {
      summary?: string;
      suggestions?: string[];
    };
    const summary = (parsed.summary || '').trim();
    const suggestions = Array.isArray(parsed.suggestions)
      ? parsed.suggestions.map((s) => String(s).trim()).filter(Boolean)
      : [];

    if (!summary) {
      return buildDeterministicInsights();
    }

    return {
      summary,
      suggestions: suggestions.length > 0 ? suggestions : buildDeterministicInsights().suggestions,
      generatedByAi: true,
    };
  } catch (err) {
    console.warn(
      '[AI Billing Insights] Fallback determinístico ativado:',
      err instanceof Error ? err.message : err,
    );
    return buildDeterministicInsights();
  }
}
