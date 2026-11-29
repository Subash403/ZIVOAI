import { NextResponse } from 'next/server';
import { getAdminSession } from '@/lib/auth';
import {
  getConfiguredSenderAddress,
  getNotificationEmailRecipient,
  sendAdminTestEmailNotification,
} from '@/lib/notifications';
import { checkRateLimit, getClientIp, rateLimitExceededResponse } from '@/lib/rate-limit';
import { recordAdminAuditLog, safeErrorResponse } from '@/lib/security';

/**
 * POST /api/admin/settings/email/test
 * Sends a safe diagnostic test email strictly to process.env.NOTIFICATION_EMAIL.
 * Never accepts or trusts any recipient address from the request body.
 */
export async function POST(request: Request) {
  try {
    const session = await getAdminSession(request);
    if (!session || session.role !== 'ADMIN') {
      return NextResponse.json(
        { error: 'Unauthorized: Administrator privileges required.' },
        { status: 401 }
      );
    }

    const clientIp = getClientIp(request);
    const rl = checkRateLimit(clientIp, {
      keyPrefix: 'admin:settings:email:test',
      windowMs: 10 * 60 * 1000,
      maxRequests: 10,
      cooldownMs: 2 * 60 * 1000,
    });
    if (!rl.allowed) {
      return rateLimitExceededResponse(
        rl,
        'Too many test email requests. Please wait a few minutes before retrying.'
      );
    }

    // Security check: explicitly reject attempts to specify an arbitrary recipient in request body
    const rawBody = await request.text().catch(() => '');
    if (rawBody.trim()) {
      try {
        const parsed = JSON.parse(rawBody) as Record<string, unknown>;
        if (
          parsed &&
          typeof parsed === 'object' &&
          ('to' in parsed || 'recipient' in parsed || 'email' in parsed || 'recipientEmail' in parsed)
        ) {
          return NextResponse.json(
            {
              success: false,
              error:
                'Custom recipient addresses are not permitted. Test emails are delivered exclusively to the server-configured NOTIFICATION_EMAIL.',
            },
            { status: 400 }
          );
        }
      } catch {
        return NextResponse.json({ success: false, error: 'Invalid JSON payload.' }, { status: 400 });
      }
    }

    const configuredRecipient = getNotificationEmailRecipient();
    if (!configuredRecipient) {
      return NextResponse.json(
        {
          success: false,
          error:
            'NOTIFICATION_EMAIL is not configured or is invalid. Set NOTIFICATION_EMAIL in your server environment variables first.',
        },
        { status: 400 }
      );
    }

    const appUrl =
      process.env.APP_URL ||
      process.env.NEXT_PUBLIC_APP_URL ||
      process.env.NEXTAUTH_URL ||
      new URL(request.url).origin;

    const result = await sendAdminTestEmailNotification({
      triggeredBy: session.email,
      appUrl,
    });

    const { from } = getConfiguredSenderAddress();

    await recordAdminAuditLog({
      actor: session,
      action: 'ADMIN_TEST_EMAIL_DISPATCH',
      resourceType: 'EmailSettings',
      resourceId: 'resend',
      metadata: {
        status: result.status,
        ok: result.ok,
        sender: from,
        messageId: result.messageId || null,
      },
      request,
    });

    if (!result.ok) {
      return NextResponse.json(
        {
          success: false,
          status: result.status,
          sender: from,
          error: result.error || 'Test email could not be dispatched. Verify RESEND_API_KEY and sender domain.',
        },
        { status: 502 }
      );
    }

    return NextResponse.json({
      success: true,
      status: result.status,
      sender: from,
      messageId: result.messageId || null,
      message:
        result.status === 'SENT'
          ? 'Diagnostic test email sent successfully via Resend to the configured NOTIFICATION_EMAIL.'
          : 'Diagnostic test email simulated in non-production environment (RESEND_API_KEY is not configured).',
    });
  } catch (error: unknown) {
    return safeErrorResponse(
      error,
      'Failed to send test email. Verify Resend configuration and try again.',
      500,
      'admin:settings:email:test'
    );
  }
}
