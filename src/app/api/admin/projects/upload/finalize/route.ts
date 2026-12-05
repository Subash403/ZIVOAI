import { NextResponse } from 'next/server';
import { getAdminSession } from '@/lib/auth';
import {
  completePrivateMultipartUpload,
  createPrivateUploadFinalizationToken,
  validatePrivateDeliverableUpload,
  verifyPrivatePresignedUpload,
  inferDeliverableContentType,
  sanitizePrivateDeliverableName,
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
    const sanitizedFileName = sanitizePrivateDeliverableName(rawFileName);
    const rawContentType = typeof body.contentType === 'string' ? body.contentType : '';
    const resolvedContentType = inferDeliverableContentType(sanitizedFileName || rawFileName, rawContentType);

    const upload = {
      key: typeof body.key === 'string' ? body.key : '',
      fileName: sanitizedFileName || rawFileName,
      contentType: resolvedContentType,
      sizeBytes: Number(body.sizeBytes),
    };

    const validationError = validatePrivateDeliverableUpload(upload);
    if (validationError || !upload.key.startsWith('deliverables/')) {
      return NextResponse.json({ error: validationError || 'Invalid private upload key.' }, { status: 400 });
    }

    const uploadId = typeof body.uploadId === 'string' && body.uploadId.trim() ? body.uploadId.trim() : '';
    if (uploadId) {
      const parts = Array.isArray(body.parts) ? body.parts : undefined;
      try {
        await completePrivateMultipartUpload({
          key: upload.key,
          uploadId,
          sizeBytes: upload.sizeBytes,
          parts,
        });
      } catch (mpErr) {
        const mpMsg = mpErr instanceof Error ? mpErr.message : 'Multipart upload completion failed.';
        return NextResponse.json({ error: mpMsg }, { status: 400 });
      }
    }

    if (!(await verifyPrivatePresignedUpload(upload))) {
      const isZip = upload.fileName.toLowerCase().endsWith('.zip');
      return NextResponse.json(
        {
          error: isZip
            ? 'Uploaded ZIP archive could not be verified (missing object, incomplete byte size, or invalid/corrupted ZIP header).'
            : 'Uploaded deliverable could not be verified in private storage.',
        },
        { status: 400 }
      );
    }

    const res = NextResponse.json({
      success: true,
      fileName: upload.fileName,
      fileUrl: upload.key,
      sizeBytes: upload.sizeBytes,
      contentType: upload.contentType,
      uploadToken: createPrivateUploadFinalizationToken(upload),
      tokenExpiresAt: Date.now() + PRIVATE_UPLOAD_TOKEN_TTL_MS,
    });
    res.headers.set('Cache-Control', 'no-store');
    return res;
  } catch (error) {
    console.error('Private upload finalization failed:', error);
    const message = error instanceof Error ? error.message : 'Private upload finalization failed.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
