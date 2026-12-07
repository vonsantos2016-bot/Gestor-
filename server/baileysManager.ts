import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  type WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import {
  extractJidPhoneDigits,
  isChatInAiSupportMode,
  logChatbotInteraction,
  processWhatsappChatbotMessage,
  resolveEffectiveAiConfig,
  whatsappNumbersMatch,
} from './chatbot.ts';
import { normalizeBrWhatsapp } from './nameExtractor.ts';
import { addIntegrationLog, ensureTenantWhatsappConfig, getDb, newId, persistStore } from './store.ts';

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
export const sentBotMessageIds = new Set<string>();
const MAX_BOT_IMAGE_BYTES = 8 * 1024 * 1024;

export interface BotDiagnosticEntry {
  id: string;
  at: string;
  remoteJid: string;
  resolvedPhone: string;
  textPreview: string;
  outcome: 'REPLIED' | 'IGNORED' | 'ERROR' | 'HANDOFF_PAUSE';
  reason: string;
}

const botDiagnostics = new Map<string, BotDiagnosticEntry[]>();

function recordBotDiagnostic(
  tenantId: string,
  entry: Omit<BotDiagnosticEntry, 'id' | 'at'>,
): void {
  const list = botDiagnostics.get(tenantId) || [];
  list.unshift({
    id: `diag_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    at: new Date().toISOString(),
    ...entry,
  });
  if (list.length > 30) {
    list.length = 30;
  }
  botDiagnostics.set(tenantId, list);
}

export function getBotDiagnostics(tenantId: string): BotDiagnosticEntry[] {
  return botDiagnostics.get(tenantId) || [];
}

export function unwrapBaileysMessageContent(rawMessage: any): any {
  let current = rawMessage;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth += 1) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
      continue;
    }
    if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message;
      continue;
    }
    if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message;
      continue;
    }
    if (current.viewOnceMessageV2Extension?.message) {
      current = current.viewOnceMessageV2Extension.message;
      continue;
    }
    if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
      continue;
    }
    if (current.deviceSentMessage?.message) {
      current = current.deviceSentMessage.message;
      continue;
    }
    if (current.associatedChildMessage?.message) {
      current = current.associatedChildMessage.message;
      continue;
    }
    if (current.editedMessage?.message?.protocolMessage?.editedMessage) {
      current = current.editedMessage.message.protocolMessage.editedMessage;
      continue;
    }
    if (current.editedMessage?.message) {
      current = current.editedMessage.message;
      continue;
    }
    break;
  }
  return current;
}

export function extractBaileysMessageContent(rawMessage: any): {
  text: string;
  imageMessage: any;
} {
  const m = unwrapBaileysMessageContent(rawMessage);
  if (!m || typeof m !== 'object') {
    return { text: '', imageMessage: undefined };
  }

  let interactiveText = '';
  if (m.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson) {
    try {
      const parsed = JSON.parse(m.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson);
      interactiveText = String(parsed?.id || parsed?.display_text || '').trim();
    } catch {
      // ignore malformed JSON
    }
  }

  const text = String(
    m.conversation ||
      m.extendedTextMessage?.text ||
      m.imageMessage?.caption ||
      m.videoMessage?.caption ||
      m.documentMessage?.caption ||
      m.buttonsResponseMessage?.selectedDisplayText ||
      m.buttonsResponseMessage?.selectedButtonId ||
      m.templateButtonReplyMessage?.selectedDisplayText ||
      m.templateButtonReplyMessage?.selectedId ||
      m.listResponseMessage?.title ||
      m.listResponseMessage?.singleSelectReply?.selectedRowId ||
      m.interactiveResponseMessage?.body?.text ||
      interactiveText ||
      '',
  );

  return {
    text,
    imageMessage: m.imageMessage,
  };
}

function generateBotMessageId(): string {
  const id = `BOT_${Date.now()}_${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
  sentBotMessageIds.add(id);
  if (sentBotMessageIds.size > 5000) {
    const oldest = sentBotMessageIds.values().next().value;
    if (oldest) sentBotMessageIds.delete(oldest);
  }
  return id;
}

function trackSentMessage(sent: unknown): void {
  const id = (sent as { key?: { id?: string } } | undefined)?.key?.id;
  if (!id) return;
  sentBotMessageIds.add(id);
  if (sentBotMessageIds.size > 5000) {
    const oldest = sentBotMessageIds.values().next().value;
    if (oldest) sentBotMessageIds.delete(oldest);
  }
}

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

export interface BaileysSessionListItem {
  tenantId: string;
  instanceName: string;
  status: BaileysConnectionStatus;
  phoneNumber: string | null;
  pushName: string | null;
}

export function listBaileysSessionsSnapshot(
  forTenantId?: string,
  includeAll = false,
): BaileysSessionListItem[] {
  const db = getDb();
  const targetTenants = includeAll
    ? db.tenants
    : db.tenants.filter((t) => !forTenantId || t.id === forTenantId);

  return targetTenants.map((tenant) => {
    const rt = getOrInitRuntime(tenant.id);
    const wpp = db.whatsappConfigs.find((w) => w.tenantId === tenant.id);
    return {
      tenantId: tenant.id,
      instanceName: wpp?.instanceName || 'atendimento-principal',
      status: rt.status,
      phoneNumber: rt.phoneNumber,
      pushName: rt.pushName,
    };
  });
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

export function parseSpintax(text: string): string {
  if (!text) return '';
  return text.replace(/\{([^}]+)\}/g, (match, group) => {
    const options = group.split('|');
    const selected = options[Math.floor(Math.random() * options.length)];
    return selected !== undefined ? selected : match;
  });
}

interface BotTask {
  run: () => Promise<void>;
}

const sessionQueues = new Map<string, { queue: BotTask[]; processing: boolean }>();

export function enqueueBotTask(tenantId: string, task: () => Promise<void>): Promise<void> {
  let entry = sessionQueues.get(tenantId);
  if (!entry) {
    entry = { queue: [], processing: false };
    sessionQueues.set(tenantId, entry);
  }
  entry.queue.push({ run: task });
  if (!entry.processing) {
    void processQueue(tenantId);
  }
  return Promise.resolve();
}

export function enqueueBotTaskWithResult<T>(
  tenantId: string,
  task: () => Promise<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let entry = sessionQueues.get(tenantId);
    if (!entry) {
      entry = { queue: [], processing: false };
      sessionQueues.set(tenantId, entry);
    }
    entry.queue.push({
      run: async () => {
        try {
          const result = await task();
          resolve(result);
        } catch (err) {
          reject(err);
        }
      },
    });
    if (!entry.processing) {
      void processQueue(tenantId);
    }
  });
}

const QUEUE_TASK_TIMEOUT_MS = 65000;

async function processQueue(tenantId: string) {
  const entry = sessionQueues.get(tenantId);
  if (!entry || entry.processing) return;
  entry.processing = true;

  try {
    while (entry.queue.length > 0) {
      const nextTask = entry.queue.shift();
      if (nextTask) {
        let timeoutHandle: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            nextTask.run(),
            new Promise<void>((_, reject) => {
              timeoutHandle = setTimeout(() => {
                reject(new Error('Timeout na fila de atendimento WhatsApp (65s)'));
              }, QUEUE_TASK_TIMEOUT_MS);
            }),
          ]);
        } catch (err) {
          console.error('Error processing chatbot task in queue:', err);
        } finally {
          if (timeoutHandle) clearTimeout(timeoutHandle);
        }
        const breathingMs = Math.floor(2000 + Math.random() * 2000);
        await new Promise((r) => setTimeout(r, breathingMs));
      }
    }
  } finally {
    entry.processing = false;
    if (entry.queue.length > 0) {
      void processQueue(tenantId);
    }
  }
}

export function isBotQueueBusy(tenantId: string): boolean {
  const entry = sessionQueues.get(tenantId);
  return Boolean(entry && (entry.processing || entry.queue.length > 0));
}

export async function sendBaileysCampaignMessage(params: {
  sessionTenantId: string;
  toWhatsapp: string;
  text: string;
  imageUrl?: string;
}): Promise<{ delivered: boolean; reason: string }> {
  const rt = runtimes.get(params.sessionTenantId);
  if (!rt || rt.status !== 'CONNECTED' || !rt.socket) {
    return { delivered: false, reason: 'Sessão Baileys desconectada.' };
  }

  const digits = String(params.toWhatsapp || '').replace(/\D/g, '');
  if (!digits || digits.length < 8) {
    return { delivered: false, reason: 'Telefone inválido.' };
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

    await rt.socket.presenceSubscribe(targetJid).catch(() => undefined);
    await rt.socket.sendPresenceUpdate('composing', targetJid).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 1800 + Math.floor(Math.random() * 1200)));

    const botMsgId = generateBotMessageId();
    const imgUrl = (params.imageUrl || '').trim();
    let sent: unknown;
    if (imgUrl && (imgUrl.startsWith('https://') || imgUrl.startsWith('http://'))) {
      sent = await rt.socket.sendMessage(
        targetJid,
        { image: { url: imgUrl }, caption: params.text },
        { messageId: botMsgId },
      );
    } else {
      sent = await rt.socket.sendMessage(
        targetJid,
        { text: params.text },
        { messageId: botMsgId },
      );
    }
    trackSentMessage(sent);
    await rt.socket.sendPresenceUpdate('paused', targetJid).catch(() => undefined);
    return { delivered: true, reason: 'Enviado com sucesso.' };
  } catch (err) {
    return {
      delivered: false,
      reason: err instanceof Error ? err.message : 'Erro ao enviar campanha via Baileys.',
    };
  }
}

export interface HumanizedResponseParams {
  sock: WASocket;
  remoteJid: string;
  msgKey?: any;
  text?: string;
  mediaType?: 'text' | 'image' | 'audio';
  mediaUrl?: string;
  antiBanLevel?: 'MODERATE' | 'REINFORCED' | 'MAX_SECURITY';
}

async function safeSendPresenceUpdate(
  sock: WASocket,
  type: 'composing' | 'recording' | 'paused',
  jid: string,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      sock.sendPresenceUpdate(type, jid),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1800);
      }),
    ]);
  } catch {
    // ignore transient presence errors (e.g. @lid JIDs)
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function enviarRespostaHumanizada(params: HumanizedResponseParams): Promise<void> {
  const { sock, remoteJid, msgKey, text, mediaType = 'text', mediaUrl, antiBanLevel = 'REINFORCED' } = params;

  if (msgKey) {
    try {
      await Promise.race([
        sock.readMessages([msgKey]),
        new Promise<void>((resolve) => setTimeout(resolve, 1500)),
      ]);
    } catch {
      // ignore
    }
  }

  let speedMultiplier = 1.0;
  if (antiBanLevel === 'MODERATE') speedMultiplier = 0.7;
  if (antiBanLevel === 'MAX_SECURITY') speedMultiplier = 1.4;

  const readingDelayMs = Math.floor((2000 + Math.random() * 2500) * speedMultiplier);
  await new Promise((r) => setTimeout(r, readingDelayMs));

  const parsedText = parseSpintax(text || '');

  if (mediaType === 'audio' || mediaUrl?.match(/\.(mp3|ogg|wav|m4a)$/i)) {
    const recordingMs = Math.floor((4000 + Math.random() * 5000) * speedMultiplier);
    await safeSendPresenceUpdate(sock, 'recording', remoteJid);
    await new Promise((r) => setTimeout(r, recordingMs));
    await safeSendPresenceUpdate(sock, 'paused', remoteJid);

    if (mediaUrl) {
      try {
        const botMsgId = generateBotMessageId();
        const sent = await sock.sendMessage(
          remoteJid,
          {
            audio: { url: mediaUrl },
            mimetype: 'audio/mp4',
            ptt: true,
          },
          { messageId: botMsgId },
        );
        trackSentMessage(sent);
        return;
      } catch (err) {
        console.error('Failed to send audio PTT from URL:', err);
      }
    }
    if (parsedText) {
      await safeSendPresenceUpdate(sock, 'composing', remoteJid);
      const typingMs = Math.min(14000, Math.max(2500, parsedText.length * 60 * speedMultiplier));
      await new Promise((r) => setTimeout(r, typingMs));
      await safeSendPresenceUpdate(sock, 'paused', remoteJid);
      const botMsgId = generateBotMessageId();
      const sent = await sock.sendMessage(remoteJid, { text: parsedText }, { messageId: botMsgId });
      trackSentMessage(sent);
    }
    return;
  }

  if (mediaType === 'image' || mediaUrl?.match(/\.(jpg|jpeg|png|webp)$/i)) {
    const compMs = Math.floor((2500 + Math.random() * 2500) * speedMultiplier);
    await safeSendPresenceUpdate(sock, 'composing', remoteJid);
    await new Promise((r) => setTimeout(r, compMs));
    await safeSendPresenceUpdate(sock, 'paused', remoteJid);

    if (mediaUrl) {
      try {
        const botMsgId = generateBotMessageId();
        const sent = await sock.sendMessage(
          remoteJid,
          {
            image: { url: mediaUrl },
            caption: parsedText,
          },
          { messageId: botMsgId },
        );
        trackSentMessage(sent);
        return;
      } catch (err) {
        console.error('Failed to send image from URL:', err);
      }
    }
  }

  const charCount = parsedText.length || 10;
  const speedPerChar = 50 + Math.random() * 25;
  const typingMs = Math.min(14000, Math.max(2500, charCount * speedPerChar * speedMultiplier));

  await safeSendPresenceUpdate(sock, 'composing', remoteJid);
  await new Promise((r) => setTimeout(r, typingMs));
  await safeSendPresenceUpdate(sock, 'paused', remoteJid);

  const botMsgId = generateBotMessageId();
  const sent = await sock.sendMessage(remoteJid, { text: parsedText }, { messageId: botMsgId });
  trackSentMessage(sent);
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
    void handleBaileysMessagesUpsert({
      tenantId,
      rt,
      sock,
      upsert,
    });
  });

  return toSnapshot(rt);
}

async function resolvePhoneSourceJid(sock: WASocket, msgKey: any): Promise<string> {
  const replyJid = String(msgKey?.remoteJid || '');
  const alt =
    String(msgKey?.remoteJidAlt || '').trim() ||
    String(msgKey?.senderPn || '').trim() ||
    String(msgKey?.participantAlt || '').trim();
  if (alt && !alt.endsWith('@lid')) {
    return alt;
  }
  if (replyJid.endsWith('@lid')) {
    try {
      const lidMapping = (sock as any)?.signalRepository?.lidMapping;
      if (lidMapping && typeof lidMapping.getPNForLID === 'function') {
        let timer: NodeJS.Timeout | undefined;
        const mappedPn = await Promise.race([
          lidMapping.getPNForLID(replyJid),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), 1200);
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });
        if (typeof mappedPn === 'string' && mappedPn.trim() && !mappedPn.endsWith('@lid')) {
          return mappedPn.trim();
        }
      }
    } catch {
      // ignore lid lookup failure
    }
  }
  return alt || replyJid;
}

export async function handleBaileysMessagesUpsert(params: {
  tenantId: string;
  rt?: TenantSessionRuntime;
  sock: WASocket;
  upsert: { type?: string; messages: any[] };
}): Promise<void> {
  const { tenantId, sock, upsert } = params;
  const rt = params.rt || getOrInitRuntime(tenantId);
  if (upsert.type !== 'notify') return;
  const wpp = ensureTenantWhatsappConfig(tenantId);
  if (!wpp.active) {
    recordBotDiagnostic(tenantId, {
      remoteJid: '-',
      resolvedPhone: '-',
      textPreview: '',
      outcome: 'IGNORED',
      reason: 'WHATSAPP_INACTIVE: Canal WhatsApp (wpp.active) está desativado.',
    });
    return;
  }

  const queuedTasks: Promise<void>[] = [];

  for (const msg of upsert.messages || []) {
    if (!msg?.key) continue;
    const msgId = String(msg.key.id || '');
    const replyJid = msg.key.remoteJid || '';
    const phoneSourceJid = await resolvePhoneSourceJid(sock, msg.key);

    if (msg.key.fromMe) {
      // Echo de mensagem enviada pelo próprio bot: ignora silenciosamente sem criar pausa
      if (msgId && (sentBotMessageIds.has(msgId) || msgId.startsWith('BOT_'))) {
        continue;
      }

      if (
        !replyJid ||
        replyJid.includes('@g.us') ||
        replyJid === 'status@broadcast' ||
        replyJid.includes('@newsletter')
      ) {
        continue;
      }

      // Priority Zero anti-loop: mensagem manual do dono (fromMe=true) NUNCA é respondida pelo bot
      // e ativa pausa automática de 2h (humanHandoffUntil) para o contato atendido.
      const ownLidBase = String(sock.user?.lid || '').split('@')[0].split(':')[0];
      const sockUserDigits = extractJidPhoneDigits(sock.user?.id);
      const connectedOwnerPhone = rt.phoneNumber || sockUserDigits || null;
      const replyJidBase = replyJid.split('@')[0].split(':')[0];
      const targetPhoneDigits = extractJidPhoneDigits(phoneSourceJid);
      const isSelfChat = Boolean(
        (ownLidBase && replyJid.endsWith('@lid') && replyJidBase === ownLidBase) ||
          (connectedOwnerPhone &&
            targetPhoneDigits &&
            whatsappNumbersMatch(targetPhoneDigits, connectedOwnerPhone)),
      );
      const isUnmappedLid = phoneSourceJid.endsWith('@lid');

      if (!isSelfChat && !isUnmappedLid && targetPhoneDigits.length >= 10) {
        const whatsappNormalized = normalizeBrWhatsapp(targetPhoneDigits);
        if (whatsappNormalized) {
          const db = getDb();
          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          const handoffUntilIso = new Date(nowMs + 2 * 60 * 60 * 1000).toISOString();
          let session = db.whatsappBotSessions.find(
            (s) =>
              s.tenantId === tenantId &&
              whatsappNumbersMatch(s.whatsappNormalized, whatsappNormalized),
          );
          if (!session) {
            session = {
              id: newId('bot'),
              tenantId,
              whatsappNormalized,
              pausedUntil: null,
              humanHandoffUntil: handoffUntilIso,
              lastTestCreatedAt: null,
              sessionClosedAt: null,
              lastInteractionAt: nowIso,
              aiSupportMode: false,
              aiHistory: [],
            };
            db.whatsappBotSessions.push(session);
          } else {
            session.humanHandoffUntil = handoffUntilIso;
            session.lastInteractionAt = nowIso;
          }
          persistStore();
          recordBotDiagnostic(tenantId, {
            remoteJid: replyJid,
            resolvedPhone: whatsappNormalized,
            textPreview: '(Mensagem manual do dono)',
            outcome: 'HANDOFF_PAUSE',
            reason: 'FROM_ME_HANDOFF: Pausa automática de 2h ativada após resposta manual.',
          });
        }
      }
      continue;
    }

    if (msgId && sentBotMessageIds.has(msgId)) {
      continue;
    }

    if (
      !replyJid ||
      replyJid.includes('@g.us') ||
      replyJid === 'status@broadcast' ||
      replyJid.includes('@newsletter')
    ) {
      continue;
    }

    const sockUserDigits = extractJidPhoneDigits(sock.user?.id);
    const connectedOwnerPhone = rt.phoneNumber || sockUserDigits || null;
    const participantJid =
      msg.key.participant ||
      (msg.key as { participantAlt?: string }).participantAlt ||
      null;
    const isFromMeSelfChat = false;
    const effectiveRemoteJid = phoneSourceJid;

    const extracted = extractBaileysMessageContent(msg.message);
    const incomingText = extracted.text;
    const unwrappedImageMsg = extracted.imageMessage;

    const aiActiveOnSession = Boolean(
      resolveEffectiveAiConfig(tenantId, connectedOwnerPhone, sock.user?.id),
    );
    const chatInAiMode =
      wpp.botEnabled !== false &&
      aiActiveOnSession &&
      isChatInAiSupportMode(tenantId, effectiveRemoteJid);
    const hasImage = Boolean(unwrappedImageMsg);

    const trimmedIncoming = incomingText.trim().toLowerCase();
    if (wpp.botEnabled !== false && !chatInAiMode && !msg.key.fromMe && trimmedIncoming) {
      const db = getDb();
      const cleanPhone = extractJidPhoneDigits(effectiveRemoteJid) || effectiveRemoteJid.replace(/\D/g, '');

      const hasPendingBillingCustomer = db.customers.some(
        (c) =>
          c.tenantId === tenantId &&
          !c.deletedAt &&
          whatsappNumbersMatch(c.whatsapp, cleanPhone) &&
          db.invoices.some(
            (inv) => inv.customerId === c.id && inv.whatsappSent && inv.status === 'PENDING',
          ),
      );

      if ((trimmedIncoming === 'sair' || trimmedIncoming === 'parar') && !hasPendingBillingCustomer) {
        if (!db.contactOptOuts) db.contactOptOuts = [];
        if (!db.contactOptOuts.some((o) => o.tenantId === tenantId && whatsappNumbersMatch(o.telefone, cleanPhone))) {
          db.contactOptOuts.push({
            tenantId,
            telefone: cleanPhone,
            createdAt: new Date().toISOString(),
          });
        }
        if (db.campaignRecipients) {
          for (const r of db.campaignRecipients) {
            if (r.tenantId === tenantId && whatsappNumbersMatch(r.telefone, cleanPhone)) {
              r.status = 'opt_out';
            }
          }
        }
        persistStore();
        const botMsgId = generateBotMessageId();
        const sent = await sock
          .sendMessage(
            replyJid,
            {
              text: 'Tudo certo! Você foi removido da nossa lista de promoções e não receberá mais campanhas.',
            },
            { messageId: botMsgId },
          )
          .catch(() => undefined);
        trackSentMessage(sent);
        recordBotDiagnostic(tenantId, {
          remoteJid: replyJid,
          resolvedPhone: cleanPhone,
          textPreview: incomingText.slice(0, 60),
          outcome: 'REPLIED',
          reason: 'CAMPAIGN_OPT_OUT',
        });
        continue;
      }

      if (
        db.campaigns &&
        db.campaignRecipients &&
        !/^(?:(?:op[çc][aã]o|opc|n[uú]mero|num)\s*)?(1|2|3|5|0|9)[\s\p{P}\p{S}\p{M}]*$/iu.test(
          trimmedIncoming,
        )
      ) {
        const recentThresholdMs = Date.now() - 14 * 24 * 60 * 60 * 1000;
        const eligibleCampaigns = db.campaigns.filter(
          (c) =>
            c.tenantId === tenantId &&
            (c.status === 'rodando' || c.status === 'concluida') &&
            Boolean(c.palavraChaveResposta?.trim()),
        );
        let handledCampaignReply = false;
        for (const camp of eligibleCampaigns) {
          if (trimmedIncoming === camp.palavraChaveResposta.trim().toLowerCase()) {
            const recipient = db.campaignRecipients.find(
              (r) =>
                r.campanhaId === camp.id &&
                whatsappNumbersMatch(r.telefone, cleanPhone) &&
                r.status === 'enviado' &&
                (!r.enviadoEm || new Date(r.enviadoEm).getTime() >= recentThresholdMs),
            );
            if (recipient) {
              recipient.status = 'respondeu';
              recipient.respondeuEm = new Date().toISOString();
              persistStore();

              const autoReply =
                camp.mensagemRespostaAutomatica?.trim() ||
                'Obrigado por responder! Recebemos sua mensagem com sucesso.';
              const botMsgId = generateBotMessageId();
              const sent = await sock
                .sendMessage(replyJid, { text: autoReply }, { messageId: botMsgId })
                .catch(() => undefined);
              trackSentMessage(sent);
              recordBotDiagnostic(tenantId, {
                remoteJid: replyJid,
                resolvedPhone: cleanPhone,
                textPreview: incomingText.slice(0, 60),
                outcome: 'REPLIED',
                reason: 'CAMPAIGN_KEYWORD_REPLY',
              });
              handledCampaignReply = true;
              break;
            }
          }
        }
        if (handledCampaignReply) {
          continue;
        }
      }
    }

    if (!incomingText.trim() && !(hasImage && chatInAiMode)) continue;

    const startedAt = Date.now();
    const imageMimeType = unwrappedImageMsg?.mimetype || 'image/jpeg';

    const taskPromise = enqueueBotTaskWithResult(tenantId, async () => {
      let imageBuffer: Buffer | undefined;
      try {
        if (hasImage && chatInAiMode) {
          try {
            const downloaded = await downloadMediaMessage(
              msg,
              'buffer',
              {},
              {
                logger: silentLogger as any,
                reuploadRequest: sock.updateMediaMessage,
              },
            );
            if (Buffer.isBuffer(downloaded) && downloaded.length > 0 && downloaded.length <= MAX_BOT_IMAGE_BYTES) {
              imageBuffer = downloaded;
            }
          } catch (dlErr) {
            console.error('Failed to download image into RAM for AI support:', dlErr);
          }
        }

        const result = await processWhatsappChatbotMessage({
          tenantId,
          remoteJid: effectiveRemoteJid,
          pushName: msg.pushName || undefined,
          incomingText,
          connectedPhoneNumber: connectedOwnerPhone,
          sockUserId: sock.user?.id || null,
          participant: participantJid,
          fromMe: Boolean(msg.key.fromMe),
          isFromMeSelfChat,
          imageBuffer,
          imageMimeType,
        });
        imageBuffer = undefined;

        if (result.ignored || !result.replyText) {
          recordBotDiagnostic(tenantId, {
            remoteJid: replyJid,
            resolvedPhone: result.whatsappNormalized || extractJidPhoneDigits(effectiveRemoteJid),
            textPreview: incomingText.slice(0, 60),
            outcome: 'IGNORED',
            reason: result.reason || 'IGNORED',
          });
          return;
        }

        await enviarRespostaHumanizada({
          sock,
          remoteJid: replyJid,
          msgKey: msg.key,
          text: result.replyText,
          mediaType: result.mediaType || 'text',
          mediaUrl: result.mediaUrl || undefined,
          antiBanLevel: wpp.antiBanLevel || 'REINFORCED',
        });

        recordBotDiagnostic(tenantId, {
          remoteJid: replyJid,
          resolvedPhone: result.whatsappNormalized || extractJidPhoneDigits(effectiveRemoteJid),
          textPreview: incomingText.slice(0, 60),
          outcome: 'REPLIED',
          reason: result.action || 'MENU',
        });

        logChatbotInteraction({
          tenantId,
          engine: 'WHATSAPP_BAILEYS',
          action: result.action || 'MENU',
          whatsappNormalized: result.whatsappNormalized || effectiveRemoteJid,
          customerName: result.customerName ?? null,
          delivered: true,
          durationMs: Date.now() - startedAt,
        });
      } catch (err) {
        imageBuffer = undefined;
        const errMsg = err instanceof Error ? err.message : 'erro desconhecido';
        recordBotDiagnostic(tenantId, {
          remoteJid: replyJid,
          resolvedPhone: extractJidPhoneDigits(effectiveRemoteJid),
          textPreview: incomingText.slice(0, 60),
          outcome: 'ERROR',
          reason: errMsg,
        });
        addIntegrationLog({
          tenantId,
          action: 'WHATSAPP_BOT_ERROR',
          engine: 'WHATSAPP_BAILEYS',
          status: 'ERROR',
          summary: `Erro ao processar mensagem no chatbot Baileys: ${errMsg}`,
          durationMs: Date.now() - startedAt,
          sandbox: false,
          errorScreenshot: null,
          metadata: { replyJid, effectiveRemoteJid },
        });
      }
    }).catch(() => undefined);

    queuedTasks.push(taskPromise);
  }

  if (queuedTasks.length > 0) {
    await Promise.all(queuedTasks);
  }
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
  antiBanLevel: 'MODERATE' | 'REINFORCED' | 'MAX_SECURITY' = 'REINFORCED',
  mediaOptions?: {
    mediaType?: 'text' | 'image' | 'audio';
    mediaUrl?: string;
    spintax?: boolean;
  },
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

  return enqueueBotTaskWithResult(tenantId, async () => {
    const currentRt = runtimes.get(tenantId);
    if (!currentRt || currentRt.status !== 'CONNECTED' || !currentRt.socket) {
      return {
        delivered: false,
        reason: 'WhatsApp (Baileys) desconectou antes do disparo na fila anti-banimento.',
      };
    }

    try {
      let targetJid = `${digits}@s.whatsapp.net`;
      try {
        const checks = await currentRt.socket.onWhatsApp(digits);
        if (Array.isArray(checks) && checks[0]?.exists && checks[0]?.jid) {
          targetJid = checks[0].jid;
        }
      } catch {
        // keep fallback jid
      }

      const finalText = mediaOptions?.spintax ? parseSpintax(text) : text;
      const mediaType = mediaOptions?.mediaType || 'text';
      const mediaUrl = mediaOptions?.mediaUrl?.trim() || '';

      if (mediaUrl && (mediaType === 'audio' || mediaUrl.match(/\.(mp3|ogg|wav|m4a)$/i))) {
        try {
          await currentRt.socket.sendPresenceUpdate('recording', targetJid).catch(() => undefined);
          const recordingDelay =
            antiBanLevel === 'MAX_SECURITY'
              ? 4000
              : antiBanLevel === 'MODERATE'
                ? 1500
                : 2500;
          await new Promise((r) => setTimeout(r, recordingDelay));
          await currentRt.socket.sendPresenceUpdate('paused', targetJid).catch(() => undefined);

          const botMsgId = generateBotMessageId();
          const sentAudio = await currentRt.socket.sendMessage(
            targetJid,
            { audio: { url: mediaUrl }, mimetype: 'audio/mp4', ptt: true },
            { messageId: botMsgId },
          );
          trackSentMessage(sentAudio);
          return { delivered: true, reason: 'Enviado via fila anti-banimento WhatsApp (Baileys).' };
        } catch (mediaErr) {
          console.error('Failed to send audio PTT via sendBaileysText, falling back to text:', mediaErr);
        }
      }

      try {
        await currentRt.socket.sendPresenceUpdate('composing', targetJid);
      } catch {
        // ignore presence error
      }

      const [minMs, maxMs] =
        antiBanLevel === 'MAX_SECURITY'
          ? [2500, 4500]
          : antiBanLevel === 'MODERATE'
            ? [800, 1500]
            : [1500, 3000];
      const typingDelay = Math.floor(minMs + Math.random() * (maxMs - minMs));
      await new Promise((r) => setTimeout(r, typingDelay));

      try {
        await currentRt.socket.sendPresenceUpdate('paused', targetJid);
      } catch {
        // ignore presence error
      }

      if (mediaUrl && (mediaType === 'image' || mediaUrl.match(/\.(jpg|jpeg|png|webp)$/i))) {
        try {
          const botMsgId = generateBotMessageId();
          const sentImg = await currentRt.socket.sendMessage(
            targetJid,
            { image: { url: mediaUrl }, caption: finalText },
            { messageId: botMsgId },
          );
          trackSentMessage(sentImg);
          return { delivered: true, reason: 'Enviado via fila anti-banimento WhatsApp (Baileys).' };
        } catch (mediaErr) {
          console.error('Failed to send image via sendBaileysText, falling back to text:', mediaErr);
        }
      }

      const botMsgId = generateBotMessageId();
      const sent = await currentRt.socket.sendMessage(targetJid, { text: finalText }, { messageId: botMsgId });
      trackSentMessage(sent);
      return { delivered: true, reason: 'Enviado via fila anti-banimento WhatsApp (Baileys).' };
    } catch (err) {
      return {
        delivered: false,
        reason: err instanceof Error ? err.message : 'Erro ao enviar mensagem via Baileys.',
      };
    }
  });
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
