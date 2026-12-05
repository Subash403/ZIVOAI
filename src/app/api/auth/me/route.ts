import { NextResponse } from 'next/server';
import {
  clearSessionCookie,
  getAdminSession,
  getAuthSession,
  getCustomerOnlySession,
  isSingleSessionTokenRevoked,
} from '@/lib/auth';
import { prisma } from '@/lib/prisma';

function applyNoStore(response: NextResponse): NextResponse {
  response.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  response.headers.set('Pragma', 'no-cache');
  return response;
}

export async function GET(request: Request) {
  const scopeParam = new URL(request.url).searchParams.get('scope')?.toLowerCase();
  const scope =
    scopeParam === 'admin' ? 'ADMIN' : scopeParam === 'customer' ? 'CUSTOMER' : 'ANY';

  const session =
    scope === 'ADMIN'
      ? await getAdminSession(request, { checkRevocation: false })
      : scope === 'CUSTOMER'
      ? await getCustomerOnlySession(request, { checkRevocation: false })
      : await getAuthSession(request, { checkRevocation: false });

  if (!session) {
    return applyNoStore(NextResponse.json({ authenticated: false }, { status: 401 }));
  }

  const cookieScopeToClear: 'ADMIN' | 'CUSTOMER' | 'ALL' =
    scope === 'ADMIN' ? 'ADMIN' : scope === 'CUSTOMER' ? 'CUSTOMER' : session.role;

  const user = await prisma.user.findUnique({
    where: { id: session.userId },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      emailVerified: true,
      tokenVersion: true,
      avatarUrl: true,
      phone: true,
      college: true,
      department: true,
      year: true,
      createdAt: true,
    },
  });

  if (!user || (scope === 'ADMIN' && user.role !== 'ADMIN') || (scope === 'CUSTOMER' && user.role !== 'CUSTOMER')) {
    const res = NextResponse.json({ authenticated: false }, { status: 401 });
    clearSessionCookie(res, cookieScopeToClear);
    return applyNoStore(res);
  }

  // Enforce session revocation when single-session JTI was logged out or tokenVersion was incremented
  const isJtiRevoked = session.jti ? await isSingleSessionTokenRevoked(session.jti) : false;
  if (isJtiRevoked || (session.tokenVersion !== undefined && session.tokenVersion !== user.tokenVersion)) {
    const res = NextResponse.json({ authenticated: false, reason: 'session_revoked' }, { status: 401 });
    clearSessionCookie(res, cookieScopeToClear);
    return applyNoStore(res);
  }

  return applyNoStore(
    NextResponse.json({
      authenticated: true,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        emailVerified: user.emailVerified,
        avatarUrl: user.avatarUrl,
        phone: user.phone,
        college: user.college,
        department: user.department,
        year: user.year,
        createdAt: user.createdAt,
      },
    })
  );
}
