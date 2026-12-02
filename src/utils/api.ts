import { prepareMediaTelegramParts } from './fileSplitter';

const TOKEN_KEY = 'senbet_auth_token';

export function getStoredToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setStoredToken(token: string | null) {
  if (token) {
    localStorage.setItem(TOKEN_KEY, token);
  } else {
    localStorage.removeItem(TOKEN_KEY);
  }
}

export async function apiFetch<T = any>(
  url: string,
  options: RequestInit = {}
): Promise<T> {
  const token = getStoredToken();
  const headers = new Headers(options.headers || {});

  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  if (!(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, {
    ...options,
    headers,
  });

  const rawText = await res.text().catch(() => '');
  let data: any = {};
  let jsonParseFailed = false;
  if (rawText) {
    try {
      data = JSON.parse(rawText);
    } catch {
      jsonParseFailed = true;
      data = {};
    }
  }

  if (!res.ok) {
    if (data && typeof data.error === 'string' && data.error.trim()) {
      throw new Error(data.error);
    }
    if (res.status === 413) {
      throw new Error('የፋይሉ መጠን ለፋይሉ አይነት ከተፈቀደው ገደብ በልጧል።');
    }
    if (res.status === 502 || res.status === 504) {
      throw new Error('የአገልጋይ ግንኙነት ጊዜው አልፏል ወይም ተቋርጧል። እባክዎ እንደገና ይሞክሩ።');
    }
    throw new Error(`የአገልጋይ ስህተት (HTTP ${res.status}) ተከስቷል።`);
  }

  if (jsonParseFailed && res.status !== 204) {
    throw new Error('የአገልጋዩ ምላሽ በትክክል አልተነበበም። እባክዎ እንደገና ይሞክሩ።');
  }
  return data as T;
}

export function getFileDownloadUrl(fileUrl: string, fileName?: string): string {
  if (!fileUrl) return '#';
  if (fileUrl.startsWith('/uploads/')) {
    const diskFile = fileUrl.slice('/uploads/'.length);
    const desiredName = (fileName && fileName.trim()) || diskFile;
    return `/api/files/download?file=${encodeURIComponent(diskFile)}&name=${encodeURIComponent(desiredName)}`;
  }
  return fileUrl;
}

export type FileEntityKind = 'resource' | 'material' | 'report';

export function getEntityDownloadUrl(
  kind: FileEntityKind,
  id: number,
  fileUrl?: string | null,
  fileName?: string | null
): string {
  if (id > 0) {
    return `/api/files/download?kind=${encodeURIComponent(kind)}&id=${id}`;
  }
  return fileUrl ? getFileDownloadUrl(fileUrl, fileName || undefined) : '#';
}

export function getEntityPreviewUrl(
  kind: FileEntityKind | undefined,
  id: number | undefined,
  fileUrl: string
): string {
  if (kind && id && id > 0) {
    return `/api/files/preview?kind=${encodeURIComponent(kind)}&id=${id}`;
  }
  return fileUrl;
}

export interface StoredFileUploadResult {
  uploadId: string;
  originalFileName: string;
  mimeType: string;
}

const SINGLE_UPLOAD_LIMIT = 15_000_000;
const CHUNK_THRESHOLD = SINGLE_UPLOAD_LIMIT;
const FILE_LIMITS = { pdf: 100_000_000, audio: 50_000_000, video: 200_000_000, other: 50_000_000 } as const;
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'm4a', 'ogg', 'aac', 'flac']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'mkv', 'avi']);
const OTHER_EXTENSIONS = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'rtf', 'odt', 'ods', 'odp', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']);

export function validateUploadFile(file: File): string | null {
  const extension = file.name.toLowerCase().split('.').pop() || '';
  const kind = extension === 'pdf' || file.type === 'application/pdf' ? 'pdf'
    : AUDIO_EXTENSIONS.has(extension) || file.type.startsWith('audio/') ? 'audio'
    : VIDEO_EXTENSIONS.has(extension) || file.type.startsWith('video/') ? 'video'
    : OTHER_EXTENSIONS.has(extension) || file.type.startsWith('image/') || file.type.startsWith('text/') ? 'other'
    : null;
  if (!kind) return 'Unsupported file type. Choose PDF, supported audio/video, or a common document/image file.';
  const limit = FILE_LIMITS[kind];
  if (file.size > limit) {
    const mb = limit / 1_000_000;
    return `${kind === 'pdf' ? 'PDF' : kind === 'audio' ? 'Audio' : kind === 'video' ? 'Video' : 'Document/image'} files must be ${mb} MB or smaller.`;
  }
  return null;
}

function uploadFormDataWithProgress(
  url: string,
  form: FormData,
  onProgress: (loaded: number, total: number) => void
): Promise<any> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    const token = getStoredToken();
    if (token) xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(event.loaded, event.total);
      }
    };
    xhr.onerror = () => reject(new Error('የኔትወርክ ግንኙነት ተቋርጧል። እባክዎ እንደገና ይሞክሩ።'));
    xhr.ontimeout = () => reject(new Error('የፋይል መጫኛ ጊዜው አልፏል።'));
    xhr.onload = () => {
      let data: any = null;
      try { data = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch { data = null; }
      if (xhr.status < 200 || xhr.status >= 300) {
        if (typeof data?.error === 'string' && data.error.trim()) {
          reject(new Error(data.error));
        } else if (xhr.status === 413) {
          reject(new Error('የፋይሉ መጠን ለፋይሉ አይነት ከተፈቀደው ገደብ በልጧል።'));
        } else if (xhr.status === 502 || xhr.status === 504) {
          reject(new Error('የማከማቻ አገልግሎት ጊዜው አልፏል ወይም ምላሽ አልሰጠም። እባክዎ እንደገና ይሞክሩ።'));
        } else {
          reject(new Error('የአገልጋይ ስህተት (HTTP ' + xhr.status + ') ተከስቷል።'));
        }
        return;
      }
      if (!data || typeof data !== 'object') {
        reject(new Error('የአገልጋዩ ምላሽ JSON አይደለም። እባክዎ እንደገና ይሞክሩ።'));
        return;
      }
      resolve(data);
    };
    xhr.send(form);
  });
}

class DirectDriveUploadError extends Error {
  readonly shouldFallback: boolean;
  constructor(message: string, shouldFallback = true) {
    super(message);
    this.shouldFallback = shouldFallback;
  }
}

let cachedUploadConfig: { token: string; promise: Promise<{ enabled: boolean; directUpload?: boolean }> } | null = null;
let directDriveBlockedForSession = false;

async function canUseDirectDriveUpload(): Promise<boolean> {
  if (directDriveBlockedForSession) return false;
  const token = getStoredToken() || '';
  if (!cachedUploadConfig || cachedUploadConfig.token !== token) {
    cachedUploadConfig = {
      token,
      promise: apiFetch<{ enabled?: boolean; directUpload?: boolean }>('/api/files/upload-config')
        .then((res) => ({
          enabled: Boolean(res?.enabled),
          directUpload: res?.directUpload ?? Boolean(res?.enabled),
        }))
        .catch(() => ({ enabled: false, directUpload: false })),
    };
  }
  const cfg = await cachedUploadConfig.promise;
  return Boolean(cfg.enabled && cfg.directUpload !== false);
}

function uploadRawBinaryPutWithProgress(
  uploadUrl: string,
  file: File,
  mimeType: string,
  onProgress: (loaded: number, total: number) => void
): Promise<{ id: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl, true);
    xhr.setRequestHeader('Content-Type', mimeType || 'application/octet-stream');
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(event.loaded, event.total);
      }
    };
    xhr.onerror = () => reject(new DirectDriveUploadError('Direct Drive network/CORS failure.', true));
    xhr.ontimeout = () => reject(new DirectDriveUploadError('Direct Drive upload timed out.', true));
    xhr.onload = () => {
      if (xhr.status === 0) {
        reject(new DirectDriveUploadError('Direct Drive upload blocked by CORS.', true));
        return;
      }
      let data: any = null;
      try {
        data = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch {
        data = null;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new DirectDriveUploadError(`Direct Drive HTTP ${xhr.status}`, true));
        return;
      }
      const driveId = typeof data?.id === 'string' && data.id.trim()
        ? data.id.trim()
        : typeof data?.fileId === 'string' && data.fileId.trim()
        ? data.fileId.trim()
        : '';
      if (!driveId) {
        reject(new DirectDriveUploadError('Google Drive did not return a file id.', true));
        return;
      }
      resolve({ id: driveId });
    };
    xhr.send(file);
  });
}

async function tryDirectDriveUpload(
  file: File,
  uploadId: string,
  mimeType: string,
  onProgress?: (percent: number, loadedBytes?: number, totalBytes?: number, status?: string) => void,
  options?: { telegramSegmented?: boolean }
): Promise<boolean> {
  if (!(await canUseDirectDriveUpload())) return false;

  let session: { uploadUrl?: string };
  try {
    session = await apiFetch<{ uploadUrl?: string }>('/api/files/create-upload-session', {
      method: 'POST',
      body: JSON.stringify({
        fileName: file.name,
        mimeType,
        fileSize: file.size,
      }),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (
      /missing base64|unsupported|አልተዋቀረም|መፍጠር አልቻለም|ጊዜው አልፏል/i.test(msg)
    ) {
      directDriveBlockedForSession = true;
    }
    return false;
  }

  const uploadUrl = typeof session?.uploadUrl === 'string' ? session.uploadUrl.trim() : '';
  if (!uploadUrl) return false;

  try {
    const driveRes = await uploadRawBinaryPutWithProgress(uploadUrl, file, mimeType, (loaded, total) => {
      const clampedLoaded = Math.min(file.size, loaded);
      onProgress?.(
        Math.min(92, Math.round((clampedLoaded / Math.max(1, total)) * 92)),
        clampedLoaded,
        file.size,
        'Uploading directly'
      );
    });

    await apiFetch('/api/files/register-drive-upload', {
      method: 'POST',
      body: JSON.stringify({
        uploadId,
        googleDriveFileId: driveRes.id,
        originalFileName: file.name,
        mimeType,
        fileSize: file.size,
        telegramSegmented: Boolean(options?.telegramSegmented),
      }),
    });
    return true;
  } catch (err) {
    if (err instanceof DirectDriveUploadError && err.shouldFallback) {
      directDriveBlockedForSession = true;
    }
    onProgress?.(0, 0, file.size, 'Retrying via server');
    return false;
  }
}

export async function uploadFileToStorage(
  file: File,
  onProgress?: (percent: number, loadedBytes?: number, totalBytes?: number, status?: string) => void
): Promise<StoredFileUploadResult> {
  if (!file || file.size <= 0) {
    throw new Error('እባክዎ ባዶ ያልሆነ ፋይል ይምረጡ።');
  }
  const validationError = validateUploadFile(file);
  if (validationError) throw new Error(validationError);

  const uploadId = crypto.randomUUID();
  const mimeType = file.type || 'application/octet-stream';
  const totalChunks = file.size > CHUNK_THRESHOLD ? Math.ceil(file.size / SINGLE_UPLOAD_LIMIT) : 1;
  onProgress?.(0, 0, file.size, 'Preparing upload');

  if (file.size <= CHUNK_THRESHOLD) {
    const uploadedDirectly = await tryDirectDriveUpload(file, uploadId, mimeType, onProgress);
    if (!uploadedDirectly) {
      const form = new FormData();
      form.append('uploadId', uploadId);
      form.append('chunkIndex', '0');
      form.append('totalChunks', '1');
      form.append('fileSize', String(file.size));
      form.append('originalName', file.name);
      form.append('mimeType', mimeType);
      form.append('file', file, file.name);

      await uploadFormDataWithProgress('/api/files/upload', form, (loaded, total) => {
        onProgress?.(Math.min(95, Math.round((loaded / total) * 95)), loaded, file.size, 'Uploading');
      });
    }
    onProgress?.(100, file.size, file.size, 'Upload complete');
  } else {
    const chunkProgress = new Array<number>(totalChunks).fill(0);
    let nextChunk = 0;
    const workers = Array.from({ length: Math.min(3, totalChunks) }, async () => {
      while (true) {
        const chunkIndex = nextChunk++;
        if (chunkIndex >= totalChunks) return;
        const start = chunkIndex * SINGLE_UPLOAD_LIMIT;
        const end = Math.min(start + SINGLE_UPLOAD_LIMIT, file.size);
        const chunk = file.slice(start, end, mimeType);
        const chunkSize = chunk.size;
        const form = new FormData();
        form.append('uploadId', uploadId);
        form.append('chunkIndex', String(chunkIndex));
        form.append('totalChunks', String(totalChunks));
        form.append('fileSize', String(file.size));
        form.append('originalName', file.name);
        form.append('mimeType', mimeType);
        form.append('file', chunk, file.name);

        let lastError: unknown;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            await uploadFormDataWithProgress('/api/files/upload-chunk', form, (loaded) => {
              chunkProgress[chunkIndex] = Math.min(chunkSize, loaded);
              const transferred = chunkProgress.reduce((sum, value) => sum + value, 0);
              onProgress?.(Math.min(95, Math.round((transferred / file.size) * 95)), transferred, file.size, `Uploading part ${chunkIndex + 1}/${totalChunks}`);
            });
            lastError = null;
            break;
          } catch (error) {
            lastError = error;
            if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
          }
        }
        if (lastError) throw lastError;
        chunkProgress[chunkIndex] = chunk.size;
        const transferred = chunkProgress.reduce((sum, value) => sum + value, 0);
        onProgress?.(Math.min(95, Math.round((transferred / file.size) * 95)), transferred, file.size, `Uploaded part ${chunkIndex + 1}/${totalChunks}`);
      }
    });
    await Promise.all(workers);

    await apiFetch('/api/files/finalize', {
      method: 'POST',
      body: JSON.stringify({ uploadId }),
    });
    onProgress?.(100, file.size, file.size, 'Upload complete');
  }

  return { uploadId, originalFileName: file.name, mimeType };
}

export interface ParallelUploadProgress {
  percent: number;
  loadedBytes: number;
  totalBytes: number;
  completedParts: number;
  totalParts: number;
}

export async function uploadPartsToStorage<T extends { file: File }>(
  parts: T[],
  options?: {
    concurrency?: number;
    onProgress?: (progress: ParallelUploadProgress) => void;
  }
): Promise<StoredFileUploadResult[]> {
  if (parts.length === 0) return [];
  const totalBytes = parts.reduce((sum, p) => sum + p.file.size, 0);
  const partLoadedBytes = new Array<number>(parts.length).fill(0);
  const results = new Array<StoredFileUploadResult>(parts.length);
  let completedParts = 0;
  let nextIdx = 0;

  const emitProgress = () => {
    const loadedBytes = partLoadedBytes.reduce((sum, b) => sum + b, 0);
    const percent = Math.min(100, Math.round((loadedBytes / Math.max(1, totalBytes)) * 100));
    options?.onProgress?.({
      percent,
      loadedBytes,
      totalBytes,
      completedParts,
      totalParts: parts.length,
    });
  };

  const workerCount = Math.min(Math.max(1, Math.min(3, options?.concurrency ?? 3)), parts.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= parts.length) return;
      const partFile = parts[idx].file;

      let lastErr: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const uploaded = await uploadFileToStorage(partFile, (pct, loaded) => {
            partLoadedBytes[idx] = Math.min(partFile.size, loaded ?? Math.round((pct / 100) * partFile.size));
            emitProgress();
          });
          results[idx] = uploaded;
          partLoadedBytes[idx] = partFile.size;
          completedParts += 1;
          emitProgress();
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          partLoadedBytes[idx] = 0;
          emitProgress();
          if (attempt < 1) await new Promise((resolve) => setTimeout(resolve, 400));
        }
      }
      if (lastErr) throw lastErr;
    }
  });

  await Promise.all(workers);
  return results;
}

export interface HybridVideoUploadProgress {
  percent: number;
  loadedBytes: number;
  totalBytes: number;
  status: string;
}

export async function uploadMediaHybridToStorage(
  file: File,
  onProgress?: (progress: HybridVideoUploadProgress) => void
): Promise<StoredFileUploadResult> {
  if (!file || file.size <= 0) {
    throw new Error('እባክዎ ባዶ ያልሆነ ፋይል ይምረጡ።');
  }
  const validationError = validateUploadFile(file);
  if (validationError) throw new Error(validationError);

  const uploadId = crypto.randomUUID();
  const mimeType = file.type || 'application/octet-stream';

  onProgress?.({
    percent: 2,
    loadedBytes: 0,
    totalBytes: file.size,
    status: 'ሙሉውን ፋይል ወደ Google Drive (ለ3 ሳምንት) በመጫን ላይ...',
  });

  const uploadedDirectly = await tryDirectDriveUpload(
    file,
    uploadId,
    mimeType,
    (_pct, loaded = 0) => {
      const clamped = Math.min(file.size, loaded);
      onProgress?.({
        percent: Math.max(2, Math.round((clamped / Math.max(1, file.size)) * 55)),
        loadedBytes: clamped,
        totalBytes: file.size,
        status: 'ሙሉውን ፋይል ወደ Google Drive (ለ3 ሳምንት) በመጫን ላይ...',
      });
    },
    { telegramSegmented: true }
  );

  if (!uploadedDirectly) {
    const totalChunks = Math.ceil(file.size / SINGLE_UPLOAD_LIMIT);
    const chunkProgress = new Array<number>(totalChunks).fill(0);
    let nextChunk = 0;
    const chunkWorkers = Array.from({ length: Math.min(3, totalChunks) }, async () => {
      while (true) {
        const chunkIndex = nextChunk++;
        if (chunkIndex >= totalChunks) return;
        const start = chunkIndex * SINGLE_UPLOAD_LIMIT;
        const end = Math.min(start + SINGLE_UPLOAD_LIMIT, file.size);
        const chunk = file.slice(start, end, mimeType);
        const form = new FormData();
        form.append('uploadId', uploadId);
        form.append('chunkIndex', String(chunkIndex));
        form.append('totalChunks', String(totalChunks));
        form.append('fileSize', String(file.size));
        form.append('originalName', file.name);
        form.append('mimeType', mimeType);
        form.append('skipTelegram', 'true');
        form.append('file', chunk, file.name);

        let lastError: unknown;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await uploadFormDataWithProgress('/api/files/upload-chunk', form, (loaded) => {
              chunkProgress[chunkIndex] = Math.min(chunk.size, loaded);
              const transferred = chunkProgress.reduce((sum, v) => sum + v, 0);
              onProgress?.({
                percent: Math.max(2, Math.round((transferred / Math.max(1, file.size)) * 55)),
                loadedBytes: transferred,
                totalBytes: file.size,
                status: `ሙሉውን ፋይል ወደ Google Drive በመጫን ላይ (${chunkIndex + 1}/${totalChunks})...`,
              });
            });
            lastError = null;
            break;
          } catch (err) {
            lastError = err;
            if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
          }
        }
        if (lastError) throw lastError;
        chunkProgress[chunkIndex] = chunk.size;
      }
    });
    await Promise.all(chunkWorkers);

    await apiFetch('/api/files/finalize', {
      method: 'POST',
      body: JSON.stringify({ uploadId, skipTelegram: true }),
    });
  }

  onProgress?.({
    percent: 56,
    loadedBytes: file.size,
    totalBytes: file.size,
    status: 'ለTelegram ቋሚ ማከማቻ (<15 MB) በሰዓት በመቁረጥ ላይ...',
  });

  const tgParts = await prepareMediaTelegramParts(file, (status, pct) => {
    onProgress?.({
      percent: 56 + Math.round((pct / 100) * 9),
      loadedBytes: file.size,
      totalBytes: file.size,
      status,
    });
  });

  const tgTotalBytes = tgParts.reduce((sum, part) => sum + part.file.size, 0);
  const combinedTotalBytes = file.size + tgTotalBytes;

  onProgress?.({
    percent: 65,
    loadedBytes: file.size,
    totalBytes: combinedTotalBytes,
    status: `ለTelegram ቋሚ ማከማቻ (<15 MB) በመላክ ላይ (0/${tgParts.length})...`,
  });

  const tgPartLoaded = new Array<number>(tgParts.length).fill(0);
  let nextTgIdx = 0;
  let completedTg = 0;

  const tgWorkers = Array.from({ length: Math.min(3, tgParts.length) }, async () => {
    while (true) {
      const idx = nextTgIdx++;
      if (idx >= tgParts.length) return;
      const part = tgParts[idx];
      const form = new FormData();
      form.append('uploadId', uploadId);
      form.append('partIndex', String(part.partIndex));
      form.append('totalParts', String(tgParts.length));
      form.append('partLabel', part.partLabel || part.partFilename);
      form.append('partFilename', part.partFilename);
      form.append('mimeType', part.file.type || mimeType);
      form.append('file', part.file, part.partFilename);

      let lastErr: unknown;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await uploadFormDataWithProgress('/api/files/upload-telegram-part', form, (loaded) => {
            tgPartLoaded[idx] = Math.min(part.file.size, loaded);
            const tgTransferred = tgPartLoaded.reduce((sum, v) => sum + v, 0);
            onProgress?.({
              percent: Math.min(97, 65 + Math.round((tgTransferred / Math.max(1, tgTotalBytes)) * 32)),
              loadedBytes: file.size + tgTransferred,
              totalBytes: combinedTotalBytes,
              status: `ለTelegram ክፍሎችን በመላክ ላይ (${completedTg}/${tgParts.length} ተጠናቋል)`,
            });
          });
          tgPartLoaded[idx] = part.file.size;
          completedTg += 1;
          const tgTransferred = tgPartLoaded.reduce((sum, v) => sum + v, 0);
          onProgress?.({
            percent: Math.min(97, 65 + Math.round((tgTransferred / Math.max(1, tgTotalBytes)) * 32)),
            loadedBytes: file.size + tgTransferred,
            totalBytes: combinedTotalBytes,
            status: `ለTelegram ክፍሎችን በመላክ ላይ (${completedTg}/${tgParts.length} ተጠናቋል)`,
          });
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          tgPartLoaded[idx] = 0;
          if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
        }
      }
      if (lastErr) throw lastErr;
    }
  });

  await Promise.all(tgWorkers);

  return { uploadId, originalFileName: file.name, mimeType };
}

export const uploadVideoHybridToStorage = uploadMediaHybridToStorage;
