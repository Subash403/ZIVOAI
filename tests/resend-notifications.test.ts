import test from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../src/lib/prisma';
import {
  ADMIN_TOKEN_COOKIE_NAME,
  CUSTOMER_TOKEN_COOKIE_NAME,
  signAdminToken,
  signAuthToken,
} from '../src/lib/auth';
import {
  DEFAULT_EMAIL_FROM,
  dispatchOrderConfirmationEmail,
  getConfiguredSenderAddress,
  getNotificationEmailRecipient,
  resetResendClient,
  sanitizeEmailSubject,
  sendAdminDeliveryFailureNotification,
  sendAdminNewEnquiryNotification,
  sendAdminOrderPaidNotification,
  sendCustomProjectProgressNotification,
  sendLeadConfirmationNotification,
  sendTrackingOtpNotification,
  setResendClientForTesting,
  type ResendSendPayload,
} from '../src/lib/notifications';
import { fulfillVerifiedOrder, processOrderNotification } from '../src/lib/payment-fulfillment';
import { POST as testEmailEndpoint } from '../src/app/api/admin/settings/email/test/route';
import { POST as cronNotificationsEndpoint } from '../src/app/api/cron/notifications/route';
import { validateEnvironment } from '../src/lib/security';

test('Resend email configuration defaults, EMAIL_FROM override, and ADMIN_EMAIL isolation', () => {
  const env = process.env as Record<string, string | undefined>;
  const prev = {
    EMAIL_FROM: env.EMAIL_FROM,
    NOTIFICATION_EMAIL: env.NOTIFICATION_EMAIL,
    ADMIN_EMAIL: env.ADMIN_EMAIL,
    RESEND_API_KEY: env.RESEND_API_KEY,
  };

  try {
    delete env.EMAIL_FROM;
    delete env.NOTIFICATION_EMAIL;
    env.ADMIN_EMAIL = 'auth-only-admin@zivoai.in';

    assert.equal(getConfiguredSenderAddress().from, DEFAULT_EMAIL_FROM);
    assert.equal(getConfiguredSenderAddress().from, 'Zivo AI <notifications@zivoai.in>');
    assert.equal(getConfiguredSenderAddress().isExplicit, false);

    // NOTIFICATION_EMAIL must NEVER fall back to ADMIN_EMAIL
    assert.equal(getNotificationEmailRecipient(), null);

    env.EMAIL_FROM = 'Zivo AI Custom <alerts@zivoai.in>';
    assert.equal(getConfiguredSenderAddress().from, 'Zivo AI Custom <alerts@zivoai.in>');
    assert.equal(getConfiguredSenderAddress().isExplicit, true);

    env.NOTIFICATION_EMAIL = 'ops@zivoai.in';
    assert.equal(getNotificationEmailRecipient(), 'ops@zivoai.in');

    // Reject header injection or malformed NOTIFICATION_EMAIL
    env.NOTIFICATION_EMAIL = 'ops@zivoai.in\r\nBcc: evil@example.com';
    assert.equal(getNotificationEmailRecipient(), null);

    // validateEnvironment keeps ADMIN_EMAIL strictly in auth category and checks Resend keys
    env.RESEND_API_KEY = 're_test_mock_key_123456';
    env.NOTIFICATION_EMAIL = 'ops@zivoai.in';
    const report = validateEnvironment();
    const adminCheck = report.checks.find((c) => c.key === 'ADMIN_EMAIL');
    const resendCheck = report.checks.find((c) => c.key === 'RESEND_API_KEY');
    const notifCheck = report.checks.find((c) => c.key === 'NOTIFICATION_EMAIL');
    assert.equal(adminCheck?.category, 'auth');
    assert.equal(resendCheck?.category, 'email');
    assert.equal(resendCheck?.configured, true);
    assert.equal(notifCheck?.category, 'email');
    assert.equal(notifCheck?.configured, true);
  } finally {
    Object.entries(prev).forEach(([k, v]) => {
      if (v === undefined) delete env[k];
      else env[k] = v;
    });
  }
});

test('Resend mocked dispatch covers all 4 customer workflows, HTML escaping, and production fail-closed', async () => {
  const env = process.env as Record<string, string | undefined>;
  const prevNodeEnv = env.NODE_ENV;
  const prevApiKey = env.RESEND_API_KEY;
  const prevFrom = env.EMAIL_FROM;
  const suffix = `RESEND_${Date.now()}`;
  const sentPayloads: ResendSendPayload[] = [];

  delete env.EMAIL_FROM;
  setResendClientForTesting({
    emails: {
      send: async (payload) => {
        sentPayloads.push(payload);
        return { data: { id: `re_msg_${sentPayloads.length}` }, error: null };
      },
    },
  });

  const project = await prisma.project.create({
    data: {
      title: 'Resend Test <Project>',
      slug: `resend-test-${suffix}`,
      shortDescription: 'test',
      fullDescription: 'test',
      category: 'AI',
      technologies: '["Next.js"]',
      difficulty: 'Intermediate',
      projectType: 'Web',
      mainImage: '/img.png',
      price: 1999,
    },
  });
  const order = await prisma.order.create({
    data: {
      orderId: `ORD-${suffix}`,
      studentName: 'Jane <script>alert(1)</script>',
      email: 'jane@example.com',
      phone: '9999999999',
      projectId: project.id,
      projectName: project.title,
      amount: 1999,
      paymentStatus: 'PAID',
    },
  });

  try {
    // 1. Order confirmation
    const orderRes = await dispatchOrderConfirmationEmail({
      orderId: order.orderId,
      studentName: order.studentName,
      email: order.email,
      projectName: order.projectName,
      amount: order.amount,
      receiptUrl: `https://zivoai.in/orders/confirmation/${order.orderId}?token=abc`,
    });
    assert.equal(orderRes.ok, true);
    assert.equal(orderRes.status, 'SENT');
    assert.equal(orderRes.messageId, 're_msg_1');
    const updatedOrder = await prisma.order.findUnique({ where: { id: order.id } });
    assert.equal(updatedOrder?.notificationSent, true);

    // 2. Lead confirmation
    const leadRes = await sendLeadConfirmationNotification({
      leadId: `LD-${suffix}`,
      studentName: 'Bob <b>Builder</b>',
      email: 'bob@example.com',
      projectName: 'AI Agent',
      phone: '9876543210',
    });
    assert.equal(leadRes.status, 'SENT');

    // 3. Progress update
    const stageRes = await sendCustomProjectProgressNotification({
      leadId: `LD-${suffix}`,
      studentName: 'Bob',
      email: 'bob@example.com',
      stage: 'Architecture Approved',
      customerMessage: 'Moving to sprint <1>',
    });
    assert.equal(stageRes.status, 'SENT');

    // 4. Tracking OTP
    const otpRes = await sendTrackingOtpNotification({
      lookupId: order.orderId,
      email: 'jane@example.com',
      otp: '482910',
    });
    assert.equal(otpRes.status, 'SENT');

    assert.equal(sentPayloads.length, 4);
    for (const p of sentPayloads) {
      assert.equal(p.from, 'Zivo AI <notifications@zivoai.in>');
    }
    assert.ok(!sentPayloads[0].html.includes('<script>'), 'Dynamic HTML must be escaped');
    assert.ok(sentPayloads[0].html.includes('&lt;script&gt;'));

    // 5. Production fail-closed when RESEND_API_KEY is missing
    resetResendClient();
    delete env.RESEND_API_KEY;
    env.NODE_ENV = 'production';
    const prodFail = await sendTrackingOtpNotification({
      lookupId: `LD-${suffix}`,
      email: 'jane@example.com',
      otp: '123456',
    });
    assert.equal(prodFail.ok, false);
    assert.equal(prodFail.status, 'FAILED');
    assert.match(prodFail.error || '', /RESEND_API_KEY/i);

    // 6. Secret redaction if provider error ever echoes a key
    env.NODE_ENV = 'test';
    env.RESEND_API_KEY = 're_super_secret_token_987654321';
    setResendClientForTesting({
      emails: {
        send: async () => ({
          data: null,
          error: { message: 'Invalid key re_super_secret_token_987654321 rejected' },
        }),
      },
    });
    const redactedRes = await sendTrackingOtpNotification({
      lookupId: `LD-${suffix}`,
      email: 'jane@example.com',
      otp: '654321',
    });
    assert.equal(redactedRes.ok, false);
    assert.equal(redactedRes.status, 'FAILED');
    assert.ok(!(redactedRes.error || '').includes('re_super_secret_token_987654321'));
    assert.ok((redactedRes.error || '').includes('[REDACTED_RESEND_KEY]'));
  } finally {
    resetResendClient();
    env.NODE_ENV = prevNodeEnv;
    if (prevApiKey === undefined) delete env.RESEND_API_KEY;
    else env.RESEND_API_KEY = prevApiKey;
    if (prevFrom === undefined) delete env.EMAIL_FROM;
    else env.EMAIL_FROM = prevFrom;

    await prisma.notificationLog.deleteMany({
      where: {
        OR: [{ orderId: order.orderId }, { recipientEmail: { in: ['jane@example.com', 'bob@example.com'] } }],
      },
    });
    await prisma.order.delete({ where: { id: order.id } }).catch(() => {});
    await prisma.project.delete({ where: { id: project.id } }).catch(() => {});
  }
});

test('POST /api/admin/settings/email/test enforces admin auth, NOTIFICATION_EMAIL, and recipient restriction', async () => {
  const env = process.env as Record<string, string | undefined>;
  const prevNotif = env.NOTIFICATION_EMAIL;
  const sentPayloads: ResendSendPayload[] = [];

  const adminCookie = `${ADMIN_TOKEN_COOKIE_NAME}=${signAdminToken({
    userId: 'admin_test_email',
    email: 'admin-auth@zivoai.in',
    role: 'ADMIN',
  })}`;
  const customerCookie = `${CUSTOMER_TOKEN_COOKIE_NAME}=${signAuthToken({
    userId: 'cust_test_email',
    email: 'customer@example.com',
    role: 'CUSTOMER',
  })}`;

  try {
    // 1. Rejects unauthenticated request
    const unauthRes = await testEmailEndpoint(
      new Request('https://zivoai.in/api/admin/settings/email/test', {
        method: 'POST',
        headers: { 'x-forwarded-for': '198.51.100.11' },
      })
    );
    assert.equal(unauthRes.status, 401);

    // 2. Rejects non-admin customer session
    const custRes = await testEmailEndpoint(
      new Request('https://zivoai.in/api/admin/settings/email/test', {
        method: 'POST',
        headers: { cookie: customerCookie, 'x-forwarded-for': '198.51.100.12' },
      })
    );
    assert.equal(custRes.status, 401);

    // 3. Rejects arbitrary recipient supplied in request body
    env.NOTIFICATION_EMAIL = 'ops-alerts@zivoai.in';
    const overrideAttempt = await testEmailEndpoint(
      new Request('https://zivoai.in/api/admin/settings/email/test', {
        method: 'POST',
        headers: {
          cookie: adminCookie,
          'content-type': 'application/json',
          'x-forwarded-for': '198.51.100.13',
        },
        body: JSON.stringify({ to: 'attacker@evil.example' }),
      })
    );
    assert.equal(overrideAttempt.status, 400);
    const overrideJson = await overrideAttempt.json();
    assert.equal(overrideJson.success, false);
    assert.match(overrideJson.error, /NOTIFICATION_EMAIL/);

    // 4. Rejects when NOTIFICATION_EMAIL is missing
    delete env.NOTIFICATION_EMAIL;
    const missingNotifRes = await testEmailEndpoint(
      new Request('https://zivoai.in/api/admin/settings/email/test', {
        method: 'POST',
        headers: { cookie: adminCookie, 'x-forwarded-for': '198.51.100.14' },
      })
    );
    assert.equal(missingNotifRes.status, 400);

    // 5. Sends exclusively to NOTIFICATION_EMAIL via mocked Resend for authenticated admin
    env.NOTIFICATION_EMAIL = 'ops-alerts@zivoai.in';
    setResendClientForTesting({
      emails: {
        send: async (payload) => {
          sentPayloads.push(payload);
          return { data: { id: 're_test_ok_001' }, error: null };
        },
      },
    });
    const okRes = await testEmailEndpoint(
      new Request('https://zivoai.in/api/admin/settings/email/test', {
        method: 'POST',
        headers: { cookie: adminCookie, 'x-forwarded-for': '198.51.100.15' },
      })
    );
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.success, true);
    assert.equal(okJson.status, 'SENT');
    assert.equal(okJson.messageId, 're_test_ok_001');
    assert.equal(sentPayloads.length, 1);
    assert.deepEqual(sentPayloads[0].to, ['ops-alerts@zivoai.in']);
    assert.equal(sentPayloads[0].from, 'Zivo AI <notifications@zivoai.in>');
  } finally {
    resetResendClient();
    if (prevNotif === undefined) delete env.NOTIFICATION_EMAIL;
    else env.NOTIFICATION_EMAIL = prevNotif;
    await prisma.notificationLog.deleteMany({
      where: { type: 'ADMIN_EMAIL_TEST', recipientEmail: 'ops-alerts@zivoai.in' },
    });
    await prisma.adminAuditLog.deleteMany({
      where: { action: 'ADMIN_TEST_EMAIL_DISPATCH', actorEmail: 'admin-auth@zivoai.in' },
    });
  }
});

test('Verified payment admin notifications are idempotent and failures never reverse payment', async () => {
  const env = process.env as Record<string, string | undefined>;
  const prevNotif = env.NOTIFICATION_EMAIL;
  env.NOTIFICATION_EMAIL = 'ops-orders@zivoai.in';

  const suffix = `IDEMP_${Date.now()}`;
  const sentPayloads: ResendSendPayload[] = [];
  setResendClientForTesting({
    emails: {
      send: async (payload) => {
        sentPayloads.push(payload);
        return { data: { id: `re_ord_${sentPayloads.length}` }, error: null };
      },
    },
  });

  const project = await prisma.project.create({
    data: {
      title: 'Idempotent AI Starter',
      slug: `idemp-ai-${suffix}`,
      shortDescription: 'test',
      fullDescription: 'test',
      category: 'AI',
      technologies: '["Next.js"]',
      difficulty: 'Beginner',
      projectType: 'Web',
      mainImage: '/img.png',
      price: 2500,
      salesType: 'call', // avoids local file lookup while testing verified order fulfillment
    },
  });
  const order = await prisma.order.create({
    data: {
      orderId: `ORD-${suffix}`,
      studentName: 'Idem Student',
      email: 'idem.student@example.com',
      phone: '9999999999',
      projectId: project.id,
      projectName: project.title,
      amount: 2500,
      paymentStatus: 'CREATED',
    },
  });

  try {
    // First verified fulfillment: transitions to PAID, dispatches customer confirmation + 1 admin alert
    const first = await fulfillVerifiedOrder({
      internalOrderId: order.orderId,
      razorpayPaymentId: `pay_${suffix}`,
      origin: 'https://zivoai.in',
    });
    assert.equal(first.paymentStatus, 'PAID');

    // Replay fulfillment (simulating duplicate verify or webhook replay)
    const replay = await fulfillVerifiedOrder({
      internalOrderId: order.orderId,
      razorpayPaymentId: `pay_${suffix}`,
      origin: 'https://zivoai.in',
    });
    assert.equal(replay.paymentStatus, 'PAID');

    const adminOrderEmails = sentPayloads.filter((p) =>
      Array.isArray(p.to) ? p.to.includes('ops-orders@zivoai.in') : p.to === 'ops-orders@zivoai.in'
    );
    const customerEmails = sentPayloads.filter((p) =>
      Array.isArray(p.to) ? p.to.includes('idem.student@example.com') : p.to === 'idem.student@example.com'
    );
    assert.equal(adminOrderEmails.length, 1, 'Admin paid-order email must be sent exactly once');
    assert.equal(customerEmails.length, 1, 'Customer order email must be sent exactly once');

    // Direct duplicate call to sendAdminOrderPaidNotification is also deduplicated
    const dupAdmin = await sendAdminOrderPaidNotification({
      orderId: order.orderId,
      studentName: order.studentName,
      customerEmail: order.email,
      projectName: order.projectName,
      amount: order.amount,
      deliveryStatus: 'PENDING',
    });
    assert.equal(dupAdmin.status, 'SKIPPED');

    // Admin delivery failure notification deduplication + enquiry notification
    const failAlert1 = await sendAdminDeliveryFailureNotification({
      orderId: order.orderId,
      studentName: order.studentName,
      customerEmail: order.email,
      projectName: order.projectName,
      failureCategory: 'ASSET_MISSING',
      reason: 'Missing archive in storage',
    });
    assert.equal(failAlert1.status, 'SENT');
    const failAlert2 = await sendAdminDeliveryFailureNotification({
      orderId: order.orderId,
      studentName: order.studentName,
      customerEmail: order.email,
      projectName: order.projectName,
      failureCategory: 'ASSET_MISSING',
      reason: 'Missing archive in storage',
    });
    assert.equal(failAlert2.status, 'SKIPPED');

    const enqAlert = await sendAdminNewEnquiryNotification({
      leadId: `LD-${suffix}`,
      studentName: 'New Lead',
      customerEmail: 'lead@example.com',
      phone: '9876543210',
      projectName: 'Custom LLM',
      requirements: 'Need RAG pipeline',
    });
    assert.equal(enqAlert.status, 'SENT');

    // Outbox retry succeeds via mocked Resend when reset to FAILED
    await prisma.orderNotification.update({
      where: { orderId: order.orderId },
      data: { status: 'FAILED', nextAttemptAt: new Date(Date.now() - 1000) },
    });
    const retried = await processOrderNotification(order.orderId, 'https://zivoai.in');
    assert.equal(retried, true);
    const outboxAfter = await prisma.orderNotification.findUnique({ where: { orderId: order.orderId } });
    assert.equal(outboxAfter?.status, 'SENT');
  } finally {
    resetResendClient();
    if (prevNotif === undefined) delete env.NOTIFICATION_EMAIL;
    else env.NOTIFICATION_EMAIL = prevNotif;

    await prisma.notificationLog.deleteMany({
      where: {
        OR: [{ orderId: order.orderId }, { recipientEmail: 'ops-orders@zivoai.in' }],
      },
    });
    await prisma.orderNotification.deleteMany({ where: { orderId: order.orderId } });
    await prisma.order.delete({ where: { id: order.id } }).catch(() => {});
    await prisma.project.delete({ where: { id: project.id } }).catch(() => {});
  }
});

test('Email subject CR/LF injection is sanitized and CRON_SECRET validation fails closed', async () => {
  const env = process.env as Record<string, string | undefined>;
  const prevCron = env.CRON_SECRET;
  const sentPayloads: ResendSendPayload[] = [];

  setResendClientForTesting({
    emails: {
      send: async (payload) => {
        sentPayloads.push(payload);
        return { data: { id: 're_subj_001' }, error: null };
      },
    },
  });

  try {
    // 1. Direct sanitizeEmailSubject strips CR/LF sequences
    const cleaned = sanitizeEmailSubject('Progress\r\nBcc: attacker@evil.example\nX-Injected: yes');
    assert.ok(!/[\r\n]/.test(cleaned));
    assert.equal(cleaned, 'Progress Bcc: attacker@evil.example X-Injected: yes');

    // 2. End-to-end dispatch strips CR/LF from malicious dynamic subject inputs before Resend send
    const res = await sendCustomProjectProgressNotification({
      leadId: 'LD-INJ-1',
      studentName: 'Test User',
      email: 'subject.test@example.com',
      stage: 'Build Ready\r\nBcc: evil@attacker.test\nCc: steal@attacker.test',
      customerMessage: 'Update message',
    });
    assert.equal(res.status, 'SENT');
    assert.equal(sentPayloads.length, 1);
    assert.ok(!/[\r\n]/.test(sentPayloads[0].subject), 'Dispatched email subject must contain zero CR/LF');

    // 3. CRON_SECRET environment validation & fail-closed cron endpoint
    delete env.CRON_SECRET;
    const reportMissing = validateEnvironment();
    const cronCheckMissing = reportMissing.checks.find((c) => c.key === 'CRON_SECRET');
    assert.equal(cronCheckMissing?.category, 'cron');
    assert.equal(cronCheckMissing?.requiredInProd, true);
    assert.equal(cronCheckMissing?.configured, false);
    assert.ok(reportMissing.missingRequired.includes('CRON_SECRET'));

    const failClosedRes = await cronNotificationsEndpoint(
      new Request('https://zivoai.in/api/cron/notifications', {
        method: 'POST',
        headers: { authorization: 'Bearer ' },
      })
    );
    assert.equal(failClosedRes.status, 401);

    env.CRON_SECRET = 'cron_test_secret_value_123456';
    const reportPresent = validateEnvironment();
    const cronCheckPresent = reportPresent.checks.find((c) => c.key === 'CRON_SECRET');
    assert.equal(cronCheckPresent?.configured, true);

    const wrongTokenRes = await cronNotificationsEndpoint(
      new Request('https://zivoai.in/api/cron/notifications', {
        method: 'POST',
        headers: { authorization: 'Bearer wrong_secret' },
      })
    );
    assert.equal(wrongTokenRes.status, 401);
  } finally {
    resetResendClient();
    if (prevCron === undefined) delete env.CRON_SECRET;
    else env.CRON_SECRET = prevCron;
    await prisma.notificationLog.deleteMany({
      where: { recipientEmail: 'subject.test@example.com' },
    });
  }
});
