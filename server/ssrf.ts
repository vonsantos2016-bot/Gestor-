import dns from 'node:dns/promises';
import net from 'node:net';
import type { IntegrationMode } from './types.ts';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
]);

const BLOCKED_INTERNAL_PORTS = new Set([
  20, 21, 22, 23, 25, 53, 80, 110, 111, 135, 139, 143, 445, 465, 587, 993, 995,
  1433, 1521, 2049, 2375, 2376, 3000, 3306, 3389, 4444, 5432, 5900, 6379, 6443,
  8000, 8080, 8081, 8888, 9000, 9090, 9200, 9300, 11211, 27017, 27018,
]);

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 127) return true; // Loopback 127.0.0.0/8
  if (a === 169 && b === 254) return true; // Link-local / Metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
  if (a === 192 && b === 0 && parts[2] === 0) return true; // IETF Protocol
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a >= 224) return true; // Multicast & Reserved
  return false;
}

function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.toLowerCase().trim();
  if (normalized.startsWith('::ffff:')) {
    return isPrivateOrReservedIpv4(normalized.slice(7));
  }
  const ipVersion = net.isIP(normalized);
  if (ipVersion === 4) {
    return isPrivateOrReservedIpv4(normalized);
  }
  if (ipVersion === 6) {
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('fe80:') || normalized.startsWith('fc') || normalized.startsWith('fd')) {
      return true;
    }
    if (normalized.startsWith('ff')) return true;
    return false;
  }
  return true;
}

export interface SsrfValidationResult {
  valid: boolean;
  normalizedUrl?: string;
  resolvedIp?: string;
  error?: string;
}

export async function validatePublicHttpsUrl(rawUrl: string): Promise<SsrfValidationResult> {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, error: 'Informe uma URL válida para verificação.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'URL malformada. Utilize o formato https://painel.exemplo.com' };
  }

  if (parsed.protocol !== 'https:') {
    return {
      valid: false,
      error: 'Bloqueio SSRF: apenas conexões HTTPS públicas são permitidas (http:// e esquemas locais são bloqueados).',
    };
  }

  if (parsed.username || parsed.password) {
    return {
      valid: false,
      error: 'Bloqueio SSRF: credenciais embutidas na URL não são permitidas.',
    };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !hostname ||
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.arpa')
  ) {
    return {
      valid: false,
      error: 'Bloqueio SSRF: hostnames locais, internos ou de metadados não são permitidos.',
    };
  }

  if (parsed.port) {
    const portNum = Number.parseInt(parsed.port, 10);
    if (Number.isNaN(portNum) || portNum !== 443 && (portNum < 1024 || BLOCKED_INTERNAL_PORTS.has(portNum))) {
      return {
        valid: false,
        error: `Bloqueio SSRF: a porta ${parsed.port} é restrita ou interna. Utilize HTTPS padrão (443).`,
      };
    }
  }

  if (net.isIP(hostname) !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      return {
        valid: false,
        error: 'Bloqueio SSRF: endereços IP privados, loopback ou reservados são bloqueados.',
      };
    }
    return { valid: true, normalizedUrl: parsed.toString(), resolvedIp: hostname };
  }

  if (!hostname.includes('.')) {
    return {
      valid: false,
      error: 'Bloqueio SSRF: hostname sem domínio público qualificado.',
    };
  }

  try {
    const records = await dns.lookup(hostname, { all: true, verbatim: true });
    if (!records || records.length === 0) {
      return { valid: false, error: 'Não foi possível resolver o domínio informado via DNS.' };
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        return {
          valid: false,
          error: `Bloqueio SSRF: o domínio resolve para um IP privado/reservado (${rec.address}).`,
        };
      }
    }
    return {
      valid: true,
      normalizedUrl: parsed.toString(),
      resolvedIp: records[0].address,
    };
  } catch {
    return {
      valid: false,
      error: 'Falha na resolução DNS do domínio público informado.',
    };
  }
}

async function validatePublicHostAndDns(hostname: string): Promise<{ valid: boolean; resolvedIp?: string; error?: string }> {
  if (
    !hostname ||
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.arpa')
  ) {
    return {
      valid: false,
      error: 'Bloqueio SSRF: hostnames locais, internos ou de metadados não são permitidos.',
    };
  }

  if (net.isIP(hostname) !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      return {
        valid: false,
        error: 'Bloqueio SSRF: endereços IP privados, loopback ou reservados são bloqueados.',
      };
    }
    return { valid: true, resolvedIp: hostname };
  }

  if (!hostname.includes('.')) {
    return {
      valid: false,
      error: 'Bloqueio SSRF: hostname sem domínio público qualificado.',
    };
  }

  try {
    const records = await dns.lookup(hostname, { all: true, verbatim: true });
    if (!records || records.length === 0) {
      return { valid: false, error: 'Não foi possível resolver o domínio informado via DNS.' };
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        return {
          valid: false,
          error: `Bloqueio SSRF: o domínio resolve para um IP privado/reservado (${rec.address}).`,
        };
      }
    }
    return { valid: true, resolvedIp: records[0].address };
  } catch {
    return { valid: false, error: 'Falha na resolução DNS do domínio informado.' };
  }
}

const VALID_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:', 'socks4:']);

export async function validateProxyUrl(rawUrl: string): Promise<SsrfValidationResult> {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, error: 'Informe uma URL de proxy válida.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'URL de proxy malformada (ex: http://user:pass@proxy:8080 ou socks5://...).' };
  }

  if (!VALID_PROXY_PROTOCOLS.has(parsed.protocol)) {
    return {
      valid: false,
      error: 'Protocolo de proxy inválido. Utilize http://, https:// ou socks5://.',
    };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const hostCheck = await validatePublicHostAndDns(hostname);
  if (!hostCheck.valid) {
    return { valid: false, error: hostCheck.error };
  }

  if (parsed.port) {
    const portNum = Number.parseInt(parsed.port, 10);
    if (Number.isNaN(portNum) || portNum < 1 || portNum > 65535) {
      return { valid: false, error: 'Porta de proxy inválida.' };
    }
    const ALLOWED_PROXY_PORTS = new Set([80, 443, 1080, 3128, 8000, 8080, 8081, 8888, 9000, 9050]);
    if (BLOCKED_INTERNAL_PORTS.has(portNum) && !ALLOWED_PROXY_PORTS.has(portNum)) {
      return { valid: false, error: `Bloqueio SSRF: a porta ${parsed.port} não é permitida para proxy.` };
    }
  }

  return {
    valid: true,
    normalizedUrl: parsed.toString(),
    resolvedIp: hostCheck.resolvedIp,
  };
}

export async function validateRemoteBrowserWsUrl(rawUrl: string): Promise<SsrfValidationResult> {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, error: 'Informe uma URL WebSocket Browser (wss://...) válida.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'WebSocket Browser URL malformada (ex: wss://chrome.browserless.io?token=...).' };
  }

  if (parsed.protocol !== 'wss:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      error: 'Bloqueio SSRF: o WebSocket Browser remoto deve utilizar wss:// ou https:// público.',
    };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const hostCheck = await validatePublicHostAndDns(hostname);
  if (!hostCheck.valid) {
    return { valid: false, error: hostCheck.error };
  }

  return {
    valid: true,
    normalizedUrl: parsed.toString(),
    resolvedIp: hostCheck.resolvedIp,
  };
}

export interface DiscoveryResult {
  reachable: boolean;
  detectedMode: IntegrationMode;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  httpStatus: number | null;
  contentType: string | null;
  resolvedIp: string | null;
  latencyMs: number;
  summary: string;
}

export async function probeServerUrl(rawUrl: string): Promise<DiscoveryResult> {
  const start = Date.now();
  const check = await validatePublicHttpsUrl(rawUrl);
  if (!check.valid || !check.normalizedUrl) {
    throw new Error(check.error || 'URL bloqueada pela proteção SSRF.');
  }

  try {
    const response = await fetch(check.normalizedUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(4500),
      headers: {
        'User-Agent': 'PainelSync-AutoDiscovery/1.0',
        Accept: 'application/json, text/html;q=0.9, */*;q=0.8',
      },
    });

    const latencyMs = Date.now() - start;
    const contentType = response.headers.get('content-type') || '';
    const bodySnippet = (await response.text()).slice(0, 2000).toLowerCase();

    let detectedMode: IntegrationMode = 'REST_API';
    let confidence: 'HIGH' | 'MEDIUM' | 'LOW' = 'MEDIUM';
    let summary = '';

    if (
      contentType.includes('application/json') ||
      bodySnippet.trim().startsWith('{') ||
      bodySnippet.includes('"status"') ||
      bodySnippet.includes('player_api')
    ) {
      detectedMode = 'REST_API';
      confidence = 'HIGH';
      summary = `Endpoint JSON/REST detectado (HTTP ${response.status} em ${latencyMs}ms). Recomendado modo REST_API.`;
    } else if (
      bodySnippet.includes('<form') ||
      bodySnippet.includes('type="password"') ||
      contentType.includes('text/html')
    ) {
      detectedMode = 'WEB_SESSION';
      confidence = bodySnippet.includes('password') ? 'HIGH' : 'MEDIUM';
      summary = `Painel Web com formulário de autenticação detectado (HTTP ${response.status} em ${latencyMs}ms). Recomendado modo WEB_SESSION.`;
    } else if (response.headers.get('x-webhook-signature') || check.normalizedUrl.includes('webhook')) {
      detectedMode = 'CUSTOM_WEBHOOK';
      confidence = 'MEDIUM';
      summary = `Endpoint compatível com webhook personalizado detectado (HTTP ${response.status}).`;
    } else {
      detectedMode = 'REST_API';
      confidence = 'LOW';
      summary = `Servidor respondeu HTTP ${response.status} em ${latencyMs}ms. Sugerido REST_API como padrão.`;
    }

    return {
      reachable: true,
      detectedMode,
      confidence,
      httpStatus: response.status,
      contentType: contentType || null,
      resolvedIp: check.resolvedIp || null,
      latencyMs,
      summary,
    };
  } catch (err) {
    const latencyMs = Date.now() - start;
    const urlLower = check.normalizedUrl.toLowerCase();
    const heuristicMode: IntegrationMode = urlLower.includes('webhook')
      ? 'CUSTOM_WEBHOOK'
      : urlLower.includes('api')
        ? 'REST_API'
        : 'WEB_SESSION';

    const message = err instanceof Error ? err.message : 'Timeout de conexão';
    return {
      reachable: false,
      detectedMode: heuristicMode,
      confidence: 'LOW',
      httpStatus: null,
      contentType: null,
      resolvedIp: check.resolvedIp || null,
      latencyMs,
      summary: `Domínio validado (${check.resolvedIp}), porém sem resposta direta no probe (${message}). Modo sugerido por heurística: ${heuristicMode}.`,
    };
  }
}
