import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { NextRequest } from 'next/server';
import { prisma } from '../src/lib/prisma';
import { resolveSafeCustomerRedirect } from '../src/lib/auth-redirect';
import { proxy } from '../src/proxy';
import {
  ADMIN_TOKEN_COOKIE_NAME,
  CUSTOMER_TOKEN_COOKIE_NAME,
  hashPassword,
  signAdminToken,
  signAuthToken,
  verifyAdminToken,
} from '../src/lib/auth';
import { POST as loginRoute } from '../src/app/api/auth/login/route';
import { POST as logoutRoute } from '../src/app/api/auth/logout/route';
import { GET as meRoute } from '../src/app/api/auth/me/route';
import { GET as adminDashboardRoute } from '../src/app/api/admin/dashboard/route';
import { GET as adminCustomersRoute } from '../src/app/api/admin/customers/route';
import { GET as accountOrdersRoute } from '../src/app/api/account/orders/route';

test('Login, Logout, and Home Navigation Flows', async (t) => {
  await t.test('1. Customer login defaults to homepage / and validates intentional return URLs safely', () => {
    assert.equal(resolveSafeCustomerRedirect(null), '/');
    assert.equal(resolveSafeCustomerRedirect(undefined), '/');
    assert.equal(resolveSafeCustomerRedirect(''), '/');

    // Intentional safe return URLs preserved
    assert.equal(resolveSafeCustomerRedirect('/checkout/proj_123'), '/checkout/proj_123');
    assert.equal(resolveSafeCustomerRedirect('/account'), '/account');
    assert.equal(resolveSafeCustomerRedirect('/projects?category=AI'), '/projects?category=AI');

    // Open redirects, protocol-relative URLs, admin routes, and auth loops blocked -> fallback to '/'
    assert.equal(resolveSafeCustomerRedirect('https://evil.example/phish'), '/');
    assert.equal(resolveSafeCustomerRedirect('//evil.example/phish'), '/');
    assert.equal(resolveSafeCustomerRedirect('/\\evil.example'), '/');
    assert.equal(resolveSafeCustomerRedirect('/admin'), '/');
    assert.equal(resolveSafeCustomerRedirect('/admin/orders'), '/');
    assert.equal(resolveSafeCustomerRedirect('/login'), '/');
    assert.equal(resolveSafeCustomerRedirect('/register'), '/');
    assert.equal(resolveSafeCustomerRedirect('/api/auth/logout'), '/');
    assert.equal(resolveSafeCustomerRedirect('/account\r\nLocation: https://evil.example'), '/');

    // Confirm login page and Google OAuth routes use '/' default via resolveSafeCustomerRedirect
    const loginPage = fs.readFileSync(path.join(process.cwd(), 'src/app/login/page.tsx'), 'utf8');
    const googleStart = fs.readFileSync(path.join(process.cwd(), 'src/app/api/auth/google/route.ts'), 'utf8');
    const googleCallback = fs.readFileSync(path.join(process.cwd(), 'src/app/api/auth/google/callback/route.ts'), 'utf8');

    assert.match(loginPage, /resolveSafeCustomerRedirect\(rawFrom,\s*'\/'\)/);
    assert.match(googleStart, /resolveSafeCustomerRedirect\(searchParams\.get\('from'\),\s*'\/'\)/);
    assert.match(googleCallback, /let targetUrl = '\/'/);
  });

  await t.test('2-5. Customer dashboard Home button, logout to /, back-button guard, and login Go to Home button', () => {
    const accountPage = fs.readFileSync(path.join(process.cwd(), 'src/app/account/page.tsx'), 'utf8');
    const loginPage = fs.readFileSync(path.join(process.cwd(), 'src/app/login/page.tsx'), 'utf8');
    const navbar = fs.readFileSync(path.join(process.cwd(), 'src/components/Navbar.tsx'), 'utf8');

    // Homepage navbar allows manual access to customer dashboard via accountHref ('/account') and refreshes on pageshow
    assert.match(navbar, /accountHref/);
    assert.match(navbar, /'\/account'/);
    assert.match(navbar, /window\.addEventListener\('pageshow'/);

    // Customer dashboard has Home button linking to '/' (no duplicate Home buttons)
    const homeButtonMatches = accountPage.match(/aria-label="Go to Home"/g) || [];
    assert.equal(homeButtonMatches.length, 1);
    assert.match(accountPage, /href="\/"[\s\S]*?Home[\s\S]*?<\/Link>/);

    // Customer logout sends role-scoped logout, hard-redirects to '/', and guards against bfcache back navigation
    assert.match(accountPage, /body:\s*JSON\.stringify\(\{\s*scope,\s*allDevices\s*\}\)/);
    assert.match(accountPage, /window\.location\.replace\('\/'\)/);
    assert.match(accountPage, /window\.addEventListener\('pageshow'/);
    assert.match(accountPage, /if \(loading \|\| !user\)/);

    // Customer login page has visible Go to Home button navigating to '/'
    assert.match(loginPage, /href="\/"[\s\S]*?Go to Home[\s\S]*?<\/Link>/);
  });

  await t.test('6-9. Admin login -> /admin, Admin dashboard Home button, Admin logout -> /admin/login, Admin layout guard', () => {
    const adminLogin = fs.readFileSync(path.join(process.cwd(), 'src/app/admin/login/page.tsx'), 'utf8');
    const adminHeader = fs.readFileSync(path.join(process.cwd(), 'src/components/AdminHeader.tsx'), 'utf8');
    const adminLayout = fs.readFileSync(path.join(process.cwd(), 'src/app/admin/layout.tsx'), 'utf8');

    // Admin login sends adminOnly: true, redirects to /admin, and displays Go to Home -> /
    assert.match(adminLogin, /adminOnly:\s*true/);
    assert.match(adminLogin, /window\.location\.replace\('\/admin'\)/);
    assert.match(adminLogin, /href="\/"[\s\S]*?Go to Home[\s\S]*?<\/Link>/);

    // Admin header has Home button -> / (no duplicate), role-scoped ADMIN logout -> /admin/login, and bfcache guard
    const adminHomeMatches = adminHeader.match(/aria-label="Go to Home"/g) || [];
    assert.equal(adminHomeMatches.length, 1);
    assert.match(adminHeader, /href="\/"[\s\S]*?Home[\s\S]*?<\/Link>/);
    assert.match(adminHeader, /body:\s*JSON\.stringify\(\{\s*scope:\s*'ADMIN'\s*\}\)/);
    assert.match(adminHeader, /window\.location\.replace\('\/admin\/login'\)/);
    assert.match(adminHeader, /window\.addEventListener\('pageshow'/);

    // Admin layout gates children behind /api/auth/me?scope=admin and clears state on pageshow
    assert.match(adminLayout, /fetch\('\/api\/auth\/me\?scope=admin',\s*\{\s*cache:\s*'no-store'\s*\}\)/);
    assert.match(adminLayout, /if \(checkingSession \|\| !adminUser\)/);
    assert.match(adminLayout, /window\.addEventListener\('pageshow'/);
    assert.match(adminLayout, /window\.location\.replace\('\/admin\/login'\)/);
  });

  await t.test('10-11. Protected route guards, no-store cache headers, invalid cookie cleanup, and no redirect loops', async () => {
    const customerToken = signAuthToken({ userId: 'cust_nav_1', email: 'cust@example.com', role: 'CUSTOMER' });
    const adminToken = signAdminToken({ userId: 'admin_nav_1', email: 'admin@zivoai.in', role: 'ADMIN' });

    // Customer cannot access /admin routes or /admin/login
    const custAdminReq = new NextRequest('https://www.zivoai.in/admin/orders', {
      headers: { cookie: `${CUSTOMER_TOKEN_COOKIE_NAME}=${customerToken}` },
    });
    const custAdminRes = proxy(custAdminReq);
    assert.equal(custAdminRes.status, 307);
    assert.match(custAdminRes.headers.get('location') || '', /\/account\?notice=admin_access_restricted/);
    assert.match(custAdminRes.headers.get('cache-control') || '', /no-store/);

    // Logged-out customer cannot access protected customer routes (/account, /checkout)
    const unauthAccountRes = proxy(new NextRequest('https://www.zivoai.in/account'));
    assert.equal(unauthAccountRes.status, 307);
    assert.match(unauthAccountRes.headers.get('location') || '', /\/login\?from=%2Faccount/);
    assert.match(unauthAccountRes.headers.get('cache-control') || '', /no-store/);

    const unauthCheckoutRes = proxy(new NextRequest('https://www.zivoai.in/checkout/proj_123'));
    assert.equal(unauthCheckoutRes.status, 307);
    assert.match(unauthCheckoutRes.headers.get('location') || '', /\/login\?from=%2Fcheckout%2Fproj_123/);

    // Logged-out admin cannot access protected admin routes
    const unauthAdminRes = proxy(new NextRequest('https://www.zivoai.in/admin'));
    assert.equal(unauthAdminRes.status, 307);
    assert.match(unauthAdminRes.headers.get('location') || '', /\/admin\/login\?from=%2Fadmin/);
    assert.match(unauthAdminRes.headers.get('cache-control') || '', /no-store/);

    // Logged-out visitor on /admin/login renders without redirect loop
    const unauthAdminLoginRes = proxy(new NextRequest('https://www.zivoai.in/admin/login'));
    assert.equal(unauthAdminLoginRes.status, 200);
    assert.equal(unauthAdminLoginRes.headers.get('location'), null);
    assert.match(unauthAdminLoginRes.headers.get('cache-control') || '', /no-store/);

    // Tampered/expired admin cookie on /admin is cleared with path=/ and maxAge=0
    const badAdminCookieRes = proxy(
      new NextRequest('https://www.zivoai.in/admin', {
        headers: { cookie: `${ADMIN_TOKEN_COOKIE_NAME}=invalid.jwt.token` },
      })
    );
    assert.equal(badAdminCookieRes.status, 307);
    assert.equal(badAdminCookieRes.cookies.get(ADMIN_TOKEN_COOKIE_NAME)?.value, '');
    assert.equal(badAdminCookieRes.cookies.get(ADMIN_TOKEN_COOKIE_NAME)?.maxAge, 0);
    assert.equal(badAdminCookieRes.cookies.get(ADMIN_TOKEN_COOKIE_NAME)?.path, '/');

    // Authenticated customer & admin dashboard responses enforce no-store to prevent back-button stale cache
    const authAccountRes = proxy(
      new NextRequest('https://www.zivoai.in/account', {
        headers: { cookie: `${CUSTOMER_TOKEN_COOKIE_NAME}=${customerToken}` },
      })
    );
    assert.equal(authAccountRes.status, 200);
    assert.match(authAccountRes.headers.get('cache-control') || '', /no-store/);

    const authAdminRes = proxy(
      new NextRequest('https://www.zivoai.in/admin', {
        headers: { cookie: `${ADMIN_TOKEN_COOKIE_NAME}=${adminToken}` },
      })
    );
    assert.equal(authAdminRes.status, 200);
    assert.match(authAdminRes.headers.get('cache-control') || '', /no-store/);

    // Session cookie isolation & default ALL logout cookie clearing with no-store
    assert.equal(verifyAdminToken(customerToken), null);
    assert.ok(verifyAdminToken(adminToken)?.role === 'ADMIN');

    const logoutRes = await logoutRoute(
      new Request('https://www.zivoai.in/api/auth/logout', { method: 'POST' })
    );
    assert.equal(logoutRes.status, 200);
    assert.match(logoutRes.headers.get('cache-control') || '', /no-store/);
    assert.equal(logoutRes.cookies.get(CUSTOMER_TOKEN_COOKIE_NAME)?.value, '');
    assert.equal(logoutRes.cookies.get(ADMIN_TOKEN_COOKIE_NAME)?.value, '');
  });

  await t.test('12. Server-side login, role-scoped logout isolation, tokenVersion revocation, and protected API rejection', async () => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const password = 'StrongPassword123!';
    const hashedPassword = await hashPassword(password);

    const adminUser = await prisma.user.create({
      data: {
        name: 'Nav Test Admin',
        email: `nav_admin_${suffix}@zivoai.in`,
        password: hashedPassword,
        role: 'ADMIN',
        emailVerified: true,
        tokenVersion: 0,
      },
    });

    const customerUser = await prisma.user.create({
      data: {
        name: 'Nav Test Customer',
        email: `nav_customer_${suffix}@example.com`,
        password: hashedPassword,
        role: 'CUSTOMER',
        emailVerified: true,
        tokenVersion: 0,
      },
    });

    try {
      // Failed admin login stays rejected with 401; customer attempting adminOnly login rejected with 403
      const badAdminLoginRes = await loginRoute(
        new Request('https://www.zivoai.in/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.99.1.1' },
          body: JSON.stringify({ email: adminUser.email, password: 'WrongPassword!', adminOnly: true }),
        })
      );
      assert.equal(badAdminLoginRes.status, 401);

      const custAdminLoginRes = await loginRoute(
        new Request('https://www.zivoai.in/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.99.1.2' },
          body: JSON.stringify({ email: customerUser.email, password, adminOnly: true }),
        })
      );
      assert.equal(custAdminLoginRes.status, 403);

      // Successful admin & customer logins issue respective HttpOnly cookies with no-store
      const okAdminLoginRes = await loginRoute(
        new Request('https://www.zivoai.in/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.99.1.3' },
          body: JSON.stringify({ email: adminUser.email, password, adminOnly: true }),
        })
      );
      assert.equal(okAdminLoginRes.status, 200);
      assert.match(okAdminLoginRes.headers.get('cache-control') || '', /no-store/);
      const adminJwt = okAdminLoginRes.cookies.get(ADMIN_TOKEN_COOKIE_NAME)?.value;
      assert.ok(adminJwt && adminJwt.length > 20, 'Admin login must set admin_session_token');

      const okCustLoginRes = await loginRoute(
        new Request('https://www.zivoai.in/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.99.1.4' },
          body: JSON.stringify({ email: customerUser.email, password }),
        })
      );
      assert.equal(okCustLoginRes.status, 200);
      assert.match(okCustLoginRes.headers.get('cache-control') || '', /no-store/);
      const customerJwt = okCustLoginRes.cookies.get(CUSTOMER_TOKEN_COOKIE_NAME)?.value;
      assert.ok(customerJwt && customerJwt.length > 20, 'Customer login must set customer_session_token');

      // Protected Admin APIs reject unauthenticated & customer requests with 401
      const unauthDashRes = await adminDashboardRoute(new Request('https://www.zivoai.in/api/admin/dashboard'));
      assert.equal(unauthDashRes.status, 401);

      const custDashRes = await adminDashboardRoute(
        new Request('https://www.zivoai.in/api/admin/dashboard', {
          headers: { cookie: `${CUSTOMER_TOKEN_COOKIE_NAME}=${customerJwt}` },
        })
      );
      assert.equal(custDashRes.status, 401);

      const custCustomersApiRes = await adminCustomersRoute(
        new Request('https://www.zivoai.in/api/admin/customers', {
          headers: { cookie: `${CUSTOMER_TOKEN_COOKIE_NAME}=${customerJwt}` },
        })
      );
      assert.equal(custCustomersApiRes.status, 401);

      // Authenticated admin succeeds on /api/admin/dashboard with no-store
      const okDashRes = await adminDashboardRoute(
        new Request('https://www.zivoai.in/api/admin/dashboard', {
          headers: { cookie: `${ADMIN_TOKEN_COOKIE_NAME}=${adminJwt}` },
        })
      );
      assert.equal(okDashRes.status, 200);
      assert.match(okDashRes.headers.get('cache-control') || '', /no-store/);

      // Unauthenticated request to /api/account/orders rejected with 401
      const unauthOrdersRes = await accountOrdersRoute(new Request('https://www.zivoai.in/api/account/orders'));
      assert.equal(unauthOrdersRes.status, 401);

      // ROLE-SCOPED LOGOUT ISOLATION:
      // Customer logout (scope: 'CUSTOMER') clears ONLY customer_session_token & revokes ONLY customer tokenVersion.
      // Unrelated admin session cookie & admin tokenVersion remain completely active!
      const combinedCookies = `${CUSTOMER_TOKEN_COOKIE_NAME}=${customerJwt}; ${ADMIN_TOKEN_COOKIE_NAME}=${adminJwt}`;
      const custLogoutRes = await logoutRoute(
        new Request('https://www.zivoai.in/api/auth/logout', {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: combinedCookies },
          body: JSON.stringify({ scope: 'CUSTOMER' }),
        })
      );
      assert.equal(custLogoutRes.status, 200);
      assert.equal(custLogoutRes.cookies.get(CUSTOMER_TOKEN_COOKIE_NAME)?.value, '');
      assert.equal(custLogoutRes.cookies.get(CUSTOMER_TOKEN_COOKIE_NAME)?.maxAge, 0);
      assert.equal(custLogoutRes.cookies.get(CUSTOMER_TOKEN_COOKIE_NAME)?.path, '/');
      assert.equal(
        custLogoutRes.cookies.get(ADMIN_TOKEN_COOKIE_NAME),
        undefined,
        'Customer logout must NOT clear unrelated admin session cookie'
      );

      // Replaying revoked customer JWT is rejected by /api/auth/me?scope=customer and /api/account/orders
      const revokedCustMe = await meRoute(
        new Request('https://www.zivoai.in/api/auth/me?scope=customer', {
          headers: { cookie: `${CUSTOMER_TOKEN_COOKIE_NAME}=${customerJwt}` },
        })
      );
      assert.equal(revokedCustMe.status, 401);
      assert.match(revokedCustMe.headers.get('cache-control') || '', /no-store/);
      assert.equal(revokedCustMe.cookies.get(CUSTOMER_TOKEN_COOKIE_NAME)?.value, '');
      assert.equal(revokedCustMe.cookies.get(ADMIN_TOKEN_COOKIE_NAME), undefined);

      const revokedCustOrders = await accountOrdersRoute(
        new Request('https://www.zivoai.in/api/account/orders', {
          headers: { cookie: `${CUSTOMER_TOKEN_COOKIE_NAME}=${customerJwt}` },
        })
      );
      assert.equal(revokedCustOrders.status, 401);

      // Meanwhile, admin session is STILL valid after customer logout!
      const stillActiveAdminMe = await meRoute(
        new Request('https://www.zivoai.in/api/auth/me?scope=admin', {
          headers: { cookie: `${ADMIN_TOKEN_COOKIE_NAME}=${adminJwt}` },
        })
      );
      assert.equal(stillActiveAdminMe.status, 200);
      assert.match(stillActiveAdminMe.headers.get('cache-control') || '', /no-store/);

      // Re-issue fresh customer token to test the inverse: Admin logout must NOT affect unrelated customer session,
      // and single-browser logout keeps tokenVersion unchanged so concurrent devices/employees aren't kicked!
      const freshCustDb = await prisma.user.findUnique({ where: { id: customerUser.id } });
      assert.equal(freshCustDb?.tokenVersion, 0);
      const freshCustomerJwt = signAuthToken({
        userId: customerUser.id,
        email: customerUser.email,
        role: 'CUSTOMER',
        name: customerUser.name,
        tokenVersion: freshCustDb!.tokenVersion,
      });

      const adminLogoutRes = await logoutRoute(
        new Request('https://www.zivoai.in/api/auth/logout', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: `${CUSTOMER_TOKEN_COOKIE_NAME}=${freshCustomerJwt}; ${ADMIN_TOKEN_COOKIE_NAME}=${adminJwt}`,
          },
          body: JSON.stringify({ scope: 'ADMIN' }),
        })
      );
      assert.equal(adminLogoutRes.status, 200);
      assert.equal(adminLogoutRes.cookies.get(ADMIN_TOKEN_COOKIE_NAME)?.value, '');
      assert.equal(adminLogoutRes.cookies.get(ADMIN_TOKEN_COOKIE_NAME)?.maxAge, 0);
      assert.equal(adminLogoutRes.cookies.get(ADMIN_TOKEN_COOKIE_NAME)?.path, '/');
      assert.equal(
        adminLogoutRes.cookies.get(CUSTOMER_TOKEN_COOKIE_NAME),
        undefined,
        'Admin logout must NOT clear unrelated customer session cookie'
      );

      // Replaying revoked admin JWT is rejected on /api/auth/me?scope=admin AND /api/admin/dashboard!
      const revokedAdminMe = await meRoute(
        new Request('https://www.zivoai.in/api/auth/me?scope=admin', {
          headers: { cookie: `${ADMIN_TOKEN_COOKIE_NAME}=${adminJwt}` },
        })
      );
      assert.equal(revokedAdminMe.status, 401);
      assert.equal(revokedAdminMe.cookies.get(ADMIN_TOKEN_COOKIE_NAME)?.value, '');
      assert.equal(revokedAdminMe.cookies.get(CUSTOMER_TOKEN_COOKIE_NAME), undefined);

      const revokedAdminDash = await adminDashboardRoute(
        new Request('https://www.zivoai.in/api/admin/dashboard', {
          headers: { cookie: `${ADMIN_TOKEN_COOKIE_NAME}=${adminJwt}` },
        })
      );
      assert.equal(revokedAdminDash.status, 401, 'Revoked admin JWT must be rejected on protected admin APIs');

      // Meanwhile, fresh customer session is STILL valid after admin logout!
      const stillActiveCustMe = await meRoute(
        new Request('https://www.zivoai.in/api/auth/me?scope=customer', {
          headers: { cookie: `${CUSTOMER_TOKEN_COOKIE_NAME}=${freshCustomerJwt}` },
        })
      );
      assert.equal(stillActiveCustMe.status, 200);
    } finally {
      await prisma.user.deleteMany({
        where: { id: { in: [adminUser.id, customerUser.id] } },
      }).catch(() => {});
    }
  });
});
