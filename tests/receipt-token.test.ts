import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import {
  createReceiptToken,
  createTimedReceiptToken,
  verifyAnyReceiptToken,
  verifyReceiptToken,
} from '../src/lib/auth';
import { prisma } from '../src/lib/prisma';
import { uploadPrivateAsset } from '../src/lib/storage';
import { GET as downloadOrderRoute } from '../src/app/api/orders/download/[orderId]/route';

test('Order Confirmation Receipt Tokens & Version Enforcement', async (t) => {
  const orderId = 'ORD-10001';

  await t.test('createReceiptToken generates valid HMAC receipt token', () => {
    const token = createReceiptToken(orderId);
    assert.ok(typeof token === 'string' && token.length === 64);
    assert.ok(/^[0-9a-f]{64}$/.test(token), 'Token should be a 64-char hex string');
  });

  await t.test('verifyReceiptToken validates genuine receipt token', () => {
    const token = createReceiptToken(orderId);
    assert.equal(verifyReceiptToken(orderId, token), true);
  });

  await t.test('verifyReceiptToken rejects token from a different order ID', () => {
    const tokenForOrder1 = createReceiptToken('ORD-10001');
    assert.equal(verifyReceiptToken('ORD-10002', tokenForOrder1), false);
  });

  await t.test('verifyReceiptToken rejects tampered or forged tokens', () => {
    const token = createReceiptToken(orderId);
    const tampered = token.slice(0, -2) + 'aa';
    assert.equal(verifyReceiptToken(orderId, tampered), false);
    assert.equal(verifyReceiptToken(orderId, 'forged-token-value'), false);
    assert.equal(verifyReceiptToken(orderId, ''), false);
  });

  await t.test('1. Valid v2 timed token validates with matching expected version', () => {
    const v2Token = createTimedReceiptToken(orderId, { version: 1, expiresInMs: 60_000 });
    assert.ok(v2Token.startsWith('v2.'));
    assert.equal(verifyAnyReceiptToken(orderId, v2Token, 1), true);
  });

  await t.test('2. Expired v2 timed token is rejected', () => {
    const expiredToken = createTimedReceiptToken(orderId, { version: 1, expiresInMs: -1000 });
    assert.equal(verifyAnyReceiptToken(orderId, expiredToken, 1), false);
  });

  await t.test('3. Invalid or tampered v2 token is rejected', () => {
    const v2Token = createTimedReceiptToken(orderId, { version: 1, expiresInMs: 60_000 });
    assert.equal(verifyAnyReceiptToken(orderId, `${v2Token}tampered`, 1), false);
    assert.equal(verifyAnyReceiptToken(orderId, 'v2.invalid.payload', 1), false);
    assert.equal(verifyAnyReceiptToken(orderId, 'completely-invalid', 1), false);
  });

  await t.test('4. Legacy v1 token is accepted when expected version is 1', () => {
    const v1Token = createReceiptToken(orderId);
    assert.equal(verifyAnyReceiptToken(orderId, v1Token, 1), true);
  });

  await t.test('5. Legacy v1 token is strictly rejected when expected version is 2', () => {
    const v1Token = createReceiptToken(orderId);
    assert.equal(verifyAnyReceiptToken(orderId, v1Token, 2), false);
  });

  await t.test('6. Incrementing receiptTokenVersion revokes both v1 and v2 tokens on download endpoint', async () => {
    const suffix = `REV_${Date.now()}`;
    const uploaded = await uploadPrivateAsset({
      buffer: Buffer.from(`PK\x03\x04RevocationTest-${suffix}`),
      originalName: `rev-${suffix}.zip`,
      mimeType: 'application/zip',
    });

    const project = await prisma.project.create({
      data: {
        title: 'Token Revocation Project',
        slug: `tok-rev-${suffix}`,
        shortDescription: 'test',
        fullDescription: 'test',
        category: 'AI',
        technologies: '["Next.js"]',
        difficulty: 'Intermediate',
        projectType: 'Web',
        mainImage: '/img.png',
        price: 999,
        salesType: 'fixed',
        downloadFileUrl: uploaded.key,
        downloadFileName: `rev-${suffix}.zip`,
      },
    });

    const revOrderId = `ORD-REV-${suffix}`;
    const v1Token = createReceiptToken(revOrderId);
    const v2TokenV1 = createTimedReceiptToken(revOrderId, { version: 1, expiresInMs: 3600_000 });

    const order = await prisma.order.create({
      data: {
        orderId: revOrderId,
        studentName: 'Revoke Tester',
        email: 'revoke.tester@example.com',
        phone: '9999999999',
        projectId: project.id,
        projectName: project.title,
        amount: 999,
        paymentStatus: 'PAID',
        receiptTokenVersion: 1,
        downloadToken: v2TokenV1,
        downloadTokenExpiry: new Date(Date.now() + 3600_000),
        downloadLimit: 5,
      },
    });

    try {
      // Version 1: both v2(v1) and legacy v1 tokens work
      const resV2Ok = await downloadOrderRoute(
        new Request(`https://zivoai.in/api/orders/download/${revOrderId}?token=${encodeURIComponent(v2TokenV1)}`),
        { params: Promise.resolve({ orderId: revOrderId }) }
      );
      assert.equal(resV2Ok.status, 200);

      const resV1Ok = await downloadOrderRoute(
        new Request(`https://zivoai.in/api/orders/download/${revOrderId}?token=${encodeURIComponent(v1Token)}`),
        { params: Promise.resolve({ orderId: revOrderId }) }
      );
      assert.equal(resV1Ok.status, 200);

      // Increment receiptTokenVersion to 2 -> BOTH old v2(v1) and legacy v1 tokens must be rejected (403)
      await prisma.order.update({
        where: { id: order.id },
        data: { receiptTokenVersion: 2 },
      });

      const resV2Revoked = await downloadOrderRoute(
        new Request(`https://zivoai.in/api/orders/download/${revOrderId}?token=${encodeURIComponent(v2TokenV1)}`),
        { params: Promise.resolve({ orderId: revOrderId }) }
      );
      assert.equal(resV2Revoked.status, 403, 'v2 token from version 1 must be revoked when version increments to 2');

      const resV1Revoked = await downloadOrderRoute(
        new Request(`https://zivoai.in/api/orders/download/${revOrderId}?token=${encodeURIComponent(v1Token)}`),
        { params: Promise.resolve({ orderId: revOrderId }) }
      );
      assert.equal(resV1Revoked.status, 403, 'Legacy v1 token must be revoked when version increments to 2');

      // Fresh v2 token with version 2 succeeds
      const v2TokenV2 = createTimedReceiptToken(revOrderId, { version: 2, expiresInMs: 3600_000 });
      const resV2Fresh = await downloadOrderRoute(
        new Request(`https://zivoai.in/api/orders/download/${revOrderId}?token=${encodeURIComponent(v2TokenV2)}`),
        { params: Promise.resolve({ orderId: revOrderId }) }
      );
      assert.equal(resV2Fresh.status, 200);
    } finally {
      const localFile = path.join(process.cwd(), 'storage', 'private-downloads', path.basename(uploaded.key));
      fs.rmSync(localFile, { force: true });
      await prisma.downloadLog.deleteMany({ where: { orderId: revOrderId } });
      await prisma.order.delete({ where: { id: order.id } }).catch(() => {});
      await prisma.project.delete({ where: { id: project.id } }).catch(() => {});
    }
  });
});
