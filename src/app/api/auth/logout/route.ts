import { NextResponse } from 'next/server';
import {
  clearSessionCookie,
  getAdminSession,
  getAuthSession,
  getCustomerOnlySession,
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

  // Server-side session revocation: increment tokenVersion for the target role session(s)
  // so that any replayed JWT from before logout is rejected by server-side checks.
  const userIdsToRevoke = new Set<string>();

  if (scope === 'ADMIN') {
    const adminSession = await getAdminSession(request, { checkRevocation: false });
    if (adminSession?.userId) {
      userIdsToRevoke.add(adminSession.userId);
    }
  } else if (scope === 'CUSTOMER') {
    const customerSession = await getCustomerOnlySession(request, { checkRevocation: false });
    if (customerSession?.userId) {
      userIdsToRevoke.add(customerSession.userId);
    }
  } else {
    const [adminSession, customerSession, fallbackSession] = await Promise.all([
      getAdminSession(request, { checkRevocation: false }),
      getCustomerOnlySession(request, { checkRevocation: false }),
      getAuthSession(request, { checkRevocation: false }),
    ]);
    if (adminSession?.userId) userIdsToRevoke.add(adminSession.userId);
    if (customerSession?.userId) userIdsToRevoke.add(customerSession.userId);
    if (fallbackSession?.userId) userIdsToRevoke.add(fallbackSession.userId);
  }

  for (const userId of userIdsToRevoke) {
    await prisma.user
      .update({
        where: { id: userId },
        data: { tokenVersion: { increment: 1 } },
      })
      .catch(() => {});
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
