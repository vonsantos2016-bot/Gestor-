export interface NameExtractionOptions {
  username?: string;
  externalId?: string | number | null;
}

export interface NameExtractionResult {
  extractedName: string;
  pendingReview: boolean;
  sanitizedText: string;
}

const SYSTEM_KEYWORDS = new Set([
  'tela',
  'telas',
  'ponto',
  'pontos',
  'mensal',
  'bimestral',
  'trimestral',
  'semestral',
  'anual',
  'pix',
  'pago',
  'paga',
  'pendente',
  'aguardando',
  'teste',
  'test',
  'trial',
  'vod',
  'iptv',
  'p2p',
  'vip',
  'full',
  'hd',
  'fhd',
  '4k',
  'uhd',
  'sd',
  'ok',
  'renovado',
  'renovacao',
  'renovar',
  'ativo',
  'ativa',
  'active',
  'expirado',
  'expirada',
  'bloqueado',
  'bloqueada',
  'cliente',
  'usuario',
  'user',
  'login',
  'senha',
  'pass',
  'app',
  'smart',
  'smarters',
  'xciptv',
  'duplex',
  'tv',
  'box',
  'tvbox',
  'roku',
  'lg',
  'samsung',
  'android',
  'ios',
  'iphone',
  'mac',
  'plano',
  'pacote',
  'adulto',
  'adultos',
  'sem',
  'com',
  'debito',
  'credito',
  'cartao',
  'boleto',
  'whatsapp',
  'zap',
  'wpp',
  'tel',
  'fone',
  'cel',
  'dia',
  'dias',
  'mes',
  'meses',
  'ano',
  'anos',
]);

const NAME_PARTICLES = new Set(['da', 'de', 'do', 'das', 'dos', 'e']);

function normalizeTokenForKeyword(token: string): string {
  return token
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function toTitleCaseName(words: string[]): string {
  return words
    .map((word, idx) => {
      const lower = word.toLowerCase();
      if (idx > 0 && NAME_PARTICLES.has(lower)) {
        return lower;
      }
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');
}

function sanitizeRawText(raw: string): string {
  let text = raw;

  // 1. Remove URLs and emails
  text = text.replace(/https?:\/\/\S+/gi, ' ');
  text = text.replace(/\bwww\.\S+/gi, ' ');
  text = text.replace(/\S+@\S+\.\S+/gi, ' ');

  // 2. Remove dates (DD/MM/YYYY, DD-MM-YY, YYYY-MM-DD)
  text = text.replace(/\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/g, ' ');
  text = text.replace(/\b\d{4}[/-]\d{1,2}[/-]\d{1,2}\b/g, ' ');

  // 3. Remove Brazilian/international phone numbers & long numeric IDs (8-15 digits)
  text = text.replace(/(?:\+?55\s?)?(?:\(?\d{2}\)?\s?)?(?:9?\d{4})[-\s.]?\d{4}\b/g, ' ');
  text = text.replace(/\b\d{6,15}\b/g, ' ');

  // 4. Remove currency amounts (R$ 35,00 / $10.00)
  text = text.replace(/r\$\s*\d+(?:[.,]\d{1,2})?/gi, ' ');

  // 5. Remove quantity + unit phrases like "2 telas", "30 dias", "3 meses", "1 ponto"
  text = text.replace(/\b\d+\s*(?:tela|telas|ponto|pontos|dia|dias|mes|meses|ano|anos|x)\b/gi, ' ');

  // 6. Collapse whitespace
  return text.replace(/\s+/g, ' ').trim();
}

function scoreAndCleanBlock(block: string): { candidate: string; score: number } | null {
  const tokens = block
    .split(/\s+/)
    .map((t) => t.replace(/^[^A-Za-zÀ-ÖØ-öø-ÿ0-9]+|[^A-Za-zÀ-ÖØ-öø-ÿ0-9]+$/g, ''))
    .filter(Boolean);

  const cleanWords: string[] = [];
  for (const token of tokens) {
    if (/\d|_/.test(token)) continue;
    const norm = normalizeTokenForKeyword(token);
    if (!norm || norm.length < 2) {
      if (NAME_PARTICLES.has(norm) && cleanWords.length > 0) {
        cleanWords.push(token);
      }
      continue;
    }
    if (SYSTEM_KEYWORDS.has(norm)) continue;
    if (!/^[A-Za-zÀ-ÖØ-öø-ÿ]{2,}$/.test(token)) continue;
    cleanWords.push(token);
  }

  while (cleanWords.length > 0 && NAME_PARTICLES.has(cleanWords[cleanWords.length - 1].toLowerCase())) {
    cleanWords.pop();
  }
  while (cleanWords.length > 0 && NAME_PARTICLES.has(cleanWords[0].toLowerCase())) {
    cleanWords.shift();
  }

  if (cleanWords.length === 0) return null;

  const selectedWords = cleanWords.slice(0, 4);
  const nonParticleCount = selectedWords.filter(
    (w) => !NAME_PARTICLES.has(w.toLowerCase()),
  ).length;

  if (nonParticleCount === 0) return null;

  let score = nonParticleCount * 10;
  if (nonParticleCount >= 2 && nonParticleCount <= 4) {
    score += 20;
  }
  const capitalizedCount = selectedWords.filter((w) => /^[A-ZÀ-ÖØ-Þ]/.test(w)).length;
  score += capitalizedCount * 3;

  return {
    candidate: toTitleCaseName(selectedWords),
    score,
  };
}

/**
 * Pipeline de Extração de Nomes em 3 etapas:
 * 1. Sanitização (URLs, telefones, datas, termos de sistema)
 * 2. Isolamento de Entidade por delimitadores e pontuação de blocos
 * 3. Fallback inteligente com flag pendingReview = true
 */
export function extractCustomerName(
  rawText: string,
  options: NameExtractionOptions = {},
): NameExtractionResult {
  const input = String(rawText || '').trim();
  const sanitized = sanitizeRawText(input);

  if (sanitized) {
    const blocks = sanitized
      .split(/[-|/:()[\],;]+/)
      .map((b) => b.trim())
      .filter(Boolean);

    let best: { candidate: string; score: number } | null = null;
    for (const block of blocks) {
      const scored = scoreAndCleanBlock(block);
      if (!scored) continue;
      if (!best || scored.score > best.score) {
        best = scored;
      }
    }

    if (best && best.candidate.length >= 2) {
      return {
        extractedName: best.candidate,
        pendingReview: false,
        sanitizedText: sanitized,
      };
    }
  }

  const cleanUsername = String(options.username || '').trim();
  const extId =
    options.externalId !== undefined && options.externalId !== null
      ? String(options.externalId).trim()
      : '';

  const fallbackName = cleanUsername || (extId ? `Cliente #${extId}` : 'Cliente Sem Nome');
  return {
    extractedName: fallbackName,
    pendingReview: true,
    sanitizedText: sanitized,
  };
}

export function extrairNomePessoa(
  textoBruto: string,
  options: NameExtractionOptions = {},
): NameExtractionResult {
  return extractCustomerName(textoBruto, options);
}

/**
 * Padroniza WhatsApp brasileiro para formato apenas dígitos: 55 + DDD + Número (12 ou 13 dígitos).
 */
export function normalizeBrWhatsapp(raw: string): string {
  const digits = String(raw || '').replace(/\D/g, '').replace(/^0+/, '');
  if (!digits) return '';
  if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) {
    return digits;
  }
  if (digits.length === 10 || digits.length === 11) {
    return `55${digits}`;
  }
  return digits;
}

export function isValidBrWhatsapp(normalized: string): boolean {
  return /^55\d{10,11}$/.test(normalized);
}

export function extractPhoneFromText(rawText: string): string {
  const match = String(rawText || '').match(/(?:\+?55\s?)?(?:\(?\d{2}\)?\s?)?(?:9?\d{4})[-\s.]?\d{4}\b/);
  if (!match) return '';
  const normalized = normalizeBrWhatsapp(match[0]);
  return isValidBrWhatsapp(normalized) ? normalized : '';
}

export function whatsappNumbersMatch(rawA: string, rawB: string): boolean {
  const a = normalizeBrWhatsapp(rawA);
  const b = normalizeBrWhatsapp(rawB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.startsWith('55') && b.startsWith('55')) {
    const stripNinth = (n: string) =>
      n.length === 13 && n[4] === '9' ? `${n.slice(0, 4)}${n.slice(5)}` : n;
    return stripNinth(a) === stripNinth(b);
  }
  return false;
}

