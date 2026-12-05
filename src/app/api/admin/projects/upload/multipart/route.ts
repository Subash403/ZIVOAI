import { NextResponse } from 'next/server';
import { getAdminSession } from '@/lib/auth';
import {
  abortPrivateMultipartUpload,
  listUploadedMultipartParts,
  signPrivateMultipartPartUrls,
  PRIVATE_PRESIGNED_UPLOAD_EXPIRES_SECONDS,
} from '@/lib/storage';

export async function POST(request: Request) {
  try {
    const session = await getAdminSession(request);
    if (!session || session.role !== 'ADMIN') {
      return NextResponse.json({ error: 'Unauthorized admin access' }, { status: 401 });
    }

    const body = await request.json().catch(() => ({}));
    const action = typeof body.action === 'string' ? body.action : '';
    const key = typeof body.key === 'string' ? body.key : '';
    const uploadId = typeof body.uploadId === 'string' ? body.uploadId : '';

    if (!key.startsWith('deliverables/') || !uploadId) {
      return NextResponse.json(
        { error: 'Invalid multipart upload key or uploadId.' },
        { status: 400 }
      );
    }

    if (action === 'part-urls') {
      const rawParts = Array.isArray(body.partNumbers) ? body.partNumbers : [];
      const partNumbers = rawParts
        .map((n: unknown) => Number(n))
        .filter((n: number) => Number.isInteger(n) && n >= 1 && n <= 10000)
        .slice(0, 64);

      if (partNumbers.length === 0) {
        return NextResponse.json({ error: 'At least one valid partNumber is required.' }, { status: 400 });
      }

      const parts = await signPrivateMultipartPartUrls({ key, uploadId, partNumbers });
      const res = NextResponse.json({
        success: true,
        parts,
        expiresInSeconds: PRIVATE_PRESIGNED_UPLOAD_EXPIRES_SECONDS,
      });
      res.headers.set('Cache-Control', 'no-store');
      return res;
    }

    if (action === 'status') {
      const uploadedParts = await listUploadedMultipartParts({ key, uploadId });
      const res = NextResponse.json({
        success: true,
        uploadedParts,
      });
      res.headers.set('Cache-Control', 'no-store');
      return res;
    }

    if (action === 'abort') {
      const aborted = await abortPrivateMultipartUpload({ key, uploadId });
      const res = NextResponse.json({
        success: true,
        aborted,
      });
      res.headers.set('Cache-Control', 'no-store');
      return res;
    }

    return NextResponse.json({ error: 'Unsupported multipart upload action.' }, { status: 400 });
  } catch (error) {
    console.error('Multipart upload control error:', error);
    const message = error instanceof Error ? error.message : 'Multipart upload operation failed.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
