import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { resolveSafeCustomerRedirect } from '@/lib/auth-redirect';
import {
  applyOAuthNoStoreHeaders,
  GOOGLE_STATE_COOKIE,
  GOOGLE_STATE_COOKIE_PATH,
  resolveGoogleOAuthAppOrigin,
  resolveGoogleOAuthCallbackUrl,
} from '@/lib/google-oauth';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const redirectTarget = resolveSafeCustomerRedirect(searchParams.get('from'), '/');

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    if (process.env.NODE_ENV !== 'production') {
      const demoRedirect = new URL('/login?notice=google_not_configured', request.url);
      return applyOAuthNoStoreHeaders(NextResponse.redirect(demoRedirect));
    }
    return applyOAuthNoStoreHeaders(
      NextResponse.json(
        { error: 'Google OAuth is not configured on this server. Please contact administrator.' },
        { status: 503 }
      )
    );
  }

  let redirectUri: string;
  try {
    redirectUri = resolveGoogleOAuthCallbackUrl(request);
  } catch (err: unknown) {
    console.error(
      'Invalid Google OAuth callback configuration:',
      err instanceof Error ? err.message : 'unknown'
    );
    if (process.env.NODE_ENV !== 'production') {
      return applyOAuthNoStoreHeaders(
        NextResponse.json(
          { error: err instanceof Error ? err.message : 'Invalid Google OAuth callback configuration.' },
          { status: 500 }
        )
      );
    }
    const appOrigin = 'https://www.zivoai.in';
    return applyOAuthNoStoreHeaders(
      NextResponse.redirect(new URL('/login?error=oauth_configuration_missing', appOrigin))
    );
  }

  // Ensure appOrigin resolves consistently (guards against invalid config before setting cookies)
  resolveGoogleOAuthAppOrigin(request);

  const state = Buffer.from(
    JSON.stringify({ from: redirectTarget, nonce: crypto.randomBytes(16).toString('hex') })
  ).toString('base64url');

  const googleAuthUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  googleAuthUrl.searchParams.set('client_id', clientId);
  googleAuthUrl.searchParams.set('redirect_uri', redirectUri);
  googleAuthUrl.searchParams.set('response_type', 'code');
  googleAuthUrl.searchParams.set('scope', 'openid email profile');
  googleAuthUrl.searchParams.set('access_type', 'online');
  googleAuthUrl.searchParams.set('prompt', 'select_account');
  googleAuthUrl.searchParams.set('state', state);

  const response = NextResponse.redirect(googleAuthUrl);
  response.cookies.set({
    name: GOOGLE_STATE_COOKIE,
    value: state,
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: GOOGLE_STATE_COOKIE_PATH,
    maxAge: 10 * 60,
  });
  return applyOAuthNoStoreHeaders(response);
}
