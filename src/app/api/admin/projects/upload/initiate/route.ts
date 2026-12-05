import { NextResponse } from 'next/server';
import { getAdminSession } from '@/lib/auth';
import {
  createPrivatePresignedUpload,
  createPrivateMultipartUpload,
  signPrivateMultipartPartUrls,
  validatePrivateDeliverableUpload,
  inferDeliverableContentType,
  isR2Configured,
  getPrivateBucketName,
  MULTIPART_UPLOAD_THRESHOLD_BYTES,
  PRIVATE_UPLOAD_TOKEN_TTL_MS,
} from '@/lib/storage';

export async function POST(request: Request) {
  try {
    const session = await getAdminSession(request);
    if (!session || session.role !== 'ADMIN') {
      return NextResponse.json({ error: 'Unauthorized admin access' }, { status: 401 });
    }

    const body = await request.json().catch(() => ({}));
    const rawFileName = typeof body.fileName === 'string' ? body.fileName : '';
    const rawContentType = typeof body.contentType === 'string' ? body.contentType : '';
    const resolvedContentType = inferDeliverableContentType(rawFileName, rawContentType);

    const upload = {
      fileName: rawFileName,
      contentType: resolvedContentType,
      sizeBytes: Number(body.sizeBytes),
    };

    const validationError = validatePrivateDeliverableUpload(upload);
    if (validationError) {
      return NextResponse.json({ error: validationError }, { status: 400 });
    }

    const useMultipart =
      body.preferMultipart === true || upload.sizeBytes > MULTIPART_UPLOAD_THRESHOLD_BYTES;

    if (useMultipart) {
      const requestedPartSize =
        typeof body.partSizeBytes === 'number' ? Number(body.partSizeBytes) : undefined;
      const multipart = await createPrivateMultipartUpload(upload, {
        partSizeBytes: requestedPartSize,
      });
      const initialBatchCount = Math.min(multipart.totalParts, 16);
      const initialPartNumbers = Array.from({ length: initialBatchCount }, (_, idx) => idx + 1);
      const initialParts = await signPrivateMultipartPartUrls({
        key: multipart.key,
        uploadId: multipart.uploadId,
        partNumbers: initialPartNumbers,
      });

      const res = NextResponse.json({
        success: true,
        ...multipart,
        initialParts,
        bucket: isR2Configured() ? getPrivateBucketName() : 'local',
        sizeBytes: upload.sizeBytes,
        contentType: upload.contentType,
        finalizationTokenTtlMs: PRIVATE_UPLOAD_TOKEN_TTL_MS,
      });
      res.headers.set('Cache-Control', 'no-store');
      return res;
    }

    const result = await createPrivatePresignedUpload(upload);
    const res = NextResponse.json({
      success: true,
      ...result,
      bucket: isR2Configured() ? getPrivateBucketName() : 'local',
      sizeBytes: upload.sizeBytes,
      contentType: upload.contentType,
      finalizationTokenTtlMs: PRIVATE_UPLOAD_TOKEN_TTL_MS,
    });
    res.headers.set('Cache-Control', 'no-store');
    return res;
  } catch (error) {
    console.error('Private upload initialization failed:', error);
    const message = error instanceof Error ? error.message : 'Private upload service is temporarily unavailable.';
    return NextResponse.json({ error: message }, { status: 503 });
  }
}
