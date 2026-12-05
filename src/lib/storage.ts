import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  ListPartsCommand,
  type ListPartsCommandOutput,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { pipeline } from 'stream/promises';
import { generateSafeImageFileName, safeDeleteUploadedImage, getImageStorageDir } from './image-upload';
import { getJwtSecret } from './auth';

export const MAX_PRIVATE_DELIVERABLE_SIZE_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB via direct R2 / multipart
export const PRIVATE_PRESIGNED_UPLOAD_EXPIRES_SECONDS = 2 * 60 * 60; // 2 hours per presigned PUT/part URL
export const PRIVATE_UPLOAD_TOKEN_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours form completion window
export const MULTIPART_UPLOAD_THRESHOLD_BYTES = 64 * 1024 * 1024; // >64 MB uses chunked multipart upload
export const DEFAULT_MULTIPART_PART_SIZE_BYTES = 32 * 1024 * 1024; // 32 MB chunks
const ALLOWED_PRIVATE_DELIVERABLES: Record<string, string[]> = {
  '.zip': [
    'application/zip',
    'application/x-zip-compressed',
    'application/zip-compressed',
    'application/x-compressed',
    'application/octet-stream',
    'application/x-zip',
    'multipart/x-zip',
    'application/compressed',
  ],
  '.tar.gz': ['application/gzip', 'application/x-gzip', 'application/x-tgz', 'application/octet-stream'],
  '.rar': ['application/vnd.rar', 'application/x-rar-compressed', 'application/x-compressed', 'application/octet-stream'],
  '.7z': ['application/x-7z-compressed', 'application/x-compressed', 'application/octet-stream'],
  '.pdf': ['application/pdf', 'application/octet-stream'],
  '.docx': [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/octet-stream',
  ],
  '.txt': ['text/plain', 'application/octet-stream'],
};

export interface PrivateDeliverableUpload {
  fileName: string;
  contentType: string;
  sizeBytes: number;
}

export function isValidZipMagicBytes(header: Uint8Array | Buffer): boolean {
  if (!header || header.length < 4) return false;
  // Standard ZIP local file header: PK\x03\x04 (0x50 0x4B 0x03 0x04)
  // Spanned/split ZIP archive header: PK\x07\x08 (0x50 0x4B 0x07 0x08)
  // Rejects empty 22-byte ZIPs (PK\x05\x06) and non-ZIP / corrupted payloads.
  return (
    header[0] === 0x50 &&
    header[1] === 0x4b &&
    ((header[2] === 0x03 && header[3] === 0x04) || (header[2] === 0x07 && header[3] === 0x08))
  );
}

function findAllowedExtension(fileName: string): string | undefined {
  const lower = fileName.trim().toLowerCase();
  return Object.keys(ALLOWED_PRIVATE_DELIVERABLES).find((candidate) => lower.endsWith(candidate));
}

export function inferDeliverableContentType(fileName: string, providedType?: string): string {
  const normalizedType = (providedType || '').trim().toLowerCase();
  const ext = findAllowedExtension(fileName);

  if (ext) {
    if (normalizedType && ALLOWED_PRIVATE_DELIVERABLES[ext].includes(normalizedType)) {
      return normalizedType;
    }
    return ALLOWED_PRIVATE_DELIVERABLES[ext][0];
  }
  return normalizedType || 'application/octet-stream';
}

export function validatePrivateDeliverableUpload({ fileName, contentType, sizeBytes }: PrivateDeliverableUpload): string | null {
  const normalizedName = fileName.trim();
  const effectiveType = (contentType || inferDeliverableContentType(fileName)).trim().toLowerCase();
  const extension = findAllowedExtension(normalizedName);
  if (!normalizedName || !extension) {
    return 'Unsupported deliverable file type. Allowed formats: .zip, .tar.gz, .rar, .7z, .pdf, .docx, .txt.';
  }
  if (normalizedName.length > 255) {
    return 'Deliverable file name is too long (maximum 255 characters).';
  }
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_PRIVATE_DELIVERABLE_SIZE_BYTES) {
    return `Deliverables must be between 1 byte and ${MAX_PRIVATE_DELIVERABLE_SIZE_BYTES / (1024 * 1024 * 1024)} GB.`;
  }
  if (!effectiveType || !ALLOWED_PRIVATE_DELIVERABLES[extension].includes(effectiveType)) {
    return 'The declared file type does not match an allowed deliverable format.';
  }
  return null;
}

export function sanitizePrivateDeliverableName(originalName: string): string {
  const cleaned = originalName.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  if (cleaned.length <= 140) return cleaned;
  const ext = findAllowedExtension(cleaned) || '';
  const stem = ext ? cleaned.slice(0, cleaned.length - ext.length) : cleaned;
  return `${stem.slice(0, Math.max(16, 140 - ext.length))}${ext}`;
}

export function createPrivateDeliverableKey(originalName: string): string {
  return `deliverables/${Date.now()}_${crypto.randomBytes(16).toString('hex')}_${sanitizePrivateDeliverableName(originalName)}`;
}

function createPrivateUploadTokenPayload(upload: { key: string; contentType: string; sizeBytes: number; expiresAt: number }) {
  return `${upload.key}\n${upload.contentType}\n${upload.sizeBytes}\n${upload.expiresAt}`;
}

export function createPrivateUploadFinalizationToken(upload: PrivateDeliverableUpload & { key: string }): string {
  const expiresAt = Date.now() + PRIVATE_UPLOAD_TOKEN_TTL_MS;
  const encoded = Buffer.from(JSON.stringify({ ...upload, expiresAt })).toString('base64url');
  const signature = crypto
    .createHmac('sha256', getJwtSecret())
    .update(createPrivateUploadTokenPayload({ ...upload, expiresAt }))
    .digest('base64url');
  return `${encoded}.${signature}`;
}

export function verifyPrivateUploadFinalizationToken(token: string, upload: PrivateDeliverableUpload & { key: string }): boolean {
  try {
    const [encoded, signature] = token.split('.');
    if (!encoded || !signature) return false;
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as PrivateDeliverableUpload & {
      key: string;
      expiresAt: number;
    };
    if (
      payload.expiresAt < Date.now() ||
      payload.key !== upload.key ||
      payload.contentType !== upload.contentType ||
      payload.sizeBytes !== upload.sizeBytes
    ) {
      return false;
    }
    // Allow admin to customize the display fileName as long as it remains a valid allowed deliverable name
    if (upload.fileName && payload.fileName !== upload.fileName) {
      const displayExt = findAllowedExtension(upload.fileName);
      const tokenExt = findAllowedExtension(payload.fileName);
      if (!displayExt || displayExt !== tokenExt) return false;
    }
    const expected = crypto
      .createHmac('sha256', getJwtSecret())
      .update(createPrivateUploadTokenPayload(payload))
      .digest('base64url');
    const expectedBuffer = Buffer.from(expected, 'utf8');
    const signatureBuffer = Buffer.from(signature, 'utf8');
    return expectedBuffer.length === signatureBuffer.length && crypto.timingSafeEqual(expectedBuffer, signatureBuffer);
  } catch {
    return false;
  }
}

/**
 * Checks whether Cloudflare R2 credentials are fully configured in environment.
 */
export function isR2Configured(): boolean {
  return Boolean(
    process.env.R2_ACCOUNT_ID &&
      process.env.R2_ACCESS_KEY_ID &&
      process.env.R2_SECRET_ACCESS_KEY
  );
}

/**
 * Lazily initializes and returns the S3Client configured for Cloudflare R2.
 */
let cachedClient: S3Client | null = null;

export function resetCachedR2Client(): void {
  cachedClient = null;
}

export function getR2Client(): S3Client {
  if (cachedClient) return cachedClient;

  const accountId = process.env.R2_ACCOUNT_ID || '';
  const accessKeyId = process.env.R2_ACCESS_KEY_ID || '';
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY || '';

  cachedClient = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId,
      secretAccessKey,
    },
    // CRITICAL for Cloudflare R2 presigned URLs:
    // AWS SDK v3 enables flexible checksums by default (CRC32), injecting x-amz-checksum-crc32=AAAAAA==
    // into presigned URLs. Cloudflare R2 validates this checksum on PUT and rejects the payload with
    // HTTP 400 Bad Request (InvalidArgument). Disabling automatic checksum calculation ensures clean
    // standard presigned PUT URLs compatible with Cloudflare R2 and browser uploads.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });

  return cachedClient;
}

export function getPublicBucketName(): string {
  return process.env.R2_BUCKET_PUBLIC || 'zivo-public-assets';
}

export function getPrivateBucketName(): string {
  return process.env.R2_BUCKET_PRIVATE || 'zivo-private-files';
}

export function computeMultipartPlan(
  sizeBytes: number,
  customPartSizeBytes?: number
): { partSizeBytes: number; totalParts: number } {
  const minPartSize = 5 * 1024 * 1024; // S3/R2 minimum multipart chunk size (5 MiB) except last part
  const requestedPartSize =
    customPartSizeBytes && Number.isSafeInteger(customPartSizeBytes) && customPartSizeBytes >= minPartSize
      ? customPartSizeBytes
      : DEFAULT_MULTIPART_PART_SIZE_BYTES;

  // Keep total parts comfortably below S3/R2 10,000-part limit
  const minNeededForLimit = Math.ceil(sizeBytes / 9000);
  const partSizeBytes = Math.max(requestedPartSize, minNeededForLimit);
  const totalParts = Math.max(1, Math.ceil(sizeBytes / partSizeBytes));
  return { partSizeBytes, totalParts };
}

function getLocalMultipartDir(uploadId: string): string {
  const safeUploadId = uploadId.replace(/[^a-zA-Z0-9_-]/g, '');
  return path.join(process.cwd(), 'storage', 'private-downloads', '.multipart', safeUploadId);
}

export async function createPrivatePresignedUpload(upload: PrivateDeliverableUpload): Promise<{
  mode: 'single';
  key: string;
  uploadUrl: string;
  requiredHeaders: Record<string, string>;
  fileName: string;
  expiresInSeconds: number;
  storageBackend: 'r2' | 'local';
}> {
  const validationError = validatePrivateDeliverableUpload(upload);
  if (validationError) throw new Error(validationError);

  const fileName = sanitizePrivateDeliverableName(upload.fileName);
  const key = createPrivateDeliverableKey(fileName);
  const effectiveContentType = upload.contentType || inferDeliverableContentType(fileName);

  if (isR2Configured()) {
    const requiredHeaders: Record<string, string> = {
      'content-type': effectiveContentType,
    };
    const uploadUrl = await getSignedUrl(
      getR2Client(),
      new PutObjectCommand({
        Bucket: getPrivateBucketName(),
        Key: key,
        ContentType: effectiveContentType,
      }),
      {
        expiresIn: PRIVATE_PRESIGNED_UPLOAD_EXPIRES_SECONDS,
        signableHeaders: new Set(['host']),
      }
    );

    return {
      mode: 'single',
      key,
      uploadUrl,
      requiredHeaders,
      fileName,
      expiresInSeconds: PRIVATE_PRESIGNED_UPLOAD_EXPIRES_SECONDS,
      storageBackend: 'r2',
    };
  }

  // In production, local storage is strictly disallowed to prevent ephemeral data loss
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'Cloudflare R2 private storage is not configured for production. Please configure R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, and R2_BUCKET_PRIVATE.'
    );
  }

  // Local fallback when Cloudflare R2 is not configured (development/test only)
  const uploadUrl = `/api/admin/projects/upload?key=${encodeURIComponent(key)}`;
  const requiredHeaders = {
    'content-type': effectiveContentType,
  };

  return {
    mode: 'single',
    key,
    uploadUrl,
    requiredHeaders,
    fileName,
    expiresInSeconds: PRIVATE_PRESIGNED_UPLOAD_EXPIRES_SECONDS,
    storageBackend: 'local',
  };
}

export async function createPrivateMultipartUpload(
  upload: PrivateDeliverableUpload,
  options: { partSizeBytes?: number } = {}
): Promise<{
  mode: 'multipart';
  key: string;
  uploadId: string;
  partSizeBytes: number;
  totalParts: number;
  fileName: string;
  expiresInSeconds: number;
  storageBackend: 'r2' | 'local';
}> {
  const validationError = validatePrivateDeliverableUpload(upload);
  if (validationError) throw new Error(validationError);

  const fileName = sanitizePrivateDeliverableName(upload.fileName);
  const key = createPrivateDeliverableKey(fileName);
  const effectiveContentType = upload.contentType || inferDeliverableContentType(fileName);
  const { partSizeBytes, totalParts } = computeMultipartPlan(upload.sizeBytes, options.partSizeBytes);

  if (isR2Configured()) {
    const createRes = await getR2Client().send(
      new CreateMultipartUploadCommand({
        Bucket: getPrivateBucketName(),
        Key: key,
        ContentType: effectiveContentType,
      })
    );
    if (!createRes.UploadId) {
      throw new Error('Failed to initialize multipart upload session in Cloudflare R2.');
    }
    return {
      mode: 'multipart',
      key,
      uploadId: createRes.UploadId,
      partSizeBytes,
      totalParts,
      fileName,
      expiresInSeconds: PRIVATE_PRESIGNED_UPLOAD_EXPIRES_SECONDS,
      storageBackend: 'r2',
    };
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'Cloudflare R2 private storage is not configured for production. Please configure R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, and R2_BUCKET_PRIVATE.'
    );
  }

  const uploadId = `local_mp_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`;
  const mpDir = getLocalMultipartDir(uploadId);
  fs.mkdirSync(mpDir, { recursive: true });
  fs.writeFileSync(
    path.join(mpDir, 'meta.json'),
    JSON.stringify({ key, fileName, contentType: effectiveContentType, sizeBytes: upload.sizeBytes, totalParts })
  );

  return {
    mode: 'multipart',
    key,
    uploadId,
    partSizeBytes,
    totalParts,
    fileName,
    expiresInSeconds: PRIVATE_PRESIGNED_UPLOAD_EXPIRES_SECONDS,
    storageBackend: 'local',
  };
}

export async function signPrivateMultipartPartUrls(params: {
  key: string;
  uploadId: string;
  partNumbers: number[];
}): Promise<{ partNumber: number; uploadUrl: string }[]> {
  const { key, uploadId, partNumbers } = params;
  if (!key.startsWith('deliverables/') || !uploadId) {
    throw new Error('Invalid multipart upload key or session ID.');
  }
  const uniqueValidParts = Array.from(
    new Set(partNumbers.filter((n) => Number.isInteger(n) && n >= 1 && n <= 10000))
  ).sort((a, b) => a - b);

  if (uniqueValidParts.length === 0) {
    return [];
  }

  if (isR2Configured()) {
    const client = getR2Client();
    const bucket = getPrivateBucketName();
    return Promise.all(
      uniqueValidParts.map(async (partNumber) => {
        const uploadUrl = await getSignedUrl(
          client,
          new UploadPartCommand({
            Bucket: bucket,
            Key: key,
            UploadId: uploadId,
            PartNumber: partNumber,
          }),
          {
            expiresIn: PRIVATE_PRESIGNED_UPLOAD_EXPIRES_SECONDS,
            signableHeaders: new Set(['host']),
          }
        );
        return { partNumber, uploadUrl };
      })
    );
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error('Cloudflare R2 private storage is not configured for production.');
  }

  return uniqueValidParts.map((partNumber) => ({
    partNumber,
    uploadUrl: `/api/admin/projects/upload?key=${encodeURIComponent(key)}&uploadId=${encodeURIComponent(uploadId)}&partNumber=${partNumber}`,
  }));
}

export interface UploadedPartInfo {
  partNumber: number;
  etag: string;
  sizeBytes: number;
}

export async function listUploadedMultipartParts(params: {
  key: string;
  uploadId: string;
}): Promise<UploadedPartInfo[]> {
  const { key, uploadId } = params;
  if (!key.startsWith('deliverables/') || !uploadId) return [];

  if (isR2Configured()) {
    const client = getR2Client();
    const bucket = getPrivateBucketName();
    const collected: UploadedPartInfo[] = [];
    let partNumberMarker: string | undefined = undefined;

    for (let page = 0; page < 15; page++) {
      const res: ListPartsCommandOutput = await client.send(
        new ListPartsCommand({
          Bucket: bucket,
          Key: key,
          UploadId: uploadId,
          PartNumberMarker: partNumberMarker,
        })
      );
      for (const p of res.Parts || []) {
        if (p.PartNumber && p.ETag) {
          collected.push({
            partNumber: p.PartNumber,
            etag: p.ETag,
            sizeBytes: p.Size ?? 0,
          });
        }
      }
      if (!res.IsTruncated || !res.NextPartNumberMarker) break;
      partNumberMarker = res.NextPartNumberMarker;
    }

    return collected.sort((a, b) => a.partNumber - b.partNumber);
  }

  if (process.env.NODE_ENV === 'production') return [];

  const mpDir = getLocalMultipartDir(uploadId);
  if (!fs.existsSync(mpDir)) return [];
  const files = fs.readdirSync(mpDir).filter((f) => f.startsWith('part_'));
  const parts: UploadedPartInfo[] = [];
  for (const file of files) {
    const num = Number(file.replace('part_', ''));
    if (!Number.isInteger(num) || num < 1) continue;
    const partPath = path.join(mpDir, file);
    const stats = fs.statSync(partPath);
    parts.push({
      partNumber: num,
      etag: `"local-part-${num}-${stats.size}"`,
      sizeBytes: stats.size,
    });
  }
  return parts.sort((a, b) => a.partNumber - b.partNumber);
}

export async function completePrivateMultipartUpload(params: {
  key: string;
  uploadId: string;
  sizeBytes: number;
  parts?: { partNumber: number; etag?: string }[];
}): Promise<void> {
  const { key, uploadId, sizeBytes, parts } = params;
  if (!key.startsWith('deliverables/') || !uploadId) {
    throw new Error('Invalid multipart upload parameters.');
  }

  if (isR2Configured()) {
    let completedParts: { PartNumber: number; ETag: string }[] = [];
    const hasAllClientEtags =
      Array.isArray(parts) &&
      parts.length > 0 &&
      parts.every((p) => Number.isInteger(p.partNumber) && typeof p.etag === 'string' && p.etag.trim().length > 0);

    if (hasAllClientEtags && parts) {
      completedParts = parts
        .slice()
        .sort((a, b) => a.partNumber - b.partNumber)
        .map((p) => ({ PartNumber: p.partNumber, ETag: p.etag!.trim() }));
    } else {
      // Fallback when browser CORS does not expose ETag response headers: fetch authoritative ETags from R2 directly
      const serverParts = await listUploadedMultipartParts({ key, uploadId });
      const totalUploadedBytes = serverParts.reduce((sum, p) => sum + p.sizeBytes, 0);
      if (serverParts.length === 0 || totalUploadedBytes !== sizeBytes) {
        throw new Error(
          `Incomplete multipart upload: expected ${sizeBytes} bytes across parts, found ${totalUploadedBytes} bytes.`
        );
      }
      completedParts = serverParts.map((p) => ({
        PartNumber: p.partNumber,
        ETag: p.etag,
      }));
    }

    await getR2Client().send(
      new CompleteMultipartUploadCommand({
        Bucket: getPrivateBucketName(),
        Key: key,
        UploadId: uploadId,
        MultipartUpload: { Parts: completedParts },
      })
    );
    return;
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error('Cloudflare R2 private storage is not configured for production.');
  }

  const mpDir = getLocalMultipartDir(uploadId);
  if (!fs.existsSync(mpDir)) {
    // Allow idempotent re-finalization if local file was already assembled
    const finalPath = path.join(process.cwd(), 'storage', 'private-downloads', path.basename(key));
    if (fs.existsSync(finalPath) && fs.statSync(finalPath).size === sizeBytes) {
      return;
    }
    throw new Error('Multipart upload session expired or does not exist.');
  }

  const uploadedParts = await listUploadedMultipartParts({ key, uploadId });
  const totalBytes = uploadedParts.reduce((sum, p) => sum + p.sizeBytes, 0);
  if (uploadedParts.length === 0 || totalBytes !== sizeBytes) {
    throw new Error(`Incomplete multipart upload: expected ${sizeBytes} bytes, received ${totalBytes} bytes.`);
  }

  const storageDir = path.join(process.cwd(), 'storage', 'private-downloads');
  fs.mkdirSync(storageDir, { recursive: true });
  const finalFilePath = path.join(storageDir, path.basename(key));
  const tempTarget = `${finalFilePath}.assembling_${Date.now()}`;

  try {
    // Stream each part sequentially to disk without loading the full archive into RAM
    for (let i = 0; i < uploadedParts.length; i++) {
      const partPath = path.join(mpDir, `part_${uploadedParts[i].partNumber}`);
      await pipeline(
        fs.createReadStream(partPath),
        fs.createWriteStream(tempTarget, { flags: i === 0 ? 'w' : 'a' })
      );
    }
    fs.renameSync(tempTarget, finalFilePath);
    fs.rmSync(mpDir, { recursive: true, force: true });
  } catch (err) {
    if (fs.existsSync(tempTarget)) {
      fs.rmSync(tempTarget, { force: true });
    }
    throw err;
  }
}

export async function abortPrivateMultipartUpload(params: {
  key: string;
  uploadId: string;
}): Promise<boolean> {
  const { key, uploadId } = params;
  if (!key.startsWith('deliverables/') || !uploadId) return false;

  if (isR2Configured()) {
    try {
      await getR2Client().send(
        new AbortMultipartUploadCommand({
          Bucket: getPrivateBucketName(),
          Key: key,
          UploadId: uploadId,
        })
      );
      return true;
    } catch (err) {
      console.warn('Failed to abort R2 multipart upload:', err);
      return false;
    }
  }

  if (process.env.NODE_ENV === 'production') return false;

  try {
    const mpDir = getLocalMultipartDir(uploadId);
    if (fs.existsSync(mpDir)) {
      fs.rmSync(mpDir, { recursive: true, force: true });
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function readLocalHeaderBytes(filePath: string, length = 4): Buffer {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

export async function verifyPrivatePresignedUpload(upload: PrivateDeliverableUpload & { key: string }): Promise<boolean> {
  const validationError = validatePrivateDeliverableUpload(upload);
  const expectedSuffix = sanitizePrivateDeliverableName(upload.fileName);
  if (validationError || !upload.key.startsWith('deliverables/') || !upload.key.endsWith(`_${expectedSuffix}`)) {
    return false;
  }
  const isZipFile = upload.fileName.trim().toLowerCase().endsWith('.zip');

  if (isR2Configured()) {
    try {
      const client = getR2Client();
      const bucket = getPrivateBucketName();
      const result = await client.send(
        new HeadObjectCommand({ Bucket: bucket, Key: upload.key })
      );
      const isSizeValid = result.ContentLength === upload.sizeBytes;
      const isContentTypeValid =
        !result.ContentType ||
        result.ContentType.toLowerCase() === upload.contentType.toLowerCase() ||
        result.ContentType === 'application/octet-stream';
      const isMetadataValid =
        !result.Metadata?.['original-name'] ||
        result.Metadata['original-name'] === expectedSuffix;

      if (!isSizeValid || !isContentTypeValid || !isMetadataValid) {
        return false;
      }

      if (isZipFile) {
        if (upload.sizeBytes < 4) return false;
        const rangeRes = (await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: upload.key, Range: 'bytes=0-3' })
        )) as { Body?: { transformToByteArray?: () => Promise<Uint8Array> } };
        if (rangeRes?.Body && typeof rangeRes.Body.transformToByteArray === 'function') {
          const headerBytes = await rangeRes.Body.transformToByteArray();
          if (!isValidZipMagicBytes(headerBytes)) {
            return false;
          }
        }
      }

      return true;
    } catch (error) {
      console.warn('Private upload finalization check failed:', error);
      return false;
    }
  }

  // Local filesystem fallback is strictly forbidden in production
  if (process.env.NODE_ENV === 'production') {
    console.error('Cannot verify deliverable on local filesystem in production.');
    return false;
  }

  // Local filesystem fallback (development/test only)
  try {
    const localFileName = path.basename(upload.key);
    const localFilePath = path.join(process.cwd(), 'storage', 'private-downloads', localFileName);
    if (!fs.existsSync(localFilePath)) return false;
    const stats = fs.statSync(localFilePath);
    if (stats.size !== upload.sizeBytes) return false;
    if (isZipFile) {
      const header = readLocalHeaderBytes(localFilePath, 4);
      if (!isValidZipMagicBytes(header)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function getPublicBaseUrl(): string {
  const customUrl = process.env.R2_PUBLIC_BASE_URL;
  if (customUrl) {
    return customUrl.replace(/\/$/, '');
  }
  return '';
}

export interface UploadPublicResult {
  url: string;
  key: string;
  sizeBytes: number;
  mimeType: string;
  storage: 'r2' | 'local';
}

export interface UploadPrivateResult {
  key: string;
  fileName: string;
  sizeBytes: number;
  storage: 'r2' | 'local';
}

/**
 * Uploads a public asset (e.g. project cover image, gallery screenshot, architecture diagram).
 * Uploads to Cloudflare R2 Public Bucket if configured, otherwise falls back to local public directory.
 */
export async function uploadPublicAsset(params: {
  buffer: Buffer;
  originalName: string;
  mimeType: string;
  folder?: string;
}): Promise<UploadPublicResult> {
  const { buffer, originalName, mimeType, folder = 'projects' } = params;

  if (isR2Configured()) {
    const client = getR2Client();
    const safeFileName = generateSafeImageFileName(originalName);
    const key = `${folder}/${safeFileName}`;
    const bucket = getPublicBucketName();

    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: buffer,
        ContentType: mimeType,
        CacheControl: 'public, max-age=31536000, immutable',
      })
    );

    const baseUrl = getPublicBaseUrl();
    const url = baseUrl ? `${baseUrl}/${key}` : `https://${bucket}.r2.cloudflarestorage.com/${key}`;

    return {
      url,
      key,
      sizeBytes: buffer.length,
      mimeType,
      storage: 'r2',
    };
  }

  // Local filesystem fallback for development
  const storageDir = getImageStorageDir();
  if (!fs.existsSync(storageDir)) {
    fs.mkdirSync(storageDir, { recursive: true });
  }

  const safeFileName = generateSafeImageFileName(originalName);
  const targetFilePath = path.join(storageDir, safeFileName);
  fs.writeFileSync(targetFilePath, buffer);

  return {
    url: `/uploads/projects/${safeFileName}`,
    key: `local/${safeFileName}`,
    sizeBytes: buffer.length,
    mimeType,
    storage: 'local',
  };
}

/**
 * Deletes a public asset from Cloudflare R2 or local disk.
 */
export async function deletePublicAsset(urlOrKey: string): Promise<boolean> {
  if (!urlOrKey) return false;

  if (isR2Configured() && !urlOrKey.startsWith('/uploads/')) {
    try {
      const client = getR2Client();
      const baseUrl = getPublicBaseUrl();
      let key = urlOrKey;

      if (baseUrl && urlOrKey.startsWith(baseUrl)) {
        key = urlOrKey.replace(`${baseUrl}/`, '');
      }

      await client.send(
        new DeleteObjectCommand({
          Bucket: getPublicBucketName(),
          Key: key,
        })
      );
      return true;
    } catch (err) {
      console.warn('R2 public deletion failed:', err);
      return false;
    }
  }

  return safeDeleteUploadedImage(urlOrKey);
}

/**
 * Uploads a private downloadable deliverable (ZIP source code, report PDF, dataset).
 * Stored strictly in Cloudflare R2 Private Bucket or storage/private-downloads.
 */
export async function uploadPrivateAsset(params: {
  buffer: Buffer;
  originalName: string;
  mimeType: string;
  folder?: string;
}): Promise<UploadPrivateResult> {
  const { buffer, originalName, mimeType, folder = 'deliverables' } = params;
  const sanitizedName = originalName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const uniqueKey = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${sanitizedName}`;

  if (isR2Configured()) {
    const client = getR2Client();
    const key = `${folder}/${uniqueKey}`;
    const bucket = getPrivateBucketName();

    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: buffer,
        ContentType: mimeType || 'application/octet-stream',
      })
    );

    return {
      key,
      fileName: sanitizedName,
      sizeBytes: buffer.length,
      storage: 'r2',
    };
  }

  // Local filesystem fallback
  const storageDir = path.join(process.cwd(), 'storage', 'private-downloads');
  if (!fs.existsSync(storageDir)) {
    fs.mkdirSync(storageDir, { recursive: true });
  }

  const targetPath = path.join(storageDir, uniqueKey);
  fs.writeFileSync(targetPath, buffer);

  return {
    key: uniqueKey,
    fileName: sanitizedName,
    sizeBytes: buffer.length,
    storage: 'local',
  };
}

/**
 * Generates an authorized, time-limited presigned URL for secure customer downloading from R2.
 * Returns null if running on local fallback storage.
 */
export async function generatePrivatePresignedDownloadUrl(
  key: string,
  downloadFileName: string,
  expiresInSeconds = 3600 // 1 hour
): Promise<string | null> {
  if (!isR2Configured()) {
    return null;
  }

  try {
    const client = getR2Client();
    const command = new GetObjectCommand({
      Bucket: getPrivateBucketName(),
      Key: key,
      ResponseContentDisposition: `attachment; filename="${downloadFileName}"`,
    });

    const presignedUrl = await getSignedUrl(client, command, {
      expiresIn: expiresInSeconds,
    });

    return presignedUrl;
  } catch (err) {
    console.error('Failed to generate presigned R2 download URL:', err);
    return null;
  }
}

/**
 * Reads a private asset buffer from Cloudflare R2 or local filesystem.
 */
export async function getPrivateAssetBuffer(key: string): Promise<Buffer | null> {
  if (process.env.NODE_ENV === 'production') {
    console.error('Private asset buffering is disabled in production.', {
      keyType: key.includes('/') ? 'object-key' : 'local-key',
    });
    return null;
  }

  if (isR2Configured() && key.includes('/')) {
    try {
      const client = getR2Client();
      const response = await client.send(
        new GetObjectCommand({
          Bucket: getPrivateBucketName(),
          Key: key,
        })
      );

      if (!response.Body) return null;
      const byteArray = await response.Body.transformToByteArray();
      return Buffer.from(byteArray);
    } catch (err) {
      console.error('Failed to read private file from R2:', err);
      return null;
    }
  }

  // Local filesystem fallback
  const localFileName = path.basename(key);
  const localFilePath = path.join(process.cwd(), 'storage', 'private-downloads', localFileName);
  if (fs.existsSync(localFilePath)) {
    return fs.readFileSync(localFilePath);
  }

  return null;
}

export async function privateAssetExists(key: string): Promise<boolean> {
  if (!key) return false;

  if (isR2Configured() && key.includes('/')) {
    try {
      await getR2Client().send(
        new HeadObjectCommand({
          Bucket: getPrivateBucketName(),
          Key: key,
        })
      );
      return true;
    } catch (err) {
      console.error('Failed to verify private R2 deliverable:', err);
      return false;
    }
  }

  const localFileName = path.basename(key);
  return fs.existsSync(path.join(process.cwd(), 'storage', 'private-downloads', localFileName));
}

/**
 * Deletes a private deliverable from Cloudflare R2 private bucket or local filesystem.
 */
export async function deletePrivateAsset(key: string): Promise<boolean> {
  if (!key) return false;

  if (isR2Configured() && key.includes('/')) {
    try {
      const client = getR2Client();
      await client.send(
        new DeleteObjectCommand({
          Bucket: getPrivateBucketName(),
          Key: key,
        })
      );
      return true;
    } catch (err) {
      console.error('Failed to delete private R2 deliverable:', err);
      return false;
    }
  }

  try {
    const localFileName = path.basename(key);
    const localFilePath = path.join(process.cwd(), 'storage', 'private-downloads', localFileName);
    if (fs.existsSync(localFilePath)) {
      fs.unlinkSync(localFilePath);
      return true;
    }
    return false;
  } catch (err) {
    console.error('Failed to delete local private deliverable:', err);
    return false;
  }
}

