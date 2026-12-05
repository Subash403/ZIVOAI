'use client';

import { useState, useRef } from 'react';
import { useRouter } from 'next/navigation';
import Image from 'next/image';
import {
  Save,
  Loader2,
  AlertCircle,
  Upload,
  Eye,
  CheckCircle2,
  X,
  Package,
  Wrench,
  RefreshCw,
} from 'lucide-react';
import { Project } from '@/types';
import ImageUploadField from '@/components/ImageUploadField';
import GalleryUploadManager from '@/components/GalleryUploadManager';

interface ProjectFormProps {
  initialData?: Project;
  isEdit?: boolean;
}

type DeliverableUploadStage =
  | 'Idle'
  | 'Preparing'
  | 'Uploading'
  | 'Verifying'
  | 'Saving'
  | 'Completed'
  | 'Failed — Retry Available';

interface ResumableMultipartSession {
  fileSignature: string;
  key: string;
  uploadId: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  partSizeBytes: number;
  totalParts: number;
  completedParts: Map<number, { etag?: string; sizeBytes: number }>;
}

interface VerifiedUploadMeta {
  key: string;
  uploadedFileName: string;
  contentType: string;
  sizeBytes: number;
  tokenExpiresAt: number;
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

async function prevalidateClientFile(file: File): Promise<string | null> {
  if (file.size <= 0) {
    return 'The selected file is empty (0 bytes). Please select a valid archive.';
  }
  if (file.name.trim().toLowerCase().endsWith('.zip')) {
    if (file.size < 30) {
      return 'The selected ZIP archive appears to be empty or truncated. Please verify the ZIP file and try again.';
    }
    const headerBuf = await file.slice(0, 4).arrayBuffer();
    const header = new Uint8Array(headerBuf);
    const isValidZip =
      header.length === 4 &&
      header[0] === 0x50 &&
      header[1] === 0x4b &&
      ((header[2] === 0x03 && header[3] === 0x04) || (header[2] === 0x07 && header[3] === 0x08));
    if (!isValidZip) {
      return 'The selected .zip file is corrupted or is not a valid ZIP archive. Please re-compress the folder as a standard .zip archive.';
    }
  }
  return null;
}

export default function ProjectForm({ initialData, isEdit }: ProjectFormProps) {
  const router = useRouter();

  const [formData, setFormData] = useState({
    title: initialData?.title || '',
    shortDescription: initialData?.shortDescription || '',
    fullDescription: initialData?.fullDescription || '',
    category: initialData?.category || 'Artificial Intelligence',
    technologies: initialData?.technologies?.join(', ') || '',
    difficulty: initialData?.difficulty || 'Intermediate',
    projectType: initialData?.projectType || 'Major',
    problemStatement: initialData?.problemStatement || '',
    proposedSolution: initialData?.proposedSolution || '',
    features: initialData?.features?.join('\n') || '',
    modules: initialData?.modules?.join('\n') || '',
    expectedOutput: initialData?.expectedOutput || '',
    requirements: initialData?.requirements || '',
    workflow: initialData?.workflow || '',
    prerequisites: initialData?.prerequisites || '',
    setupInstructions: initialData?.setupInstructions || '',
    documentation: initialData?.documentation || '',
    mainImage: initialData?.mainImage || '',
    gallery: Array.isArray(initialData?.gallery) ? initialData.gallery : [],
    architectureImage: initialData?.architectureImage || '',
    demoVideo: initialData?.demoVideo || '',
    includedMaterials: initialData?.includedMaterials || [
      'Source Code',
      'Documentation',
      'PPT',
      'Report',
      'Installation Guide',
    ],
    available: initialData?.available !== undefined ? initialData.available : true,
    published: initialData?.published !== undefined ? initialData.published : true,
    featured: initialData?.featured !== undefined ? initialData.featured : false,
    salesType: initialData?.salesType || 'fixed',
    price: initialData?.price || 4999,
    stockLimit: initialData?.stockLimit !== undefined && initialData?.stockLimit !== null ? initialData.stockLimit : '',
    downloadFileName: initialData?.downloadFileName || '',
    downloadFileUrl: initialData?.downloadFileUrl || '',
    downloadFileContentType: '',
    downloadFileSizeBytes: 0,
    downloadUploadToken: '',
  });

  const [loading, setLoading] = useState(false);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [uploadStage, setUploadStage] = useState<DeliverableUploadStage>(
    initialData?.downloadFileUrl ? 'Completed' : 'Idle'
  );
  const [uploadDetail, setUploadDetail] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [uploadSuccess, setUploadSuccess] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [retryAvailable, setRetryAvailable] = useState(false);
  const [showPreview, setShowPreview] = useState(false);

  const selectedFileRef = useRef<File | null>(null);
  const resumableMultipartRef = useRef<ResumableMultipartSession | null>(null);
  const verifiedUploadMetaRef = useRef<VerifiedUploadMeta | null>(null);
  const activeXhrRef = useRef<XMLHttpRequest | null>(null);
  const uploadCancelledRef = useRef(false);

  const allMaterials = [
    'Source Code',
    'Documentation',
    'PPT',
    'Research Paper',
    'Report',
    'Dataset',
    'Installation Guide',
    'Customization',
  ];

  const handleMaterialToggle = (material: string) => {
    setFormData((prev) => {
      const exists = prev.includedMaterials.includes(material);
      return {
        ...prev,
        includedMaterials: exists
          ? prev.includedMaterials.filter((m) => m !== material)
          : [...prev.includedMaterials, material],
      };
    });
  };

  const sendPutBlobWithRetry = async (params: {
    url: string;
    body: Blob;
    headers?: Record<string, string>;
    targetHost: string;
    isCrossDomain: boolean;
    onProgress?: (loadedBytes: number) => void;
    maxAttempts?: number;
  }): Promise<{ etag?: string }> => {
    const maxAttempts = params.maxAttempts ?? 3;
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (uploadCancelledRef.current) {
        throw new Error('Upload cancelled.');
      }

      try {
        return await new Promise<{ etag?: string }>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          activeXhrRef.current = xhr;
          xhr.open('PUT', params.url);
          if (params.headers) {
            Object.entries(params.headers).forEach(([name, value]) => xhr.setRequestHeader(name, value));
          }
          xhr.upload.onprogress = (event) => {
            if (event.lengthComputable && params.onProgress) {
              params.onProgress(event.loaded);
            }
          };

          xhr.onabort = () => {
            reject(new Error('Upload cancelled.'));
          };

          xhr.onerror = () => {
            if (xhr.status === 0) {
              if (params.isCrossDomain) {
                reject(
                  new Error(
                    `Network connection interrupted or blocked while uploading to ${params.targetHost}. Click Retry Upload to resume.`
                  )
                );
              } else {
                reject(
                  new Error(`Network error transferring file to ${params.targetHost}. Click Retry Upload to continue.`)
                );
              }
              return;
            }
            reject(new Error(`Storage transfer failed (HTTP ${xhr.status} ${xhr.statusText || ''}).`));
          };

          xhr.ontimeout = () => {
            reject(new Error(`Upload timed out while transferring to ${params.targetHost}.`));
          };

          xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
              let etag: string | undefined;
              try {
                etag = xhr.getResponseHeader('ETag') || xhr.getResponseHeader('etag') || undefined;
              } catch {
                etag = undefined;
              }
              resolve({ etag });
              return;
            }

            let detail = '';
            try {
              const text = xhr.responseText;
              if (text) {
                const codeMatch = text.match(/<Code>(.*?)<\/Code>/i);
                const msgMatch = text.match(/<Message>(.*?)<\/Message>/i);
                if (codeMatch?.[1] || msgMatch?.[1]) {
                  detail = ` [${codeMatch?.[1] || ''}: ${msgMatch?.[1] || ''}]`.trim();
                } else if (text.startsWith('{')) {
                  const json = JSON.parse(text);
                  if (json.error) detail = ` (${json.error})`;
                }
              }
            } catch {}

            if (xhr.status === 403) {
              reject(
                new Error(
                  `Storage upload session expired or was rejected (HTTP 403)${detail}. Click Retry Upload to request a fresh upload session.`
                )
              );
            } else if (xhr.status === 404) {
              reject(
                new Error(
                  `Upload session or storage bucket not found (HTTP 404)${detail}. Click Retry Upload to start a fresh upload session.`
                )
              );
            } else if (xhr.status === 413) {
              reject(new Error(`File exceeds gateway payload limit (HTTP 413)${detail}.`));
            } else if (xhr.status === 401) {
              reject(new Error(`Administrator session expired (HTTP 401). Please sign in again in a new tab and click Retry Upload.`));
            } else if (xhr.status >= 500) {
              reject(new Error(`Storage server error (HTTP ${xhr.status})${detail} from ${params.targetHost}.`));
            } else {
              reject(new Error(`Upload rejected by ${params.targetHost} (HTTP ${xhr.status})${detail}.`));
            }
          };

          xhr.send(params.body);
        });
      } catch (err) {
        lastError = err instanceof Error ? err : new Error('Upload transfer failed.');
        const msg = lastError.message.toLowerCase();
        // Do not auto-retry cancelled or auth/expired-url 401/403/404 errors inside tight loop
        if (
          uploadCancelledRef.current ||
          msg.includes('cancelled') ||
          msg.includes('http 401') ||
          msg.includes('http 403') ||
          msg.includes('http 404') ||
          attempt === maxAttempts
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, attempt * 900));
      } finally {
        activeXhrRef.current = null;
      }
    }

    throw lastError || new Error('Upload transfer failed.');
  };

  const executeDeliverableUpload = async (file: File) => {
    uploadCancelledRef.current = false;
    setUploadingFile(true);
    setRetryAvailable(false);
    setUploadSuccess(null);
    setError(null);
    setUploadStage('Preparing');
    setUploadProgress(0);
    setUploadDetail(`Validating ${file.name} (${formatFileSize(file.size)})...`);

    const fileSignature = `${file.name}:${file.size}:${file.lastModified}`;

    try {
      const preflightError = await prevalidateClientFile(file);
      if (preflightError) {
        selectedFileRef.current = null;
        resumableMultipartRef.current = null;
        throw new Error(preflightError);
      }

      const resolvedContentType =
        file.type ||
        (file.name.toLowerCase().endsWith('.zip')
          ? 'application/zip'
          : file.name.toLowerCase().endsWith('.tar.gz')
          ? 'application/gzip'
          : file.name.toLowerCase().endsWith('.pdf')
          ? 'application/pdf'
          : 'application/octet-stream');

      // Check if we can resume an interrupted multipart upload for the exact same file
      let mpSession = resumableMultipartRef.current;
      if (mpSession && mpSession.fileSignature !== fileSignature) {
        void fetch('/api/admin/projects/upload/multipart', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'abort', key: mpSession.key, uploadId: mpSession.uploadId }),
        }).catch(() => {});
        resumableMultipartRef.current = null;
        mpSession = null;
      }

      if (mpSession) {
        const statusRes = await fetch('/api/admin/projects/upload/multipart', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'status', key: mpSession.key, uploadId: mpSession.uploadId }),
        });
        if (statusRes.ok) {
          const statusData = await statusRes.json();
          if (Array.isArray(statusData.uploadedParts)) {
            for (const p of statusData.uploadedParts) {
              if (Number.isInteger(p.partNumber) && p.sizeBytes > 0) {
                mpSession.completedParts.set(p.partNumber, {
                  etag: p.etag,
                  sizeBytes: p.sizeBytes,
                });
              }
            }
          }
        } else {
          // Expired multipart session — reset and start fresh seamlessly
          resumableMultipartRef.current = null;
          mpSession = null;
        }
      }

      let finalKey = '';
      let finalFileName = '';
      let finalContentType = resolvedContentType;
      let finalSizeBytes = file.size;
      let finalUploadId: string | undefined;
      let finalPartsPayload: { partNumber: number; etag?: string }[] | undefined;

      if (!mpSession) {
        const initResponse = await fetch('/api/admin/projects/upload/initiate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: file.name,
            contentType: resolvedContentType,
            sizeBytes: file.size,
          }),
        });
        const initData = await initResponse.json();
        if (!initResponse.ok) {
          throw new Error(initData.error || 'Could not initialize secure upload');
        }

        finalKey = initData.key;
        finalFileName = initData.fileName;
        finalContentType = initData.contentType || resolvedContentType;
        finalSizeBytes = initData.sizeBytes || file.size;

        if (initData.mode === 'multipart') {
          mpSession = {
            fileSignature,
            key: initData.key,
            uploadId: initData.uploadId,
            fileName: initData.fileName,
            contentType: finalContentType,
            sizeBytes: finalSizeBytes,
            partSizeBytes: initData.partSizeBytes,
            totalParts: initData.totalParts,
            completedParts: new Map(),
          };
          resumableMultipartRef.current = mpSession;

          const partUrlMap = new Map<number, string>();
          if (Array.isArray(initData.initialParts)) {
            for (const item of initData.initialParts) {
              partUrlMap.set(item.partNumber, item.uploadUrl);
            }
          }

          await runMultipartTransfer(file, mpSession, partUrlMap);
          finalUploadId = mpSession.uploadId;
          finalPartsPayload = Array.from(mpSession.completedParts.entries()).map(([partNumber, meta]) => ({
            partNumber,
            etag: meta.etag,
          }));
        } else {
          // Single direct presigned PUT (files <= 64 MB)
          let targetHost = 'secure storage';
          let isCrossDomain = false;
          try {
            const parsedUrl = new URL(initData.uploadUrl, window.location.origin);
            targetHost = parsedUrl.host;
            isCrossDomain = parsedUrl.origin !== window.location.origin;
          } catch {
            targetHost = 'storage endpoint';
          }

          setUploadStage('Uploading');
          setUploadDetail(`Uploading ${formatFileSize(0)} / ${formatFileSize(file.size)}`);

          await sendPutBlobWithRetry({
            url: initData.uploadUrl,
            body: file,
            headers: initData.requiredHeaders as Record<string, string> | undefined,
            targetHost,
            isCrossDomain,
            onProgress: (loaded) => {
              const pct = Math.min(100, Math.round((loaded / file.size) * 100));
              setUploadProgress(pct);
              setUploadDetail(`Uploading ${formatFileSize(loaded)} / ${formatFileSize(file.size)} (${pct}%)`);
            },
          });
        }
      } else {
        // Resuming existing multipart session
        finalKey = mpSession.key;
        finalFileName = mpSession.fileName;
        finalContentType = mpSession.contentType;
        finalSizeBytes = mpSession.sizeBytes;
        await runMultipartTransfer(file, mpSession, new Map());
        finalUploadId = mpSession.uploadId;
        finalPartsPayload = Array.from(mpSession.completedParts.entries()).map(([partNumber, meta]) => ({
          partNumber,
          etag: meta.etag,
        }));
      }

      setUploadStage('Verifying');
      setUploadProgress(100);
      setUploadDetail('Verifying stored ZIP archive integrity in Cloudflare R2...');

      const finalizeResponse = await fetch('/api/admin/projects/upload/finalize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: finalKey,
          uploadId: finalUploadId,
          parts: finalPartsPayload,
          fileName: finalFileName,
          contentType: finalContentType,
          sizeBytes: finalSizeBytes,
        }),
      });
      const finalizeData = await finalizeResponse.json();
      if (!finalizeResponse.ok) {
        throw new Error(finalizeData.error || 'Uploaded file could not be verified');
      }

      resumableMultipartRef.current = null;
      verifiedUploadMetaRef.current = {
        key: finalizeData.fileUrl,
        uploadedFileName: finalizeData.fileName,
        contentType: finalizeData.contentType || finalContentType,
        sizeBytes: finalizeData.sizeBytes,
        tokenExpiresAt: finalizeData.tokenExpiresAt || Date.now() + 3.5 * 60 * 60 * 1000,
      };

      setFormData((prev) => ({
        ...prev,
        downloadFileName: prev.downloadFileName && prev.downloadFileUrl === finalizeData.fileUrl ? prev.downloadFileName : finalizeData.fileName,
        downloadFileUrl: finalizeData.fileUrl,
        downloadFileContentType: finalizeData.contentType || finalContentType,
        downloadFileSizeBytes: finalizeData.sizeBytes,
        downloadUploadToken: finalizeData.uploadToken,
      }));

      setUploadStage('Completed');
      setUploadProgress(null);
      setUploadDetail(null);
      setUploadSuccess(`Completed — Verified in private storage: ${finalizeData.fileName} (${formatFileSize(finalizeData.sizeBytes)})`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'File upload failed';
      if (uploadCancelledRef.current || msg.toLowerCase().includes('cancelled')) {
        setUploadStage('Idle');
        setUploadDetail(null);
        setUploadProgress(null);
        setRetryAvailable(Boolean(selectedFileRef.current));
      } else {
        setUploadStage('Failed — Retry Available');
        setRetryAvailable(Boolean(selectedFileRef.current));
        setError(msg);
      }
    } finally {
      setUploadingFile(false);
    }
  };

  const runMultipartTransfer = async (
    file: File,
    session: ResumableMultipartSession,
    prefetchedUrls: Map<number, string>
  ) => {
    setUploadStage('Uploading');

    const pendingParts: number[] = [];
    let completedBytes = 0;
    for (let partNumber = 1; partNumber <= session.totalParts; partNumber++) {
      const existing = session.completedParts.get(partNumber);
      if (existing) {
        completedBytes += existing.sizeBytes;
      } else {
        pendingParts.push(partNumber);
      }
    }

    const updateMultipartProgress = (inFlightPartBytes: number, currentPart: number) => {
      const totalLoaded = Math.min(file.size, completedBytes + inFlightPartBytes);
      const pct = Math.min(100, Math.round((totalLoaded / file.size) * 100));
      setUploadProgress(pct);
      setUploadDetail(
        `Uploading part ${currentPart} of ${session.totalParts} — ${formatFileSize(totalLoaded)} / ${formatFileSize(file.size)} (${pct}%)`
      );
    };

    updateMultipartProgress(0, pendingParts[0] || session.totalParts);

    const BATCH_SIZE = 16;
    for (let i = 0; i < pendingParts.length; i += BATCH_SIZE) {
      const batch = pendingParts.slice(i, i + BATCH_SIZE);
      const missingUrlParts = batch.filter((p) => !prefetchedUrls.has(p));

      if (missingUrlParts.length > 0) {
        const urlRes = await fetch('/api/admin/projects/upload/multipart', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'part-urls',
            key: session.key,
            uploadId: session.uploadId,
            partNumbers: missingUrlParts,
          }),
        });
        const urlData = await urlRes.json();
        if (!urlRes.ok || !Array.isArray(urlData.parts)) {
          throw new Error(urlData.error || 'Could not obtain upload URLs for archive chunks.');
        }
        for (const item of urlData.parts) {
          prefetchedUrls.set(item.partNumber, item.uploadUrl);
        }
      }

      for (const partNumber of batch) {
        const partUrl = prefetchedUrls.get(partNumber);
        if (!partUrl) {
          throw new Error(`Missing presigned URL for part ${partNumber}.`);
        }

        const start = (partNumber - 1) * session.partSizeBytes;
        const end = Math.min(file.size, start + session.partSizeBytes);
        const chunk = file.slice(start, end);

        let targetHost = 'secure storage';
        let isCrossDomain = false;
        try {
          const parsedUrl = new URL(partUrl, window.location.origin);
          targetHost = parsedUrl.host;
          isCrossDomain = parsedUrl.origin !== window.location.origin;
        } catch {
          targetHost = 'storage endpoint';
        }

        try {
          const { etag } = await sendPutBlobWithRetry({
            url: partUrl,
            body: chunk,
            targetHost,
            isCrossDomain,
            onProgress: (loaded) => updateMultipartProgress(loaded, partNumber),
          });
          session.completedParts.set(partNumber, { etag, sizeBytes: chunk.size });
          completedBytes += chunk.size;
          updateMultipartProgress(0, Math.min(session.totalParts, partNumber + 1));
        } catch (partErr) {
          const errMsg = partErr instanceof Error ? partErr.message : '';
          if (errMsg.includes('HTTP 404')) {
            // Multipart session expired on storage; clear session so Retry starts cleanly
            resumableMultipartRef.current = null;
          }
          throw partErr;
        }
      }
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    selectedFileRef.current = file;
    await executeDeliverableUpload(file);
  };

  const handleRetryUpload = async () => {
    if (!selectedFileRef.current || uploadingFile) return;
    await executeDeliverableUpload(selectedFileRef.current);
  };

  const handleCancelUpload = async () => {
    uploadCancelledRef.current = true;
    if (activeXhrRef.current) {
      activeXhrRef.current.abort();
      activeXhrRef.current = null;
    }
    const mp = resumableMultipartRef.current;
    resumableMultipartRef.current = null;
    if (mp) {
      await fetch('/api/admin/projects/upload/multipart', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'abort', key: mp.key, uploadId: mp.uploadId }),
      }).catch(() => {});
    }
    setUploadingFile(false);
    setUploadStage('Idle');
    setUploadProgress(null);
    setUploadDetail(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    if (uploadingFile) {
      setError('Please wait for the ZIP archive upload and verification to finish before saving.');
      return;
    }

    setLoading(true);
    setError(null);
    const previousUploadStage = uploadStage;
    if (formData.downloadFileUrl) {
      setUploadStage('Saving');
    }

    try {
      let activeUploadToken = formData.downloadUploadToken;
      const meta = verifiedUploadMetaRef.current;

      // Auto-renew expired upload verification token if employee spent a long time filling form fields
      if (
        meta &&
        meta.key === formData.downloadFileUrl &&
        (!activeUploadToken || Date.now() >= meta.tokenExpiresAt - 60_000)
      ) {
        const reverifyRes = await fetch('/api/admin/projects/upload/finalize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            key: meta.key,
            fileName: meta.uploadedFileName,
            contentType: meta.contentType,
            sizeBytes: meta.sizeBytes,
          }),
        });
        const reverifyData = await reverifyRes.json();
        if (!reverifyRes.ok) {
          throw new Error(reverifyData.error || 'Could not re-verify uploaded archive before saving.');
        }
        activeUploadToken = reverifyData.uploadToken;
        meta.tokenExpiresAt = reverifyData.tokenExpiresAt || Date.now() + 3.5 * 60 * 60 * 1000;
        setFormData((prev) => ({
          ...prev,
          downloadUploadToken: reverifyData.uploadToken,
        }));
      }

      const payload = {
        ...formData,
        downloadUploadToken: activeUploadToken,
        technologies: formData.technologies.split(',').map((t) => t.trim()).filter(Boolean),
        features: formData.features.split('\n').map((f) => f.trim()).filter(Boolean),
        modules: formData.modules.split('\n').map((m) => m.trim()).filter(Boolean),
        gallery: formData.gallery.filter(Boolean),
        price: formData.salesType === 'call' ? 0 : Number(formData.price) || 0,
        stockLimit: formData.stockLimit === '' ? null : Number(formData.stockLimit),
      };

      const url = isEdit ? `/api/projects/${initialData?.id}` : '/api/projects';
      const method = isEdit ? 'PUT' : 'POST';

      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to save project');
      }

      if (formData.downloadFileUrl) {
        setUploadStage('Completed');
      }
      router.push('/admin/projects');
      router.refresh();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'An error occurred';
      setError(msg);
      setUploadStage(previousUploadStage === 'Saving' ? 'Completed' : previousUploadStage);
      setLoading(false);
    }
  };

  return (
    <>
      <form onSubmit={handleSubmit} className="space-y-8 max-w-5xl">
        {error && (
          <div className="p-4 rounded-2xl bg-red-50 border border-red-200 text-red-700 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 text-red-500" />
            <span>{error}</span>
          </div>
        )}

        {/* 1. Basic Information */}
        <div className="bg-white p-6 sm:p-8 rounded-3xl border border-slate-200 space-y-6 shadow-xs">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider text-[#0089CF]">
              1. Basic Project Metadata
            </h3>
            <button
              type="button"
              onClick={() => setShowPreview(true)}
              className="flex items-center gap-1.5 text-xs font-bold text-[#0089CF] hover:text-[#005E91]"
            >
              <Eye className="w-4 h-4" /> Preview
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
            <div className="sm:col-span-2">
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Project Title <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                required
                value={formData.title}
                onChange={(e) => setFormData({ ...formData, title: e.target.value })}
                placeholder="e.g. AI-Powered Autonomous Disease Predictor"
                className="w-full px-4 py-2.5 rounded-xl border border-slate-200 text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0089CF]"
              />
            </div>

            <div className="sm:col-span-2">
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Short Description (Marketplace Card Summary) <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                required
                value={formData.shortDescription}
                onChange={(e) => setFormData({ ...formData, shortDescription: e.target.value })}
                placeholder="Brief 1-2 sentence overview for catalog cards..."
                className="w-full px-4 py-2.5 rounded-xl border border-slate-200 text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0089CF]"
              />
            </div>

            <div className="sm:col-span-2">
              <label className="block text-xs font-semibold text-slate-700 mb-1">Full Detailed Description</label>
              <textarea
                rows={4}
                value={formData.fullDescription}
                onChange={(e) => setFormData({ ...formData, fullDescription: e.target.value })}
                placeholder="Complete project synopsis, methodology, architecture, and academic scope..."
                className="w-full px-4 py-2.5 rounded-xl border border-slate-200 text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0089CF]"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Category Domain <span className="text-red-500">*</span>
              </label>
              <select
                value={formData.category}
                onChange={(e) => setFormData({ ...formData, category: e.target.value })}
                className="w-full px-4 py-2.5 rounded-xl border border-slate-200 bg-white text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0089CF]"
              >
                <option value="Artificial Intelligence">Artificial Intelligence</option>
                <option value="Machine Learning">Machine Learning</option>
                <option value="Web Development">Web Development</option>
                <option value="Cybersecurity">Cybersecurity</option>
                <option value="IoT">IoT & Embedded</option>
                <option value="Blockchain">Blockchain</option>
                <option value="Cloud Computing">Cloud Computing</option>
                <option value="Generative AI">Generative AI</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Technologies (Comma separated)
              </label>
              <input
                type="text"
                value={formData.technologies}
                onChange={(e) => setFormData({ ...formData, technologies: e.target.value })}
                placeholder="Python, PyTorch, React, PostgreSQL"
                className="w-full px-4 py-2.5 rounded-xl border border-slate-200 text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0089CF]"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">Difficulty Level</label>
              <select
                value={formData.difficulty}
                onChange={(e) => setFormData({ ...formData, difficulty: e.target.value })}
                className="w-full px-4 py-2.5 rounded-xl border border-slate-200 bg-white text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0089CF]"
              >
                <option value="Beginner">Beginner</option>
                <option value="Intermediate">Intermediate</option>
                <option value="Advanced">Advanced</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">Project Type</label>
              <select
                value={formData.projectType}
                onChange={(e) => setFormData({ ...formData, projectType: e.target.value })}
                className="w-full px-4 py-2.5 rounded-xl border border-slate-200 bg-white text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0089CF]"
              >
                <option value="Major">Major Final Year</option>
                <option value="Minor">Minor Semester</option>
                <option value="Mini">Mini Project</option>
                <option value="Research">Research / IEEE Journal</option>
              </select>
            </div>
          </div>
        </div>

        {/* 2. Availability, Pricing & Purchase Controls */}
        <div className="bg-white p-6 sm:p-8 rounded-3xl border border-slate-200 space-y-6 shadow-xs">
          <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider text-[#0089CF] pb-3 border-b border-slate-100">
            2. Availability, Pricing & Status Controls
          </h3>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="p-4 rounded-2xl border border-slate-200 bg-slate-50 flex items-center justify-between">
              <div>
                <h4 className="text-xs font-bold text-slate-900">Published Status</h4>
                <p className="text-[11px] text-slate-500">Live in public catalog</p>
              </div>
              <input
                type="checkbox"
                checked={formData.published}
                onChange={(e) => setFormData({ ...formData, published: e.target.checked })}
                className="w-5 h-5 rounded-md text-[#0089CF] cursor-pointer"
              />
            </div>

            <div className="p-4 rounded-2xl border border-slate-200 bg-slate-50 flex items-center justify-between">
              <div>
                <h4 className="text-xs font-bold text-slate-900">In Stock / Available</h4>
                <p className="text-[11px] text-slate-500">Open for orders</p>
              </div>
              <input
                type="checkbox"
                checked={formData.available}
                onChange={(e) => setFormData({ ...formData, available: e.target.checked })}
                className="w-5 h-5 rounded-md text-[#0089CF] cursor-pointer"
              />
            </div>

            <div className="p-4 rounded-2xl border border-slate-200 bg-slate-50 flex items-center justify-between">
              <div>
                <h4 className="text-xs font-bold text-slate-900">Featured Showcase</h4>
                <p className="text-[11px] text-slate-500">Homepage highlight</p>
              </div>
              <input
                type="checkbox"
                checked={formData.featured}
                onChange={(e) => setFormData({ ...formData, featured: e.target.checked })}
                className="w-5 h-5 rounded-md text-[#0089CF] cursor-pointer"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-5">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">Sales Type</label>
              <select
                value={formData.salesType}
                onChange={(e) => setFormData({ ...formData, salesType: e.target.value as 'fixed' | 'call' })}
                className="w-full px-4 py-2.5 rounded-xl border border-slate-200 bg-white text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0089CF]"
              >
                <option value="fixed">Fixed Price (Instant Online Purchase)</option>
                <option value="call">Call-Based (Price on Discussion)</option>
              </select>
            </div>

            {formData.salesType === 'fixed' && (
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Price (INR ₹)</label>
                <input
                  type="number"
                  min="0"
                  step="1"
                  value={formData.price}
                  onChange={(e) => setFormData({ ...formData, price: Number(e.target.value) })}
                  className="w-full px-4 py-2.5 rounded-xl border border-slate-200 text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0089CF]"
                />
              </div>
            )}

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Stock / Purchase Limit (Optional)
              </label>
              <input
                type="number"
                min="0"
                placeholder="Leave blank for unlimited"
                value={formData.stockLimit}
                onChange={(e) => setFormData({ ...formData, stockLimit: e.target.value })}
                className="w-full px-4 py-2.5 rounded-xl border border-slate-200 text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0089CF]"
              />
            </div>
          </div>
        </div>

        {/* 3. Digital Asset Upload & Download Delivery */}
        <div className="bg-white p-6 sm:p-8 rounded-3xl border border-slate-200 space-y-6 shadow-xs">
          <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider text-[#0089CF] pb-3 border-b border-slate-100 flex items-center gap-2">
            <Package className="w-4 h-4" />
            3. Downloadable Project Assets (Private Storage)
          </h3>

          <p className="text-xs text-slate-500 leading-relaxed">
            Attach the compiled project ZIP file (source code, datasets, reports). This file is stored in private backend storage and is only accessible via cryptographic expiring tokens to verified paying students.
          </p>

          <div className="p-5 rounded-2xl border-2 border-dashed border-slate-200/80 bg-slate-50/50 flex flex-col items-center justify-center text-center space-y-3">
            <Upload className="w-8 h-8 text-[#0089CF]" />
            <div>
              <label className={`${uploadingFile ? 'pointer-events-none opacity-60' : 'cursor-pointer'} text-xs font-bold text-[#0089CF] hover:underline`}>
                <span>Upload Project Archive (.zip, .tar.gz, .rar, .7z, .pdf, .docx, .txt)</span>
                <input
                  type="file"
                  disabled={uploadingFile}
                  onChange={handleFileUpload}
                  className="hidden"
                  accept=".zip,.tar.gz,.rar,.7z,.pdf,.docx,.txt,application/zip,application/x-zip-compressed,application/octet-stream"
                />
              </label>
              <p className="text-[11px] text-slate-400 mt-0.5">
                Direct presigned &amp; chunked multipart upload to private storage (supports archives up to 10 GB).
              </p>
            </div>

            {uploadStage !== 'Idle' && (
              <div className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-3.5 text-left space-y-2 shadow-2xs">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span
                    className={`inline-flex items-center gap-1.5 font-bold ${
                      uploadStage === 'Completed'
                        ? 'text-emerald-700'
                        : uploadStage === 'Failed — Retry Available'
                        ? 'text-red-700'
                        : 'text-[#0089CF]'
                    }`}
                  >
                    {(uploadStage === 'Preparing' ||
                      uploadStage === 'Uploading' ||
                      uploadStage === 'Verifying' ||
                      uploadStage === 'Saving') && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
                    {uploadStage === 'Completed' && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />}
                    {uploadStage === 'Failed — Retry Available' && (
                      <AlertCircle className="w-3.5 h-3.5 text-red-600 shrink-0" />
                    )}
                    <span>Status: {uploadStage}</span>
                  </span>

                  <div className="flex items-center gap-2">
                    {uploadingFile && (
                      <button
                        type="button"
                        onClick={handleCancelUpload}
                        className="px-2.5 py-1 rounded-lg border border-slate-200 text-[11px] font-bold text-slate-600 hover:bg-slate-100 cursor-pointer"
                      >
                        Cancel
                      </button>
                    )}
                    {uploadStage === 'Failed — Retry Available' && retryAvailable && (
                      <button
                        type="button"
                        onClick={handleRetryUpload}
                        className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-[#0089CF] hover:bg-[#0073B0] text-white text-[11px] font-bold cursor-pointer"
                      >
                        <RefreshCw className="w-3 h-3" />
                        Retry Upload
                      </button>
                    )}
                  </div>
                </div>

                {uploadProgress !== null && uploadingFile && (
                  <div className="w-full h-2 rounded-full bg-slate-100 overflow-hidden">
                    <div
                      className="h-full bg-[#0089CF] transition-all duration-150"
                      style={{ width: `${Math.max(2, Math.min(100, uploadProgress))}%` }}
                    />
                  </div>
                )}

                {uploadDetail && <p className="text-[11px] text-slate-600 font-medium">{uploadDetail}</p>}
                {uploadStage === 'Failed — Retry Available' && error && (
                  <p className="text-[11px] text-red-700 font-medium bg-red-50 border border-red-200 rounded-lg px-2.5 py-1.5">
                    {error}
                  </p>
                )}
                {uploadSuccess && uploadStage === 'Completed' && (
                  <p className="text-[11px] text-emerald-700 font-semibold">{uploadSuccess}</p>
                )}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">Attached File Name</label>
              <input
                type="text"
                value={formData.downloadFileName}
                onChange={(e) => setFormData({ ...formData, downloadFileName: e.target.value })}
                placeholder="project-source-code.zip"
                className="w-full px-3 py-2 text-xs rounded-xl border border-slate-200 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">Internal Storage Key</label>
              <input
                type="text"
                readOnly
                value={formData.downloadFileUrl}
                placeholder="Auto-generated on file upload"
                className="w-full px-3 py-2 text-xs rounded-xl border border-slate-200 bg-slate-100 text-slate-500 font-mono text-[11px]"
              />
            </div>
          </div>
        </div>

        {/* 4. Setup, Prerequisites & Technical Deliverables */}
        <div className="bg-white p-6 sm:p-8 rounded-3xl border border-slate-200 space-y-6 shadow-xs">
          <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider text-[#0089CF] pb-3 border-b border-slate-100 flex items-center gap-2">
            <Wrench className="w-4 h-4" />
            4. Execution Setup & Prerequisites
          </h3>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Prerequisites & Software Environment
              </label>
              <textarea
                rows={3}
                value={formData.prerequisites}
                onChange={(e) => setFormData({ ...formData, prerequisites: e.target.value })}
                placeholder="e.g. Python 3.10+, Node.js 18, GPU with 4GB VRAM for model training"
                className="w-full px-3 py-2 text-xs rounded-xl border border-slate-200 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Step-by-step Execution Instructions
              </label>
              <textarea
                rows={3}
                value={formData.setupInstructions}
                onChange={(e) => setFormData({ ...formData, setupInstructions: e.target.value })}
                placeholder="e.g. 1. pip install -r requirements.txt&#10;2. python train.py&#10;3. python app.py"
                className="w-full px-3 py-2 text-xs rounded-xl border border-slate-200 focus:outline-none font-mono text-[11px]"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Problem Statement (Academic)
              </label>
              <textarea
                rows={3}
                value={formData.problemStatement}
                onChange={(e) => setFormData({ ...formData, problemStatement: e.target.value })}
                placeholder="Academic challenge addressed..."
                className="w-full px-3 py-2 text-xs rounded-xl border border-slate-200 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Proposed Solution & Methodology
              </label>
              <textarea
                rows={3}
                value={formData.proposedSolution}
                onChange={(e) => setFormData({ ...formData, proposedSolution: e.target.value })}
                placeholder="Novel approach, neural network architecture, etc."
                className="w-full px-3 py-2 text-xs rounded-xl border border-slate-200 focus:outline-none"
              />
            </div>
          </div>
        </div>

        {/* 5. Media & Visual Assets */}
        <div className="bg-white p-6 sm:p-8 rounded-3xl border border-slate-200 space-y-8 shadow-xs">
          <div className="pb-3 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-1">
            <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider text-[#0089CF]">
              5. Media & Visual Assets
            </h3>
            <span className="text-[11px] text-slate-400">
              Supports direct upload (JPG, PNG, WebP) and remote image URLs
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <ImageUploadField
              label="Main Cover Image"
              description="Showcased on catalog cards, project header, and explore pages (16:9 recommended)."
              required
              value={formData.mainImage}
              onChange={(url) => setFormData((prev) => ({ ...prev, mainImage: url }))}
            />

            <ImageUploadField
              label="Architecture / Methodology Diagram"
              description="System workflow or neural architecture schematic (Optional)."
              value={formData.architectureImage}
              onChange={(url) => setFormData((prev) => ({ ...prev, architectureImage: url }))}
            />
          </div>

          {/* Project Gallery Showcase */}
          <div className="pt-2 border-t border-slate-100">
            <GalleryUploadManager
              galleryUrls={formData.gallery}
              onChange={(urls) => setFormData((prev) => ({ ...prev, gallery: urls }))}
            />
          </div>

          {/* Demo Video Walkthrough */}
          <div className="pt-2 border-t border-slate-100">
            <label className="block text-xs font-bold text-slate-800 mb-1">
              Demo Video Walkthrough URL (YouTube Embed / MP4)
            </label>
            <input
              type="url"
              value={formData.demoVideo}
              onChange={(e) => setFormData({ ...formData, demoVideo: e.target.value })}
              placeholder="https://www.youtube-nocookie.com/embed/..."
              className="w-full px-4 py-2.5 text-xs rounded-xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-[#0089CF] bg-white"
            />
            <p className="text-[11px] text-slate-400 mt-1">
              Optional YouTube embed or video link for customer demonstration.
            </p>
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-2">Checklist of Included Deliverables</label>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              {allMaterials.map((mat) => {
                const isSelected = formData.includedMaterials.includes(mat);
                return (
                  <button
                    key={mat}
                    type="button"
                    onClick={() => handleMaterialToggle(mat)}
                    className={`p-2.5 rounded-xl border text-xs font-bold text-left transition-all ${
                      isSelected
                        ? 'border-[#0089CF] bg-[#F0F9FF] text-[#0073B0]'
                        : 'border-slate-200 bg-white text-slate-500'
                    }`}
                  >
                    {mat}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Submit Bar */}
        <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-200">
          <button
            type="button"
            onClick={() => router.push('/admin/projects')}
            className="px-5 py-2.5 rounded-xl border border-slate-200 bg-white text-xs font-bold text-slate-700 hover:bg-slate-50"
          >
            Cancel
          </button>

          <button
            type="submit"
            disabled={loading || uploadingFile}
            className="flex items-center gap-2 px-6 py-2.5 rounded-xl bg-[#ED1C24] hover:bg-[#D1171F] text-white text-xs font-bold shadow-xs transition-colors disabled:opacity-50 cursor-pointer"
          >
            {loading ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Saving...
              </>
            ) : uploadingFile ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Waiting for Upload...
              </>
            ) : (
              <>
                <Save className="w-4 h-4" />
                {isEdit ? 'Update Project' : 'Create & Publish Project'}
              </>
            )}
          </button>
        </div>
      </form>

      {/* Preview Modal */}
      {showPreview && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl border border-slate-200 max-w-xl w-full p-6 shadow-2xl space-y-4 max-h-[85vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="text-sm font-bold text-slate-900">Project Card Preview</h3>
              <button onClick={() => setShowPreview(false)} className="p-1 text-slate-400 hover:text-slate-600">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="rounded-2xl border border-slate-200 overflow-hidden shadow-xs space-y-3 p-4 bg-white">
              {formData.mainImage && (
                <div className="relative w-full h-44 rounded-xl overflow-hidden">
                  <Image src={formData.mainImage} alt={formData.title} fill unoptimized className="object-cover" />
                </div>
              )}
              <div className="flex items-center gap-2">
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-[#F0F9FF] text-[#0073B0]">
                  {formData.category}
                </span>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-slate-100 text-slate-700">
                  {formData.difficulty}
                </span>
              </div>
              <h4 className="text-base font-bold text-slate-900">{formData.title || 'Untitled Project'}</h4>
              <p className="text-xs text-slate-500 line-clamp-2">{formData.shortDescription || 'No description'}</p>
              <div className="pt-2 border-t border-slate-100 flex items-center justify-between">
                <span className="text-base font-black text-[#0089CF]">
                  {formData.salesType === 'call' ? 'Price on Call' : `₹${formData.price}`}
                </span>
                <span className="text-xs text-emerald-600 font-bold">
                  {formData.available ? 'Available' : 'Unavailable'}
                </span>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
