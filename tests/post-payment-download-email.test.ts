import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { prisma } from '../src/lib/prisma';
import {
  ORDER_DOWNLOAD_READY_SUBJECT,
  resetResendClient,
  setResendClientForTesting,
  type ResendSendPayload,
} from '../src/lib/notifications';
import { fulfillVerifiedOrder, processOrderNotification } from '../src/lib/payment-fulfillment';
import { POST as verifyPaymentRoute } from '../src/app/api/payments/verify/route';
import { POST as webhookRoute } from '../src/app/api/payments/webhook/route';
import { GET as downloadOrderRoute } from '../src/app/api/orders/download/[orderId]/route';
import { uploadPrivateAsset } from '../src/lib/storage';

function extractDownloadButtonHref(html: string): string | null {
  const match = html.match(/<a\s+href="([^"]+)"[^>]*>\s*Download Your Project\s*<\/a>/i);
  if (!match?.[1]) return null;
  return match[1].replace(/&amp;/g, '&');
}

test('Post-payment download email: verified fulfillment sends branded email, button downloads ZIP, rejects duplicates/expired/limit', async () => {
  const env = process.env as Record<string, string | undefined>;
  const prevNotif = env.NOTIFICATION_EMAIL;
  const prevWebhookSecret = env.RAZORPAY_WEBHOOK_SECRET;
  delete env.NOTIFICATION_EMAIL; // isolate customer download email assertions

  const suffix = `DLMAIL_${Date.now()}`;
  const sampleZip = Buffer.from(`PK\x03\x04ZivoProjectArchive-${suffix}`);
  const uploaded = await uploadPrivateAsset({
    buffer: sampleZip,
    originalName: `zivo-ai-kit-${suffix}.zip`,
    mimeType: 'application/zip',
  });

  const sentPayloads: ResendSendPayload[] = [];
  setResendClientForTesting({
    emails: {
      send: async (payload) => {
        sentPayloads.push(payload);
        return { data: { id: `re_dl_${sentPayloads.length}` }, error: null };
      },
    },
  });

  const project = await prisma.project.create({
    data: {
      title: 'Autonomous RAG Copilot Kit',
      slug: `rag-copilot-${suffix}`,
      shortDescription: 'Production RAG architecture',
      fullDescription: 'Full source code and setup guide',
      category: 'AI',
      technologies: '["Next.js","TypeScript"]',
      difficulty: 'Advanced',
      projectType: 'Full-Stack AI',
      mainImage: '/brand/zivo-og.png',
      price: 3999,
      salesType: 'fixed',
      downloadFileUrl: uploaded.key,
      downloadFileName: `zivo-ai-kit-${suffix}.zip`,
    },
  });

  const order = await prisma.order.create({
    data: {
      orderId: `ORD-${suffix}`,
      studentName: 'Aarav Sharma',
      email: 'aarav.customer@example.com',
      phone: '9876543210',
      projectId: project.id,
      projectName: project.title,
      amount: 3999,
      currency: 'INR',
      razorpayOrderId: `order_${suffix}`,
      paymentStatus: 'CREATED',
      downloadLimit: 2,
    },
  });

  try {
    // 1. Successful verified payment fulfillment triggers customer download email via Resend
    const fulfilled = await fulfillVerifiedOrder({
      internalOrderId: order.orderId,
      razorpayPaymentId: `pay_${suffix}`,
      origin: 'https://zivoai.in',
    });

    assert.equal(fulfilled.paymentStatus, 'PAID');
    assert.equal(fulfilled.deliveryStatus, 'ASSET_READY');
    assert.ok(fulfilled.downloadToken, 'Order must have a generated secure download token');
    assert.ok(fulfilled.downloadTokenExpiry, 'Order must have a download expiry timestamp');

    assert.equal(sentPayloads.length, 1, 'Exactly one customer download email must be sent');
    const mail = sentPayloads[0];
    assert.equal(mail.from, 'Zivo AI <notifications@zivoai.in>');
    assert.deepEqual(mail.to, ['aarav.customer@example.com']);
    assert.equal(mail.subject, ORDER_DOWNLOAD_READY_SUBJECT);
    assert.equal(mail.subject, 'Your Zivo AI Project Is Ready – Download Now!');

    // Verify all required content elements in HTML
    assert.match(mail.html, /Zivo AI/);
    assert.match(mail.html, /Aarav Sharma/);
    assert.match(mail.html, new RegExp(order.orderId));
    assert.match(mail.html, /Autonomous RAG Copilot Kit/);
    assert.match(mail.html, /3,999/);
    assert.match(mail.html, /Download Your Project/);
    assert.match(mail.html, /Download Instructions/i);
    assert.match(mail.html, /Link Expires:/i);
    assert.match(mail.html, /Up to 2 downloads/i);
    assert.match(mail.html, /notifications@zivoai\.in/);
    assert.ok(
      !mail.html.includes('r2.cloudflarestorage.com'),
      'Email must NEVER expose permanent private Cloudflare R2 URLs'
    );

    // 2. Download button opens the exact secure tokenized download endpoint and streams the ZIP
    const downloadHref = extractDownloadButtonHref(mail.html);
    assert.ok(downloadHref, 'Download Your Project button href must be present');
    assert.ok(
      downloadHref.startsWith(`https://zivoai.in/api/orders/download/${encodeURIComponent(order.orderId)}?token=`),
      `Unexpected download URL: ${downloadHref}`
    );

    const dlRes1 = await downloadOrderRoute(new Request(downloadHref), {
      params: Promise.resolve({ orderId: order.orderId }),
    });
    assert.equal(dlRes1.status, 200);
    const dlBuf1 = Buffer.from(await dlRes1.arrayBuffer());
    assert.deepEqual(dlBuf1, sampleZip);

    // 3. Duplicate fulfillment & duplicate webhook send NO duplicate email
    await fulfillVerifiedOrder({
      internalOrderId: order.orderId,
      razorpayPaymentId: `pay_${suffix}`,
      origin: 'https://zivoai.in',
    });
    assert.equal(sentPayloads.length, 1, 'Repeated fulfillment must not send duplicate email');

    env.RAZORPAY_WEBHOOK_SECRET = `whsec_${suffix}`;
    const webhookPayload = JSON.stringify({
      id: `evt_dup_${suffix}`,
      event: 'payment.captured',
      payload: { payment: { entity: { id: `pay_${suffix}`, order_id: `order_${suffix}` } } },
    });
    const sig = crypto.createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET).update(webhookPayload).digest('hex');
    // Seed as already PROCESSED to simulate webhook replay
    await prisma.paymentWebhookEvent.create({
      data: {
        eventKey: `evt_dup_${suffix}`,
        eventType: 'payment.captured',
        razorpayOrderId: `order_${suffix}`,
        razorpayPaymentId: `pay_${suffix}`,
        payloadHash: crypto.createHash('sha256').update(webhookPayload).digest('hex'),
        status: 'PROCESSED',
        processedAt: new Date(),
      },
    });
    const dupWebhookRes = await webhookRoute(
      new Request('https://zivoai.in/api/payments/webhook', {
        method: 'POST',
        headers: { 'x-razorpay-signature': sig },
        body: webhookPayload,
      })
    );
    assert.equal(dupWebhookRes.status, 200);
    assert.equal(sentPayloads.length, 1, 'Duplicate webhook replay must not send duplicate email');

    // 4. Download limit reached -> download denied (429)
    const dlRes2 = await downloadOrderRoute(new Request(downloadHref), {
      params: Promise.resolve({ orderId: order.orderId }),
    });
    assert.equal(dlRes2.status, 200); // 2nd of 2 allowed downloads
    const dlRes3 = await downloadOrderRoute(new Request(downloadHref), {
      params: Promise.resolve({ orderId: order.orderId }),
    });
    assert.equal(dlRes3.status, 429, 'Download must be denied once downloadLimit is reached');

    // 5. Expired token -> download denied (410)
    await prisma.order.update({
      where: { id: order.id },
      data: { downloadCount: 0, downloadTokenExpiry: new Date(Date.now() - 60_000) },
    });
    const expiredRes = await downloadOrderRoute(new Request(downloadHref), {
      params: Promise.resolve({ orderId: order.orderId }),
    });
    assert.equal(expiredRes.status, 410, 'Expired download token must be denied with 410 Gone');
  } finally {
    resetResendClient();
    if (prevNotif === undefined) delete env.NOTIFICATION_EMAIL;
    else env.NOTIFICATION_EMAIL = prevNotif;
    if (prevWebhookSecret === undefined) delete env.RAZORPAY_WEBHOOK_SECRET;
    else env.RAZORPAY_WEBHOOK_SECRET = prevWebhookSecret;

    const localFile = path.join(process.cwd(), 'storage', 'private-downloads', path.basename(uploaded.key));
    fs.rmSync(localFile, { force: true });
    await prisma.downloadLog.deleteMany({ where: { orderId: order.orderId } });
    await prisma.notificationLog.deleteMany({ where: { orderId: order.orderId } });
    await prisma.orderNotification.deleteMany({ where: { orderId: order.orderId } });
    await prisma.paymentWebhookEvent.deleteMany({ where: { eventKey: `evt_dup_${suffix}` } });
    await prisma.order.delete({ where: { id: order.id } }).catch(() => {});
    await prisma.project.delete({ where: { id: project.id } }).catch(() => {});
  }
});

test('Post-payment download email: invalid/unverified payments send NO email; Resend failure preserves PAID order and supports retry', async () => {
  const env = process.env as Record<string, string | undefined>;
  const prevNotif = env.NOTIFICATION_EMAIL;
  delete env.NOTIFICATION_EMAIL;

  const suffix = `DLFAIL_${Date.now()}`;
  const sampleZip = Buffer.from(`PK\x03\x04RetryZip-${suffix}`);
  const uploaded = await uploadPrivateAsset({
    buffer: sampleZip,
    originalName: `retry-kit-${suffix}.zip`,
    mimeType: 'application/zip',
  });

  const sentPayloads: ResendSendPayload[] = [];
  let shouldFailResend = true;
  setResendClientForTesting({
    emails: {
      send: async (payload) => {
        if (shouldFailResend) {
          return { data: null, error: { message: 'Temporary Resend upstream outage' } };
        }
        sentPayloads.push(payload);
        return { data: { id: `re_retry_${sentPayloads.length}` }, error: null };
      },
    },
  });

  const project = await prisma.project.create({
    data: {
      title: 'Retryable AI Pipeline',
      slug: `retry-ai-${suffix}`,
      shortDescription: 'test',
      fullDescription: 'test',
      category: 'AI',
      technologies: '["Python"]',
      difficulty: 'Intermediate',
      projectType: 'API',
      mainImage: '/brand/zivo-og.png',
      price: 2999,
      salesType: 'fixed',
      downloadFileUrl: uploaded.key,
      downloadFileName: `retry-kit-${suffix}.zip`,
    },
  });

  const unverifiedOrder = await prisma.order.create({
    data: {
      orderId: `ORD-UNVER-${suffix}`,
      studentName: 'Unverified User',
      email: 'unverified@example.com',
      phone: '9000000001',
      projectId: project.id,
      projectName: project.title,
      amount: 2999,
      currency: 'INR',
      razorpayOrderId: `order_unver_${suffix}`,
      paymentStatus: 'CREATED',
    },
  });

  const retryOrder = await prisma.order.create({
    data: {
      orderId: `ORD-RETRY-${suffix}`,
      studentName: 'Retry Customer',
      email: 'retry.customer@example.com',
      phone: '9000000002',
      projectId: project.id,
      projectName: project.title,
      amount: 2999,
      currency: 'INR',
      razorpayOrderId: `order_retry_${suffix}`,
      paymentStatus: 'CREATED',
    },
  });

  try {
    // 1. Invalid Razorpay signature -> 400 and ZERO emails dispatched
    const invalidVerifyRes = await verifyPaymentRoute(
      new Request('https://zivoai.in/api/payments/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.55' },
        body: JSON.stringify({
          internalOrderId: unverifiedOrder.orderId,
          razorpayOrderId: `order_unver_${suffix}`,
          razorpayPaymentId: 'pay_fake_123',
          razorpaySignature: 'invalid_signature_hex',
        }),
      })
    );
    assert.equal(invalidVerifyRes.status, 400);
    const unverifiedLogs = await prisma.notificationLog.findMany({ where: { orderId: unverifiedOrder.orderId } });
    assert.equal(unverifiedLogs.length, 0, 'Invalid payment must never log or dispatch download emails');

    // Direct call to processOrderNotification on non-PAID order must also refuse
    await prisma.orderNotification.create({ data: { orderId: unverifiedOrder.orderId, status: 'PENDING' } });
    const refusedNonPaid = await processOrderNotification(unverifiedOrder.orderId, 'https://zivoai.in');
    assert.equal(refusedNonPaid, false, 'Non-PAID order must never receive a download email');
    assert.equal(sentPayloads.length, 0);

    // 2. Resend failure during verified payment preserves PAID order and records FAILED outbox/log
    shouldFailResend = true;
    const paidOrder = await fulfillVerifiedOrder({
      internalOrderId: retryOrder.orderId,
      razorpayPaymentId: `pay_retry_${suffix}`,
      origin: 'https://zivoai.in',
    });
    assert.equal(paidOrder.paymentStatus, 'PAID', 'Resend outage must never reverse a verified payment');

    const failedOrderRow = await prisma.order.findUnique({ where: { id: retryOrder.id } });
    assert.equal(failedOrderRow?.paymentStatus, 'PAID');
    assert.equal(failedOrderRow?.notificationSent, false, 'Failed email must not mark notificationSent=true');

    const failedOutbox = await prisma.orderNotification.findUnique({ where: { orderId: retryOrder.orderId } });
    assert.equal(failedOutbox?.status, 'FAILED');
    assert.ok(failedOutbox?.nextAttemptAt, 'Failed outbox must schedule a retry backoff');
    assert.match(failedOutbox?.lastError || '', /Temporary Resend upstream outage/);

    const failedLogs = await prisma.notificationLog.findMany({
      where: { orderId: retryOrder.orderId, type: 'ORDER_CONFIRMATION', status: 'FAILED' },
    });
    assert.equal(failedLogs.length, 1);

    // 3. Once Resend recovers and retry window is due, outbox retry succeeds cleanly
    shouldFailResend = false;
    await prisma.orderNotification.update({
      where: { orderId: retryOrder.orderId },
      data: { nextAttemptAt: new Date(Date.now() - 1000) },
    });
    const retryOk = await processOrderNotification(retryOrder.orderId, 'https://zivoai.in');
    assert.equal(retryOk, true);

    const recoveredOutbox = await prisma.orderNotification.findUnique({ where: { orderId: retryOrder.orderId } });
    assert.equal(recoveredOutbox?.status, 'SENT');

    const recoveredOrder = await prisma.order.findUnique({ where: { id: retryOrder.id } });
    assert.equal(recoveredOrder?.notificationSent, true);
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].subject, ORDER_DOWNLOAD_READY_SUBJECT);
    assert.ok(extractDownloadButtonHref(sentPayloads[0].html), 'Retried email must include Download Your Project link');
  } finally {
    resetResendClient();
    if (prevNotif === undefined) delete env.NOTIFICATION_EMAIL;
    else env.NOTIFICATION_EMAIL = prevNotif;

    const localFile = path.join(process.cwd(), 'storage', 'private-downloads', path.basename(uploaded.key));
    fs.rmSync(localFile, { force: true });
    for (const oid of [unverifiedOrder.orderId, retryOrder.orderId]) {
      await prisma.notificationLog.deleteMany({ where: { orderId: oid } });
      await prisma.orderNotification.deleteMany({ where: { orderId: oid } });
    }
    await prisma.order.deleteMany({ where: { id: { in: [unverifiedOrder.id, retryOrder.id] } } });
    await prisma.project.delete({ where: { id: project.id } }).catch(() => {});
  }
});
