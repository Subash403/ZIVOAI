import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { cookies } from 'next/headers';
import {
  ADMIN_TOKEN_COOKIE_NAME,
  CUSTOMER_TOKEN_COOKIE_NAME,
  TOKEN_COOKIE_NAME,
  getJwtSecret,
  signAuthToken,
  verifyAuthToken,
  signAdminToken,
  verifyAdminToken,
  setSessionCookie,
  clearSessionCookie,
  type AuthPayload,
  type AdminPayload,
} from './auth-core';

export {
  ADMIN_TOKEN_COOKIE_NAME,
  CUSTOMER_TOKEN_COOKIE_NAME,
  TOKEN_COOKIE_NAME,
  getJwtSecret,
  signAuthToken,
  verifyAuthToken,
  signAdminToken,
  verifyAdminToken,
  setSessionCookie,
  clearSessionCookie,
  type AuthPayload,
  type AdminPayload,
};

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function comparePassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

function extractCookieValue(cookieHeader: string, cookieName: string): string | null {
  if (!cookieHeader) return null;
  const escaped = cookieName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${escaped}=([^;]+)`));
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

const REVOKED_TOKENS_SETTING_KEY = 'auth:revoked_tokens';
const MAX_REVOKED_TOKEN_ENTRIES = 200;

interface RevokedTokenEntry {
  id: string;
  exp: number;
}

export async function revokeSingleSessionToken(jti?: string): Promise<void> {
  if (!jti) return;
  try {
    const { prisma } = await import('@/lib/prisma');
    const now = Date.now();
    const existing = await prisma.setting.findUnique({
      where: { key: REVOKED_TOKENS_SETTING_KEY },
      select: { value: true },
    });

    let entries: RevokedTokenEntry[] = [];
    if (existing?.value) {
      try {
        const parsed = JSON.parse(existing.value);
        if (Array.isArray(parsed)) {
          entries = parsed.filter(
            (item): item is RevokedTokenEntry =>
              Boolean(item && typeof item.id === 'string' && typeof item.exp === 'number' && item.exp > now)
          );
        }
      } catch {
        entries = [];
      }
    }

    if (!entries.some((item) => item.id === jti)) {
      entries.push({ id: jti, exp: now + 7 * 24 * 60 * 60 * 1000 });
    }
    if (entries.length > MAX_REVOKED_TOKEN_ENTRIES) {
      entries = entries.slice(entries.length - MAX_REVOKED_TOKEN_ENTRIES);
    }

    const serialized = JSON.stringify(entries);
    await prisma.setting.upsert({
      where: { key: REVOKED_TOKENS_SETTING_KEY },
      update: { value: serialized },
      create: { key: REVOKED_TOKENS_SETTING_KEY, value: serialized },
    });
  } catch {
    // Non-fatal fallback if database is unreachable during logout
  }
}

export async function isSingleSessionTokenRevoked(jti?: string): Promise<boolean> {
  if (!jti) return false;
  try {
    const { prisma } = await import('@/lib/prisma');
    const existing = await prisma.setting.findUnique({
      where: { key: REVOKED_TOKENS_SETTING_KEY },
      select: { value: true },
    });
    if (!existing?.value) return false;
    const parsed = JSON.parse(existing.value);
    if (!Array.isArray(parsed)) return false;
    const now = Date.now();
    return parsed.some(
      (item) => item && typeof item.id === 'string' && item.id === jti && typeof item.exp === 'number' && item.exp > now
    );
  } catch {
    return false;
  }
}

async function isSessionTokenVersionActive(
  payload: AuthPayload | null,
  requiredRole?: 'ADMIN' | 'CUSTOMER'
): Promise<boolean> {
  if (!payload) return false;
  if (requiredRole && payload.role !== requiredRole) return false;
  if (payload.jti && (await isSingleSessionTokenRevoked(payload.jti))) {
    return false;
  }
  // Synthetic tokens without tokenVersion (e.g., legacy or unit-test helper tokens) remain valid by signature.
  if (payload.tokenVersion === undefined) return true;

  try {
    const { prisma } = await import('@/lib/prisma');
    const dbUser = await prisma.user.findUnique({
      where: { id: payload.userId },
      select: { role: true, tokenVersion: true },
    });
    if (!dbUser) return false;
    if (requiredRole && dbUser.role !== requiredRole) return false;
    return dbUser.tokenVersion === payload.tokenVersion;
  } catch {
    return false;
  }
}

export interface SessionLookupOptions {
  checkRevocation?: boolean;
}

export async function getAdminSession(
  request?: Request,
  options: SessionLookupOptions = {}
): Promise<AdminPayload | null> {
  const checkRevocation = options.checkRevocation !== false;
  let payload: AdminPayload | null = null;

  if (request) {
    const cookieHeader = request.headers.get('cookie') || '';
    const adminCookie = extractCookieValue(cookieHeader, ADMIN_TOKEN_COOKIE_NAME);
    if (adminCookie) {
      payload = verifyAdminToken(adminCookie);
    } else {
      const authHeader = request.headers.get('authorization') || '';
      if (authHeader.startsWith('Bearer ')) {
        payload = verifyAdminToken(authHeader.slice(7));
      }
    }
  } else {
    try {
      const cookieStore = await cookies();
      const token = cookieStore.get(ADMIN_TOKEN_COOKIE_NAME)?.value;
      if (token) {
        payload = verifyAdminToken(token);
      }
    } catch {
      return null;
    }
  }

  if (!payload) return null;
  if (checkRevocation && !(await isSessionTokenVersionActive(payload, 'ADMIN'))) {
    return null;
  }
  return payload;
}

export async function getCustomerOnlySession(
  request?: Request,
  options: SessionLookupOptions = {}
): Promise<AuthPayload | null> {
  const checkRevocation = options.checkRevocation !== false;
  let payload: AuthPayload | null = null;

  if (request) {
    const cookieHeader = request.headers.get('cookie') || '';
    const customerCookie = extractCookieValue(cookieHeader, CUSTOMER_TOKEN_COOKIE_NAME);
    if (customerCookie) {
      const verified = verifyAuthToken(customerCookie);
      if (verified && verified.role === 'CUSTOMER') {
        payload = verified;
      }
    }
  } else {
    try {
      const cookieStore = await cookies();
      const customerToken = cookieStore.get(CUSTOMER_TOKEN_COOKIE_NAME)?.value;
      if (customerToken) {
        const verified = verifyAuthToken(customerToken);
        if (verified && verified.role === 'CUSTOMER') {
          payload = verified;
        }
      }
    } catch {
      return null;
    }
  }

  if (!payload) return null;
  if (checkRevocation && !(await isSessionTokenVersionActive(payload, 'CUSTOMER'))) {
    return null;
  }
  return payload;
}

export async function getCustomerSession(
  request?: Request,
  options: SessionLookupOptions = {}
): Promise<AuthPayload | null> {
  const checkRevocation = options.checkRevocation !== false;
  let payload: AuthPayload | null = null;

  if (request) {
    const cookieHeader = request.headers.get('cookie') || '';
    const customerCookie = extractCookieValue(cookieHeader, CUSTOMER_TOKEN_COOKIE_NAME);
    if (customerCookie) {
      payload = verifyAuthToken(customerCookie);
    }
    if (!payload) {
      const adminCookie = extractCookieValue(cookieHeader, ADMIN_TOKEN_COOKIE_NAME);
      if (adminCookie) {
        payload = verifyAuthToken(adminCookie);
      }
    }
    if (!payload) {
      const authHeader = request.headers.get('authorization') || '';
      if (authHeader.startsWith('Bearer ')) {
        payload = verifyAuthToken(authHeader.slice(7));
      }
    }
  } else {
    try {
      const cookieStore = await cookies();
      const customerToken = cookieStore.get(CUSTOMER_TOKEN_COOKIE_NAME)?.value;
      if (customerToken) {
        payload = verifyAuthToken(customerToken);
      }
      if (!payload) {
        const adminToken = cookieStore.get(ADMIN_TOKEN_COOKIE_NAME)?.value;
        if (adminToken) {
          payload = verifyAuthToken(adminToken);
        }
      }
    } catch {
      return null;
    }
  }

  if (!payload) return null;
  if (checkRevocation && !(await isSessionTokenVersionActive(payload))) {
    return null;
  }
  return payload;
}

export async function getAuthSession(
  request?: Request,
  options: SessionLookupOptions = {}
): Promise<AuthPayload | null> {
  return getCustomerSession(request, options);
}

export function hashSensitiveToken(rawToken: string): string {
  return crypto.createHmac('sha256', getJwtSecret()).update(`hash:${rawToken}`).digest('hex');
}

export function createReceiptToken(orderId: string): string {
  const secret = getJwtSecret();
  return crypto.createHmac('sha256', secret).update(`receipt:${orderId}`).digest('hex');
}

export function verifyReceiptToken(orderId: string, token: string): boolean {
  if (!orderId || !token) return false;
  try {
    const expected = createReceiptToken(orderId);
    const expectedBuffer = Buffer.from(expected, 'utf8');
    const tokenBuffer = Buffer.from(token, 'utf8');
    if (expectedBuffer.length !== tokenBuffer.length) {
      return false;
    }
    return crypto.timingSafeEqual(expectedBuffer, tokenBuffer);
  } catch {
    return false;
  }
}

export function createTimedReceiptToken(
  orderId: string,
  options: { expiresInMs?: number; version?: number } = {}
): string {
  const expiresAt = Date.now() + (options.expiresInMs ?? 7 * 24 * 60 * 60 * 1000);
  const version = options.version ?? 1;
  const nonce = crypto.randomBytes(12).toString('hex');
  const payload = `${orderId}.${version}.${expiresAt}.${nonce}`;
  const encoded = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getJwtSecret()).update(`timed-receipt:${encoded}`).digest('base64url');
  return `v2.${encoded}.${sig}`;
}

export function verifyTimedReceiptToken(
  orderId: string,
  token: string,
  expectedVersion?: number
): boolean {
  if (!orderId || !token || !token.startsWith('v2.')) return false;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const [, encoded, sig] = parts;
    const expectedSig = crypto
      .createHmac('sha256', getJwtSecret())
      .update(`timed-receipt:${encoded}`)
      .digest('base64url');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    const sigBuf = Buffer.from(sig, 'utf8');
    if (expectedBuf.length !== sigBuf.length || !crypto.timingSafeEqual(expectedBuf, sigBuf)) {
      return false;
    }
    const decoded = Buffer.from(encoded, 'base64url').toString('utf8');
    const [tokenOrderId, versionStr, expiresAtStr] = decoded.split('.');
    const version = Number(versionStr);
    const expiresAt = Number(expiresAtStr);
    if (tokenOrderId !== orderId) return false;
    if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) return false;
    if (expectedVersion !== undefined && version !== expectedVersion) return false;
    return true;
  } catch {
    return false;
  }
}

export function verifyAnyReceiptToken(
  orderId: string,
  token: string,
  expectedVersion?: number
): boolean {
  if (!orderId || !token) return false;
  if (token.startsWith('v2.')) {
    return verifyTimedReceiptToken(orderId, token, expectedVersion);
  }
  // Legacy unversioned v1 tokens are permitted ONLY when expectedVersion is unspecified or explicitly 1.
  // Incrementing receiptTokenVersion (e.g., to 2+) strictly revokes all legacy v1 tokens.
  if (expectedVersion !== undefined && expectedVersion !== 1) {
    return false;
  }
  return verifyReceiptToken(orderId, token);
}
