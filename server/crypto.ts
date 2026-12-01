import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import type { UserRole } from './types.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const MASTER_KEY_FILE = path.join(DATA_DIR, '.master.key');

function getOrCreateMasterKeyData(): { jwtSecret: string; encryptionKey: string } {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (fs.existsSync(MASTER_KEY_FILE)) {
      const content = fs.readFileSync(MASTER_KEY_FILE, 'utf8');
      const parsed = JSON.parse(content);
      if (parsed?.jwtSecret && parsed?.encryptionKey) {
        return parsed;
      }
    }
  } catch {}

  const jwtSecret = crypto.randomBytes(32).toString('hex');
  const encryptionKey = crypto.randomBytes(32).toString('hex');
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(MASTER_KEY_FILE, JSON.stringify({ jwtSecret, encryptionKey }, null, 2), 'utf8');
  } catch {}

  return { jwtSecret, encryptionKey };
}

const masterData = getOrCreateMasterKeyData();
const RUNTIME_JWT_SECRET = masterData.jwtSecret;
const RUNTIME_REFRESH_SECRET = crypto.randomBytes(32).toString('hex');
const RUNTIME_ENCRYPTION_KEY = Buffer.from(masterData.encryptionKey, 'hex');

function getJwtSecret(): string {
  return process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length >= 16
    ? process.env.JWT_SECRET.trim()
    : RUNTIME_JWT_SECRET;
}

function getRefreshSecret(): string {
  return process.env.JWT_REFRESH_SECRET && process.env.JWT_REFRESH_SECRET.trim().length >= 16
    ? process.env.JWT_REFRESH_SECRET.trim()
    : `${getJwtSecret()}:${RUNTIME_REFRESH_SECRET}`;
}

function getAesKey(): Buffer {
  const envKey = process.env.ENCRYPTION_KEY?.trim();
  if (envKey && envKey.length > 0) {
    return crypto.scryptSync(envKey, 'painelsync-aes-256-gcm-v1', 32);
  }
  return RUNTIME_ENCRYPTION_KEY;
}

export function encryptSecret(plaintext: string): string {
  if (!plaintext) return '';
  const key = getAesKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecret(payload: string): string {
  if (!payload) return '';
  const parts = payload.split(':');
  if (parts.length !== 3) return '';
  try {
    const key = getAesKey();
    const iv = Buffer.from(parts[0], 'base64');
    const authTag = Buffer.from(parts[1], 'base64');
    const ciphertext = Buffer.from(parts[2], 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    return '';
  }
}

export function maskSecret(encryptedPayload: string | undefined): string {
  if (!encryptedPayload) return '';
  return '••••••••';
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, originalHex] = parts;
  if (!salt || !originalHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const original = Buffer.from(originalHex, 'hex');
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

export interface AccessTokenPayload {
  sub: string;
  tenantId: string;
  role: UserRole;
  email: string;
  type: 'access';
}

export interface RefreshTokenPayload {
  sub: string;
  tenantId: string;
  type: 'refresh';
}

export function signAccessToken(user: {
  id: string;
  tenantId: string;
  role: UserRole;
  email: string;
}): string {
  const payload: AccessTokenPayload = {
    sub: user.id,
    tenantId: user.tenantId,
    role: user.role,
    email: user.email,
    type: 'access',
  };
  return jwt.sign(payload, getJwtSecret(), { expiresIn: '2h' });
}

export function signRefreshToken(user: { id: string; tenantId: string }): string {
  const payload: RefreshTokenPayload = {
    sub: user.id,
    tenantId: user.tenantId,
    type: 'refresh',
  };
  return jwt.sign(payload, getRefreshSecret(), { expiresIn: '7d' });
}

export function verifyAccessToken(token: string): AccessTokenPayload | null {
  try {
    const decoded = jwt.verify(token, getJwtSecret()) as AccessTokenPayload;
    if (decoded?.type !== 'access' || !decoded.sub || !decoded.tenantId) return null;
    return decoded;
  } catch {
    return null;
  }
}

export function verifyRefreshToken(token: string): RefreshTokenPayload | null {
  try {
    const decoded = jwt.verify(token, getRefreshSecret()) as RefreshTokenPayload;
    if (decoded?.type !== 'refresh' || !decoded.sub || !decoded.tenantId) return null;
    return decoded;
  } catch {
    return null;
  }
}

export function hashToken(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}
