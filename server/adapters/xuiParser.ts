import * as cheerio from 'cheerio';
import {
  extractCustomerName,
  extractPhoneFromText,
  normalizeBrWhatsapp,
} from '../nameExtractor.ts';
import type { ServerJsonFieldMapping } from '../types.ts';

export interface ParsedExternalCustomer {
  externalId: string | null;
  name: string;
  pendingReview: boolean;
  username: string;
  password: string;
  whatsapp: string;
  email: string;
  expiresAt: string;
  status: 'ACTIVE' | 'EXPIRING' | 'EXPIRED' | 'BLOCKED';
  planExternalId?: string;
  planName?: string;
  notes: string;
  chargedValueCents?: number | null;
  createdAtExternal?: string;
  resellerName?: string;
  maxConnections?: number;
  rawMetadata: Record<string, unknown>;
}

export interface ParsedExternalPlan {
  externalPlanId: string;
  name: string;
  durationDays: number;
  priceCents: number;
}

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizeInlineSecrets(val: string): string {
  return val
    .replace(/\bdata-(?:pass|password|token|secret)\s*=\s*"[^"]*"/gi, 'data-pass="[REDACTED]"')
    .replace(/\bdata-(?:pass|password|token|secret)\s*=\s*'[^']*'/gi, "data-pass='[REDACTED]'")
    .replace(/([?&](?:password|pass|api_key|token|secret)=)[^&\s"']+/gi, '$1[REDACTED]');
}

export function scrubRawMetadata(row: Record<string, unknown>): Record<string, unknown> {
  const scrubbed: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    const lk = k.toLowerCase();
    if (
      lk.includes('password') ||
      lk.includes('senha') ||
      lk === 'pass' ||
      lk.includes('secret') ||
      lk.includes('token') ||
      lk.includes('api_key') ||
      lk === 'key'
    ) {
      scrubbed[k] = v ? '[REDACTED]' : null;
    } else if (typeof v === 'string') {
      scrubbed[k] = sanitizeInlineSecrets(v);
    } else if (v !== undefined) {
      scrubbed[k] = v;
    }
  }
  return scrubbed;
}

export function scrubPayloadForDiagnostic(payload: unknown, depth = 0): unknown {
  if (payload === null || payload === undefined) return payload;
  if (depth > 5) return '[TRUNCATED]';
  if (typeof payload === 'string') {
    const cleaned = sanitizeInlineSecrets(payload);
    return cleaned.length > 4000 ? `${cleaned.slice(0, 4000)}...` : cleaned;
  }
  if (typeof payload !== 'object') return payload;
  if (Array.isArray(payload)) {
    const sliced = payload.slice(0, 10).map((item) => scrubPayloadForDiagnostic(item, depth + 1));
    if (payload.length > 10) {
      sliced.push(`... (+${payload.length - 10} itens)`);
    }
    return sliced;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
    const lk = k.toLowerCase();
    if (
      lk.includes('password') ||
      lk.includes('senha') ||
      lk === 'pass' ||
      lk.includes('secret') ||
      lk.includes('token') ||
      lk.includes('api_key') ||
      lk === 'key'
    ) {
      out[k] = v ? '[REDACTED]' : null;
    } else if (v !== undefined) {
      out[k] = scrubPayloadForDiagnostic(v, depth + 1);
    }
  }
  return out;
}

export function getByDotPath(obj: unknown, dotPath?: string): unknown {
  if (!obj || typeof obj !== 'object' || !dotPath) return undefined;
  const parts = dotPath
    .split('.')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;

  let current: unknown = obj;
  for (const part of parts) {
    if (FORBIDDEN_PATH_KEYS.has(part)) return undefined;
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    if (Array.isArray(current)) {
      const idx = Number.parseInt(part, 10);
      if (!Number.isFinite(idx) || idx < 0 || idx >= current.length) return undefined;
      current = current[idx];
    } else {
      current = (current as Record<string, unknown>)[part];
    }
  }
  return current;
}

function parseNumericCredit(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return Math.round(val * 100) / 100;
  }
  if (typeof val === 'string' && val.trim() !== '') {
    const cleaned = val.trim().replace(/[^\d.,-]/g, '');
    if (!cleaned) return undefined;
    const normalized = cleaned.includes(',') && cleaned.includes('.')
      ? cleaned.replace(/\./g, '').replace(',', '.')
      : cleaned.replace(',', '.');
    const n = Number.parseFloat(normalized);
    if (Number.isFinite(n)) {
      return Math.round(n * 100) / 100;
    }
  }
  return undefined;
}

export function extractCreditsFromJson(data: unknown): number | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const obj = data as Record<string, unknown>;
  const asObj = (val: unknown): Record<string, unknown> | undefined =>
    val && typeof val === 'object' && !Array.isArray(val)
      ? (val as Record<string, unknown>)
      : undefined;

  const dataObj = asObj(obj.data);
  const userObj = asObj(obj.user);
  const resellerObj = asObj(obj.reseller);
  const userInfoObj = asObj(obj.user_info);
  const profileObj = asObj(obj.profile) || asObj(dataObj?.profile);
  const accountObj = asObj(obj.account) || asObj(dataObj?.account);
  const meObj = asObj(obj.me) || asObj(dataObj?.me);
  const dashboardObj = asObj(obj.dashboard) || asObj(dataObj?.dashboard);
  const resultObj = asObj(obj.result);
  const dataUserInfo = asObj(dataObj?.user_info);
  const configObj = asObj(obj.config) || asObj(obj.store);

  const hasProfileScope = Boolean(
    userInfoObj ||
      dataUserInfo ||
      userObj ||
      resellerObj ||
      profileObj ||
      accountObj ||
      meObj ||
      dashboardObj,
  );
  const looksLikeListOnlyPayload =
    !hasProfileScope &&
    (Array.isArray(obj.lines) ||
      Array.isArray(obj.users) ||
      Array.isArray(obj.clients) ||
      Array.isArray(obj.customers) ||
      Array.isArray(obj.packages) ||
      Array.isArray(obj.plans) ||
      Array.isArray(obj.bouquets));

  if (looksLikeListOnlyPayload) {
    return undefined;
  }

  const candidates = [
    obj.credits_decimal,
    obj.exact_credits,
    obj.saldo_exato,
    obj.balance,
    obj.saldo,
    obj.credits,
    obj.credit,
    obj.creditos,
    obj.credito,
    dataObj?.credits_decimal,
    dataObj?.balance,
    dataObj?.saldo,
    dataObj?.credits,
    dataObj?.credit,
    dataObj?.creditos,
    userInfoObj?.credits,
    userInfoObj?.credit,
    userInfoObj?.balance,
    userInfoObj?.saldo,
    dataUserInfo?.credits,
    dataUserInfo?.credit,
    dataUserInfo?.balance,
    profileObj?.credits,
    profileObj?.balance,
    profileObj?.saldo,
    accountObj?.credits,
    accountObj?.balance,
    accountObj?.saldo,
    meObj?.credits,
    meObj?.balance,
    meObj?.saldo,
    dashboardObj?.credits,
    dashboardObj?.balance,
    dashboardObj?.saldo,
    userObj?.balance,
    userObj?.credits,
    userObj?.credit,
    userObj?.creditos,
    resellerObj?.credits,
    resellerObj?.credit,
    resellerObj?.balance,
    configObj?.credits,
    configObj?.balance,
    resultObj?.credits,
    resultObj?.credit,
    resultObj?.balance,
  ];

  let firstParsed: number | undefined;
  for (const val of candidates) {
    const parsed = parseNumericCredit(val);
    if (parsed !== undefined) {
      if (parsed % 1 !== 0) return parsed;
      if (firstParsed === undefined) firstParsed = parsed;
    }
  }
  return firstParsed;
}

export function extractCreditsFromHtml(html: string): number | undefined {
  if (!html || typeof html !== 'string') return undefined;
  const $ = cheerio.load(html);

  const attrSelectors = ['[data-credits]', '[data-balance]', '[data-credit]'];
  for (const sel of attrSelectors) {
    const el = $(sel)
      .filter((_, node) => $(node).closest('table, tbody, tr, .plan, .package').length === 0)
      .first();
    if (el.length > 0) {
      const attrVal = el.attr('data-credits') || el.attr('data-balance') || el.attr('data-credit');
      const parsed = parseNumericCredit(attrVal);
      if (parsed !== undefined) return parsed;
    }
  }

  const badgeSelectors = [
    '.badge-credits',
    '.user-credits',
    '.reseller-credits',
    '.credit-balance',
    '.header-credits',
    '.navbar-credits',
    '#user-credits',
    '#credits',
    '.credits',
    '#saldo',
    '.saldo',
    '#balance',
    '.balance',
  ];
  for (const sel of badgeSelectors) {
    const el = $(sel)
      .filter((_, node) => $(node).closest('table, tbody, tr, .plan, .package').length === 0)
      .first();
    const text = el.text().replace(/\s+/g, ' ').trim();
    if (text && text.length <= 60) {
      const m = text.match(/([0-9]+(?:[.,][0-9]+)?)/);
      if (m) {
        const parsed = parseNumericCredit(m[1]);
        if (parsed !== undefined) return parsed;
      }
    }
  }

  // Only inspect explicit header / navbar / topbar / user-panel elements (never random body text or tables)
  const headerContainers = $(
    'header, nav, .navbar, .topbar, .main-header, .app-header, [role="banner"], .user-panel, .user-menu',
  );
  if (headerContainers.length > 0) {
    const headerNodes = headerContainers
      .find('a, span, div, p, li, strong, b, button, small')
      .filter((_, el) => {
        if ($(el).closest('table, tbody, tr').length > 0) return false;
        const ownText = $(el).text().replace(/\s+/g, ' ').trim();
        return (
          ownText.length > 0 &&
          ownText.length <= 50 &&
          /(cr[eé]ditos?|credits?|saldo|balance)/i.test(ownText) &&
          /\d/.test(ownText)
        );
      })
      .slice(0, 12);

    for (let i = 0; i < headerNodes.length; i += 1) {
      const text = $(headerNodes[i]).text().replace(/\s+/g, ' ').trim();
      const afterLabel = text.match(
        /^(?:cr[eé]ditos?|credits?|saldo|balance)\s*[:\-]?\s*(?:R\$\s*)?([0-9]+(?:[.,][0-9]+)?)(?:\s*(?:cr[eé]ditos?|credits?))?$/i,
      );
      if (afterLabel) {
        const parsed = parseNumericCredit(afterLabel[1]);
        if (parsed !== undefined) return parsed;
      }
      const beforeLabel = text.match(/^([0-9]+(?:[.,][0-9]+)?)\s*(?:cr[eé]ditos?|credits?)$/i);
      if (beforeLabel) {
        const parsed = parseNumericCredit(beforeLabel[1]);
        if (parsed !== undefined) return parsed;
      }
    }
  }

  return undefined;
}

function isRecordRow(item: unknown): item is Record<string, unknown> {
  return Boolean(item && typeof item === 'object' && !Array.isArray(item));
}

function extractRecordMapValues(candidate: unknown): Record<string, unknown>[] {
  if (!isRecordRow(candidate)) return [];
  const vals = Object.values(candidate);
  if (vals.length === 0) return [];
  const objVals = vals.filter(isRecordRow);
  if (objVals.length === 0 || objVals.length < vals.length * 0.5) return [];
  const sample = objVals[0];
  const looksLikeEntity =
    'username' in sample ||
    'user' in sample ||
    'login' in sample ||
    'package_name' in sample ||
    'bouquet_name' in sample ||
    'name' in sample ||
    'exp_date' in sample ||
    'expires_at' in sample;
  return looksLikeEntity ? objVals : [];
}

export function extractArrayFromJson(
  data: unknown,
  preferredKeys: string[],
  listRootPath?: string,
): Record<string, unknown>[] {
  if (listRootPath && listRootPath.trim()) {
    const mapped = getByDotPath(data, listRootPath.trim());
    if (Array.isArray(mapped)) {
      return mapped.filter(isRecordRow);
    }
    const mappedRecordValues = extractRecordMapValues(mapped);
    if (mappedRecordValues.length > 0) return mappedRecordValues;
  }

  if (Array.isArray(data)) {
    return data.filter(isRecordRow);
  }
  if (!data || typeof data !== 'object') return [];
  const obj = data as Record<string, unknown>;

  for (const key of [
    ...preferredKeys,
    'data',
    'items',
    'results',
    'result',
    'rows',
    'list',
    'records',
    'aaData',
    'config',
    'store',
    'settings',
  ]) {
    const candidate = obj[key];
    if (Array.isArray(candidate)) {
      const records = candidate.filter(isRecordRow);
      if (records.length > 0) return records;
      // Handle DataTables array-of-arrays: [[id, username, password, exp_date, status, ...], ...]
      const arrayRows = candidate.filter((item): item is unknown[] => Array.isArray(item));
      if (arrayRows.length > 0) {
        return arrayRows.map((arr, idx) => ({
          id: arr[0] !== undefined ? String(arr[0]).replace(/<[^>]+>/g, '').trim() : String(idx + 1),
          username: arr[1] !== undefined ? String(arr[1]).replace(/<[^>]+>/g, '').trim() : '',
          password: arr[2] !== undefined ? String(arr[2]).replace(/<[^>]+>/g, '').trim() : '',
          exp_date: arr[3] !== undefined ? String(arr[3]).replace(/<[^>]+>/g, '').trim() : '',
          status: arr[4] !== undefined ? String(arr[4]).replace(/<[^>]+>/g, '').trim() : '',
          package_name: arr[5] !== undefined ? String(arr[5]).replace(/<[^>]+>/g, '').trim() : '',
          notes: arr.slice(5).map((v) => String(v ?? '').replace(/<[^>]+>/g, '').trim()).filter(Boolean).join(' '),
          _cells: arr.map((v) => String(v ?? '').replace(/<[^>]+>/g, '').trim()),
        }));
      }
    }
    const mapRows = extractRecordMapValues(candidate);
    if (mapRows.length > 0) return mapRows;

    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      const nested = candidate as Record<string, unknown>;
      for (const subKey of [...preferredKeys, 'items', 'list', 'rows', 'data', 'results', 'records']) {
        const sub = nested[subKey];
        if (Array.isArray(sub)) {
          const subRecords = sub.filter(isRecordRow);
          if (subRecords.length > 0) return subRecords;
        }
        const subMapRows = extractRecordMapValues(sub);
        if (subMapRows.length > 0) return subMapRows;
      }
    }
  }

  // Last resort: top-level object keyed by entity ID
  const rootMap = extractRecordMapValues(obj);
  if (rootMap.length > 0) return rootMap;

  return [];
}

export function stripHtmlText(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  const str = String(raw).trim();
  if (!str) return '';
  if (!str.includes('<') && !str.includes('&')) {
    return str.replace(/\s+/g, ' ').trim();
  }
  try {
    const $ = cheerio.load(str);
    return $.root().text().replace(/\s+/g, ' ').trim();
  } catch {
    return str.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
}

export function stripHtmlNotes(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  const str = String(raw).trim();
  if (!str) return '';
  if (!str.includes('<') && !str.includes('&')) {
    return str.replace(/\s+/g, ' ').trim();
  }
  try {
    const $ = cheerio.load(str);
    const visibleText = $.root().text().replace(/\s+/g, ' ').trim();
    const tooltipEl = $('[data-original-title], [title]').first();
    const tooltipTitle = (
      tooltipEl.attr('data-original-title') ||
      tooltipEl.attr('title') ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim();
    if (tooltipTitle && (!visibleText || visibleText.endsWith('...') || tooltipTitle.length > visibleText.length)) {
      return tooltipTitle;
    }
    return visibleText;
  } catch {
    return str.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
}

export function parseBrDateTimeToIso(raw: unknown): string | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = stripHtmlText(raw);
    if (/^\d{9,13}$/.test(trimmed)) {
      const num = Number.parseInt(trimmed, 10);
      if (num > 0) {
        const ms = trimmed.length >= 13 ? num : num * 1000;
        const d = new Date(ms);
        if (!Number.isNaN(d.getTime())) return d.toISOString();
      }
    }
    const brMatch = trimmed.match(
      /^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/,
    );
    if (brMatch) {
      const day = Number.parseInt(brMatch[1], 10);
      const month = Number.parseInt(brMatch[2], 10);
      const year = Number.parseInt(brMatch[3], 10);
      if (brMatch[4] !== undefined && brMatch[5] !== undefined) {
        const hour = Number.parseInt(brMatch[4], 10);
        const minute = Number.parseInt(brMatch[5], 10);
        const second = brMatch[6] !== undefined ? Number.parseInt(brMatch[6], 10) : 0;
        // Painéis BR (ex: acessopainel2.com) retornam dd/mm/aaaa hh:mm em horário de Brasília (UTC-3)
        const d = new Date(Date.UTC(year, month - 1, day, hour + 3, minute, second));
        if (!Number.isNaN(d.getTime())) return d.toISOString();
      } else {
        const d = new Date(`${brMatch[3]}-${brMatch[2]}-${brMatch[1]}T23:59:59Z`);
        if (!Number.isNaN(d.getTime())) return d.toISOString();
      }
    }
    const d = new Date(trimmed);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return undefined;
}

export function parseMonetaryCents(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 0 ? Math.round(raw * 100) : null;
  }
  const text = stripHtmlText(raw);
  if (!text || text === '-' || text === '—') return null;
  const parsed = parseNumericCredit(text);
  if (parsed !== undefined && parsed > 0) {
    return Math.round(parsed * 100);
  }
  return null;
}

export function parseFlexibleExpiry(raw: unknown): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw <= 0) {
      // XUI_ONE uses exp_date = 0 or null for unlimited/no-expiry lines
      return new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
    }
    const ms = raw > 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = stripHtmlText(raw);
    if (
      !trimmed ||
      trimmed === '0' ||
      trimmed.toLowerCase() === 'unlimited' ||
      trimmed.toLowerCase() === 'ilimitado'
    ) {
      return new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
    }
    const parsed = parseBrDateTimeToIso(trimmed);
    if (parsed) return parsed;
  }
  return new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
}

function pickMappedString(
  row: Record<string, unknown>,
  mappedPath: string | undefined,
  fallbacks: unknown[],
): string {
  if (mappedPath && mappedPath.trim()) {
    const mappedVal = getByDotPath(row, mappedPath.trim());
    if (mappedVal !== null && mappedVal !== undefined && String(mappedVal).trim() !== '') {
      return String(mappedVal).trim();
    }
  }
  for (const candidate of fallbacks) {
    if (candidate !== null && candidate !== undefined && String(candidate).trim() !== '') {
      return String(candidate).trim();
    }
  }
  return '';
}

function pickMappedRaw(
  row: Record<string, unknown>,
  mappedPath: string | undefined,
  fallbacks: unknown[],
): unknown {
  if (mappedPath && mappedPath.trim()) {
    const mappedVal = getByDotPath(row, mappedPath.trim());
    if (mappedVal !== null && mappedVal !== undefined && String(mappedVal).trim() !== '') {
      return mappedVal;
    }
  }
  for (const candidate of fallbacks) {
    if (candidate !== null && candidate !== undefined && String(candidate).trim() !== '') {
      return candidate;
    }
  }
  return undefined;
}

function extractBouquetPlanId(row: Record<string, unknown>): string | undefined {
  const direct = row.package_id ?? row.plan_id ?? row.plano_id ?? row.bouquet_id;
  if (direct !== undefined && direct !== null && String(direct).trim() !== '') {
    return String(direct).trim();
  }
  const bouquet = row.bouquet ?? row.bouquets;
  if (Array.isArray(bouquet) && bouquet.length > 0) {
    return String(bouquet[0]).trim();
  }
  if (typeof bouquet === 'string' && bouquet.trim()) {
    const trimmed = bouquet.trim();
    if (trimmed.startsWith('[')) {
      try {
        const arr = JSON.parse(trimmed) as unknown[];
        if (Array.isArray(arr) && arr.length > 0) return String(arr[0]).trim();
      } catch {
        // ignore
      }
    }
    return trimmed.split(',')[0].trim();
  }
  return undefined;
}

export function parseCustomersWithMapping(
  data: unknown,
  mapping?: ServerJsonFieldMapping,
): { customers: ParsedExternalCustomer[]; detectedFields: string[] } {
  const rows = extractArrayFromJson(
    data,
    ['lines', 'users', 'clientes', 'clients', 'customers', 'results', 'line_list', 'user_list'],
    mapping?.listRootPath,
  );
  const out: ParsedExternalCustomer[] = [];
  const detectedFields =
    rows.length > 0
      ? Object.keys(scrubRawMetadata(rows[0])).slice(0, 14)
      : [];

  for (const row of rows) {
    const externalIdStr = stripHtmlText(
      pickMappedString(row, mapping?.idField, [
        row.id,
        row.client_id,
        row.user_id,
        row.line_id,
        row.external_id,
      ]),
    );
    const externalId = externalIdStr || null;

    const rawUsername = pickMappedString(row, mapping?.usernameField, [
      row.display_username,
      row.username,
      row.user,
      row.usuario,
      row.login,
      row.line_user,
    ]);
    const isTrialRow = /sou um teste|trial/i.test(rawUsername);
    const username = stripHtmlText(rawUsername);

    const explicitMappedName = mapping?.nameField
      ? stripHtmlText(pickMappedString(row, mapping.nameField, []))
      : '';

    const cleanNotes = stripHtmlNotes(
      pickMappedString(row, mapping?.notesField, [
        row.reseller_notes,
        row.admin_notes,
        row.notes,
        row.observacao,
        row.obs,
        row.observacoes,
        row.comment,
      ]) ||
      row.reseller_notes ||
      row.admin_notes ||
      row.notes ||
      row.observacao ||
      row.obs ||
      row.observacoes ||
      row.comment ||
      '',
    );

    const rawNameSource = explicitMappedName || cleanNotes || stripHtmlNotes(
      pickMappedString(row, undefined, [
        row.name,
        row.nome,
        row.full_name,
        row.cliente,
        row.member_name,
      ]),
    );

    if (!rawNameSource && !username && !externalId) continue;

    // 3-Stage NER / Heuristic Name Extraction Pipeline (usado quando não há observação direta)
    const extracted = extractCustomerName(rawNameSource, { username, externalId });

    // Regra: Ao puxar as observações do cliente no painel externo, usar também esse valor como nome no cadastro dentro do gestor
    const effectiveName = explicitMappedName
      ? explicitMappedName
      : cleanNotes.trim()
      ? cleanNotes.trim()
      : (extracted.extractedName || username || (externalId ? `Cliente #${externalId}` : 'Cliente'));

    const password = stripHtmlText(row.password || row.senha || row.pass || '');
    const rawPhoneField = stripHtmlText(
      pickMappedString(row, mapping?.whatsappField, [
        row.whatsapp,
        row.telefone,
        row.phone,
        row.celular,
      ]),
    );
    const whatsapp =
      normalizeBrWhatsapp(rawPhoneField) ||
      extractPhoneFromText(`${rawNameSource} ${cleanNotes}`);
    const email = stripHtmlText(row.email || '').toLowerCase();
    const expiresAt = parseFlexibleExpiry(
      pickMappedRaw(row, mapping?.expiresAtField, [
        row.expiresAt,
        row.expires_at,
        row.exp_date,
        row.expire_at,
        row.expiration,
        row.expira_em,
        row.data_expiracao,
        row.vencimento,
        row.validade,
        row.data_vencimento,
        row.due_date,
        row.end_date,
      ]),
    );

    const statusRaw = stripHtmlText(
      pickMappedString(row, mapping?.statusField, [
        row.status,
        row.situacao,
        row.enabled,
        row.admin_enabled,
      ]),
    ).toLowerCase();
    const isBlocked =
      statusRaw === 'blocked' ||
      statusRaw === 'bloqueado' ||
      statusRaw === 'bloqueada' ||
      statusRaw === 'suspenso' ||
      statusRaw === 'suspended' ||
      statusRaw === 'disabled' ||
      statusRaw === 'desativado' ||
      statusRaw === 'desativada' ||
      statusRaw === 'ban' ||
      statusRaw === 'banned' ||
      statusRaw === 'inactive' ||
      statusRaw === 'inativo' ||
      statusRaw === '0' ||
      statusRaw === 'false' ||
      row.enabled === 0 ||
      row.enabled === '0' ||
      row.enabled === false ||
      row.admin_enabled === 0 ||
      row.admin_enabled === '0' ||
      row.admin_enabled === false;

    const expMs = new Date(expiresAt).getTime();
    let status: ParsedExternalCustomer['status'] = 'ACTIVE';
    if (isBlocked) status = 'BLOCKED';
    else if (
      statusRaw === 'expired' ||
      statusRaw === 'expirado' ||
      statusRaw === 'expirada' ||
      statusRaw === 'vencido' ||
      statusRaw === 'vencida' ||
      expMs <= Date.now()
    ) {
      status = 'EXPIRED';
    } else if (expMs - Date.now() <= 5 * 24 * 60 * 60 * 1000) {
      status = 'EXPIRING';
    }

    const chargedValueCents = parseMonetaryCents(
      row.charged_value ?? row.value ?? row.valor ?? row.price ?? row.plan_price,
    );
    const createdAtExternal = parseBrDateTimeToIso(
      row.created_at ?? row.createdAt ?? row.data_cadastro ?? row.registered_at,
    );
    const resellerName = stripHtmlText(
      row.reseller_name ?? row.reseller ?? row.revendedor ?? row.owner_name ?? '',
    ) || undefined;
    const rawConnections = Number.parseInt(
      stripHtmlText(row.max_connections ?? row.connections ?? row.conexoes ?? row.screens ?? row.telas ?? ''),
      10,
    );
    const maxConnections =
      Number.isFinite(rawConnections) && rawConnections > 0 ? rawConnections : undefined;

    const scrubbedMeta = scrubRawMetadata(row);
    if (isTrialRow) scrubbedMeta.isTrial = true;
    if (resellerName) scrubbedMeta.reseller_name = resellerName;
    if (maxConnections !== undefined) scrubbedMeta.max_connections = maxConnections;
    if (createdAtExternal) scrubbedMeta.createdAtExternal = createdAtExternal;
    if (chargedValueCents !== null) scrubbedMeta.chargedValueCents = chargedValueCents;
    if (cleanNotes) scrubbedMeta.cleanNotes = cleanNotes;

    out.push({
      externalId,
      name: effectiveName,
      pendingReview: (cleanNotes.trim() || explicitMappedName) ? false : extracted.pendingReview,
      username: username || effectiveName.toLowerCase().replace(/\s+/g, '_'),
      password,
      whatsapp,
      email,
      expiresAt,
      status,
      planExternalId: extractBouquetPlanId(row),
      planName:
        row.package_name || row.plan_name || row.plano || row.bouquet_name
          ? stripHtmlText(row.package_name || row.plan_name || row.plano || row.bouquet_name)
          : undefined,
      notes: cleanNotes || 'Sincronizado via API externa',
      chargedValueCents,
      createdAtExternal,
      resellerName,
      maxConnections,
      rawMetadata: scrubbedMeta,
    });
  }
  return { customers: out, detectedFields };
}

export function parsePlans(data: unknown): ParsedExternalPlan[] {
  const rows = extractArrayFromJson(data, ['packages', 'bouquets', 'planos', 'plans', 'pacotes', 'data']);
  const out: ParsedExternalPlan[] = [];

  for (const row of rows) {
    const name = String(
      row.package_name || row.name || row.bouquet_name || row.nome || row.title || row.label || '',
    ).trim();
    const externalPlanId = String(
      row.id || row.package_id || row.bouquet_id || row.plan_id || row.codigo || name,
    ).trim();
    if (!name || !externalPlanId) continue;

    let durationDays = 30;
    const rawDuration = Number(
      row.durationDays ??
        row.duration_days ??
        row.dias ??
        row.days ??
        row.official_duration ??
        row.duration ??
        30,
    );
    if (Number.isFinite(rawDuration) && rawDuration > 0) {
      const unit = String(row.official_duration_in || row.duration_in || '').toLowerCase();
      if (unit.includes('month')) {
        durationDays = Math.round(rawDuration * 30);
      } else if (unit.includes('year')) {
        durationDays = Math.round(rawDuration * 365);
      } else if (unit.includes('hour')) {
        durationDays = Math.max(1, Math.round(rawDuration / 24));
      } else {
        durationDays = Math.round(rawDuration);
      }
    }

    let priceCents = 3500;
    if (typeof row.priceCents === 'number' && Number.isFinite(row.priceCents) && row.priceCents > 0) {
      priceCents = Math.max(100, Math.round(row.priceCents));
    } else {
      const rawPriceOrCredits =
        row.price ??
        row.preco ??
        row.valor ??
        row.credits ??
        row.credit ??
        row.cost_credits ??
        row.official_credits;
      if (rawPriceOrCredits !== undefined && rawPriceOrCredits !== null && String(rawPriceOrCredits).trim() !== '') {
        const num = Number.parseFloat(String(rawPriceOrCredits).replace(',', '.'));
        if (Number.isFinite(num) && num > 0) {
          priceCents = Math.round(num * 100);
        }
      }
    }

    out.push({
      externalPlanId,
      name,
      durationDays,
      priceCents,
    });
  }
  return out;
}

export function parseHtmlCustomers(
  html: string,
): { customers: ParsedExternalCustomer[]; detectedFields: string[] } {
  const $ = cheerio.load(html);
  const customers: ParsedExternalCustomer[] = [];
  const seen = new Set<string>();

  $('table').each((_, tableEl) => {
    const headerCells = $(tableEl)
      .find('thead th, thead td')
      .map((__, th) => $(th).text().trim().toLowerCase())
      .get();

    const findColIdx = (patterns: RegExp[]): number => {
      for (const pat of patterns) {
        const idx = headerCells.findIndex((h) => pat.test(h));
        if (idx >= 0) return idx;
      }
      return -1;
    };

    const colId = findColIdx([/^id$/, /line.?id/]);
    const colUser = findColIdx([/user/, /usu[aá]rio/, /login/, /line/]);
    const colPass = findColIdx([/pass/, /senha/]);
    const colExp = findColIdx([/exp/, /venc/, /valid/, /date/, /data/]);
    const colStatus = findColIdx([/status/, /estado/, /situ/, /enabled/, /ativ/]);
    const colPlan = findColIdx([/pack/, /bouquet/, /plan/, /pacote/]);
    const colNotes = findColIdx([/note/, /obs/, /name/, /nome/, /cliente/]);

    const bodyRows = $(tableEl).find('tbody tr');
    const trList = bodyRows.length > 0 ? bodyRows : $(tableEl).find('tr');

    trList.each((__, tr) => {
      const tds = $(tr).find('td');
      if (tds.length < 2) return;
      const cells = tds.map((___, td) => $(td).text().trim()).get();

      const joined = cells.join(' ');
      const rowIdAttr = $(tr).attr('data-id') || $(tr).find('[data-id]').first().attr('data-id') || null;
      const externalId =
        rowIdAttr ||
        (colId >= 0 && cells[colId] ? cells[colId] : /^\d+$/.test(cells[0]) ? cells[0] : null);

      const usernameCandidate =
        (colUser >= 0 && cells[colUser] ? cells[colUser].split(/\s+/)[0] : '') ||
        cells.find((c, idx) => idx > 0 && /^[a-zA-Z0-9._@-]{3,40}$/.test(c)) ||
        cells[0];

      if (!usernameCandidate || seen.has(usernameCandidate.toLowerCase())) return;
      seen.add(usernameCandidate.toLowerCase());

      const password = colPass >= 0 && cells[colPass] ? cells[colPass] : '';
      const expiryCell =
        (colExp >= 0 ? cells[colExp] : '') ||
        cells.find((c) => /\d{2}\/\d{2}\/\d{4}|\d{4}-\d{2}-\d{2}|^\d{10}$/.test(c)) ||
        '';
      const expiresAt = parseFlexibleExpiry(expiryCell);
      const whatsapp =
        normalizeBrWhatsapp(cells.find((c) => /\d{10,13}/.test(c.replace(/\D/g, ''))) || '') ||
        extractPhoneFromText(joined);

      const rawNotes =
        (colNotes >= 0 && cells[colNotes] ? cells[colNotes].trim() : '') ||
        cells.find(
          (c, idx) =>
            idx !== colId &&
            idx !== colUser &&
            idx !== colPass &&
            idx !== colExp &&
            idx !== colStatus &&
            idx !== colPlan &&
            c !== externalId &&
            c !== usernameCandidate &&
            c !== password &&
            !/^\d{2}\/\d{2}/.test(c) &&
            !/^\d{4}-\d{2}-\d{2}/.test(c),
        ) ||
        '';
      const cleanNotes = stripHtmlNotes(rawNotes);
      const extracted = extractCustomerName(rawNotes || usernameCandidate, { username: usernameCandidate, externalId });

      // Regra: Ao puxar as observações do cliente no painel externo, usar também esse valor como nome no cadastro dentro do gestor
      const effectiveName = cleanNotes.trim()
        ? cleanNotes.trim()
        : (extracted.extractedName || usernameCandidate || (externalId ? `Cliente #${externalId}` : 'Cliente'));

      const statusCellText = colStatus >= 0 ? stripHtmlText(cells[colStatus] || '').trim() : '';
      const explicitStatusCandidate =
        colStatus >= 0
          ? statusCellText
          : cells
              .filter(
                (c, idx) =>
                  idx !== colId &&
                  idx !== colUser &&
                  idx !== colPass &&
                  idx !== colExp &&
                  idx !== colPlan &&
                  idx !== colNotes &&
                  c.trim().length > 0 &&
                  c.trim().length <= 30,
              )
              .find((c) => {
                const clean = stripHtmlText(c).trim().toLowerCase();
                if (!clean) return false;
                if (/\b(desbloquead[oa]|desbloquear|unblocked?|unlocked?|ativo|ativa|active|enabled|liberado|liberada)\b/i.test(clean)) {
                  return false;
                }
                return /^(?:bloquead[oa]|blocked|suspens[oa]|suspended|disabled|desativad[oa]|banid[oa]|banned|inativ[oa]|inactive)$/i.test(clean);
              }) || '';
      const normalizedStatusText = explicitStatusCandidate.toLowerCase();
      const hasUnlockOrActiveWord =
        /\b(desbloquead[oa]|desbloquear|unblocked?|unlocked?|ativo|ativa|active|enabled|liberado|liberada)\b/i.test(
          normalizedStatusText,
        );
      let status: ParsedExternalCustomer['status'] = 'ACTIVE';
      if (
        !hasUnlockOrActiveWord &&
        /\b(bloquead[oa]|blocked|suspens[oa]|suspended|disabled|desativad[oa]|banid[oa]|banned|inativ[oa]|inactive)\b/i.test(
          normalizedStatusText,
        )
      ) {
        status = 'BLOCKED';
      } else {
        const expMs = new Date(expiresAt).getTime();
        if (expMs <= Date.now() || /\bexpir/i.test(normalizedStatusText)) status = 'EXPIRED';
        else if (expMs - Date.now() <= 5 * 24 * 60 * 60 * 1000) status = 'EXPIRING';
      }

      const planName = colPlan >= 0 && cells[colPlan] ? cells[colPlan] : undefined;

      customers.push({
        externalId,
        name: effectiveName,
        pendingReview: cleanNotes.trim() ? false : extracted.pendingReview,
        username: usernameCandidate,
        password,
        whatsapp,
        email: '',
        expiresAt,
        status,
        planName,
        notes: cleanNotes || 'Sincronizado via Sessão Web (HTML)',
        rawMetadata: { cells: cells.map((c, idx) => (idx === colPass && c ? '[REDACTED]' : c)) },
      });
    });
  });

  return {
    customers,
    detectedFields: customers.length > 0 ? ['username', 'name', 'expiresAt', 'status'] : [],
  };
}

export function parseHtmlPlans(html: string): ParsedExternalPlan[] {
  const $ = cheerio.load(html);
  const out: ParsedExternalPlan[] = [];
  const seen = new Set<string>();

  $('table').each((_, tableEl) => {
    const headerCells = $(tableEl)
      .find('thead th, thead td')
      .map((__, th) => $(th).text().trim().toLowerCase())
      .get();

    const looksLikePackageTable =
      headerCells.some((h) => /package|bouquet|plan|pacote|credit|cr[eé]dit|price|valor/i.test(h));
    if (!looksLikePackageTable && headerCells.length > 0) return;

    const colId = headerCells.findIndex((h) => /^id$|package.?id|bouquet.?id/i.test(h));
    const colName = headerCells.findIndex((h) => /name|nome|package|pacote|plano|plan|bouquet|t[ií]tulo/i.test(h));
    const colPrice = headerCells.findIndex((h) => /credit|cr[eé]dit|price|pre[cç]o|valor/i.test(h));
    const colDays = headerCells.findIndex((h) => /dur|day|dia/i.test(h));

    const bodyRows = $(tableEl).find('tbody tr');
    const trList = bodyRows.length > 0 ? bodyRows : $(tableEl).find('tr');

    trList.each((idx, tr) => {
      const cells = $(tr)
        .find('td')
        .map((___, td) => $(td).text().trim())
        .get();
      if (cells.length < 2) return;

      const externalPlanId =
        (colId >= 0 ? cells[colId] : /^\d+$/.test(cells[0]) ? cells[0] : String(idx + 1)).trim();
      const name = (colName >= 0 ? cells[colName] : cells[1] || cells[0]).trim();
      if (!name || !externalPlanId || seen.has(externalPlanId)) return;
      seen.add(externalPlanId);

      const rawDur = colDays >= 0 ? Number.parseInt(cells[colDays], 10) : 30;
      const durationDays = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 30;

      let priceCents = 3500;
      if (colPrice >= 0 && cells[colPrice]) {
        const parsed = parseNumericCredit(cells[colPrice]);
        if (parsed !== undefined && parsed > 0) priceCents = Math.round(parsed * 100);
      }

      out.push({
        externalPlanId,
        name,
        durationDays,
        priceCents,
      });
    });
  });

  return out;
}
