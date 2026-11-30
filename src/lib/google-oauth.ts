import type { NextResponse } from 'next/server';

export const GOOGLE_STATE_COOKIE = 'google_oauth_state';
export const GOOGLE_STATE_COOKIE_PATH = '/api/auth/google';
export const GOOGLE_OAUTH_CALLBACK_PATH = '/api/auth/google/callback';
export const PRIMARY_PRODUCTION_ORIGIN = 'https://www.zivoai.in';

const APPROVED_PRODUCTION_HOSTS = new Set(['www.zivoai.in', 'zivoai.in']);
const LOCAL_DEV_HOSTS = new Set(['localhost', '127.0.0.1']);

function isApprovedProductionHost(hostname: string): boolean {
  return APPROVED_PRODUCTION_HOSTS.has(hostname.toLowerCase());
}

function isLocalDevHost(hostname: string): boolean {
  return LOCAL_DEV_HOSTS.has(hostname.toLowerCase());
}

export interface GoogleOAuthCredentials {
  clientId: string;
  clientSecret: string;
}

/**
 * Reads and trims server-only Google OAuth credentials from environment variables.
 * Never logs or exposes credentials. Returns null if either variable is unset or blank.
 */
export function getGoogleOAuthCredentials(): GoogleOAuthCredentials | null {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim() || '';
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || '';
  if (!clientId || !clientSecret) {
    return null;
  }
  return { clientId, clientSecret };
}

/**
 * Validates an explicit GOOGLE_OAUTH_REDIRECT_URI override.
 * Enforces exact callback path, HTTPS in production, and approved host allowlist.
 */
function validateExplicitRedirectUri(rawUri: string, isProduction: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    throw new Error('GOOGLE_OAUTH_REDIRECT_URI is not a valid URL.');
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('GOOGLE_OAUTH_REDIRECT_URI must not contain credentials, query parameters, or fragments.');
  }

  if (parsed.pathname !== GOOGLE_OAUTH_CALLBACK_PATH) {
    throw new Error(`GOOGLE_OAUTH_REDIRECT_URI path must be exactly ${GOOGLE_OAUTH_CALLBACK_PATH}.`);
  }

  const host = parsed.hostname.toLowerCase();

  if (isProduction) {
    if (parsed.protocol !== 'https:') {
      throw new Error('GOOGLE_OAUTH_REDIRECT_URI must use HTTPS in production.');
    }
    if (!isApprovedProductionHost(host)) {
      throw new Error('GOOGLE_OAUTH_REDIRECT_URI host is not an approved production domain.');
    }
    return `${parsed.origin}${GOOGLE_OAUTH_CALLBACK_PATH}`;
  }

  // Development/test: allow HTTPS on approved hosts or HTTP/HTTPS on localhost/127.0.0.1
  if (isLocalDevHost(host)) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('GOOGLE_OAUTH_REDIRECT_URI must use HTTP or HTTPS.');
    }
    return `${parsed.origin}${GOOGLE_OAUTH_CALLBACK_PATH}`;
  }

  if (parsed.protocol === 'https:' && isApprovedProductionHost(host)) {
    return `${parsed.origin}${GOOGLE_OAUTH_CALLBACK_PATH}`;
  }

  throw new Error('GOOGLE_OAUTH_REDIRECT_URI host is not trusted.');
}

/**
 * Resolves the canonical Google OAuth callback URL consistently for both
 * authorization initiation (/api/auth/google) and token exchange (/api/auth/google/callback).
 *
 * Security guarantees:
 * - Supports explicit GOOGLE_OAUTH_REDIRECT_URI override with strict validation.
 * - Never blindly trusts Host, X-Forwarded-Host, or X-Forwarded-Proto headers.
 * - In production, enforces HTTPS and restricts the callback to the approved production domain
 *   (defaulting to https://www.zivoai.in/api/auth/google/callback).
 */
export function resolveGoogleOAuthCallbackUrl(request: Request): string {
  const isProduction = process.env.NODE_ENV === 'production';
  const explicitOverride = process.env.GOOGLE_OAUTH_REDIRECT_URI?.trim();

  if (explicitOverride) {
    return validateExplicitRedirectUri(explicitOverride, isProduction);
  }

  if (isProduction) {
    return `${PRIMARY_PRODUCTION_ORIGIN}${GOOGLE_OAUTH_CALLBACK_PATH}`;
  }

  // Non-production (local development / automated tests):
  // Allow localhost/127.0.0.1 from request.url, otherwise fall back safely without trusting arbitrary external hosts.
  try {
    const parsed = new URL(request.url);
    const host = parsed.hostname.toLowerCase();
    if (isLocalDevHost(host) && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
      return `${parsed.origin}${GOOGLE_OAUTH_CALLBACK_PATH}`;
    }
    if (isApprovedProductionHost(host)) {
      return `https://${parsed.host}${GOOGLE_OAUTH_CALLBACK_PATH}`;
    }
  } catch {
    // Fall through to safe local fallback
  }

  return `http://localhost:3000${GOOGLE_OAUTH_CALLBACK_PATH}`;
}

/**
 * Resolves the safe base URL for internal app redirects (e.g., /login or / after callback)
 * without trusting spoofed forwarded host headers in production.
 */
export function resolveGoogleOAuthAppOrigin(request: Request): string {
  const callbackUrl = resolveGoogleOAuthCallbackUrl(request);
  return new URL(callbackUrl).origin;
}

/**
 * Clears the Google OAuth state cookie using the exact path it was created with (/api/auth/google).
 */
export function clearGoogleOAuthStateCookie(response: NextResponse): void {
  response.cookies.set({
    name: GOOGLE_STATE_COOKIE,
    value: '',
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: GOOGLE_STATE_COOKIE_PATH,
    maxAge: 0,
    expires: new Date(0),
  });
}

/**
 * Applies strict no-store cache headers to OAuth initiation and callback responses.
 */
export function applyOAuthNoStoreHeaders(response: NextResponse): NextResponse {
  response.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  response.headers.set('Pragma', 'no-cache');
  return response;
}
