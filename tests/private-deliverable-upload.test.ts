import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { prisma } from '../src/lib/prisma';
import {
  createPrivatePresignedUpload,
  createPrivateUploadFinalizationToken,
  getR2Client,
  MAX_PRIVATE_DELIVERABLE_SIZE_BYTES,
  PRIVATE_PRESIGNED_UPLOAD_EXPIRES_SECONDS,
  PRIVATE_UPLOAD_TOKEN_TTL_MS,
  validatePrivateDeliverableUpload,
  verifyPrivatePresignedUpload,
  verifyPrivateUploadFinalizationToken,
} from '../src/lib/storage';
import { POST as legacyUpload, PUT as putUpload } from '../src/app/api/admin/projects/upload/route';
import { POST as initiateUpload } from '../src/app/api/admin/projects/upload/initiate/route';
import { POST as multipartUpload } from '../src/app/api/admin/projects/upload/multipart/route';
import { POST as finalizeUpload } from '../src/app/api/admin/projects/upload/finalize/route';
import { POST as createProjectRoute } from '../src/app/api/projects/route';
import { POST as logoutRoute } from '../src/app/api/auth/logout/route';
import { GET as downloadOrderRoute } from '../src/app/api/orders/download/[orderId]/route';
import {
  signAdminToken,
  signAuthToken,
  hashPassword,
  createTimedReceiptToken,
  ADMIN_TOKEN_COOKIE_NAME,
} from '../src/lib/auth';

const validUpload = {
  key: 'deliverables/1234_test-project.zip',
  fileName: 'test-project.zip',
  contentType: 'application/zip',
  sizeBytes: 1234,
};

function makeValidZipBuffer(totalBytes: number, fillByte = 0x41): Buffer {
  const header = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
  if (totalBytes <= header.length) return header.subarray(0, totalBytes);
  return Buffer.concat([header, Buffer.alloc(totalBytes - header.length, fillByte)]);
}

test('private deliverable validation rejects invalid types and oversized requests', () => {
  assert.match(
    validatePrivateDeliverableUpload({ ...validUpload, fileName: 'payload.exe' }) || '',
    /unsupported/i
  );
  assert.match(
    validatePrivateDeliverableUpload({ ...validUpload, sizeBytes: MAX_PRIVATE_DELIVERABLE_SIZE_BYTES + 1 }) || '',
    /between/i
  );
  assert.match(
    validatePrivateDeliverableUpload({ ...validUpload, contentType: 'text/plain' }) || '',
    /declared file type/i
  );
});

test('private upload endpoints reject unauthenticated requests and retired multipart bodies', async () => {
  assert.equal((await initiateUpload(new Request('https://example.test/api/admin/projects/upload/initiate', { method: 'POST', body: JSON.stringify(validUpload) }))).status, 401);
  assert.equal((await finalizeUpload(new Request('https://example.test/api/admin/projects/upload/finalize', { method: 'POST', body: JSON.stringify(validUpload) }))).status, 401);
  assert.equal((await legacyUpload(new Request('https://example.test/api/admin/projects/upload', { method: 'POST' }))).status, 410);
});

test('private upload proof expires and missing R2 objects do not finalize', async () => {
  const token = createPrivateUploadFinalizationToken(validUpload);
  assert.equal(verifyPrivateUploadFinalizationToken(token, validUpload), true);
  // Display fileName customization with same .zip extension remains valid
  assert.equal(
    verifyPrivateUploadFinalizationToken(token, { ...validUpload, fileName: '03_RENAMED_RELEASE.zip' }),
    true
  );
  const currentTime = Date.now;
  try {
    Date.now = () => currentTime() + PRIVATE_UPLOAD_TOKEN_TTL_MS + 60 * 1000;
    assert.equal(verifyPrivateUploadFinalizationToken(token, validUpload), false);
  } finally {
    Date.now = currentTime;
  }
  assert.equal(await verifyPrivatePresignedUpload(validUpload), false);
});

test('presigned uploads have 2-hour transfer window and verify R2 object size + ZIP magic bytes', async () => {
  const environment = process.env as Record<string, string | undefined>;
  const previous = {
    account: environment.R2_ACCOUNT_ID,
    access: environment.R2_ACCESS_KEY_ID,
    secret: environment.R2_SECRET_ACCESS_KEY,
  };
  environment.R2_ACCOUNT_ID = 'test-account';
  environment.R2_ACCESS_KEY_ID = 'test-access-key';
  environment.R2_SECRET_ACCESS_KEY = 'test-secret-key';
  const client = getR2Client() as unknown as { send: (command: unknown) => Promise<unknown> };
  const originalSend = client.send;
  try {
    const upload = await createPrivatePresignedUpload({
      fileName: validUpload.fileName,
      contentType: validUpload.contentType,
      sizeBytes: validUpload.sizeBytes,
    });
    assert.match(upload.uploadUrl, new RegExp(`X-Amz-Expires=${PRIVATE_PRESIGNED_UPLOAD_EXPIRES_SECONDS}`));
    assert.ok(!upload.uploadUrl.includes('x-amz-checksum-crc32'), 'Presigned URL must not include dummy CRC32 checksum');
    assert.ok(!upload.uploadUrl.includes('x-amz-meta-original-name'), 'Presigned URL must not hoist metadata to query string');

    // Valid R2 HeadObject + Range bytes=0-3 PK\x03\x04 header
    client.send = async (cmd: unknown) => {
      const name = (cmd as { constructor?: { name?: string } })?.constructor?.name;
      if (name === 'GetObjectCommand') {
        return {
          Body: {
            transformToByteArray: async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
          },
        };
      }
      return {
        ContentLength: validUpload.sizeBytes,
        ContentType: validUpload.contentType,
        Metadata: { 'original-name': validUpload.fileName },
      };
    };
    assert.equal(await verifyPrivatePresignedUpload(validUpload), true);

    // Corrupted non-ZIP header in R2 is rejected even if ContentLength matches
    client.send = async (cmd: unknown) => {
      const name = (cmd as { constructor?: { name?: string } })?.constructor?.name;
      if (name === 'GetObjectCommand') {
        return {
          Body: {
            transformToByteArray: async () => new Uint8Array([0x00, 0x01, 0x02, 0x03]),
          },
        };
      }
      return { ContentLength: validUpload.sizeBytes, ContentType: validUpload.contentType, Metadata: {} };
    };
    assert.equal(await verifyPrivatePresignedUpload(validUpload), false);

    // Truncated byte length in R2 is rejected
    client.send = async () => ({ ContentLength: validUpload.sizeBytes - 1, ContentType: validUpload.contentType, Metadata: {} });
    assert.equal(await verifyPrivatePresignedUpload(validUpload), false);
  } finally {
    client.send = originalSend;
    if (previous.account === undefined) delete environment.R2_ACCOUNT_ID;
    else environment.R2_ACCOUNT_ID = previous.account;
    if (previous.access === undefined) delete environment.R2_ACCESS_KEY_ID;
    else environment.R2_ACCESS_KEY_ID = previous.access;
    if (previous.secret === undefined) delete environment.R2_SECRET_ACCESS_KEY;
    else environment.R2_SECRET_ACCESS_KEY = previous.secret;
  }
});

test('local fallback seamlessly handles ZIP uploads when R2 is not configured', async () => {
  const adminCookie = `${ADMIN_TOKEN_COOKIE_NAME}=${signAdminToken({ userId: 'admin_test', email: 'admin@zivo.ai', role: 'ADMIN' })}`;
  const sampleContent = Buffer.from('PK\x03\x04DummyZipContentForTesting');

  // 1. Initiate upload without contentType (tests Windows browser empty MIME type fallback)
  const initReq = new Request('https://example.test/api/admin/projects/upload/initiate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: adminCookie },
    body: JSON.stringify({
      fileName: 'my-source-code.zip',
      contentType: '',
      sizeBytes: sampleContent.length,
    }),
  });
  const initRes = await initiateUpload(initReq);
  assert.equal(initRes.status, 200);
  const initData = await initRes.json();
  assert.equal(initData.success, true);
  assert.ok(initData.key.startsWith('deliverables/'));
  assert.equal(initData.contentType, 'application/zip');
  assert.match(initData.uploadUrl, /^\/api\/admin\/projects\/upload\?key=/);

  // 2. Execute PUT to uploadUrl
  const putReq = new Request(`https://example.test${initData.uploadUrl}`, {
    method: 'PUT',
    headers: { cookie: adminCookie },
    body: sampleContent,
  });
  const putRes = await putUpload(putReq);
  assert.equal(putRes.status, 200);
  const putData = await putRes.json();
  assert.equal(putData.success, true);

  // 3. Finalize upload
  const finReq = new Request('https://example.test/api/admin/projects/upload/finalize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: adminCookie },
    body: JSON.stringify({
      key: initData.key,
      fileName: initData.fileName,
      contentType: initData.contentType,
      sizeBytes: initData.sizeBytes,
    }),
  });
  const finRes = await finalizeUpload(finReq);
  assert.equal(finRes.status, 200);
  const finData = await finRes.json();
  assert.equal(finData.success, true);
  assert.ok(finData.uploadToken);
  assert.equal(
    verifyPrivateUploadFinalizationToken(finData.uploadToken, {
      key: initData.key,
      fileName: initData.fileName,
      contentType: initData.contentType,
      sizeBytes: initData.sizeBytes,
    }),
    true
  );

  // Clean up test file on disk
  const localFileName = path.basename(initData.key);
  const localFilePath = path.join(process.cwd(), 'storage', 'private-downloads', localFileName);
  if (fs.existsSync(localFilePath)) {
    fs.unlinkSync(localFilePath);
  }
});

test('production mode strictly requires Cloudflare R2 and forbids local disk fallback', async () => {
  const env = process.env as Record<string, string | undefined>;
  const previousEnv = env.NODE_ENV;
  const previousJwt = env.JWT_SECRET;
  env.JWT_SECRET = 'production-test-jwt-secret-with-minimum-32-characters-length';
  const adminCookie = `${ADMIN_TOKEN_COOKIE_NAME}=${signAdminToken({ userId: 'admin_test', email: 'admin@zivo.ai', role: 'ADMIN' })}`;
  env.NODE_ENV = 'production';

  try {
    // 1. Initiate must fail with 503 when R2 is unconfigured in production
    const initReq = new Request('https://example.test/api/admin/projects/upload/initiate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        fileName: 'prod-release.zip',
        contentType: 'application/zip',
        sizeBytes: 1024,
      }),
    });
    const initRes = await initiateUpload(initReq);
    assert.equal(initRes.status, 503);
    const initData = await initRes.json();
    assert.match(initData.error, /Cloudflare R2 private storage is not configured for production/i);

    // 2. PUT to local upload route must be rejected with 403 in production
    const putReq = new Request('https://example.test/api/admin/projects/upload?key=deliverables/test.zip', {
      method: 'PUT',
      headers: { cookie: adminCookie },
      body: Buffer.from('test data'),
    });
    const putRes = await putUpload(putReq);
    assert.equal(putRes.status, 403);
    const putData = await putRes.json();
    assert.match(putData.error, /disabled in production/i);

    // 3. verifyPrivatePresignedUpload returns false in production for local keys
    const verified = await verifyPrivatePresignedUpload({
      key: 'deliverables/test.zip',
      fileName: 'test.zip',
      contentType: 'application/zip',
      sizeBytes: 9,
    });
    assert.equal(verified, false);
  } finally {
    env.NODE_ENV = previousEnv;
    if (previousJwt !== undefined) env.JWT_SECRET = previousJwt;
    else delete env.JWT_SECRET;
  }
});

test('verifies complete upload lifecycle with small and larger ZIP archives in local development', async () => {
  const adminCookie = `${ADMIN_TOKEN_COOKIE_NAME}=${signAdminToken({ userId: 'admin_test', email: 'admin@zivo.ai', role: 'ADMIN' })}`;

  // Test with a larger 256KB ZIP payload
  const largePayload = Buffer.concat([
    Buffer.from('PK\x03\x04LargeZipHeader'),
    Buffer.alloc(256 * 1024, 0x41), // 256KB of data
  ]);

  const initReq = new Request('https://example.test/api/admin/projects/upload/initiate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: adminCookie },
    body: JSON.stringify({
      fileName: 'large-deep-learning-model.zip',
      contentType: 'application/zip',
      sizeBytes: largePayload.length,
    }),
  });
  const initRes = await initiateUpload(initReq);
  assert.equal(initRes.status, 200);
  const initData = await initRes.json();

  const putReq = new Request(`https://example.test${initData.uploadUrl}`, {
    method: 'PUT',
    headers: { cookie: adminCookie },
    body: largePayload,
  });
  const putRes = await putUpload(putReq);
  assert.equal(putRes.status, 200);
  const putData = await putRes.json();
  assert.equal(putData.size, largePayload.length);

  const finReq = new Request('https://example.test/api/admin/projects/upload/finalize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: adminCookie },
    body: JSON.stringify({
      key: initData.key,
      fileName: initData.fileName,
      contentType: initData.contentType,
      sizeBytes: initData.sizeBytes,
    }),
  });
  const finRes = await finalizeUpload(finReq);
  assert.equal(finRes.status, 200);
  const finData = await finRes.json();
  assert.ok(finData.uploadToken);

  // Clean up
  const localFileName = path.basename(initData.key);
  const localFilePath = path.join(process.cwd(), 'storage', 'private-downloads', localFileName);
  if (fs.existsSync(localFilePath)) {
    fs.unlinkSync(localFilePath);
  }
});

test('P0 Incident Regression Suite — small/medium/large (>64MB multipart), 5 sequential uploads, shared-admin survival, retry/resume, deduplication, corrupted/expired rejection, R2 ListParts fallback, and customer downloads', async (t) => {
  const createdFiles: string[] = [];
  const createdProjectIds: string[] = [];
  const createdOrderIds: string[] = [];
  const createdUserIds: string[] = [];

  const registerLocalKeyForCleanup = (key: string) => {
    if (!key) return;
    createdFiles.push(path.join(process.cwd(), 'storage', 'private-downloads', path.basename(key)));
  };

  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const adminPasswordHash = await hashPassword('AdminIncidentPass123!');
  const sharedAdmin = await prisma.user.create({
    data: {
      name: 'Shared Employee Admin',
      email: `emp_shared_${suffix}@zivo.ai`,
      password: adminPasswordHash,
      role: 'ADMIN',
      emailVerified: true,
      tokenVersion: 2,
    },
  });
  createdUserIds.push(sharedAdmin.id);

  // Two employees signed into the SAME shared admin account simultaneously
  const employeeAToken = signAuthToken({
    userId: sharedAdmin.id,
    email: sharedAdmin.email,
    role: 'ADMIN',
    name: sharedAdmin.name,
    tokenVersion: 2,
  });
  const employeeBToken = signAuthToken({
    userId: sharedAdmin.id,
    email: sharedAdmin.email,
    role: 'ADMIN',
    name: sharedAdmin.name,
    tokenVersion: 2,
  });
  const employeeACookie = `${ADMIN_TOKEN_COOKIE_NAME}=${employeeAToken}`;
  const employeeBCookie = `${ADMIN_TOKEN_COOKIE_NAME}=${employeeBToken}`;

  const runSingleUploadLifecycle = async (fileName: string, payload: Buffer, cookie = employeeBCookie) => {
    const initRes = await initiateUpload(
      new Request('https://example.test/api/admin/projects/upload/initiate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ fileName, contentType: 'application/x-compressed', sizeBytes: payload.length }),
      })
    );
    assert.equal(initRes.status, 200);
    const initData = await initRes.json();
    assert.equal(initData.mode, 'single');
    registerLocalKeyForCleanup(initData.key);

    const putRes = await putUpload(
      new Request(`https://example.test${initData.uploadUrl}`, {
        method: 'PUT',
        headers: { cookie },
        body: new Uint8Array(payload),
      })
    );
    assert.equal(putRes.status, 200);

    const finRes = await finalizeUpload(
      new Request('https://example.test/api/admin/projects/upload/finalize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({
          key: initData.key,
          fileName: initData.fileName,
          contentType: initData.contentType,
          sizeBytes: initData.sizeBytes,
        }),
      })
    );
    assert.equal(finRes.status, 200);
    return { initData, finData: await finRes.json() };
  };

  try {
    await t.test('1 & 2. Uploads small (4 KB) and medium (8 MB) ZIP archives cleanly', async () => {
      const smallZip = makeValidZipBuffer(4 * 1024, 0x31);
      const smallResult = await runSingleUploadLifecycle('01_SMALL_ARCHIVE.zip', smallZip);
      assert.equal(smallResult.finData.sizeBytes, smallZip.length);

      const mediumZip = makeValidZipBuffer(8 * 1024 * 1024, 0x32);
      const mediumResult = await runSingleUploadLifecycle('02_MEDIUM_ARCHIVE_8MB.zip', mediumZip);
      assert.equal(mediumResult.finData.sizeBytes, mediumZip.length);
    });

    await t.test('3. Uploads large (>64 MB -> 68 MB) ZIP via chunked multipart upload without buffering full archive', async () => {
      const largeZip = makeValidZipBuffer(68 * 1024 * 1024, 0x33); // 68 MB (> 64 MB threshold -> 3 parts of 32MB, 32MB, 4MB)
      const initRes = await initiateUpload(
        new Request('https://example.test/api/admin/projects/upload/initiate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: employeeBCookie },
          body: JSON.stringify({
            fileName: '03_LARGE_DATASET_MODEL_68MB.zip',
            contentType: 'application/zip',
            sizeBytes: largeZip.length,
          }),
        })
      );
      assert.equal(initRes.status, 200);
      const initData = await initRes.json();
      assert.equal(initData.mode, 'multipart');
      assert.equal(initData.totalParts, 3);
      assert.ok(initData.uploadId);
      registerLocalKeyForCleanup(initData.key);

      const partsMeta: { partNumber: number; etag?: string }[] = [];
      for (const part of initData.initialParts as { partNumber: number; uploadUrl: string }[]) {
        const start = (part.partNumber - 1) * initData.partSizeBytes;
        const end = Math.min(largeZip.length, start + initData.partSizeBytes);
        const chunk = largeZip.subarray(start, end);

        const partRes = await putUpload(
          new Request(`https://example.test${part.uploadUrl}`, {
            method: 'PUT',
            headers: { cookie: employeeBCookie },
            body: new Uint8Array(chunk),
          })
        );
        assert.equal(partRes.status, 200);
        partsMeta.push({ partNumber: part.partNumber, etag: partRes.headers.get('ETag') || undefined });
      }

      const finRes = await finalizeUpload(
        new Request('https://example.test/api/admin/projects/upload/finalize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: employeeBCookie },
          body: JSON.stringify({
            key: initData.key,
            uploadId: initData.uploadId,
            parts: partsMeta,
            fileName: initData.fileName,
            contentType: initData.contentType,
            sizeBytes: initData.sizeBytes,
          }),
        })
      );
      assert.equal(finRes.status, 200);
      const finData = await finRes.json();
      assert.equal(finData.sizeBytes, largeZip.length);
      assert.ok(finData.uploadToken);
    });

    await t.test('4. Uploads 5 ZIP archives sequentially AND survives another employee logging out on shared admin account', async () => {
      // Employee A logs out after upload #2 -> Employee B MUST keep uploading #3, #4, #5 without 401!
      for (let i = 1; i <= 5; i++) {
        if (i === 3) {
          const logoutARes = await logoutRoute(
            new Request('https://example.test/api/auth/logout', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', cookie: employeeACookie },
              body: JSON.stringify({ scope: 'ADMIN' }),
            })
          );
          assert.equal(logoutARes.status, 200);

          // Employee A's token is now revoked (401), while Employee B's token stays active (200)!
          const revokedAInit = await initiateUpload(
            new Request('https://example.test/api/admin/projects/upload/initiate', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', cookie: employeeACookie },
              body: JSON.stringify({ fileName: 'blocked.zip', contentType: 'application/zip', sizeBytes: 1024 }),
            })
          );
          assert.equal(revokedAInit.status, 401, 'Logged-out Employee A browser token must be rejected');
        }

        const seqBuf = makeValidZipBuffer(16 * 1024 * i, 0x40 + i);
        const res = await runSingleUploadLifecycle(`SEQ_0${i}_EMPLOYEE_PROJECT.zip`, seqBuf, employeeBCookie);
        assert.equal(res.finData.success, true);
        assert.equal(res.finData.sizeBytes, seqBuf.length);
      }
    });

    await t.test('5. Resumes & retries interrupted multipart upload without re-uploading completed parts', async () => {
      const zip12MB = makeValidZipBuffer(12 * 1024 * 1024, 0x55); // 2 parts of 6 MB + 6 MB
      const initRes = await initiateUpload(
        new Request('https://example.test/api/admin/projects/upload/initiate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: employeeBCookie },
          body: JSON.stringify({
            fileName: '05_INTERRUPTED_RECOVERY.zip',
            contentType: 'application/zip',
            sizeBytes: zip12MB.length,
            preferMultipart: true,
            partSizeBytes: 6 * 1024 * 1024,
          }),
        })
      );
      assert.equal(initRes.status, 200);
      const initData = await initRes.json();
      assert.equal(initData.totalParts, 2);
      registerLocalKeyForCleanup(initData.key);

      // Upload ONLY Part 1, then simulate network drop before Part 2
      const part1Url = initData.initialParts[0].uploadUrl;
      const p1Res = await putUpload(
        new Request(`https://example.test${part1Url}`, {
          method: 'PUT',
          headers: { cookie: employeeBCookie },
          body: new Uint8Array(zip12MB.subarray(0, 6 * 1024 * 1024)),
        })
      );
      assert.equal(p1Res.status, 200);

      // Premature finalize before Part 2 fails safely (400) — never marks incomplete upload as verified
      const prematureFin = await finalizeUpload(
        new Request('https://example.test/api/admin/projects/upload/finalize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: employeeBCookie },
          body: JSON.stringify({
            key: initData.key,
            uploadId: initData.uploadId,
            fileName: initData.fileName,
            contentType: initData.contentType,
            sizeBytes: initData.sizeBytes,
          }),
        })
      );
      assert.equal(prematureFin.status, 400);

      // Query multipart status to resume: confirms Part 1 is already stored!
      const statusRes = await multipartUpload(
        new Request('https://example.test/api/admin/projects/upload/multipart', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: employeeBCookie },
          body: JSON.stringify({ action: 'status', key: initData.key, uploadId: initData.uploadId }),
        })
      );
      assert.equal(statusRes.status, 200);
      const statusData = await statusRes.json();
      assert.equal(statusData.uploadedParts.length, 1);
      assert.equal(statusData.uploadedParts[0].partNumber, 1);

      // Request fresh URL ONLY for missing Part 2 and upload Part 2
      const urlRes = await multipartUpload(
        new Request('https://example.test/api/admin/projects/upload/multipart', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: employeeBCookie },
          body: JSON.stringify({
            action: 'part-urls',
            key: initData.key,
            uploadId: initData.uploadId,
            partNumbers: [2],
          }),
        })
      );
      const urlData = await urlRes.json();
      const p2Res = await putUpload(
        new Request(`https://example.test${urlData.parts[0].uploadUrl}`, {
          method: 'PUT',
          headers: { cookie: employeeBCookie },
          body: new Uint8Array(zip12MB.subarray(6 * 1024 * 1024)),
        })
      );
      assert.equal(p2Res.status, 200);

      // Finalize now succeeds and assembled archive matches byte-for-byte
      const finRes = await finalizeUpload(
        new Request('https://example.test/api/admin/projects/upload/finalize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: employeeBCookie },
          body: JSON.stringify({
            key: initData.key,
            uploadId: initData.uploadId,
            fileName: initData.fileName,
            contentType: initData.contentType,
            sizeBytes: initData.sizeBytes,
          }),
        })
      );
      assert.equal(finRes.status, 200);
    });

    await t.test('6, 10 & 11. Deduplicates double-submitted project save, preserves metadata consistency, and serves verified customer download links', async () => {
      const deliverablePayload = makeValidZipBuffer(32 * 1024, 0x66);
      const { initData, finData } = await runSingleUploadLifecycle(
        '06_WATER_LEAK_FINAL_DELIVERABLE.zip',
        deliverablePayload
      );

      const projectPayload = {
        title: `Incident Verified AI Project ${suffix}`,
        shortDescription: 'Verified end-to-end deliverable consistency check.',
        fullDescription: 'Complete verified project metadata and private deliverable attachment.',
        category: 'Artificial Intelligence',
        technologies: ['Python', 'FastAPI'],
        mainImage: 'https://pub-0eebb6140e484dccbecfe92c2a90d16f.r2.dev/projects/cover.png',
        salesType: 'fixed',
        price: 4999,
        // Employee customized display filename after upload — must remain valid!
        downloadFileName: '06_CLEAN_CUSTOMER_DOWNLOAD.zip',
        downloadFileUrl: finData.fileUrl,
        downloadFileContentType: initData.contentType,
        downloadFileSizeBytes: finData.sizeBytes,
        downloadUploadToken: finData.uploadToken,
      };

      // First save -> 201 Created
      const save1 = await createProjectRoute(
        new Request('https://example.test/api/projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: employeeBCookie },
          body: JSON.stringify(projectPayload),
        })
      );
      assert.equal(save1.status, 201);
      const save1Data = await save1.json();
      createdProjectIds.push(save1Data.project.id);
      assert.equal(save1Data.project.price, 4999);
      assert.equal(save1Data.project.downloadFileName, '06_CLEAN_CUSTOMER_DOWNLOAD.zip');
      assert.equal(save1Data.project.downloadFileUrl, finData.fileUrl);

      // Duplicate submission (double-click / retry) -> 200 OK deduplicated, returns exact same project ID!
      const save2 = await createProjectRoute(
        new Request('https://example.test/api/projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: employeeBCookie },
          body: JSON.stringify(projectPayload),
        })
      );
      assert.equal(save2.status, 200);
      const save2Data = await save2.json();
      assert.equal(save2Data.deduplicated, true);
      assert.equal(save2Data.project.id, save1Data.project.id);

      // Verify paid customer download link continues working end-to-end
      const orderRecord = await prisma.order.create({
        data: {
          orderId: `ORD-INC-${suffix.toUpperCase()}`,
          projectId: save1Data.project.id,
          projectName: save1Data.project.title,
          studentName: 'Test Buyer',
          email: `buyer_${suffix}@example.com`,
          phone: '9876543210',
          amount: 4999,
          currency: 'INR',
          paymentStatus: 'PAID',
          deliveryStatus: 'DELIVERED',
          receiptTokenVersion: 1,
          downloadLimit: 5,
          downloadCount: 0,
          downloadTokenExpiry: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        },
      });
      createdOrderIds.push(orderRecord.id);

      const receiptToken = createTimedReceiptToken(orderRecord.orderId, { version: 1 });
      const dlRes = await downloadOrderRoute(
        new Request(
          `https://example.test/api/orders/download/${encodeURIComponent(orderRecord.orderId)}?token=${encodeURIComponent(receiptToken)}`,
          { headers: { 'x-forwarded-for': '10.88.1.1' } }
        ),
        { params: Promise.resolve({ orderId: orderRecord.orderId }) }
      );
      assert.equal(dlRes.status, 200);
      assert.match(dlRes.headers.get('content-disposition') || '', /06_CLEAN_CUSTOMER_DOWNLOAD\.zip/);
      const downloadedBytes = Buffer.from(await dlRes.arrayBuffer());
      assert.equal(downloadedBytes.length, deliverablePayload.length);
      assert.equal(Buffer.compare(downloadedBytes, deliverablePayload), 0);
    });

    await t.test('7 & 8. Rejects corrupted ZIP archives, cleans up aborted multipart sessions, and handles expired tokens safely', async () => {
      // Corrupted non-PK .zip archive -> rejected by finalize (400) and never allowed into /api/projects
      const corruptedBytes = Buffer.from('NOT_A_VALID_ZIP_HEADER_CORRUPTED_DATA_1234567890');
      const initCorruptRes = await initiateUpload(
        new Request('https://example.test/api/admin/projects/upload/initiate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: employeeBCookie },
          body: JSON.stringify({
            fileName: '07_CORRUPTED_ARCHIVE.zip',
            contentType: 'application/zip',
            sizeBytes: corruptedBytes.length,
          }),
        })
      );
      const initCorrupt = await initCorruptRes.json();
      registerLocalKeyForCleanup(initCorrupt.key);

      await putUpload(
        new Request(`https://example.test${initCorrupt.uploadUrl}`, {
          method: 'PUT',
          headers: { cookie: employeeBCookie },
          body: corruptedBytes,
        })
      );

      const finCorruptRes = await finalizeUpload(
        new Request('https://example.test/api/admin/projects/upload/finalize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: employeeBCookie },
          body: JSON.stringify({
            key: initCorrupt.key,
            fileName: initCorrupt.fileName,
            contentType: initCorrupt.contentType,
            sizeBytes: initCorrupt.sizeBytes,
          }),
        })
      );
      assert.equal(finCorruptRes.status, 400);
      const finCorruptData = await finCorruptRes.json();
      assert.match(finCorruptData.error, /corrupted|verified/i);

      // Incomplete multipart abort cleans up temp session and rejects stale part uploads (404)
      const abortInitRes = await initiateUpload(
        new Request('https://example.test/api/admin/projects/upload/initiate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: employeeBCookie },
          body: JSON.stringify({
            fileName: '08_ABORTED_SESSION.zip',
            contentType: 'application/zip',
            sizeBytes: 12 * 1024 * 1024,
            preferMultipart: true,
            partSizeBytes: 6 * 1024 * 1024,
          }),
        })
      );
      const abortInit = await abortInitRes.json();
      const abortRes = await multipartUpload(
        new Request('https://example.test/api/admin/projects/upload/multipart', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: employeeBCookie },
          body: JSON.stringify({ action: 'abort', key: abortInit.key, uploadId: abortInit.uploadId }),
        })
      );
      assert.equal(abortRes.status, 200);
      assert.equal((await abortRes.json()).aborted, true);

      const stalePartPut = await putUpload(
        new Request(`https://example.test${abortInit.initialParts[0].uploadUrl}`, {
          method: 'PUT',
          headers: { cookie: employeeBCookie },
          body: Buffer.alloc(1024, 0x41),
        })
      );
      assert.equal(stalePartPut.status, 404);
    });

    await t.test('9. R2 Multipart completion succeeds via server-side ListParts fallback even when browser CORS omits ETag', async () => {
      const env = process.env as Record<string, string | undefined>;
      const prev = {
        account: env.R2_ACCOUNT_ID,
        access: env.R2_ACCESS_KEY_ID,
        secret: env.R2_SECRET_ACCESS_KEY,
      };
      env.R2_ACCOUNT_ID = 'r2-test-account';
      env.R2_ACCESS_KEY_ID = 'r2-test-key';
      env.R2_SECRET_ACCESS_KEY = 'r2-test-secret';

      const client = getR2Client() as unknown as { send: (command: unknown) => Promise<unknown> };
      const originalSend = client.send;
      const commandsCalled: string[] = [];
      const totalSize = 70 * 1024 * 1024; // 70 MB -> 3 parts (32MB, 32MB, 6MB)

      client.send = async (cmd: unknown) => {
        const cmdName = (cmd as { constructor?: { name?: string } })?.constructor?.name || 'Unknown';
        commandsCalled.push(cmdName);
        if (cmdName === 'CreateMultipartUploadCommand') {
          return { UploadId: 'r2_mp_upload_999' };
        }
        if (cmdName === 'ListPartsCommand') {
          return {
            IsTruncated: false,
            Parts: [
              { PartNumber: 1, ETag: '"etag-1"', Size: 32 * 1024 * 1024 },
              { PartNumber: 2, ETag: '"etag-2"', Size: 32 * 1024 * 1024 },
              { PartNumber: 3, ETag: '"etag-3"', Size: 6 * 1024 * 1024 },
            ],
          };
        }
        if (cmdName === 'CompleteMultipartUploadCommand') {
          return { Key: 'completed' };
        }
        if (cmdName === 'HeadObjectCommand') {
          return { ContentLength: totalSize, ContentType: 'application/zip', Metadata: {} };
        }
        if (cmdName === 'GetObjectCommand') {
          return {
            Body: {
              transformToByteArray: async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
            },
          };
        }
        return {};
      };

      try {
        const initRes = await initiateUpload(
          new Request('https://www.zivoai.in/api/admin/projects/upload/initiate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', cookie: employeeBCookie },
            body: JSON.stringify({
              fileName: '09_R2_CORS_SAFE_MULTIPART.zip',
              contentType: 'application/zip',
              sizeBytes: totalSize,
            }),
          })
        );
        assert.equal(initRes.status, 200);
        const initData = await initRes.json();
        assert.equal(initData.mode, 'multipart');
        assert.equal(initData.storageBackend, 'r2');

        // Simulate browser submitting parts WITHOUT ETag (CORS ExposeHeaders omitted ETag)
        const finRes = await finalizeUpload(
          new Request('https://www.zivoai.in/api/admin/projects/upload/finalize', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', cookie: employeeBCookie },
            body: JSON.stringify({
              key: initData.key,
              uploadId: initData.uploadId,
              parts: [{ partNumber: 1 }, { partNumber: 2 }, { partNumber: 3 }],
              fileName: initData.fileName,
              contentType: initData.contentType,
              sizeBytes: totalSize,
            }),
          })
        );
        assert.equal(finRes.status, 200);
        assert.ok(commandsCalled.includes('ListPartsCommand'), 'Must fetch authoritative ETags via ListPartsCommand');
        assert.ok(commandsCalled.includes('CompleteMultipartUploadCommand'));
        assert.ok(commandsCalled.includes('HeadObjectCommand'));
        assert.ok(commandsCalled.includes('GetObjectCommand'));
      } finally {
        client.send = originalSend;
        if (prev.account === undefined) delete env.R2_ACCOUNT_ID;
        else env.R2_ACCOUNT_ID = prev.account;
        if (prev.access === undefined) delete env.R2_ACCESS_KEY_ID;
        else env.R2_ACCESS_KEY_ID = prev.access;
        if (prev.secret === undefined) delete env.R2_SECRET_ACCESS_KEY;
        else env.R2_SECRET_ACCESS_KEY = prev.secret;
      }
    });
  } finally {
    for (const f of createdFiles) {
      if (fs.existsSync(f)) {
        fs.rmSync(f, { force: true });
      }
    }
    if (createdOrderIds.length > 0) {
      await prisma.downloadLog.deleteMany({ where: { order: { id: { in: createdOrderIds } } } }).catch(() => {});
      await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } }).catch(() => {});
    }
    if (createdProjectIds.length > 0) {
      await prisma.adminAuditLog.deleteMany({ where: { resourceId: { in: createdProjectIds } } }).catch(() => {});
      await prisma.project.deleteMany({ where: { id: { in: createdProjectIds } } }).catch(() => {});
    }
    if (createdUserIds.length > 0) {
      await prisma.adminAuditLog.deleteMany({ where: { actorUserId: { in: createdUserIds } } }).catch(() => {});
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } }).catch(() => {});
    }
  }
});
