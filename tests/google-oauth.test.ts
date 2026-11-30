import test from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../src/lib/prisma';
import {
  getGoogleOAuthCredentials,
  GOOGLE_STATE_COOKIE,
  GOOGLE_STATE_COOKIE_PATH,
  PRIMARY_PRODUCTION_ORIGIN,
  resolveGoogleOAuthCallbackUrl,
} from '../src/lib/google-oauth';
import { GET as googleStartRoute } from '../src/app/api/auth/google/route';
import { GET as googleCallbackRoute } from '../src/app/api/auth/google/callback/route';
import { GET as providersRoute } from '../src/app/api/auth/providers/route';
import { CUSTOMER_TOKEN_COOKIE_NAME, verifyAuthToken } from '../src/lib/auth';

test('Google OAuth callback URL resolution, HTTPS enforcement, and untrusted header immunity', async (t) => {
  const env = process.env as Record<string, string | undefined>;
  const prevNodeEnv = env.NODE_ENV;
  const prevOverride = env.GOOGLE_OAUTH_REDIRECT_URI;

  try {
    await t.test('Production defaults strictly to https://www.zivoai.in/api/auth/google/callback and ignores spoofed Host/X-Forwarded headers', () => {
      env.NODE_ENV = 'production';
      delete env.GOOGLE_OAUTH_REDIRECT_URI;

      const spoofedReq = new Request('http://evil.attacker.example/api/auth/google', {
        headers: {
          host: 'evil.attacker.example',
          'x-forwarded-host': 'evil.attacker.example',
          'x-forwarded-proto': 'http',
        },
      });
      assert.equal(
        resolveGoogleOAuthCallbackUrl(spoofedReq),
        `${PRIMARY_PRODUCTION_ORIGIN}/api/auth/google/callback`
      );
      assert.equal(
        resolveGoogleOAuthCallbackUrl(spoofedReq),
        'https://www.zivoai.in/api/auth/google/callback'
      );

      // Even if a request arrives over http://www.zivoai.in, HTTPS is strictly enforced
      const httpReq = new Request('http://www.zivoai.in/api/auth/google');
      assert.equal(
        resolveGoogleOAuthCallbackUrl(httpReq),
        'https://www.zivoai.in/api/auth/google/callback'
      );
    });

    await t.test('Explicit GOOGLE_OAUTH_REDIRECT_URI override works for approved HTTPS production domains', () => {
      env.NODE_ENV = 'production';
      env.GOOGLE_OAUTH_REDIRECT_URI = 'https://www.zivoai.in/api/auth/google/callback';
      const req = new Request('https://www.zivoai.in/api/auth/google');
      assert.equal(
        resolveGoogleOAuthCallbackUrl(req),
        'https://www.zivoai.in/api/auth/google/callback'
      );

      env.GOOGLE_OAUTH_REDIRECT_URI = 'https://zivoai.in/api/auth/google/callback';
      assert.equal(
        resolveGoogleOAuthCallbackUrl(req),
        'https://zivoai.in/api/auth/google/callback'
      );
    });

    await t.test('Rejects invalid, non-HTTPS, wrong-path, or untrusted GOOGLE_OAUTH_REDIRECT_URI overrides', () => {
      env.NODE_ENV = 'production';
      const req = new Request('https://www.zivoai.in/api/auth/google');

      // Non-HTTPS in production
      env.GOOGLE_OAUTH_REDIRECT_URI = 'http://www.zivoai.in/api/auth/google/callback';
      assert.throws(() => resolveGoogleOAuthCallbackUrl(req), /HTTPS in production/);

      // Untrusted external domain
      env.GOOGLE_OAUTH_REDIRECT_URI = 'https://evil.example/api/auth/google/callback';
      assert.throws(() => resolveGoogleOAuthCallbackUrl(req), /not an approved production domain/);

      // Wrong callback path
      env.GOOGLE_OAUTH_REDIRECT_URI = 'https://www.zivoai.in/api/auth/callback/google';
      assert.throws(() => resolveGoogleOAuthCallbackUrl(req), /path must be exactly/);

      // Query string / fragment injection
      env.GOOGLE_OAUTH_REDIRECT_URI = 'https://www.zivoai.in/api/auth/google/callback?evil=1';
      assert.throws(() => resolveGoogleOAuthCallbackUrl(req), /must not contain/);

      // Malformed URL
      env.GOOGLE_OAUTH_REDIRECT_URI = 'not-a-valid-url';
      assert.throws(() => resolveGoogleOAuthCallbackUrl(req), /not a valid URL/);
    });

    await t.test('Development preserves localhost callback while still rejecting untrusted external hosts', () => {
      env.NODE_ENV = 'development';
      delete env.GOOGLE_OAUTH_REDIRECT_URI;

      const localReq = new Request('http://localhost:3000/api/auth/google');
      assert.equal(
        resolveGoogleOAuthCallbackUrl(localReq),
        'http://localhost:3000/api/auth/google/callback'
      );

      const spoofedDevReq = new Request('https://evil.example/api/auth/google', {
        headers: { 'x-forwarded-host': 'evil.example' },
      });
      assert.equal(
        resolveGoogleOAuthCallbackUrl(spoofedDevReq),
        'http://localhost:3000/api/auth/google/callback'
      );
    });
  } finally {
    env.NODE_ENV = prevNodeEnv;
    if (prevOverride === undefined) delete env.GOOGLE_OAUTH_REDIRECT_URI;
    else env.GOOGLE_OAUTH_REDIRECT_URI = prevOverride;
  }
});

test('Google OAuth start & callback routes share identical redirect_uri, enforce state, clear state cookie path, and set no-store', async () => {
  const env = process.env as Record<string, string | undefined>;
  const prev = {
    NODE_ENV: env.NODE_ENV,
    GOOGLE_CLIENT_ID: env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: env.GOOGLE_CLIENT_SECRET,
    GOOGLE_OAUTH_REDIRECT_URI: env.GOOGLE_OAUTH_REDIRECT_URI,
    JWT_SECRET: env.JWT_SECRET,
  };
  const originalFetch = globalThis.fetch;
  const suffix = `GOAUTH_${Date.now()}`;
  const testEmail = `oauth.user.${suffix.toLowerCase()}@example.com`;
  let capturedTokenExchangeRedirectUri = '';

  env.NODE_ENV = 'production';
  env.JWT_SECRET = 'a_very_secure_32_char_production_test_jwt_secret_key_123';
  env.GOOGLE_CLIENT_ID = 'mock-google-client-id.apps.googleusercontent.com';
  env.GOOGLE_CLIENT_SECRET = 'mock-google-client-secret';
  delete env.GOOGLE_OAUTH_REDIRECT_URI;

  try {
    // 1. Authorization initiation with spoofed forwarded headers still resolves to https://www.zivoai.in/api/auth/google/callback
    const startRes = await googleStartRoute(
      new Request('https://www.zivoai.in/api/auth/google', {
        headers: {
          'x-forwarded-host': 'attacker.example',
          'x-forwarded-proto': 'http',
        },
      })
    );
    assert.equal(startRes.status, 307);
    assert.match(startRes.headers.get('cache-control') || '', /no-store/);

    const authLocation = startRes.headers.get('location') || '';
    const parsedAuthUrl = new URL(authLocation);
    assert.equal(parsedAuthUrl.origin, 'https://accounts.google.com');
    const authRedirectUri = parsedAuthUrl.searchParams.get('redirect_uri');
    assert.equal(authRedirectUri, 'https://www.zivoai.in/api/auth/google/callback');

    const stateParam = parsedAuthUrl.searchParams.get('state') || '';
    assert.ok(stateParam.length > 10);

    // State cookie must be HttpOnly, SameSite=Lax, Secure in prod, with Path=/api/auth/google
    const startSetCookie = startRes.headers.get('set-cookie') || '';
    assert.match(startSetCookie, new RegExp(`${GOOGLE_STATE_COOKIE}=`));
    assert.match(startSetCookie, new RegExp(`Path=${GOOGLE_STATE_COOKIE_PATH}`));
    assert.match(startSetCookie, /HttpOnly/i);
    assert.match(startSetCookie, /Secure/i);

    // 2. Callback with invalid/missing state rejects and clears state cookie at exact Path=/api/auth/google
    const badStateRes = await googleCallbackRoute(
      new Request('https://www.zivoai.in/api/auth/google/callback?code=abc&state=wrong_state', {
        headers: { cookie: `${GOOGLE_STATE_COOKIE}=${stateParam}` },
      })
    );
    assert.equal(badStateRes.status, 307);
    assert.equal(
      badStateRes.headers.get('location'),
      'https://www.zivoai.in/login?error=invalid_oauth_state'
    );
    assert.match(badStateRes.headers.get('cache-control') || '', /no-store/);
    const badStateCookie = badStateRes.headers.get('set-cookie') || '';
    assert.match(badStateCookie, new RegExp(`${GOOGLE_STATE_COOKIE}=;`));
    assert.match(badStateCookie, new RegExp(`Path=${GOOGLE_STATE_COOKIE_PATH}`));
    assert.match(badStateCookie, /Max-Age=0/i);

    // 3. Valid callback exchanges code using IDENTICAL redirect_uri, redirects to /, sets customer session, clears state cookie
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://oauth2.googleapis.com/token') {
        const bodyParams = new URLSearchParams(String(init?.body || ''));
        capturedTokenExchangeRedirectUri = bodyParams.get('redirect_uri') || '';
        return new Response(JSON.stringify({ access_token: 'mock_google_access_token' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://www.googleapis.com/oauth2/v3/userinfo') {
        return new Response(
          JSON.stringify({
            sub: `google_sub_${suffix}`,
            email: testEmail,
            name: 'OAuth Verified Customer',
            email_verified: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected external fetch during OAuth test: ${url}`);
    }) as typeof fetch;

    const okCallbackRes = await googleCallbackRoute(
      new Request(
        `https://www.zivoai.in/api/auth/google/callback?code=valid_auth_code&state=${encodeURIComponent(stateParam)}`,
        {
          headers: {
            cookie: `${GOOGLE_STATE_COOKIE}=${stateParam}`,
            'x-forwarded-host': 'attacker.example',
          },
        }
      )
    );
    assert.equal(okCallbackRes.status, 307);
    assert.equal(okCallbackRes.headers.get('location'), 'https://www.zivoai.in/');
    assert.match(okCallbackRes.headers.get('cache-control') || '', /no-store/);

    // Authorization and token exchange redirect_uri must be 100% identical
    assert.equal(capturedTokenExchangeRedirectUri, authRedirectUri);
    assert.equal(capturedTokenExchangeRedirectUri, 'https://www.zivoai.in/api/auth/google/callback');

    // Verify customer session cookie is set and valid, AND state cookie is cleared at /api/auth/google
    const customerCookie = okCallbackRes.cookies.get(CUSTOMER_TOKEN_COOKIE_NAME);
    assert.ok(customerCookie?.value);
    const verifiedSession = verifyAuthToken(customerCookie.value);
    assert.equal(verifiedSession?.email, testEmail);
    assert.equal(verifiedSession?.role, 'CUSTOMER');

    const clearedState = okCallbackRes.cookies.get(GOOGLE_STATE_COOKIE);
    assert.equal(clearedState?.value, '');
    assert.equal(clearedState?.path, GOOGLE_STATE_COOKIE_PATH);
  } finally {
    globalThis.fetch = originalFetch;
    Object.entries(prev).forEach(([k, v]) => {
      if (v === undefined) delete env[k];
      else env[k] = v;
    });
    await prisma.user.deleteMany({ where: { email: testEmail } });
  }
});

test('getGoogleOAuthCredentials trims whitespace safely and /api/auth/providers never leaks secrets', async () => {
  const env = process.env as Record<string, string | undefined>;
  const prevId = env.GOOGLE_CLIENT_ID;
  const prevSecret = env.GOOGLE_CLIENT_SECRET;

  try {
    env.GOOGLE_CLIENT_ID = '   ';
    env.GOOGLE_CLIENT_SECRET = '   ';
    assert.equal(getGoogleOAuthCredentials(), null);

    const disabledRes = await providersRoute();
    const disabledJson = await disabledRes.json();
    assert.equal(disabledJson.providers.google, false);

    env.GOOGLE_CLIENT_ID = '  new-client-id.apps.googleusercontent.com\n';
    env.GOOGLE_CLIENT_SECRET = '  GOCSPX-mock-secret-value\r\n';
    const creds = getGoogleOAuthCredentials();
    assert.deepEqual(creds, {
      clientId: 'new-client-id.apps.googleusercontent.com',
      clientSecret: 'GOCSPX-mock-secret-value',
    });

    const enabledRes = await providersRoute();
    const enabledBody = await enabledRes.text();
    const enabledJson = JSON.parse(enabledBody);
    assert.equal(enabledJson.providers.google, true);
    assert.ok(!enabledBody.includes('GOCSPX-mock-secret-value'));
    assert.ok(!enabledBody.includes('new-client-id'));
  } finally {
    if (prevId === undefined) delete env.GOOGLE_CLIENT_ID;
    else env.GOOGLE_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete env.GOOGLE_CLIENT_SECRET;
    else env.GOOGLE_CLIENT_SECRET = prevSecret;
  }
});
