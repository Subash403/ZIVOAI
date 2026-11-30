import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { prisma } from '@/lib/prisma';
import { signAuthToken, CUSTOMER_TOKEN_COOKIE_NAME } from '@/lib/auth';
import { resolveSafeCustomerRedirect } from '@/lib/auth-redirect';
import {
  applyOAuthNoStoreHeaders,
  clearGoogleOAuthStateCookie,
  getGoogleOAuthCredentials,
  GOOGLE_STATE_COOKIE,
  PRIMARY_PRODUCTION_ORIGIN,
  resolveGoogleOAuthAppOrigin,
  resolveGoogleOAuthCallbackUrl,
} from '@/lib/google-oauth';

interface GoogleTokenResponse {
  access_token?: string;
  id_token?: string;
  error?: string;
}

interface GoogleUserInfo {
  sub: string;
  name?: string;
  email: string;
  picture?: string;
  email_verified?: boolean;
}

function redirectAndClearState(pathWithQuery: string, baseOrigin: string): NextResponse {
  const response = NextResponse.redirect(new URL(pathWithQuery, baseOrigin));
  clearGoogleOAuthStateCookie(response);
  return applyOAuthNoStoreHeaders(response);
}

function readCookieFromHeader(cookieHeader: string | null, name: string): string {
  if (!cookieHeader) return '';
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return '';
}

async function getExpectedOAuthState(request: Request): Promise<string> {
  try {
    const cookieStore = await cookies();
    const fromStore = cookieStore.get(GOOGLE_STATE_COOKIE)?.value;
    if (fromStore) return fromStore;
  } catch {
    // Fallback to raw Cookie header when invoked directly outside Next.js AsyncLocalStorage (e.g., unit tests)
  }
  return readCookieFromHeader(request.headers.get('cookie'), GOOGLE_STATE_COOKIE);
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const code = searchParams.get('code');
  const error = searchParams.get('error');
  const stateRaw = searchParams.get('state');

  let redirectUri: string;
  let appOrigin: string;
  try {
    redirectUri = resolveGoogleOAuthCallbackUrl(request);
    appOrigin = resolveGoogleOAuthAppOrigin(request);
  } catch (err: unknown) {
    console.error(
      'Invalid Google OAuth callback configuration:',
      err instanceof Error ? err.message : 'unknown'
    );
    const fallbackOrigin =
      process.env.NODE_ENV === 'production' ? PRIMARY_PRODUCTION_ORIGIN : new URL(request.url).origin;
    return redirectAndClearState('/login?error=oauth_configuration_missing', fallbackOrigin);
  }

  const expectedState = await getExpectedOAuthState(request);
  if (!stateRaw || !expectedState || stateRaw !== expectedState) {
    return redirectAndClearState('/login?error=invalid_oauth_state', appOrigin);
  }

  let targetUrl = '/';
  if (stateRaw) {
    try {
      const decoded = JSON.parse(Buffer.from(stateRaw, 'base64url').toString('utf-8'));
      targetUrl = resolveSafeCustomerRedirect(decoded?.from, '/');
    } catch {
      // ignore state parse errors
    }
  }

  if (error || !code) {
    return redirectAndClearState(
      `/login?error=${encodeURIComponent(error || 'cancelled')}`,
      appOrigin
    );
  }

  const credentials = getGoogleOAuthCredentials();
  if (!credentials) {
    return redirectAndClearState('/login?error=oauth_configuration_missing', appOrigin);
  }
  const { clientId, clientSecret } = credentials;

  try {
    // 1. Exchange code for access token using the exact same resolved redirect_uri
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }),
    });

    const tokenData = (await tokenRes.json()) as GoogleTokenResponse;
    if (!tokenData.access_token) {
      console.error('Google token exchange error:', tokenData.error || 'missing_access_token');
      return redirectAndClearState('/login?error=token_exchange_failed', appOrigin);
    }

    // 2. Fetch user profile from Google UserInfo endpoint
    const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });

    const userInfo = (await userRes.json()) as GoogleUserInfo;
    if (!userInfo?.email || !userInfo.sub || userInfo.email_verified !== true) {
      return redirectAndClearState('/login?error=invalid_user_info', appOrigin);
    }

    const email = userInfo.email.toLowerCase().trim();
    const googleId = userInfo.sub;
    const name = userInfo.name || email.split('@')[0];
    const avatarUrl = userInfo.picture || null;

    // 3. Safe Account Linking
    const [emailUser, googleUser] = await Promise.all([
      prisma.user.findUnique({ where: { email } }),
      prisma.user.findUnique({ where: { googleId } }),
    ]);

    if (emailUser && googleUser && emailUser.id !== googleUser.id) {
      return redirectAndClearState('/login?error=oauth_account_conflict', appOrigin);
    }

    let user = emailUser || googleUser;

    if (user) {
      // Link Google ID and mark email verified (Google verified email_verified === true)
      user = await prisma.user.update({
        where: { id: user.id },
        data: {
          googleId,
          emailVerified: true,
          avatarUrl: user.avatarUrl || avatarUrl,
        },
      });
    } else {
      // Create fresh customer account via Google
      user = await prisma.user.create({
        data: {
          email,
          name,
          googleId,
          emailVerified: true,
          tokenVersion: 0,
          avatarUrl,
          role: 'CUSTOMER',
        },
      });
    }

    const token = signAuthToken({
      userId: user.id,
      email: user.email,
      role: (user.role as 'ADMIN' | 'CUSTOMER') || 'CUSTOMER',
      name: user.name,
      tokenVersion: user.tokenVersion,
    });

    const response = NextResponse.redirect(new URL(targetUrl, appOrigin));
    clearGoogleOAuthStateCookie(response);
    response.cookies.set({
      name: CUSTOMER_TOKEN_COOKIE_NAME,
      value: token,
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
      maxAge: 60 * 60 * 24 * 7,
    });

    return applyOAuthNoStoreHeaders(response);
  } catch (err: unknown) {
    console.error('Google OAuth callback error:', err instanceof Error ? err.message : 'unknown');
    return redirectAndClearState('/login?error=oauth_internal_error', appOrigin);
  }
}
