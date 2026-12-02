export function normalizeTokenValue(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/^bearer\s+/i, '')
    .trim();
}

export function maskSecretForDiagnostic(val: string): string {
  const clean = String(val || '').trim();
  if (!clean) return '';
  if (clean.length <= 8) return '***';
  return `${clean.slice(0, 4)}***${clean.slice(-4)}`;
}

export function headersToRecord(
  headers: Headers | Record<string, string> | Array<[string, string]> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      out[k] = v;
    }
    return out;
  }
  for (const [k, v] of Object.entries(headers)) {
    out[k] = v;
  }
  return out;
}

export function maskHeadersForDiagnostic(
  headers: Headers | Record<string, string> | Array<[string, string]> | undefined,
): Record<string, string> {
  const record = headersToRecord(headers);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    const lk = k.toLowerCase();
    if (lk === 'authorization') {
      const stripped = normalizeTokenValue(v);
      out[k] = /^bearer\s+/i.test(v)
        ? `Bearer ${maskSecretForDiagnostic(stripped)}`
        : maskSecretForDiagnostic(v);
    } else if (
      lk.includes('key') ||
      lk.includes('token') ||
      lk.includes('secret') ||
      lk.includes('pass') ||
      lk === 'cookie'
    ) {
      out[k] = maskSecretForDiagnostic(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function maskUrlForDiagnostic(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    for (const param of ['password', 'senha', 'pass', 'key', 'api_key', 'token']) {
      if (u.searchParams.has(param)) {
        const val = u.searchParams.get(param) || '';
        u.searchParams.set(
          param,
          param.includes('pass') || param === 'senha' ? '***' : maskSecretForDiagnostic(val),
        );
      }
    }
    return u.toString();
  } catch {
    return rawUrl;
  }
}

export function logExternalPanelHttpError(params: {
  scope: 'PanelAdapter' | 'PanelConnectorService';
  serverName: string;
  method: string;
  url: string;
  headers?: Headers | Record<string, string> | Array<[string, string]>;
  status: number;
  responseBody: string;
  note?: string;
}): void {
  console.error(`[${params.scope}][External API Error]`, {
    server: params.serverName,
    method: params.method,
    url: maskUrlForDiagnostic(params.url),
    headers: maskHeadersForDiagnostic(params.headers),
    httpStatus: params.status,
    note: params.note || undefined,
    response: params.responseBody.slice(0, 4000),
  });
}

export function extractTokenFromLoginResponse(json: unknown, headers: Headers): string | null {
  const authHdr = headers.get('authorization') || headers.get('x-access-token') || '';
  if (authHdr.trim()) {
    const cleaned = normalizeTokenValue(authHdr);
    if (cleaned) return cleaned;
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const obj = json as Record<string, unknown>;
  const dataObj =
    obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : null;

  const candidates = [
    obj.accessToken,
    obj.token,
    obj.jwt,
    obj.access_token,
    obj.bearerToken,
    dataObj?.accessToken,
    dataObj?.token,
    dataObj?.jwt,
    dataObj?.access_token,
  ];
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim()) {
      const cleaned = normalizeTokenValue(cand);
      if (cleaned) return cleaned;
    }
  }
  return null;
}

export function resolveCandidateEndpoint(baseUrl: string, candidate: string): string {
  const cleanBase = String(baseUrl || '').trim().replace(/\/$/, '');
  const cleanCandidate = String(candidate || '').trim();
  if (!cleanCandidate) return cleanBase;
  if (cleanCandidate.startsWith('http://') || cleanCandidate.startsWith('https://')) {
    return cleanCandidate;
  }
  return `${cleanBase}${cleanCandidate.startsWith('/') ? cleanCandidate : `/${cleanCandidate}`}`;
}

export function normalizeOptionalRoutePath(raw?: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `/${trimmed.replace(/^\/+/, '')}`;
}
