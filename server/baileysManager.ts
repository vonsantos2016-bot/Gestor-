import fs from 'node:fs';
import path from 'node:path';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  type WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { logChatbotInteraction, processWhatsappChatbotMessage } from './chatbot.ts';
import { addIntegrationLog, ensureTenantWhatsappConfig, getDb, persistStore } from './store.ts';

export type BaileysConnectionStatus =
  | 'DISCONNECTED'
  | 'CONNECTING'
  | 'QR_READY'
  | 'CONNECTED'
  | 'ERROR';

export interface BaileysStatusSnapshot {
  tenantId: string;
  status: BaileysConnectionStatus;
  qrCodeDataUrl: string | null;
  pairingCode: string | null;
  phoneNumber: string | null;
  pushName: string | null;
  lastError: string | null;
  updatedAt: string;
}

interface TenantSessionRuntime {
  tenantId: string;
  socket: WASocket | null;
  status: BaileysConnectionStatus;
  qrCodeDataUrl: string | null;
  pairingCode: string | null;
  phoneNumber: string | null;
  pushName: string | null;
  lastError: string | null;
  manualClose: boolean;
  reconnectAttempts: number;
  reconnectTimer: NodeJS.Timeout | null;
  pairingPhoneTarget: string | null;
  updatedAt: string;
}

const BAILEYS_AUTH_ROOT = path.resolve(process.cwd(), 'data', 'baileys');
const silentLogger = pino({ level: 'silent' });
const runtimes = new Map<string, TenantSessionRuntime>();

function sanitizeTenantId(tenantId: string): string {
  const safe = String(tenantId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safe) {
    throw new Error('ID de tenant inválido para sessão Baileys.');
  }
  return safe;
}

function getTenantAuthDir(tenantId: string): string {
  const safe = sanitizeTenantId(tenantId);
  const resolved = path.resolve(BAILEYS_AUTH_ROOT, safe);
  if (!resolved.startsWith(BAILEYS_AUTH_ROOT + path.sep)) {
    throw new Error('Caminho de autenticação Baileys inválido.');
  }
  return resolved;
}

function getOrInitRuntime(tenantId: string): TenantSessionRuntime {
  let rt = runtimes.get(tenantId);
  if (!rt) {
    rt = {
      tenantId,
      socket: null,
      status: 'DISCONNECTED',
      qrCodeDataUrl: null,
      pairingCode: null,
      phoneNumber: null,
      pushName: null,
      lastError: null,
      manualClose: false,
      reconnectAttempts: 0,
      reconnectTimer: null,
      pairingPhoneTarget: null,
      updatedAt: new Date().toISOString(),
    };
    runtimes.set(tenantId, rt);
  }
  return rt;
}

function toSnapshot(rt: TenantSessionRuntime): BaileysStatusSnapshot {
  return {
    tenantId: rt.tenantId,
    status: rt.status,
    qrCodeDataUrl: rt.qrCodeDataUrl,
    pairingCode: rt.pairingCode,
    phoneNumber: rt.phoneNumber,
    pushName: rt.pushName,
    lastError: rt.lastError,
    updatedAt: rt.updatedAt,
  };
}

function clearAuthDirectory(tenantId: string): void {
  try {
    const dir = getTenantAuthDir(tenantId);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // ignore cleanup error
  }
}

export function getBaileysSessionStatus(tenantId: string): BaileysStatusSnapshot {
  return toSnapshot(getOrInitRuntime(tenantId));
}

export function isBaileysConnected(tenantId: string): boolean {
  const rt = runtimes.get(tenantId);
  return Boolean(rt && rt.status === 'CONNECTED' && rt.socket);
}

function hasRegisteredCreds(authDir: string): boolean {
  try {
    const credsPath = path.join(authDir, 'creds.json');
    if (!fs.existsSync(credsPath)) return false;
    const raw = fs.readFileSync(credsPath, 'utf8');
    const parsed = JSON.parse(raw) as { registered?: boolean; me?: { id?: string } };
    return Boolean(parsed?.registered || parsed?.me?.id);
  } catch {
    return false;
  }
}

export async function connectBaileysSession(
  tenantId: string,
  options?: { pairingPhone?: string; forceNew?: boolean },
): Promise<BaileysStatusSnapshot> {
  const rt = getOrInitRuntime(tenantId);

  if (rt.reconnectTimer) {
    clearTimeout(rt.reconnectTimer);
    rt.reconnectTimer = null;
  }

  const cleanPairingPhone =
    options?.pairingPhone !== undefined
      ? options.pairingPhone.replace(/\D/g, '')
      : null;

  if (options?.pairingPhone !== undefined && (!cleanPairingPhone || cleanPairingPhone.length < 10)) {
    throw new Error('Informe um número válido com DDI e DDD (apenas dígitos, ex: 5571999999999).');
  }

  if (rt.status === 'CONNECTED' && rt.socket && !options?.forceNew) {
    return toSnapshot(rt);
  }

  // Before starting a new pairing attempt, close any non-connected socket and wipe stale auth session
  if (options?.forceNew || (cleanPairingPhone && rt.status !== 'CONNECTED')) {
    await disconnectBaileysSession(tenantId, true);
  }

  if (cleanPairingPhone) {
    rt.pairingPhoneTarget = cleanPairingPhone;
  }

  if ((rt.status === 'CONNECTING' || rt.status === 'QR_READY') && rt.socket && !cleanPairingPhone) {
    return toSnapshot(rt);
  }

  rt.manualClose = false;
  rt.status = 'CONNECTING';
  rt.lastError = null;
  rt.qrCodeDataUrl = null;
  rt.pairingCode = null;
  rt.updatedAt = new Date().toISOString();

  const authDir = getTenantAuthDir(tenantId);
  if (cleanPairingPhone || (fs.existsSync(authDir) && !hasRegisteredCreds(authDir))) {
    clearAuthDirectory(tenantId);
  }
  fs.mkdirSync(authDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  let version: [number, number, number] | undefined;
  try {
    const verInfo = await fetchLatestBaileysVersion();
    version = verInfo.version;
  } catch {
    version = undefined;
  }

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger: silentLogger,
    browser: Browsers.ubuntu('Chrome'),
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: false,
    syncFullHistory: false,
  });

  rt.socket = sock;

  sock.ev.on('creds.update', () => {
    void saveCreds();
  });

  if (rt.pairingPhoneTarget && !sock.authState?.creds?.registered) {
    const targetNumber = rt.pairingPhoneTarget.replace(/\D/g, '');
    setTimeout(() => {
      if (
        rt.socket === sock &&
        !sock.authState?.creds?.registered &&
        targetNumber.length >= 10 &&
        !rt.pairingCode
      ) {
        sock
          .requestPairingCode(targetNumber)
          .then((code) => {
            rt.pairingCode = code;
            rt.lastError = null;
            rt.updatedAt = new Date().toISOString();
          })
          .catch((err) => {
            rt.lastError =
              err instanceof Error ? err.message : 'Falha ao gerar código de pareamento.';
            rt.updatedAt = new Date().toISOString();
          });
      }
    }, 3000);
  }

  sock.ev.on('connection.update', (update) => {
    void (async () => {
      if (rt.socket !== sock) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          rt.qrCodeDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
          rt.status = 'QR_READY';
          rt.lastError = null;
          rt.updatedAt = new Date().toISOString();
        } catch {
          rt.lastError = 'Falha ao renderizar imagem do QR Code.';
        }
      }

      if (connection === 'open') {
        rt.status = 'CONNECTED';
        rt.qrCodeDataUrl = null;
        rt.pairingCode = null;
        rt.pairingPhoneTarget = null;
        rt.lastError = null;
        rt.reconnectAttempts = 0;
        const rawUserId = sock.user?.id || '';
        rt.phoneNumber = rawUserId.split('@')[0].split(':')[0] || null;
        rt.pushName = sock.user?.name || null;
        rt.updatedAt = new Date().toISOString();

        const wpp = ensureTenantWhatsappConfig(tenantId);
        wpp.active = true;
        wpp.updatedAt = rt.updatedAt;
        persistStore();

        addIntegrationLog({
          tenantId,
          action: 'WHATSAPP_CONNECTED',
          engine: 'WHATSAPP_BAILEYS',
          status: 'SUCCESS',
          summary: `WhatsApp conectado via Baileys (${rt.phoneNumber || 'sessão ativa'}).`,
          durationMs: 50,
          sandbox: false,
          errorScreenshot: null,
          metadata: {
            phoneNumber: rt.phoneNumber,
            pushName: rt.pushName,
          },
        });
      }

      if (connection === 'close') {
        const statusCode = (
          lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
        )?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;

        rt.socket = null;
        rt.qrCodeDataUrl = null;
        rt.pairingCode = null;
        rt.updatedAt = new Date().toISOString();

        if (rt.manualClose || loggedOut) {
          rt.status = 'DISCONNECTED';
          rt.phoneNumber = null;
          rt.pushName = null;
          if (loggedOut) {
            clearAuthDirectory(tenantId);
            rt.lastError = 'Sessão desconectada no celular. Escaneie o QR Code novamente.';
          }
          const wpp = ensureTenantWhatsappConfig(tenantId);
          wpp.active = false;
          wpp.updatedAt = rt.updatedAt;
          persistStore();
          return;
        }

        if (rt.reconnectAttempts < 5) {
          rt.reconnectAttempts += 1;
          rt.status = 'CONNECTING';
          const delay = Math.min(15000, rt.reconnectAttempts * 2500);
          rt.reconnectTimer = setTimeout(() => {
            void connectBaileysSession(tenantId).catch(() => undefined);
          }, delay);
        } else {
          rt.status = 'ERROR';
          rt.lastError =
            (lastDisconnect?.error as Error | undefined)?.message ||
            'Não foi possível manter a conexão com o WhatsApp. Tente reconectar.';
        }
      }
    })();
  });

  sock.ev.on('messages.upsert', (upsert) => {
    void (async () => {
      if (upsert.type !== 'notify') return;
      const wpp = ensureTenantWhatsappConfig(tenantId);
      if (!wpp.active) return;

      for (const msg of upsert.messages) {
        if (!msg.key || msg.key.fromMe) continue;

        const replyJid = msg.key.remoteJid || '';
        const phoneSourceJid =
          (msg.key as { remoteJidAlt?: string }).remoteJidAlt || replyJid;

        if (
          !replyJid ||
          replyJid.includes('@g.us') ||
          replyJid === 'status@broadcast' ||
          replyJid.includes('@newsletter')
        ) {
          continue;
        }

        const m = msg.message;
        const incomingText =
          m?.conversation ||
          m?.extendedTextMessage?.text ||
          m?.imageMessage?.caption ||
          m?.videoMessage?.caption ||
          m?.buttonsResponseMessage?.selectedDisplayText ||
          m?.listResponseMessage?.title ||
          '';

        if (!incomingText.trim()) continue;

        const startedAt = Date.now();
        try {
          const result = await processWhatsappChatbotMessage({
            tenantId,
            remoteJid: phoneSourceJid,
            pushName: msg.pushName || undefined,
            incomingText,
          });

          if (result.ignored || !result.replyText) continue;

          await sock.sendMessage(replyJid, { text: result.replyText });

          logChatbotInteraction({
            tenantId,
            engine: 'WHATSAPP_BAILEYS',
            action: result.action || 'MENU',
            whatsappNormalized: result.whatsappNormalized || phoneSourceJid,
            customerName: result.customerName ?? null,
            delivered: true,
            durationMs: Date.now() - startedAt,
          });
        } catch (err) {
          addIntegrationLog({
            tenantId,
            action: 'WHATSAPP_BOT_ERROR',
            engine: 'WHATSAPP_BAILEYS',
            status: 'ERROR',
            summary: `Erro ao processar mensagem no chatbot Baileys: ${err instanceof Error ? err.message : 'erro desconhecido'}`,
            durationMs: Date.now() - startedAt,
            sandbox: false,
            errorScreenshot: null,
            metadata: { replyJid },
          });
        }
      }
    })();
  });

  return toSnapshot(rt);
}

export async function disconnectBaileysSession(
  tenantId: string,
  wipeAuth = true,
): Promise<BaileysStatusSnapshot> {
  const rt = getOrInitRuntime(tenantId);
  rt.manualClose = true;

  if (rt.reconnectTimer) {
    clearTimeout(rt.reconnectTimer);
    rt.reconnectTimer = null;
  }

  if (rt.socket) {
    const sock = rt.socket;
    rt.socket = null;
    try {
      if (wipeAuth) {
        await sock.logout().catch(() => undefined);
      }
      sock.end(undefined);
    } catch {
      // ignore close errors
    }
  }

  if (wipeAuth) {
    clearAuthDirectory(tenantId);
  }

  rt.status = 'DISCONNECTED';
  rt.qrCodeDataUrl = null;
  rt.pairingCode = null;
  rt.pairingPhoneTarget = null;
  rt.phoneNumber = null;
  rt.pushName = null;
  rt.lastError = null;
  rt.reconnectAttempts = 0;
  rt.updatedAt = new Date().toISOString();

  const wpp = ensureTenantWhatsappConfig(tenantId);
  wpp.active = false;
  wpp.updatedAt = rt.updatedAt;
  persistStore();

  return toSnapshot(rt);
}

export async function sendBaileysText(
  tenantId: string,
  toWhatsapp: string,
  text: string,
): Promise<{ delivered: boolean; reason: string }> {
  const rt = runtimes.get(tenantId);
  if (!rt || rt.status !== 'CONNECTED' || !rt.socket) {
    return {
      delivered: false,
      reason: 'WhatsApp (Baileys) não conectado. Escaneie o QR Code na aba Conectar WhatsApp.',
    };
  }

  const digits = String(toWhatsapp || '').replace(/\D/g, '');
  if (!digits || digits.length < 10) {
    return { delivered: false, reason: 'Número de WhatsApp inválido para envio.' };
  }

  try {
    let targetJid = `${digits}@s.whatsapp.net`;
    try {
      const checks = await rt.socket.onWhatsApp(digits);
      if (Array.isArray(checks) && checks[0]?.exists && checks[0]?.jid) {
        targetJid = checks[0].jid;
      }
    } catch {
      // keep fallback jid
    }

    await rt.socket.sendMessage(targetJid, { text });
    return { delivered: true, reason: 'Enviado via WhatsApp (Baileys).' };
  } catch (err) {
    return {
      delivered: false,
      reason: err instanceof Error ? err.message : 'Erro ao enviar mensagem via Baileys.',
    };
  }
}

export async function restoreBaileysSessions(): Promise<void> {
  try {
    if (!fs.existsSync(BAILEYS_AUTH_ROOT)) return;
    const db = getDb();
    const entries = fs.readdirSync(BAILEYS_AUTH_ROOT, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const tenantId = entry.name;
      const credsFile = path.join(BAILEYS_AUTH_ROOT, tenantId, 'creds.json');
      if (!fs.existsSync(credsFile)) continue;
      const tenantExists = db.tenants.some((t) => t.id === tenantId);
      if (!tenantExists) continue;
      void connectBaileysSession(tenantId).catch((err) => {
        console.error(`Failed to restore Baileys session for ${tenantId}:`, err);
      });
    }
  } catch (err) {
    console.error('Error scanning Baileys auth directory:', err);
  }
}
