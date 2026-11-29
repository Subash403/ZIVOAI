import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { NextRequest } from 'next/server';
import { resolveSafeCustomerRedirect } from '../src/lib/auth-redirect';
import { proxy } from '../src/proxy';
import {
  ADMIN_TOKEN_COOKIE_NAME,
  CUSTOMER_TOKEN_COOKIE_NAME,
  signAdminToken,
  signAuthToken,
  verifyAdminToken,
} from '../src/lib/auth';
import { POST as logoutRoute } from '../src/app/api/auth/logout/route';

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

  await t.test('2-5. Customer dashboard Home button, logout to /login, back-button guard, and login Go to Home button', () => {
    const accountPage = fs.readFileSync(path.join(process.cwd(), 'src/app/account/page.tsx'), 'utf8');
    const loginPage = fs.readFileSync(path.join(process.cwd(), 'src/app/login/page.tsx'), 'utf8');
    const navbar = fs.readFileSync(path.join(process.cwd(), 'src/components/Navbar.tsx'), 'utf8');

    // Homepage navbar allows manual access to customer dashboard via accountHref ('/account')
    assert.match(navbar, /accountHref/);
    assert.match(navbar, /'\/account'/);

    // Customer dashboard has Home button linking to '/' (no duplicate Home buttons)
    const homeButtonMatches = accountPage.match(/aria-label="Go to Home"/g) || [];
    assert.equal(homeButtonMatches.length, 1);
    assert.match(accountPage, /href="\/"[\s\S]*?Home[\s\S]*?<\/Link>/);

    // Customer logout redirects cleanly to /login and protects against bfcache back navigation
    assert.match(accountPage, /router\.replace\('\/login'\)/);
    assert.match(accountPage, /window\.addEventListener\('pageshow'/);
    assert.match(accountPage, /if \(loading \|\| !user\)/);

    // Customer login page has visible Go to Home button navigating to '/'
    assert.match(loginPage, /href="\/"[\s\S]*?Go to Home[\s\S]*?<\/Link>/);
  });

  await t.test('6-9. Admin login -> /admin, Admin dashboard Home button, Admin logout -> /admin/login, Admin login Go to Home', () => {
    const adminLogin = fs.readFileSync(path.join(process.cwd(), 'src/app/admin/login/page.tsx'), 'utf8');
    const adminHeader = fs.readFileSync(path.join(process.cwd(), 'src/components/AdminHeader.tsx'), 'utf8');

    // Admin login redirects to /admin and displays Go to Home -> /
    assert.match(adminLogin, /router\.push\('\/admin'\)/);
    assert.match(adminLogin, /href="\/"[\s\S]*?Go to Home[\s\S]*?<\/Link>/);

    // Admin header has Home button -> / (no duplicate), logout -> /admin/login, and bfcache pageshow guard
    const adminHomeMatches = adminHeader.match(/aria-label="Go to Home"/g) || [];
    assert.equal(adminHomeMatches.length, 1);
    assert.match(adminHeader, /href="\/"[\s\S]*?Home[\s\S]*?<\/Link>/);
    assert.match(adminHeader, /router\.replace\('\/admin\/login'\)/);
    assert.match(adminHeader, /window\.addEventListener\('pageshow'/);
  });

  await t.test('10-13. Protected route guards, no-store cache headers, logout cookie clearing, and session isolation', async () => {
    const customerToken = signAuthToken({ userId: 'cust_nav_1', email: 'cust@example.com', role: 'CUSTOMER' });
    const adminToken = signAdminToken({ userId: 'admin_nav_1', email: 'admin@zivoai.in', role: 'ADMIN' });

    // Customer cannot access /admin routes
    const custAdminReq = new NextRequest('https://zivoai.in/admin/orders', {
      headers: { cookie: `${CUSTOMER_TOKEN_COOKIE_NAME}=${customerToken}` },
    });
    const custAdminRes = proxy(custAdminReq);
    assert.equal(custAdminRes.status, 307);
    assert.match(custAdminRes.headers.get('location') || '', /\/account\?notice=admin_access_restricted/);

    // Logged-out customer cannot access protected customer routes (/account, /checkout)
    const unauthAccountRes = proxy(new NextRequest('https://zivoai.in/account'));
    assert.equal(unauthAccountRes.status, 307);
    assert.match(unauthAccountRes.headers.get('location') || '', /\/login\?from=%2Faccount/);

    const unauthCheckoutRes = proxy(new NextRequest('https://zivoai.in/checkout/proj_123'));
    assert.equal(unauthCheckoutRes.status, 307);
    assert.match(unauthCheckoutRes.headers.get('location') || '', /\/login\?from=%2Fcheckout%2Fproj_123/);

    // Logged-out admin cannot access protected admin routes
    const unauthAdminRes = proxy(new NextRequest('https://zivoai.in/admin'));
    assert.equal(unauthAdminRes.status, 307);
    assert.match(unauthAdminRes.headers.get('location') || '', /\/admin\/login\?from=%2Fadmin/);

    // Authenticated customer & admin dashboard responses enforce no-store to prevent back-button stale cache
    const authAccountRes = proxy(
      new NextRequest('https://zivoai.in/account', {
        headers: { cookie: `${CUSTOMER_TOKEN_COOKIE_NAME}=${customerToken}` },
      })
    );
    assert.equal(authAccountRes.status, 200);
    assert.match(authAccountRes.headers.get('cache-control') || '', /no-store/);

    const authAdminRes = proxy(
      new NextRequest('https://zivoai.in/admin', {
        headers: { cookie: `${ADMIN_TOKEN_COOKIE_NAME}=${adminToken}` },
      })
    );
    assert.equal(authAdminRes.status, 200);
    assert.match(authAdminRes.headers.get('cache-control') || '', /no-store/);

    // Session cookie isolation & logout cookie clearing with no-store
    assert.equal(verifyAdminToken(customerToken), null);
    assert.ok(verifyAdminToken(adminToken)?.role === 'ADMIN');

    const logoutRes = await logoutRoute(
      new Request('https://zivoai.in/api/auth/logout', { method: 'POST' })
    );
    assert.equal(logoutRes.status, 200);
    assert.match(logoutRes.headers.get('cache-control') || '', /no-store/);
    assert.equal(logoutRes.cookies.get(CUSTOMER_TOKEN_COOKIE_NAME)?.value, '');
    assert.equal(logoutRes.cookies.get(ADMIN_TOKEN_COOKIE_NAME)?.value, '');
  });
});
