import { NextResponse } from 'next/server';
import {
  clearSessionCookie,
  getAdminSession,
  getAuthSession,
  getCustomerOnlySession,
  revokeSingleSessionToken,
  type AuthPayload,
} from '@/lib/auth';
import { prisma } from '@/lib/prisma';

type LogoutScope = 'ADMIN' | 'CUSTOMER' | 'ALL';

function normalizeLogoutScope(rawScope: unknown): LogoutScope {
  if (rawScope === 'ADMIN' || rawScope === 'CUSTOMER' || rawScope === 'ALL') {
    return rawScope;
  }
  return 'ALL';
}

export async function POST(request: Request) {
  let allDevices = false;
  let scope: LogoutScope = 'ALL';

  try {
    const body = await request.json().catch(() => null);
    if (body && typeof body === 'object') {
      allDevices = body.allDevices === true;
      scope = normalizeLogoutScope((body as { scope?: unknown }).scope);
    }
  } catch {
    allDevices = false;
    scope = 'ALL';
  }

  // Collect only the session(s) matching the requested logout scope.
  // Standard logout revokes ONLY the current browser's JWT (jti) so other employees sharing
  // the same admin account (e.g. concurrent ZIP uploads) are NOT forcefully logged out.
  // Explicit allDevices === true increments tokenVersion to invalidate every active device.
  const sessionsToLogout: AuthPayload[] = [];

  if (scope === 'ADMIN') {
    const adminSession = await getAdminSession(request, { checkRevocation: false });
    if (adminSession) sessionsToLogout.push(adminSession);
  } else if (scope === 'CUSTOMER') {
    const customerSession = await getCustomerOnlySession(request, { checkRevocation: false });
    if (customerSession) sessionsToLogout.push(customerSession);
  } else {
    const [adminSession, customerSession, fallbackSession] = await Promise.all([
      getAdminSession(request, { checkRevocation: false }),
      getCustomerOnlySession(request, { checkRevocation: false }),
      getAuthSession(request, { checkRevocation: false }),
    ]);
    if (adminSession) sessionsToLogout.push(adminSession);
    if (customerSession) sessionsToLogout.push(customerSession);
    if (fallbackSession) sessionsToLogout.push(fallbackSession);
  }

  const uniqueJtis = new Set<string>();
  const uniqueUserIds = new Set<string>();
  for (const sess of sessionsToLogout) {
    if (sess.jti) uniqueJtis.add(sess.jti);
    if (sess.userId) uniqueUserIds.add(sess.userId);
  }

  for (const jti of uniqueJtis) {
    await revokeSingleSessionToken(jti);
  }

  if (allDevices) {
    for (const userId of uniqueUserIds) {
      await prisma.user
        .update({
          where: { id: userId },
          data: { tokenVersion: { increment: 1 } },
        })
        .catch(() => {});
    }
  }

  const response = NextResponse.json({
    success: true,
    scope,
    message: allDevices ? 'Signed out from all sessions.' : 'Logged out successfully',
  });
  response.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  response.headers.set('Pragma', 'no-cache');
  clearSessionCookie(response, scope);
  return response;
}
