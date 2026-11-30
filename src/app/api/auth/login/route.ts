import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import {
  clearSessionCookie,
  comparePassword,
  hashPassword,
  setSessionCookie,
} from '@/lib/auth';
import { checkRateLimit, getClientIp, rateLimitExceededResponse } from '@/lib/rate-limit';

export async function POST(request: Request) {
  try {
    const clientIp = getClientIp(request);
    const ipLimit = checkRateLimit(clientIp, {
      keyPrefix: 'auth:login:ip',
      windowMs: 15 * 60 * 1000,
      maxRequests: 20,
      cooldownMs: 5 * 60 * 1000,
    });
    if (!ipLimit.allowed) {
      return rateLimitExceededResponse(ipLimit, 'Too many login attempts. Please wait and try again.');
    }

    const { email, password, adminOnly } = await request.json();

    if (!email || !password) {
      return NextResponse.json(
        { error: 'Email and password are required' },
        { status: 400 }
      );
    }

    const trimmedEmail = String(email).toLowerCase().trim();
    const emailLimit = checkRateLimit(trimmedEmail, {
      keyPrefix: 'auth:login:email',
      windowMs: 15 * 60 * 1000,
      maxRequests: 10,
      cooldownMs: 5 * 60 * 1000,
    });
    if (!emailLimit.allowed) {
      return rateLimitExceededResponse(emailLimit, 'Too many failed sign-in attempts for this account. Please wait.');
    }
    let user = await prisma.user.findUnique({
      where: { email: trimmedEmail },
    });

    const envAdminEmail = process.env.ADMIN_EMAIL?.toLowerCase().trim();
    const envAdminPassword = process.env.ADMIN_PASSWORD;
    const isEnvAdminAttempt =
      Boolean(envAdminEmail &&
      envAdminPassword &&
      trimmedEmail === envAdminEmail &&
      password === envAdminPassword);

    // If user does not exist yet, but matches .env ADMIN_EMAIL and ADMIN_PASSWORD, create it automatically
    if (!user && isEnvAdminAttempt) {
      const hashedPassword = await hashPassword(password);
      user = await prisma.user.create({
        data: {
          name: 'Super Admin',
          email: trimmedEmail,
          password: hashedPassword,
          role: 'ADMIN',
        },
      });
    }

    if (!user) {
      return NextResponse.json(
        { error: 'Invalid credentials' },
        { status: 401 }
      );
    }

    if (user.role === 'ADMIN') {
      if (process.env.NODE_ENV === 'production' && password === 'adminpassword123') {
        return NextResponse.json(
          { error: 'Default demo password cannot be used in production. Please set a secure ADMIN_PASSWORD.' },
          { status: 403 }
        );
      }
    }

    if (!user.password) {
      return NextResponse.json(
        { error: 'This account was created with Google. Please use Continue with Google.' },
        { status: 400 }
      );
    }

    let isPasswordValid = await comparePassword(password, user.password);

    // If password in DB was out of sync with .env, auto-update the DB hash and allow login
    if (!isPasswordValid && isEnvAdminAttempt && user.role === 'ADMIN') {
      const updatedHash = await hashPassword(password);
      await prisma.user.update({
        where: { id: user.id },
        data: { password: updatedHash },
      });
      isPasswordValid = true;
    }

    if (!isPasswordValid) {
      return NextResponse.json(
        { error: 'Invalid credentials' },
        { status: 401 }
      );
    }

    if (adminOnly && user.role !== 'ADMIN') {
      return NextResponse.json(
        { error: 'Access denied: Administrator privileges required.' },
        { status: 403 }
      );
    }

    const userRole = (user.role as 'ADMIN' | 'CUSTOMER') || 'CUSTOMER';

    const response = NextResponse.json({
      success: true,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        avatarUrl: user.avatarUrl,
      },
    });
    response.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    response.headers.set('Pragma', 'no-cache');

    clearSessionCookie(response, userRole === 'ADMIN' ? 'CUSTOMER' : 'ADMIN');
    setSessionCookie(response, {
      userId: user.id,
      email: user.email,
      role: userRole,
      name: user.name,
      tokenVersion: user.tokenVersion,
    });

    return response;
  } catch (error: unknown) {
    console.error('Login error:', error);
    return NextResponse.json(
      { error: 'Internal server error during login' },
      { status: 500 }
    );
  }
}
