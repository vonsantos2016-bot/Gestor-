import { getBaileysSessionStatus } from './baileysManager.ts';
import { decryptSecret } from './crypto.ts';
import type { DatabaseState } from './types.ts';

export interface NormalizedSupportWhatsapp {
  valid: boolean;
  waDigits: string;
  localCleanDigits: string;
  formatted: string;
}

export interface PublicSupportInfo {
  whatsappFormatted: string;
  whatsappDigits: string;
  gatewayTutorialUrl: string;
  panelTutorialUrl: string;
  globalAntiBlockActive: boolean;
}

export function sanitizeTutorialUrl(raw: unknown): {
  ok: boolean;
  url: string;
  error?: string;
} {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    return { ok: true, url: '' };
  }
  if (trimmed.length > 500) {
    return { ok: false, url: '', error: 'A URL do tutorial excede o limite de 500 caracteres.' };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        ok: false,
        url: '',
        error: 'URL de tutorial inválida. Utilize apenas links http:// ou https://.',
      };
    }
    return { ok: true, url: parsed.toString() };
  } catch {
    return {
      ok: false,
      url: '',
      error: 'URL de tutorial inválida. Informe um endereço completo (ex: https://youtube.com/...).',
    };
  }
}

export function formatSupportWhatsappDisplay(waDigits: string): string {
  const digits = String(waDigits || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('55') && digits.length === 13) {
    const ddd = digits.slice(2, 4);
    const part1 = digits.slice(4, 9);
    const part2 = digits.slice(9, 13);
    return `+55 (${ddd}) ${part1}-${part2}`;
  }
  if (digits.startsWith('55') && digits.length === 12) {
    const ddd = digits.slice(2, 4);
    const part1 = digits.slice(4, 8);
    const part2 = digits.slice(8, 12);
    return `+55 (${ddd}) ${part1}-${part2}`;
  }
  return `+${digits}`;
}

export function normalizeSupportWhatsapp(raw: unknown): NormalizedSupportWhatsapp {
  const rawStr = String(raw ?? '').trim();
  if (!rawStr) {
    return { valid: true, waDigits: '', localCleanDigits: '', formatted: '' };
  }
  const digits = rawStr.replace(/\D/g, '').replace(/^0+/, '');
  if (digits.length < 10 || digits.length > 15) {
    return { valid: false, waDigits: '', localCleanDigits: '', formatted: '' };
  }

  let waDigits = digits;
  let localCleanDigits = digits;

  if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) {
    waDigits = digits;
    localCleanDigits = digits.slice(2);
  } else if (digits.length === 10 || digits.length === 11) {
    waDigits = `55${digits}`;
    localCleanDigits = digits;
  } else if (digits.startsWith('55') && digits.length > 13) {
    return { valid: false, waDigits: '', localCleanDigits: '', formatted: '' };
  }

  return {
    valid: true,
    waDigits,
    localCleanDigits,
    formatted: formatSupportWhatsappDisplay(waDigits),
  };
}

export function detectSuperAdminFallbackWhatsapp(db: DatabaseState): NormalizedSupportWhatsapp {
  const superAdmins = db.users.filter((u) => u.role === 'SUPER_ADMIN');
  const superAdminTenantIds = new Set(superAdmins.map((u) => u.tenantId));

  const candidates: string[] = [];

  for (const tenantId of superAdminTenantIds) {
    try {
      const baileys = getBaileysSessionStatus(tenantId);
      if (baileys?.phoneNumber) {
        candidates.push(baileys.phoneNumber);
      }
    } catch {
      // ignore session lookup failure
    }
  }

  for (const cfg of db.whatsappConfigs) {
    const belongsToSuperAdmin =
      superAdminTenantIds.has(cfg.tenantId) ||
      (cfg.botAiPrimarySessionTenantId && superAdminTenantIds.has(cfg.botAiPrimarySessionTenantId));

    if (!belongsToSuperAdmin) continue;

    if (cfg.botAiPrimaryPhoneNumber) {
      candidates.push(cfg.botAiPrimaryPhoneNumber);
    }
    if (cfg.botAiAdminNumbers) {
      for (const token of cfg.botAiAdminNumbers.split(/[\n,;]+/)) {
        if (token.trim()) candidates.push(token.trim());
      }
    }
  }

  for (const candidate of candidates) {
    const normalized = normalizeSupportWhatsapp(candidate);
    if (normalized.valid && normalized.waDigits) {
      return normalized;
    }
  }

  return { valid: true, waDigits: '', localCleanDigits: '', formatted: '' };
}

export function resolvePlatformSupportPublicInfo(db: DatabaseState): PublicSupportInfo {
  const cfg = db.platformSupport;
  const configuredPhone = normalizeSupportWhatsapp(cfg?.supportWhatsapp || '');
  const resolvedPhone =
    configuredPhone.valid && configuredPhone.waDigits
      ? configuredPhone
      : detectSuperAdminFallbackWhatsapp(db);

  const gatewayUrlCheck = sanitizeTutorialUrl(cfg?.gatewayTutorialUrl || '');
  const panelUrlCheck = sanitizeTutorialUrl(cfg?.panelTutorialUrl || '');

  const hasGlobalRemoteWs = Boolean(
    (cfg?.remoteBrowserWsEnc ? decryptSecret(cfg.remoteBrowserWsEnc).trim() : '') ||
      (process.env.BROWSER_WS_ENDPOINT || '').trim(),
  );
  const hasGlobalProxy = Boolean(
    (cfg?.globalProxyEnc ? decryptSecret(cfg.globalProxyEnc).trim() : '') ||
      (process.env.GLOBAL_PROXY_URL || '').trim(),
  );

  return {
    whatsappFormatted: resolvedPhone.formatted,
    whatsappDigits: resolvedPhone.waDigits,
    gatewayTutorialUrl: gatewayUrlCheck.ok ? gatewayUrlCheck.url : '',
    panelTutorialUrl: panelUrlCheck.ok ? panelUrlCheck.url : '',
    globalAntiBlockActive: hasGlobalRemoteWs || hasGlobalProxy,
  };
}
