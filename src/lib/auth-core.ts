import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { NextResponse } from 'next/server';

export const ADMIN_TOKEN_COOKIE_NAME = 'admin_session_token';
export const CUSTOMER_TOKEN_COOKIE_NAME = 'customer_session_token';
export const TOKEN_COOKIE_NAME = ADMIN_TOKEN_COOKIE_NAME;

export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('CRITICAL SECURITY ERROR: JWT_SECRET environment variable is missing in production.');
    }
    return 'dev-secret-key-for-local-testing-only-32-chars-minimum';
  }
  if (
    process.env.NODE_ENV === 'production' &&
    (secret.length < 32 ||
      secret.toLowerCase().includes('fallback') ||
      secret.toLowerCase().includes('change-in-production'))
  ) {
    throw new Error(
      'CRITICAL SECURITY ERROR: Insecure or too-short JWT_SECRET in production. Minimum 32 characters required.'
    );
  }
  return secret;
}

export interface AuthPayload {
  userId: string;
  email: string;
  role: 'ADMIN' | 'CUSTOMER';
  name?: string;
  tokenVersion?: number;
  jti?: string;
}

export type AdminPayload = AuthPayload;

export function signAuthToken(payload: AuthPayload): string {
  const payloadWithJti: AuthPayload = payload.jti
    ? payload
    : { ...payload, jti: crypto.randomUUID() };
  return jwt.sign(payloadWithJti, getJwtSecret(), { expiresIn: '7d' });
}

export function verifyAuthToken(token: string): AuthPayload | null {
  try {
    return jwt.verify(token, getJwtSecret()) as AuthPayload;
  } catch {
    return null;
  }
}

export function signAdminToken(payload: { userId: string; email: string; role: string }): string {
  return signAuthToken({
    userId: payload.userId,
    email: payload.email,
    role: (payload.role as 'ADMIN' | 'CUSTOMER') || 'ADMIN',
  });
}

export function verifyAdminToken(token: string): AdminPayload | null {
  const payload = verifyAuthToken(token);
  if (payload && payload.role === 'ADMIN') {
    return payload;
  }
  return null;
}

export function setSessionCookie(response: NextResponse, payload: AuthPayload): void {
  const token = signAuthToken(payload);
  const cookieName = payload.role === 'ADMIN' ? ADMIN_TOKEN_COOKIE_NAME : CUSTOMER_TOKEN_COOKIE_NAME;
  const isProduction = process.env.NODE_ENV === 'production';

  response.cookies.set({
    name: cookieName,
    value: token,
    httpOnly: true,
    secure: isProduction,
    sameSite: 'lax',
    path: '/',
    maxAge: 60 * 60 * 24 * 7, // 7 days
  });
}

export function clearSessionCookie(response: NextResponse, role: 'ADMIN' | 'CUSTOMER' | 'ALL' = 'ALL'): void {
  const cookieOptions = {
    value: '',
    expires: new Date(0),
    maxAge: 0,
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    path: '/',
  };

  if (role === 'ADMIN' || role === 'ALL') {
    response.cookies.set({ name: ADMIN_TOKEN_COOKIE_NAME, ...cookieOptions });
  }
  if (role === 'CUSTOMER' || role === 'ALL') {
    response.cookies.set({ name: CUSTOMER_TOKEN_COOKIE_NAME, ...cookieOptions });
  }
}
