import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import multer from 'multer';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const isProd = process.env.NODE_ENV === 'production';

// ---------- Helpers ----------
const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const PBKDF2_ITERATIONS = 100000;
const UPLOAD_CHUNK_SIZE = 15_000_000;
const DRIVE_BASE64_PART_SIZE = 3_500_000;
const FILE_LIMITS = { pdf: 100_000_000, audio: 50_000_000, video: 200_000_000, other: 50_000_000 } as const;
const AUDIO_EXT = new Set(['mp3', 'wav', 'm4a', 'ogg', 'aac', 'flac']);
const VIDEO_EXT = new Set(['mp4', 'webm', 'mov', 'mkv', 'avi']);
const OTHER_EXT = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'rtf', 'odt', 'ods', 'odp', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']);

function division(grade: number): 'wetani' | 'maekelawi' | 'wetat' {
  return grade >= 1 && grade <= 4 ? 'wetani' : grade <= 6 ? 'maekelawi' : 'wetat';
}

function gradeByAge(age: number): number {
  return age <= 10 ? 1 : age <= 14 ? 3 : age <= 17 ? 5 : 7;
}

function mimeFor(name: string): string {
  const e = (name.split('.').pop() || '').toLowerCase();
  const map: Record<string, string> = {
    pdf: 'application/pdf',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    m4a: 'audio/mp4',
    aac: 'audio/mp4',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    avi: 'video/x-msvideo',
    mkv: 'video/x-matroska',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
  };
  return map[e] || 'application/octet-stream';
}

function resourceType(name: string, mime: string, explicit?: string): 'pdf' | 'audio' | 'video' | null {
  const n = (name || '').toLowerCase();
  const m = (mime || '').toLowerCase();
  if (m === 'application/pdf' || n.endsWith('.pdf')) return 'pdf';
  if (m.startsWith('audio/') || /\.(mp3|wav|ogg|m4a|aac|flac)$/.test(n)) return 'audio';
  if (m.startsWith('video/') || /\.(mp4|webm|mov|mkv|avi)$/.test(n)) return 'video';
  if (explicit === 'pdf' || explicit === 'audio' || explicit === 'video') return explicit;
  return null;
}

function fileClass(name: string, mime = ''): 'pdf' | 'audio' | 'video' | 'other' | null {
  const ext = String(name || '').toLowerCase().split('.').pop() || '';
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (AUDIO_EXT.has(ext) || mime.startsWith('audio/')) return 'audio';
  if (VIDEO_EXT.has(ext) || mime.startsWith('video/')) return 'video';
  if (OTHER_EXT.has(ext) || mime.startsWith('image/') || mime.startsWith('text/')) return 'other';
  return null;
}

function validateUpload(name: string, mime: string, size: number) {
  const kind = fileClass(name, mime);
  if (!kind) {
    return { error: 'This file type is not allowed. Choose PDF, supported audio/video, or a common document/image file.' };
  }
  const limit = FILE_LIMITS[kind];
  if (size > limit) {
    return {
      error:
        kind === 'pdf'
          ? 'PDF files must be 100 MB or smaller.'
          : kind === 'audio'
          ? 'Audio files must be 50 MB or smaller.'
          : kind === 'video'
          ? 'Video files must be 200 MB or smaller.'
          : 'Documents and images must be 50 MB or smaller.',
    };
  }
  return { kind, limit };
}

function preserveFileName(value: unknown): string {
  return String(value || 'file').split(/[\\/]/).pop()!.replace(/[\r\n\0]/g, '_').trim() || 'file';
}

function disposition(type: 'inline' | 'attachment', name: string): string {
  const n = preserveFileName(name || 'download');
  const ascii = n.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(n)}`;
}

function isPdfMimeOrName(fileName: string, mimeType = ''): boolean {
  return mimeType.toLowerCase().includes('pdf') || fileName.toLowerCase().endsWith('.pdf');
}

function hasPdfSignature(buf: Buffer | Uint8Array): boolean {
  if (!buf || buf.length < 5) return false;
  // Reject obvious HTML/JSON error payloads even if padded with whitespace
  let firstNonWs = 0;
  while (firstNonWs < Math.min(buf.length, 64) && (buf[firstNonWs] === 0x20 || buf[firstNonWs] === 0x09 || buf[firstNonWs] === 0x0a || buf[firstNonWs] === 0x0d)) {
    firstNonWs++;
  }
  if (firstNonWs < buf.length && (buf[firstNonWs] === 0x3c || buf[firstNonWs] === 0x7b || buf[firstNonWs] === 0x5b)) {
    return false;
  }
  const limit = Math.min(buf.length - 5, 1024);
  for (let i = 0; i <= limit; i++) {
    if (buf[i] === 0x25 && buf[i + 1] === 0x50 && buf[i + 2] === 0x44 && buf[i + 3] === 0x46 && buf[i + 4] === 0x2d) {
      return true;
    }
  }
  return false;
}

function getValidatedDriveScriptUrl(): URL | null {
  const raw = String(process.env.GOOGLE_DRIVE_SCRIPT_URL || '').trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'script.google.com' || parsed.hostname.endsWith('.googleusercontent.com'))
    ) {
      return parsed;
    }
  } catch {
    // Ignore malformed script URL
  }
  return null;
}

function getSafeGoogleDownloadUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.protocol === 'https:' &&
      (host.endsWith('.googleusercontent.com') || host.endsWith('.google.com') || host.endsWith('.googleapis.com'))
    ) {
      return parsed;
    }
  } catch {
    // Ignore malformed URL
  }
  return null;
}

function extractDriveFileIdFromRecord(row: any): string {
  const direct = String(row?.googleDriveFileId || '').trim().replace(/^gdrive:/i, '');
  if (direct) return direct;
  const value = String(row?.fileUrl || row?.pdfUrl || '').trim();
  if (!value) return '';
  if (/^gdrive:/i.test(value)) return value.slice(7).trim();
  return '';
}

let driveUploadSessionUnsupported = false;

async function uploadChunkToGoogleDrive(buffer: Buffer, fileName: string, mimeType: string): Promise<string | null> {
  const scriptUrl = getValidatedDriveScriptUrl();
  if (!scriptUrl) return null;
  const bodyPayload = JSON.stringify({
    action: 'uploadBase64',
    fileName,
    mimeType,
    base64: buffer.toString('base64'),
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(scriptUrl.toString(), {
        method: 'POST',
        headers: { 'content-type': 'text/plain;charset=utf-8' },
        body: bodyPayload,
        redirect: 'follow',
        signal: AbortSignal.timeout(120_000),
      });
      const raw = await res.text();
      let result: any = null;
      try {
        result = raw ? JSON.parse(raw) : null;
      } catch {
        result = null;
      }
      if (!res.ok || !result || result.error || result.status === 'error') {
        const msg = String(result?.error || raw.slice(0, 200));
        console.warn(`Google Drive upload failed (HTTP ${res.status}): ${msg}`);
        if (res.status >= 500 && attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          continue;
        }
        return null;
      }
      const fileId = typeof result.fileId === 'string' && result.fileId.trim()
        ? result.fileId.trim()
        : typeof result.id === 'string' && result.id.trim()
        ? result.id.trim()
        : null;
      return fileId;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      console.warn(`Google Drive upload skipped (${msg})`);
      return null;
    }
  }
  return null;
}

async function uploadBufferToGoogleDriveResumable(
  buffer: Buffer,
  fileName: string,
  mimeType: string
): Promise<string | null> {
  if (driveUploadSessionUnsupported) return null;
  const session = await createGoogleDriveUploadSession(fileName, mimeType, buffer.length);
  if (!session.uploadUrl) return null;
  try {
    const putRes = await fetch(session.uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': mimeType || 'application/octet-stream',
        'Content-Length': String(buffer.length),
      },
      body: new Uint8Array(buffer),
      signal: AbortSignal.timeout(180_000),
    });
    const data: any = await putRes.json().catch(() => null);
    if (!putRes.ok) {
      console.warn(`Google Drive resumable PUT failed (HTTP ${putRes.status})`);
      return null;
    }
    const id = typeof data?.id === 'string' && data.id.trim()
      ? data.id.trim()
      : typeof data?.fileId === 'string' && data.fileId.trim()
      ? data.fileId.trim()
      : null;
    return id;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`Google Drive resumable upload skipped (${msg})`);
    return null;
  }
}

async function createGoogleDriveUploadSession(
  fileName: string,
  mimeType: string,
  fileSize: number
): Promise<{ uploadUrl?: string; error?: string; status?: number }> {
  const scriptUrl = getValidatedDriveScriptUrl();
  if (!scriptUrl) {
    return { status: 503, error: 'የGoogle Drive ማገናኛ አልተዋቀረም።' };
  }
  try {
    const sessionEndpoint = new URL(scriptUrl.toString());
    sessionEndpoint.searchParams.set('action', 'createUploadSession');
    const upstream = await fetch(sessionEndpoint.toString(), {
      method: 'POST',
      headers: { 'content-type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ fileName, mimeType, fileSize }),
      redirect: 'follow',
      signal: AbortSignal.timeout(20_000),
    });
    const raw = await upstream.text();
    let result: any = null;
    try {
      result = raw ? JSON.parse(raw) : null;
    } catch {
      result = null;
    }
    if (!upstream.ok || !result || result.error || result.status === 'error') {
      const errText = String(result?.error || result?.message || 'Google Drive የመጫኛ ክፍለ ጊዜ መፍጠር አልቻለም።');
      if (/missing base64|unsupported/i.test(errText)) {
        driveUploadSessionUnsupported = true;
      }
      return {
        status: 502,
        error: errText,
      };
    }
    const uploadUrl = String(result.uploadUrl || '').trim();
    if (!uploadUrl) {
      return { status: 502, error: 'Google Drive የመጫኛ URL አልመለሰም።' };
    }
    const parsed = new URL(uploadUrl);
    if (parsed.protocol !== 'https:' || !/(^|\.)googleapis\.com$/i.test(parsed.hostname)) {
      return { status: 502, error: 'Google Drive የመጫኛ URL ትክክል አይደለም።' };
    }
    return { uploadUrl };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`Google Drive upload session failed (${msg})`);
    return { status: 502, error: 'Google Drive የመጫኛ ክፍለ ጊዜ መፍጠር አልቻለም።' };
  }
}

async function uploadChunkToTelegram(buffer: Buffer, fileName: string, mimeType: string): Promise<string | null> {
  const tgToken = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const tgChatId = String(process.env.TELEGRAM_STORAGE_CHAT_ID || '').trim();
  if (!tgToken || !tgChatId) return null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const form = new FormData();
      form.append('chat_id', tgChatId);
      form.append('document', new Blob([new Uint8Array(buffer)], { type: mimeType || 'application/octet-stream' }), fileName);
      const res = await fetch(`https://api.telegram.org/bot${tgToken}/sendDocument`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(90_000),
      });
      const data: any = await res.json().catch(() => null);
      const fileId =
        data?.result?.document?.file_id ||
        data?.result?.video?.file_id ||
        data?.result?.audio?.file_id ||
        data?.result?.voice?.file_id ||
        data?.result?.animation?.file_id;
      if (res.ok && data?.ok && typeof fileId === 'string' && fileId.trim()) {
        return fileId.trim();
      }
      console.warn('Telegram upload failed (attempt ' + (attempt + 1) + '):', res.status, data?.description || '');
      if (res.status < 500 && res.status !== 429) return null;
    } catch (err) {
      console.warn('Telegram upload error (attempt ' + (attempt + 1) + '):', err);
    }
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
  }
  return null;
}

async function fetchFromGoogleDrive(fileId: string, expectPdf: boolean): Promise<Buffer> {
  const scriptUrl = getValidatedDriveScriptUrl();
  let upstream: globalThis.Response | null = null;
  if (scriptUrl) {
    const target = new URL(scriptUrl.toString());
    target.searchParams.set('fileId', fileId);
    upstream = await fetch(target.toString(), { redirect: 'follow' });
  }
  if (!upstream || !upstream.ok || (upstream.headers.get('content-type') || '').toLowerCase().includes('text/html')) {
    upstream = await fetch(`https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`, {
      redirect: 'follow',
    });
  }
  if (!upstream.ok || (upstream.headers.get('content-type') || '').toLowerCase().includes('text/html')) {
    upstream = await fetch(`https://drive.google.com/uc?export=download&confirm=t&id=${encodeURIComponent(fileId)}`, {
      redirect: 'follow',
    });
  }
  if (!upstream.ok) {
    throw new Error(`Google Drive download failed (HTTP ${upstream.status}).`);
  }

  const ct = (upstream.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/html')) {
    throw new Error('Google Drive returned an HTML error page instead of file bytes.');
  }

  const rawBuf = Buffer.from(await upstream.arrayBuffer());
  if (rawBuf.length === 0) {
    throw new Error('Google Drive returned an empty file.');
  }

  // Handle Apps Script JSON payload ({ fileId, fileName, mimeType, base64 } or { downloadUrl, authHeader })
  const trimmedStart = rawBuf.subarray(0, Math.min(rawBuf.length, 32)).toString('utf8').trimStart();
  if (ct.includes('application/json') || trimmedStart.startsWith('{')) {
    let payload: any = null;
    try {
      payload = JSON.parse(rawBuf.toString('utf8'));
    } catch {
      payload = null;
    }
    if (!payload || payload.error || payload.status === 'error') {
      throw new Error(String(payload?.error || payload?.message || 'Google Drive returned an invalid JSON payload.'));
    }
    const encoded = payload.base64 || payload.data;
    if (typeof encoded === 'string' && encoded.trim()) {
      const cleaned = encoded.includes(',') ? encoded.split(',').pop()! : encoded;
      const decoded = Buffer.from(cleaned, 'base64');
      if (decoded.length === 0) throw new Error('Google Drive returned empty base64 file content.');
      if (expectPdf && !hasPdfSignature(decoded)) {
        throw new Error('Google Drive PDF payload failed %PDF- validation.');
      }
      return decoded;
    }
    const dest = payload.downloadUrl || payload.url;
    if (typeof dest === 'string' && dest.trim()) {
      const safeDest = getSafeGoogleDownloadUrl(dest.trim());
      if (!safeDest) throw new Error('Google Drive downloadUrl host is not allowed.');
      const fetchHeaders: Record<string, string> = {};
      if (typeof payload.authHeader === 'string' && payload.authHeader.startsWith('Bearer ')) {
        fetchHeaders['Authorization'] = payload.authHeader;
      }
      const r = await fetch(safeDest.toString(), { headers: fetchHeaders, redirect: 'follow' });
      const rCt = (r.headers.get('content-type') || '').toLowerCase();
      if (!r.ok || rCt.includes('text/html') || rCt.includes('application/json')) {
        throw new Error(`Google Drive downloadUrl returned invalid response (${r.status}).`);
      }
      const downloaded = Buffer.from(await r.arrayBuffer());
      if (downloaded.length === 0) throw new Error('Google Drive downloadUrl returned empty bytes.');
      if (expectPdf && !hasPdfSignature(downloaded)) {
        throw new Error('Google Drive downloadUrl response failed %PDF- validation.');
      }
      return downloaded;
    }
    throw new Error('Google Drive JSON response did not include file data.');
  }

  if (expectPdf && !hasPdfSignature(rawBuf)) {
    throw new Error('Google Drive response is not a valid %PDF- document.');
  }
  return rawBuf;
}

async function fetchFromTelegram(fileId: string, expectPdf: boolean): Promise<Buffer> {
  const tgToken = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!tgToken) throw new Error('Telegram storage is not configured.');
  const metaRes = await fetch(`https://api.telegram.org/bot${tgToken}/getFile?file_id=${encodeURIComponent(fileId)}`);
  const meta: any = await metaRes.json().catch(() => null);
  const filePath = meta?.result?.file_path;
  if (!metaRes.ok || !meta?.ok || !filePath) {
    throw new Error(meta?.description || 'Telegram getFile failed.');
  }
  const fileRes = await fetch(`https://api.telegram.org/file/bot${tgToken}/${filePath}`);
  const ct = (fileRes.headers.get('content-type') || '').toLowerCase();
  if (!fileRes.ok || ct.includes('text/html') || ct.includes('application/json')) {
    throw new Error(`Telegram file download failed (HTTP ${fileRes.status}).`);
  }
  const buf = Buffer.from(await fileRes.arrayBuffer());
  if (buf.length === 0) throw new Error('Telegram returned an empty file.');
  if (expectPdf && !hasPdfSignature(buf)) {
    throw new Error('Telegram file response is not a valid %PDF- document.');
  }
  return buf;
}

async function trashGoogleDriveFiles(fileIds: Array<string | null | undefined>) {
  const scriptUrl = getValidatedDriveScriptUrl();
  if (!scriptUrl) return;
  const uniqueIds = [...new Set(fileIds.map((id) => String(id || '').trim()).filter(Boolean))];
  for (const fileId of uniqueIds) {
    try {
      const target = new URL(scriptUrl.toString());
      target.searchParams.set('action', 'delete');
      target.searchParams.set('fileId', fileId);
      await fetch(target.toString(), { method: 'GET', redirect: 'follow' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`Google Drive trash skipped (${msg})`);
    }
  }
}

function hashPassword(password: string, saltBytes: Uint8Array): Promise<string> {
  return new Promise((resolve, reject) => {
    crypto.pbkdf2(password, saltBytes, PBKDF2_ITERATIONS, 32, 'sha256', (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey.toString('hex'));
    });
  });
}

async function verifyPassword(user: any, password: string): Promise<boolean> {
  if (user.passwordHash && user.passwordSalt) {
    const derived = await hashPassword(password, new Uint8Array(user.passwordSalt));
    return derived === user.passwordHash;
  }
  return user.password === password;
}

function safeUser(u: any) {
  if (!u) return null;
  const { password: _p, passwordHash: _ph, passwordSalt: _ps, ...rest } = u;
  return rest;
}

const sortNewest = (a: any, b: any) =>
  String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || Number(b.id) - Number(a.id);

const sortName = (a: any, b: any) => String(a.fullName || '').localeCompare(String(b.fullName || ''));

interface TelegramPartRecord {
  partIndex: number;
  partLabel: string;
  partFilename: string;
  telegramFileId: string | null;
}

// ---------- In-Memory Store (Mocked Database Layer) ----------
interface UploadStage {
  uploadId: string;
  userId: number;
  originalName: string;
  mimeType: string;
  fileSize: number;
  totalChunks: number;
  chunks: Map<number, Buffer | null>;
  googleDriveFileIds: Map<number, string | null>;
  expectedDriveChunks?: number;
  telegramFileIds: Map<number, string | null>;
  telegramParts?: TelegramPartRecord[];
  telegramPartBuffers?: Map<number, Buffer>;
  storageKey?: string;
  finalized: boolean;
  cancelled?: boolean;
  createdAt: number;
}

const seq: Record<string, number> = {
  users: 0,
  resources: 0,
  exams: 0,
  attendance: 0,
  reports: 0,
  directives: 0,
  materials: 0,
  messages: 0,
};

function nextId(table: string): number {
  seq[table] = (seq[table] || 0) + 1;
  return seq[table];
}

const store = {
  users: new Map<number, any>(),
  sessions: new Map<string, { id: string; token: string; userId: number; createdAt: string }>(),
  departments: new Map<string, any>(),
  resources: new Map<number, any>(),
  exams: new Map<number, any>(),
  attendance: new Map<number, any>(),
  reports: new Map<number, any>(),
  directives: new Map<number, any>(),
  materials: new Map<number, any>(),
  messages: new Map<number, any>(),
  uploads: new Map<string, UploadStage>(),
  storedFiles: new Map<
    string,
    {
      buffer: Buffer | null;
      mimeType: string;
      fileName: string;
      googleDriveFileIds: Array<string | null>;
      expectedDriveChunks?: number;
      telegramFileIds: Array<string | null>;
      telegramParts?: TelegramPartRecord[];
      telegramPartBuffers?: Map<number, Buffer>;
    }
  >(),
  financeTransactions: new Map<string, any>(),
  memberContributions: new Map<string, any>(),
};

async function seedDatabase() {
  if (store.users.size > 0) return;

  const initialDepts: Array<[string, string, string, boolean]> = [
    ['education', 'ትምህርት ክፍል', 'የትምህርት ካሪኩለም፣ የመጽሐፍ ቅዱስና የቤተ ክርስቲያን ታሪክ ትምህርቶች አስተባባሪ', false],
    ['choir', 'መዝሙር ክፍል', 'የመዝሙር ልምምድ፣ የበገናና የከበሮ አገልግሎት (PDF፣ ኦዲዮ እና ቪዲዮ ግብአቶች)', true],
    ['property', 'ንብረት ክፍል', 'የሰንበት ትምህርት ቤቱ ንብረቶች፣ መጻሕፍትና ቁሳቁስ አስተዳደር', false],
    ['charity', 'በጎ አድራጎት ክፍል', 'የድጋፍ፣ የጉብኝት እና የበጎ አድራጎት አገልግሎት ማስተባበሪያ', false],
    ['member_admin', 'አባላት አስተዳደር ክፍል', 'የአባላት መረጃ፣ ስነ-ምግባርና ለሁሉም ክፍሎች መልእክት ማስተላለፊያ', false],
  ];

  for (const [id, label, description, allowsMedia] of initialDepts) {
    store.departments.set(id, { id, label, description, allowsMedia, createdAt: now() });
  }

  const salt = crypto.randomBytes(16);
  const hash = await hashPassword('admin123', salt);
  store.users.set(1, {
    id: 1,
    username: 'admin',
    passwordHash: hash,
    passwordSalt: Array.from(salt),
    fullName: 'SENBET Administrator',
    role: 'head',
    age: 32,
    educationLevel: 'ዲግሪ',
    assignedGrade: null,
    department: null,
    subject: null,
    phone: null,
    createdAt: now(),
  });
  seq.users = 1;
}

function makeToken(userId: number): string {
  const token = crypto.randomBytes(24).toString('hex');
  store.sessions.set(token, { id: token, token, userId, createdAt: now() });
  return token;
}

function publicFileRecord(row: any, kind: 'resource' | 'material' | 'report') {
  const {
    storageKey: _sk,
    storageChunks: _sc,
    googleDriveFileId: _gdf,
    googleDriveFileIds: _gdfs,
    telegramFileId: _tf,
    telegramFileIds: _tfs,
    telegramParts: _tp,
    ...safe
  } = row;
  const download = `/api/files/download?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(row.id)}`;
  if (kind === 'report') return { ...safe, pdfUrl: row.pdfName ? download : null };
  return { ...safe, fileUrl: download };
}

function isTelegramConfigured(): boolean {
  return Boolean(String(process.env.TELEGRAM_BOT_TOKEN || '').trim() && String(process.env.TELEGRAM_STORAGE_CHAT_ID || '').trim());
}

function attachTelegramFileIdToRecords(uploadId: string, chunkIndex: number, tgFileId: string) {
  const stage = store.uploads.get(uploadId);
  if (stage) {
    stage.telegramFileIds.set(chunkIndex, tgFileId);
    if (stage.storageKey) {
      const stored = store.storedFiles.get(stage.storageKey);
      if (stored) stored.telegramFileIds[chunkIndex] = tgFileId;
    }
  }
  for (const collection of [store.resources, store.materials, store.reports]) {
    for (const row of collection.values()) {
      if (row.uploadId === uploadId || (stage?.storageKey && row.storageKey === stage.storageKey)) {
        if (!Array.isArray(row.telegramFileIds)) row.telegramFileIds = [];
        row.telegramFileIds[chunkIndex] = tgFileId;
      }
    }
  }
}

function attachGoogleDriveFileIdToRecords(uploadId: string, chunkIndex: number, driveFileId: string) {
  const stage = store.uploads.get(uploadId);
  if (stage) {
    stage.googleDriveFileIds.set(chunkIndex, driveFileId);
    if (stage.storageKey) {
      const stored = store.storedFiles.get(stage.storageKey);
      if (stored) stored.googleDriveFileIds[chunkIndex] = driveFileId;
    }
  }
  for (const collection of [store.resources, store.materials, store.reports]) {
    for (const row of collection.values()) {
      if (row.uploadId === uploadId || (stage?.storageKey && row.storageKey === stage.storageKey)) {
        if (!Array.isArray(row.googleDriveFileIds)) row.googleDriveFileIds = [];
        row.googleDriveFileIds[chunkIndex] = driveFileId;
        if (!row.googleDriveFileId && chunkIndex === 0) {
          row.googleDriveFileId = driveFileId;
        }
      }
    }
  }
}

function setExpectedDriveChunksOnRecords(uploadId: string, expectedCount: number) {
  const stage = store.uploads.get(uploadId);
  if (stage) {
    stage.expectedDriveChunks = expectedCount;
    if (stage.storageKey) {
      const stored = store.storedFiles.get(stage.storageKey);
      if (stored) stored.expectedDriveChunks = expectedCount;
    }
  }
  for (const collection of [store.resources, store.materials, store.reports]) {
    for (const row of collection.values()) {
      if (row.uploadId === uploadId || (stage?.storageKey && row.storageKey === stage.storageKey)) {
        row.expectedDriveChunks = expectedCount;
      }
    }
  }
}

async function mirrorBufferToTelegramBackground(params: {
  uploadId: string;
  chunkIndex: number;
  buffer: Buffer;
  fileName: string;
  mimeType: string;
}) {
  if (!isTelegramConfigured()) return;
  try {
    const tgId = await uploadChunkToTelegram(params.buffer, params.fileName, params.mimeType);
    if (tgId) {
      attachTelegramFileIdToRecords(params.uploadId, params.chunkIndex, tgId);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`Background Telegram mirror failed (${msg})`);
  }
}

async function mirrorStageToGoogleDriveBackground(uploadId: string, skipTelegram: boolean) {
  const stage = store.uploads.get(uploadId);
  if (!stage || stage.cancelled) return;
  const hasDrive = Boolean(getValidatedDriveScriptUrl());

  const driveTask = (async () => {
    if (!hasDrive || stage.cancelled) return;
    const ordered: Buffer[] = [];
    for (let i = 0; i < stage.totalChunks; i++) {
      const b = stage.chunks.get(i);
      if (b) ordered.push(b);
    }
    if (ordered.length !== stage.totalChunks || ordered.length === 0) return;
    const fullBuffer = ordered.length === 1 ? ordered[0] : Buffer.concat(ordered);

    // 1. Try direct server-side resumable upload (raw binary PUT -> single full Drive file)
    if (!driveUploadSessionUnsupported) {
      const singleDriveId = await uploadBufferToGoogleDriveResumable(
        fullBuffer,
        stage.originalName,
        stage.mimeType
      );
      if (stage.cancelled || !store.uploads.has(uploadId)) {
        if (singleDriveId) void trashGoogleDriveFiles([singleDriveId]);
        return;
      }
      if (singleDriveId) {
        setExpectedDriveChunksOnRecords(uploadId, 1);
        attachGoogleDriveFileIdToRecords(uploadId, 0, singleDriveId);
        return;
      }
    }

    // 2. Fallback: sub-chunk into <= 3.5 MB base64 payloads sequentially so Apps Script never times out
    const subParts: Buffer[] = [];
    for (let offset = 0; offset < fullBuffer.length; offset += DRIVE_BASE64_PART_SIZE) {
      subParts.push(fullBuffer.subarray(offset, Math.min(fullBuffer.length, offset + DRIVE_BASE64_PART_SIZE)));
    }
    setExpectedDriveChunksOnRecords(uploadId, subParts.length);

    for (let idx = 0; idx < subParts.length; idx++) {
      if (stage.cancelled || !store.uploads.has(uploadId)) return;
      const partName =
        subParts.length === 1
          ? stage.originalName
          : `${stage.originalName}.part-${String(idx + 1).padStart(3, '0')}`;
      const driveId = await uploadChunkToGoogleDrive(subParts[idx], partName, stage.mimeType);
      if (stage.cancelled || !store.uploads.has(uploadId)) {
        if (driveId) void trashGoogleDriveFiles([driveId]);
        return;
      }
      if (!driveId) {
        // Abort remaining sub-parts if a sub-part fails so incomplete Drive chunks are never served
        return;
      }
      attachGoogleDriveFileIdToRecords(uploadId, idx, driveId);
    }
  })();

  const telegramTask = (async () => {
    if (skipTelegram || stage.cancelled) return;
    for (let i = 0; i < stage.totalChunks; i++) {
      if (stage.cancelled || !store.uploads.has(uploadId)) return;
      const chunkBuf = stage.chunks.get(i);
      if (!chunkBuf || chunkBuf.length > UPLOAD_CHUNK_SIZE) continue;
      if (!stage.telegramFileIds.get(i)) {
        const partName =
          stage.totalChunks === 1
            ? stage.originalName
            : `${stage.originalName}.part-${String(i + 1).padStart(3, '0')}`;
        await mirrorBufferToTelegramBackground({
          uploadId: stage.uploadId,
          chunkIndex: i,
          buffer: chunkBuf,
          fileName: partName,
          mimeType: stage.mimeType,
        });
      }
    }
  })();

  await Promise.all([driveTask, telegramTask]);
}

async function mirrorDriveFileToTelegramBackground(params: {
  uploadId: string;
  chunkIndex: number;
  googleDriveFileId: string;
  fileName: string;
  mimeType: string;
}) {
  if (!isTelegramConfigured()) return;
  try {
    const buf = await fetchFromGoogleDrive(
      params.googleDriveFileId,
      isPdfMimeOrName(params.fileName, params.mimeType)
    );
    const tgId = await uploadChunkToTelegram(buf, params.fileName, params.mimeType);
    if (tgId) {
      attachTelegramFileIdToRecords(params.uploadId, params.chunkIndex, tgId);
    }
  } catch (err) {
    console.warn('Background Telegram mirror from Google Drive failed:', err);
  }
}

function finalizeToStoredFile(uploadId: string, actorId: number) {
  const stage = store.uploads.get(uploadId);
  if (!stage || !stage.finalized || stage.userId !== actorId) return null;
  if (stage.storageKey && store.storedFiles.has(stage.storageKey)) {
    const existing = store.storedFiles.get(stage.storageKey)!;
    return {
      fileKey: stage.storageKey,
      uploadId,
      fileName: existing.fileName,
      mimeType: existing.mimeType,
      googleDriveFileIds: existing.googleDriveFileIds,
      telegramFileIds: existing.telegramFileIds,
      telegramParts: existing.telegramParts,
    };
  }
  const ordered: Buffer[] = [];
  const googleDriveFileIds: Array<string | null> = [];
  const telegramFileIds: Array<string | null> = [];
  for (let i = 0; i < stage.totalChunks; i++) {
    const chunk = stage.chunks.get(i) ?? null;
    const driveId = stage.googleDriveFileIds.get(i) ?? null;
    const tgId = stage.telegramFileIds.get(i) ?? null;
    if (!chunk && !driveId && !tgId) return null;
    if (chunk) ordered.push(chunk);
    googleDriveFileIds.push(driveId);
    telegramFileIds.push(tgId);
  }
  if (Array.isArray(stage.telegramParts) && stage.telegramParts.length > 0) {
    for (let i = 0; i < stage.telegramParts.length; i++) {
      const partTgId = stage.telegramParts[i]?.telegramFileId ?? stage.telegramFileIds.get(i) ?? null;
      telegramFileIds[i] = partTgId;
    }
  }
  const buffer = ordered.length === stage.totalChunks ? Buffer.concat(ordered) : null;
  const fileKey = `file_${crypto.randomUUID()}`;
  const name = preserveFileName(stage.originalName);
  const mime = stage.mimeType || mimeFor(name);
  stage.storageKey = fileKey;
  store.storedFiles.set(fileKey, {
    buffer,
    mimeType: mime,
    fileName: name,
    googleDriveFileIds,
    expectedDriveChunks: stage.expectedDriveChunks,
    telegramFileIds,
    telegramParts: stage.telegramParts ? stage.telegramParts.slice() : undefined,
    telegramPartBuffers: stage.telegramPartBuffers ? new Map(stage.telegramPartBuffers) : undefined,
  });
  return {
    fileKey,
    uploadId,
    fileName: name,
    mimeType: mime,
    googleDriveFileIds,
    expectedDriveChunks: stage.expectedDriveChunks,
    telegramFileIds,
    telegramParts: stage.telegramParts ? stage.telegramParts.slice() : undefined,
  };
}

// ---------- Express App ----------
const app = express();
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: UPLOAD_CHUNK_SIZE + 1024 * 1024 },
});

interface AuthedRequest extends Request {
  actor?: any;
  authToken?: string;
}

function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    res.status(401).json({ error: 'እባክዎ መጀመሪያ ወደ ስርዓቱ ይግቡ።' });
    return;
  }
  const session = store.sessions.get(token);
  const user = session ? store.users.get(session.userId) : null;
  if (!user) {
    res.status(401).json({ error: 'የመግቢያ ጊዜዎ አብቅቷል፤ እባክዎ እንደገና ይግቡ።' });
    return;
  }
  req.actor = user;
  req.authToken = token;
  next();
}

// Static SEO / Verification assets
app.get('/og-image.png', (_req, res) => {
  const ogPath = path.join(__dirname, 'src', 'assets', 'images', 'senbet-og-image.png');
  if (fs.existsSync(ogPath)) {
    res.sendFile(ogPath);
  } else {
    res.status(404).send('Open Graph image not found.');
  }
});

// Public endpoints
app.get('/api/public/tidb-migration', (_req, res) => {
  res.json({ database: 'In-Memory Store', complete: true, processedCount: 0 });
});

app.get('/api/public/overview', (_req, res) => {
  const users = Array.from(store.users.values());
  const resources = Array.from(store.resources.values());
  res.json({
    stats: {
      studentCount: users.filter((x) => x.role === 'student').length,
      teacherCount: users.filter((x) => x.role === 'teacher').length,
      resourceCount: resources.length,
      memberCount: users.filter((x) => ['dept_head', 'dept_member'].includes(x.role)).length,
    },
  });
});

// Auth endpoints
app.post('/api/auth/register-student', async (req, res) => {
  const body = req.body || {};
  const fullName = String(body.fullName || '').trim();
  const age = Number(body.age);
  const username = String(body.username || '').trim();
  const password = String(body.password || '');

  if (fullName.split(/\s+/).length < 3) {
    res.status(400).json({ error: 'እባክዎ ሙሉ ስምዎን እስከ አያት (3 ስሞች) ያስገቡ።' });
    return;
  }
  if (!Number.isInteger(age) || age < 5 || age > 100) {
    res.status(400).json({ error: 'እድሜ ከ5 ዓመት በላይ ትክክለኛ ቁጥር መሆን አለበት።' });
    return;
  }
  if (!String(body.educationLevel || '').trim()) {
    res.status(400).json({ error: 'እባክዎ አሁን ያሉበትን የትምህርት ደረጃ ያስገቡ።' });
    return;
  }
  if (username.length < 3) {
    res.status(400).json({ error: 'የመግቢያ ስም (Username) ቢያንስ 3 ፊደላት መሆን አለበት።' });
    return;
  }
  if (password.length < 4) {
    res.status(400).json({ error: 'የይለፍ ቃል (Password) ቢያንስ 4 ቁምፊ መሆን አለበት።' });
    return;
  }
  const existing = Array.from(store.users.values()).some((u) => u.username === username);
  if (existing) {
    res.status(409).json({ error: 'ይህ የመግቢያ ስም (Username) አስቀድሞ ተይዟል፤ ሌላ ይምረጡ።' });
    return;
  }

  const id = nextId('users');
  const salt = crypto.randomBytes(16);
  const user = {
    id,
    username,
    passwordHash: await hashPassword(password, salt),
    passwordSalt: Array.from(salt),
    fullName,
    role: 'student',
    age,
    educationLevel: String(body.educationLevel).trim(),
    assignedGrade: gradeByAge(age),
    department: null,
    subject: null,
    phone: body.phone ? String(body.phone).trim() : null,
    createdAt: now(),
  };
  store.users.set(id, user);
  const token = makeToken(id);
  res.status(201).json({ token, user: safeUser(user) });
});

app.post('/api/auth/login', async (req, res) => {
  const body = req.body || {};
  if (!body.username || !body.password) {
    res.status(400).json({ error: 'እባክዎ የመግቢያ ስም እና የይለፍ ቃል ያስገቡ።' });
    return;
  }
  const u = Array.from(store.users.values()).find((x) => x.username === String(body.username).trim());
  if (!u || !(await verifyPassword(u, String(body.password)))) {
    res.status(401).json({ error: 'የመግቢያ ስም ወይም የይለፍ ቃል ትክክል አይደለም።' });
    return;
  }
  res.json({ token: makeToken(u.id), user: safeUser(u) });
});

app.post('/api/auth/logout', requireAuth, (req: AuthedRequest, res) => {
  if (req.authToken) store.sessions.delete(req.authToken);
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req: AuthedRequest, res) => {
  res.json({ user: safeUser(req.actor) });
});

// File download / preview (Google Drive first, then Telegram / local cache fallback)
async function serveStoredFile(req: Request, res: Response, mode: 'inline' | 'attachment') {
  const kind = String(req.query.kind || '');
  const id = String(req.query.id || '');
  if (!kind || !id) {
    res.status(400).json({ error: 'የፋይል መለያ አልተሰጠም።' });
    return;
  }

  let row: any = null;
  let storageKey: string | null = null;
  let fallbackName = String(req.query.name || 'download');
  if (kind === 'finance') {
    row = store.financeTransactions.get(id) || null;
    storageKey = row?.receiptStorageKey || null;
    fallbackName = row?.receiptFileName || 'receipt';
  } else if (kind === 'resource') {
    row = store.resources.get(Number(id)) || null;
    storageKey = row?.storageKey || null;
    fallbackName = row?.partFilename || row?.fileName || fallbackName;
  } else if (kind === 'material') {
    row = store.materials.get(Number(id)) || null;
    storageKey = row?.storageKey || null;
    fallbackName = row?.partFilename || row?.fileName || fallbackName;
  } else if (kind === 'report') {
    row = store.reports.get(Number(id)) || null;
    storageKey = row?.storageKey || null;
    fallbackName = row?.pdfName || 'report.pdf';
  } else {
    res.status(400).json({ error: 'የፋይል አይነቱ ትክክል አይደለም።' });
    return;
  }

  const storedFile = storageKey ? store.storedFiles.get(storageKey) : null;
  let fileName = storedFile?.fileName || fallbackName;
  let contentType = storedFile?.mimeType || mimeFor(fileName);
  const expectPdf = isPdfMimeOrName(fileName, contentType);

  const rawTgPart = req.query.tgPart;
  const tgPartIdx = rawTgPart !== undefined && rawTgPart !== '' ? Number(rawTgPart) : null;
  if (tgPartIdx !== null && (!Number.isInteger(tgPartIdx) || tgPartIdx < 0)) {
    res.status(400).json({ error: 'የTelegram ክፍል መለያ ትክክል አይደለም።' });
    return;
  }

  const driveIds: string[] = Array.isArray(row?.googleDriveFileIds)
    ? row.googleDriveFileIds.filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0)
    : Array.isArray(storedFile?.googleDriveFileIds)
    ? storedFile.googleDriveFileIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];
  if (driveIds.length === 0) {
    const singleDriveId = extractDriveFileIdFromRecord(row);
    if (singleDriveId) driveIds.push(singleDriveId);
  }

  const tgPartsMeta: TelegramPartRecord[] | undefined = Array.isArray(row?.telegramParts)
    ? row.telegramParts
    : storedFile?.telegramParts;

  const tgIds: string[] = Array.isArray(row?.telegramFileIds)
    ? row.telegramFileIds.filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0)
    : Array.isArray(storedFile?.telegramFileIds)
    ? storedFile.telegramFileIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];

  if (!row && !storedFile && driveIds.length === 0 && tgIds.length === 0) {
    res.status(404).json({ error: 'ፋይሉ አልተገኘም።' });
    return;
  }

  let buf: Buffer | null = null;
  let hadExternalSource = false;

  // 0. If receiver specifically requests a <15MB Telegram permanent segment (?tgPart=N)
  if (tgPartIdx !== null) {
    const partMeta = tgPartsMeta?.find((p) => p.partIndex === tgPartIdx) || tgPartsMeta?.[tgPartIdx];
    const partTgId = partMeta?.telegramFileId || tgIds[tgPartIdx] || null;
    if (partMeta?.partFilename) {
      fileName = partMeta.partFilename;
      contentType = mimeFor(fileName) || contentType;
    }
    if (partTgId) {
      hadExternalSource = true;
      try {
        buf = await fetchFromTelegram(partTgId, expectPdf);
      } catch (err) {
        console.warn('Telegram part fetch failed:', err);
      }
    } else if (storedFile?.telegramPartBuffers?.has(tgPartIdx)) {
      buf = storedFile.telegramPartBuffers.get(tgPartIdx) || null;
    }
    if (!buf) {
      res.status(hadExternalSource ? 502 : 404).json({
        error: hadExternalSource ? 'የTelegram ክፍሉን ማውረድ አልተቻለም።' : 'የTelegram ክፍሉ አልተገኘም።',
      });
      return;
    }
  }

  // 1. Always check Google Drive first when all Drive chunk IDs are available
  const expectedDriveChunks = Number(row?.expectedDriveChunks || storedFile?.expectedDriveChunks || 0) ||
    (Array.isArray(storedFile?.googleDriveFileIds) && storedFile.googleDriveFileIds.length > 0
      ? storedFile.googleDriveFileIds.length
      : driveIds.length);
  if (!buf && driveIds.length > 0 && driveIds.length === expectedDriveChunks) {
    hadExternalSource = true;
    try {
      const chunks: Buffer[] = [];
      for (let i = 0; i < driveIds.length; i++) {
        chunks.push(await fetchFromGoogleDrive(driveIds[i], expectPdf && i === 0));
      }
      const combined = Buffer.concat(chunks);
      if (expectPdf && !hasPdfSignature(combined)) {
        throw new Error('Google Drive PDF missing %PDF- header.');
      }
      buf = combined;
    } catch (err) {
      console.warn('Google Drive fetch failed; checking fallback:', err);
    }
  }

  // 2. Use complete in-memory buffer if Drive is still syncing or unavailable before falling back to Telegram segments
  if (!buf && storedFile?.buffer) {
    if (expectPdf && !hasPdfSignature(storedFile.buffer)) {
      res.status(502).json({ error: 'ፋይሉ ትክክለኛ የPDF ቅርጸት የለውም።' });
      return;
    }
    buf = storedFile.buffer;
  }

  // 3. Fall back to Telegram if neither Google Drive nor local buffer has the file
  if (!buf && tgIds.length > 0) {
    hadExternalSource = true;
    try {
      const hasSegmentedVideoParts = Array.isArray(tgPartsMeta) && tgPartsMeta.length > 1;
      if (hasSegmentedVideoParts) {
        // Playable MP4/media segments must not be raw-concatenated; serve segment 0 as default playback/download
        if (tgPartsMeta[0]?.partFilename) {
          fileName = tgPartsMeta[0].partFilename;
          contentType = mimeFor(fileName) || contentType;
        }
        buf = await fetchFromTelegram(tgIds[0], expectPdf);
      } else {
        const chunks: Buffer[] = [];
        for (let i = 0; i < tgIds.length; i++) {
          chunks.push(await fetchFromTelegram(tgIds[i], expectPdf && i === 0));
        }
        const combined = Buffer.concat(chunks);
        if (expectPdf && !hasPdfSignature(combined)) {
          throw new Error('Telegram PDF missing %PDF- header.');
        }
        buf = combined;
      }
    } catch (err) {
      console.warn('Telegram fallback fetch failed:', err);
    }
  }

  if (!buf) {
    res.status(hadExternalSource ? 502 : 404).json({
      error: hadExternalSource ? 'ፋይሉን ከGoogle Drive ወይም ከማከማቻ ማውረድ አልተቻለም።' : 'ፋይሉ አልተገኘም።',
    });
    return;
  }

  const total = buf.length;
  const range = req.headers.range;

  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', disposition(mode, fileName));
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Accept-Ranges', 'bytes');

  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
      if (start >= 0 && start <= end && end < total) {
        const chunk = buf.subarray(start, end + 1);
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', String(chunk.length));
        res.send(chunk);
        return;
      }
    }
  }

  res.setHeader('Content-Length', String(total));
  res.send(buf);
}

app.get('/api/files/download', (req, res) => {
  void serveStoredFile(req, res, 'attachment');
});
app.get('/api/files/preview', (req, res) => {
  void serveStoredFile(req, res, 'inline');
});

// File upload endpoints
app.get('/api/files/upload-config', requireAuth, (req: AuthedRequest, res) => {
  if (!['head', 'teacher', 'dept_head', 'accountant'].includes(req.actor.role)) {
    res.json({ enabled: false, directUpload: false, scriptUrl: null });
    return;
  }
  const hasDrive = Boolean(getValidatedDriveScriptUrl());
  res.json({ enabled: hasDrive, directUpload: hasDrive, scriptUrl: null });
});

async function handleCreateUploadSession(req: AuthedRequest, res: Response) {
  if (!['head', 'teacher', 'dept_head', 'accountant'].includes(req.actor.role)) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const body = req.body || {};
  const fileName = preserveFileName(body.fileName || body.originalFileName || body.originalName);
  const mimeType = String(body.mimeType || mimeFor(fileName) || 'application/octet-stream').trim();
  const fileSize = Number(body.fileSize);
  if (!fileName || !Number.isSafeInteger(fileSize) || fileSize <= 0) {
    res.status(400).json({ error: 'የፋይል መረጃው ትክክል አይደለም።' });
    return;
  }
  const validation = validateUpload(fileName, mimeType, fileSize);
  if (validation.error) {
    res.status(413).json({ error: validation.error });
    return;
  }
  const result = await createGoogleDriveUploadSession(fileName, mimeType, fileSize);
  if (result.error || !result.uploadUrl) {
    res.status(result.status || 502).json({ error: result.error || 'Google Drive የመጫኛ ክፍለ ጊዜ መፍጠር አልቻለም።' });
    return;
  }
  res.json({ uploadUrl: result.uploadUrl });
}

app.post('/api/files/create-upload-session', requireAuth, (req: AuthedRequest, res) => {
  void handleCreateUploadSession(req, res);
});
app.post('/api/files/upload-session', requireAuth, (req: AuthedRequest, res) => {
  void handleCreateUploadSession(req, res);
});

app.post('/api/files/register-drive-upload', requireAuth, (req: AuthedRequest, res) => {
  if (!['head', 'teacher', 'dept_head', 'accountant'].includes(req.actor.role)) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const body = req.body || {};
  const uploadId = String(body.uploadId || crypto.randomUUID()).trim();
  const googleDriveFileId = String(body.googleDriveFileId || '').trim();
  const originalName = preserveFileName(body.originalFileName || body.originalName || body.fileName);
  const mimeType = String(body.mimeType || mimeFor(originalName)).trim();
  const fileSize = Number(body.fileSize);

  if (!/^[A-Za-z0-9_-]{16,80}$/.test(uploadId) || !/^[A-Za-z0-9_-]{10,191}$/.test(googleDriveFileId)) {
    res.status(400).json({ error: 'የGoogle Drive ፋይል መለያ ትክክል አይደለም።' });
    return;
  }
  if (!originalName || !Number.isSafeInteger(fileSize) || fileSize <= 0) {
    res.status(400).json({ error: 'የፋይል መረጃው ትክክል አይደለም።' });
    return;
  }
  const validation = validateUpload(originalName, mimeType, fileSize);
  if (validation.error) {
    res.status(413).json({ error: validation.error });
    return;
  }
  const telegramSegmented = Boolean(body.telegramSegmented);
  if (fileSize > UPLOAD_CHUNK_SIZE && !(telegramSegmented && (validation.kind === 'video' || validation.kind === 'audio'))) {
    res.status(413).json({ error: 'Files larger than 15 MB must be split or uploaded in parts under 15 MB.' });
    return;
  }

  const stage: UploadStage = {
    uploadId,
    userId: req.actor.id,
    originalName,
    mimeType,
    fileSize,
    totalChunks: 1,
    chunks: new Map([[0, null]]),
    googleDriveFileIds: new Map([[0, googleDriveFileId]]),
    telegramFileIds: new Map([[0, null]]),
    finalized: true,
    createdAt: Date.now(),
  };
  store.uploads.set(uploadId, stage);

  if (!telegramSegmented) {
    void mirrorDriveFileToTelegramBackground({
      uploadId,
      chunkIndex: 0,
      googleDriveFileId,
      fileName: originalName,
      mimeType,
    });
  }

  res.status(201).json({
    ok: true,
    uploadId,
    originalFileName: originalName,
    mimeType,
    fileSize,
    totalChunks: 1,
    fileId: `${uploadId}:0`,
    googleDriveFileId,
    telegramFileId: null,
  });
});

app.post('/api/files/upload-telegram-part', requireAuth, uploadMiddleware.single('file'), async (req: AuthedRequest, res) => {
  if (!['head', 'teacher', 'dept_head', 'accountant'].includes(req.actor.role)) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const body = req.body || {};
  const file = req.file;
  const uploadId = String(body.uploadId || '').trim();
  const partIndex = Number(body.partIndex);
  const totalParts = Number(body.totalParts);
  const partFilename = preserveFileName(body.partFilename || body.originalName || file?.originalname);
  const partLabel = String(body.partLabel || partFilename).trim().slice(0, 127);
  const mimeType = String(body.mimeType || file?.mimetype || mimeFor(partFilename)).trim();

  if (
    !file ||
    !file.buffer ||
    file.buffer.length === 0 ||
    !uploadId ||
    !/^[A-Za-z0-9_-]{16,80}$/.test(uploadId) ||
    !Number.isInteger(partIndex) ||
    !Number.isInteger(totalParts) ||
    totalParts < 1 ||
    totalParts > 64 ||
    partIndex < 0 ||
    partIndex >= totalParts
  ) {
    res.status(400).json({ error: 'የTelegram ቪዲዮ ክፍሉ መረጃ ትክክል አይደለም።' });
    return;
  }
  if (file.buffer.length > UPLOAD_CHUNK_SIZE) {
    res.status(413).json({ error: 'እያንዳንዱ የTelegram ክፍል 15 MB ወይም ከዚያ በታች መሆን አለበት።' });
    return;
  }

  const stage = store.uploads.get(uploadId);
  if (!stage) {
    res.status(404).json({ error: 'የመጫኛ ክፍለ ጊዜ አልተገኘም።' });
    return;
  }
  if (stage.userId !== req.actor.id) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }

  const tgFileId = isTelegramConfigured()
    ? await uploadChunkToTelegram(file.buffer, partFilename, mimeType)
    : null;

  if (isTelegramConfigured() && !tgFileId) {
    res.status(502).json({ error: 'የ15 MB የቪዲዮ ክፍሉን ወደ Telegram ማስቀመጥ አልተቻለም።' });
    return;
  }

  if (!stage.telegramParts) stage.telegramParts = [];
  if (!stage.telegramPartBuffers) stage.telegramPartBuffers = new Map();

  stage.telegramFileIds.set(partIndex, tgFileId);
  const partRecord: TelegramPartRecord = {
    partIndex,
    partLabel,
    partFilename,
    telegramFileId: tgFileId,
  };
  const existingIdx = stage.telegramParts.findIndex((p) => p.partIndex === partIndex);
  if (existingIdx >= 0) stage.telegramParts[existingIdx] = partRecord;
  else stage.telegramParts.push(partRecord);
  stage.telegramParts.sort((a, b) => a.partIndex - b.partIndex);

  if (!tgFileId) {
    stage.telegramPartBuffers.set(partIndex, file.buffer);
  }

  if (stage.storageKey) {
    const stored = store.storedFiles.get(stage.storageKey);
    if (stored) {
      stored.telegramFileIds[partIndex] = tgFileId;
      stored.telegramParts = stage.telegramParts.slice();
      if (!tgFileId) {
        if (!stored.telegramPartBuffers) stored.telegramPartBuffers = new Map();
        stored.telegramPartBuffers.set(partIndex, file.buffer);
      }
    }
  }
  for (const collection of [store.resources, store.materials]) {
    for (const row of collection.values()) {
      if (row.uploadId === uploadId || (stage.storageKey && row.storageKey === stage.storageKey)) {
        if (!Array.isArray(row.telegramFileIds)) row.telegramFileIds = [];
        row.telegramFileIds[partIndex] = tgFileId;
        row.telegramParts = stage.telegramParts.slice();
      }
    }
  }

  res.status(201).json({
    ok: true,
    partIndex,
    telegramFileId: tgFileId,
    partFilename,
    partLabel,
  });
});

app.post('/api/files/upload-chunk', requireAuth, uploadMiddleware.single('file'), (req: AuthedRequest, res) => {
  if (!['head', 'teacher', 'dept_head', 'accountant'].includes(req.actor.role)) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const body = req.body || {};
  const file = req.file;
  const uploadId = String(body.uploadId || '').trim();
  const chunkIndex = Number(body.chunkIndex);
  const totalChunks = Number(body.totalChunks);
  const fileSize = Number(body.fileSize);
  const originalName = preserveFileName(body.originalName || body.originalFileName || file?.originalname);
  const mimeType = String(body.mimeType || file?.mimetype || mimeFor(originalName)).trim();

  const validation = validateUpload(originalName, mimeType, fileSize);
  if (validation.error) {
    res.status(413).json({ error: validation.error });
    return;
  }
  if (
    !file ||
    !uploadId ||
    !/^[A-Za-z0-9_-]{16,80}$/.test(uploadId) ||
    !Number.isInteger(chunkIndex) ||
    !Number.isInteger(totalChunks) ||
    !Number.isSafeInteger(fileSize) ||
    fileSize <= 0 ||
    totalChunks !== Math.ceil(fileSize / UPLOAD_CHUNK_SIZE) ||
    chunkIndex < 0 ||
    chunkIndex >= totalChunks
  ) {
    res.status(400).json({ error: 'የፋይል ክፍሉ መረጃ ትክክል አይደለም።' });
    return;
  }

  let stage = store.uploads.get(uploadId);
  if (stage && (stage.userId !== req.actor.id || stage.fileSize !== fileSize || stage.totalChunks !== totalChunks || stage.originalName !== originalName)) {
    res.status(409).json({ error: 'ይህ የመጫኛ መለያ ከዚህ ፋይል ጋር አይዛመድም።' });
    return;
  }
  if (!stage) {
    stage = {
      uploadId,
      userId: req.actor.id,
      originalName,
      mimeType,
      fileSize,
      totalChunks,
      chunks: new Map(),
      googleDriveFileIds: new Map(),
      telegramFileIds: new Map(),
      finalized: false,
      createdAt: Date.now(),
    };
    store.uploads.set(uploadId, stage);
  }
  stage.chunks.set(chunkIndex, file.buffer);
  res.json({ ok: true, chunkIndex, fileId: `${uploadId}:${chunkIndex}` });
});

app.post('/api/files/finalize', requireAuth, async (req: AuthedRequest, res) => {
  if (!['head', 'teacher', 'dept_head', 'accountant'].includes(req.actor.role)) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const uploadId = String(req.body?.uploadId || '').trim();
  const stage = store.uploads.get(uploadId);
  if (!stage) {
    res.status(404).json({ error: 'የመጫኛ ክፍለ ጊዜ አልተገኘም።' });
    return;
  }
  if (stage.userId !== req.actor.id) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  if (stage.chunks.size !== stage.totalChunks) {
    res.status(409).json({ error: 'ሁሉም የፋይል ክፍሎች ገና አልተጫኑም።' });
    return;
  }

  const skipTelegram = Boolean(req.body?.skipTelegram);
  stage.finalized = true;
  void mirrorStageToGoogleDriveBackground(stage.uploadId, skipTelegram);

  res.json({
    uploadId: stage.uploadId,
    originalFileName: stage.originalName,
    mimeType: stage.mimeType,
    fileSize: stage.fileSize,
    totalChunks: stage.totalChunks,
  });
});

app.post('/api/files/upload', requireAuth, uploadMiddleware.single('file'), async (req: AuthedRequest, res) => {
  if (!['head', 'teacher', 'dept_head', 'accountant'].includes(req.actor.role)) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const body = req.body || {};
  let buffer: Buffer | null = req.file?.buffer || null;
  if (!buffer && typeof body.base64 === 'string') {
    buffer = Buffer.from(body.base64, 'base64');
  }
  if (!buffer || buffer.length === 0) {
    res.status(400).json({ error: 'ፋይል አልተሰጠም።' });
    return;
  }

  const originalName = preserveFileName(body.originalName || body.originalFileName || req.file?.originalname);
  const mimeType = String(body.mimeType || req.file?.mimetype || mimeFor(originalName)).trim();
  const validation = validateUpload(originalName, mimeType, buffer.length);
  if (validation.error) {
    res.status(413).json({ error: validation.error });
    return;
  }
  if (buffer.length > UPLOAD_CHUNK_SIZE) {
    res.status(413).json({ error: 'Files larger than 15 MB must be uploaded in chunks.' });
    return;
  }
  if (isPdfMimeOrName(originalName, mimeType) && !hasPdfSignature(buffer)) {
    res.status(400).json({ error: 'የተጫነው ፋይል ትክክለኛ የPDF ቅርጸት (%PDF-) የለውም።' });
    return;
  }

  const uploadId = String(body.uploadId || crypto.randomUUID());
  const hasDrive = Boolean(getValidatedDriveScriptUrl());
  const syncInBackground = buffer.length > 3_000_000;
  let driveFileId: string | null = null;
  let tgFileId: string | null = null;

  if (!syncInBackground) {
    driveFileId = hasDrive ? await uploadChunkToGoogleDrive(buffer, originalName, mimeType) : null;
    if (!driveFileId) {
      tgFileId = await uploadChunkToTelegram(buffer, originalName, mimeType);
    }
  }

  const stage: UploadStage = {
    uploadId,
    userId: req.actor.id,
    originalName,
    mimeType,
    fileSize: buffer.length,
    totalChunks: 1,
    chunks: new Map([[0, buffer]]),
    googleDriveFileIds: new Map([[0, driveFileId]]),
    telegramFileIds: new Map([[0, tgFileId]]),
    finalized: true,
    createdAt: Date.now(),
  };
  store.uploads.set(uploadId, stage);

  if (syncInBackground) {
    void mirrorStageToGoogleDriveBackground(uploadId, false);
  } else if (driveFileId) {
    void mirrorBufferToTelegramBackground({
      uploadId,
      chunkIndex: 0,
      buffer,
      fileName: originalName,
      mimeType,
    });
  }

  res.status(201).json({
    ok: true,
    uploadId,
    originalFileName: originalName,
    mimeType,
    fileSize: buffer.length,
    totalChunks: 1,
    fileId: `${uploadId}:0`,
    googleDriveFileId: driveFileId,
    telegramFileId: tgFileId,
  });
});

// Admin migration status
app.get('/api/admin/tidb-migration', requireAuth, (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'የዋና ሀላፊ ፈቃድ ያስፈልጋል።' });
    return;
  }
  res.json({ database: 'In-Memory Store', migration: 'None', complete: true, processedCount: 0 });
});

app.post('/api/admin/tidb-migration', requireAuth, (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'የዋና ሀላፊ ፈቃድ ያስፈልጋል።' });
    return;
  }
  res.json({ database: 'In-Memory Store', migration: 'None', complete: true, processedCount: 0 });
});

// Departments
app.get('/api/departments', requireAuth, (_req, res) => {
  const rows = Array.from(store.departments.values()).sort((x, y) =>
    String(x.createdAt).localeCompare(String(y.createdAt))
  );
  res.json({ departments: rows.map((d) => ({ ...d, allowsMedia: Boolean(d.allowsMedia) })) });
});

app.post('/api/departments', requireAuth, (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'አዲስ የስራ ክፍል ለመፍጠር የሀላፊ ፈቃድ ያስፈልጋል።' });
    return;
  }
  const label = typeof req.body?.label === 'string' ? req.body.label.trim() : '';
  if (!label) {
    res.status(400).json({ error: 'እባክዎ የአዲሱን የስራ ክፍል ስም ያስገቡ።' });
    return;
  }
  const existing = Array.from(store.departments.values()).find((d) => d.label.toLowerCase() === label.toLowerCase());
  if (existing) {
    res.json({ department: { ...existing, allowsMedia: Boolean(existing.allowsMedia) } });
    return;
  }
  const d = {
    id: `dept_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 4)}`,
    label,
    description: String(req.body?.description || '').trim(),
    allowsMedia: Boolean(req.body?.allowsMedia),
    createdAt: now(),
  };
  store.departments.set(d.id, d);
  res.status(201).json({ department: d });
});

// Admin stats
app.get('/api/admin/stats', requireAuth, (req: AuthedRequest, res) => {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'የአስተዳደር ስታቲስቲክስን ለማየት የሀላፊ ፈቃድ ያስፈልጋል።' });
    return;
  }
  const users = Array.from(store.users.values());
  const resources = Array.from(store.resources.values());
  const reports = Array.from(store.reports.values());
  const atts = Array.from(store.attendance.values());
  const students = users.filter((u) => u.role === 'student');

  const studentsPerGrade = Array.from({ length: 12 }, (_, i) => {
    const g = i + 1;
    return {
      grade: g,
      label: `${g}ኛ ክፍል`,
      division: division(g),
      count: students.filter((s) => s.assignedGrade === g).length,
    };
  });

  const divisionTotals = (
    [
      ['wetani', 'ወጣኒ (1ኛ - 4ኛ)'],
      ['maekelawi', 'ማእከላዊ (5ኛ - 6ኛ)'],
      ['wetat', 'ወጣት (7ኛ - 12ኛ)'],
    ] as const
  ).map(([d, label]) => ({
    division: d,
    label,
    count: studentsPerGrade.filter((x) => x.division === d).reduce((n, x) => n + x.count, 0),
  }));

  const dates = [...new Set(atts.map((x) => x.date))].sort().slice(0, 30);
  const attendanceTrends = dates.map((date) => {
    const rows = atts.filter((x) => x.date === date);
    const present = rows.filter((x) => x.status === 'present').length;
    const absent = rows.filter((x) => x.status === 'absent').length;
    const late = rows.filter((x) => x.status === 'late').length;
    const excused = rows.filter((x) => x.status === 'excused').length;
    const total = rows.length;
    return { date, present, absent, late, excused, total, rate: total ? Math.round(((present + late) / total) * 100) : 0 };
  });

  const total = atts.length;
  const attended = atts.filter((x) => ['present', 'late'].includes(x.status)).length;
  res.json({
    summary: {
      totalStudents: students.length,
      totalTeachers: users.filter((x) => x.role === 'teacher').length,
      totalDeptMembers: users.filter((x) => ['dept_head', 'dept_member'].includes(x.role)).length,
      attendanceRate: total ? Math.round((attended / total) * 100) : 0,
      pendingReports: reports.filter((x) => x.status === 'pending').length,
      totalResources: resources.length,
    },
    studentsPerGrade,
    divisionTotals,
    attendanceTrends,
  });
});

// Users
app.get('/api/users', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const users = Array.from(store.users.values());
  if (actor.role === 'head') {
    res.json({
      users: users
        .sort((x, y) => String(x.role).localeCompare(String(y.role)) || (x.assignedGrade || 0) - (y.assignedGrade || 0) || y.id - x.id)
        .map(safeUser),
    });
    return;
  }
  if (actor.role === 'teacher') {
    res.json({
      users: actor.assignedGrade
        ? users.filter((u) => u.role === 'student' && u.assignedGrade === actor.assignedGrade).sort(sortName).map(safeUser)
        : [],
    });
    return;
  }
  if (actor.role === 'dept_head') {
    res.json({
      users: actor.department
        ? users
            .filter((u) => u.department === actor.department && ['dept_head', 'dept_member'].includes(u.role))
            .sort((x, y) => String(x.role).localeCompare(String(y.role)) || sortName(x, y))
            .map(safeUser)
        : [],
    });
    return;
  }
  res.status(403).json({ error: 'ይህን መረጃ ለማየት ፈቃድ የለዎትም።' });
});

app.post('/api/users', requireAuth, async (req: AuthedRequest, res) => {
  const actor = req.actor;
  const body = req.body || {};
  if (!body.username || !body.password || !body.fullName) {
    res.status(400).json({ error: 'ሙሉ ስም፣ የመግቢያ ስም እና የይለፍ ቃል ያስፈልጋሉ።' });
    return;
  }
  const users = Array.from(store.users.values());
  if (users.some((u) => u.username === String(body.username).trim())) {
    res.status(409).json({ error: 'ይህ የመግቢያ ስም (Username) አስቀድሞ አለ።' });
    return;
  }

  let role: string;
  let dept = body.department || null;
  let grade = body.assignedGrade ? Number(body.assignedGrade) : null;

  if (actor.role === 'head') {
    if (!['head', 'teacher', 'student', 'dept_head', 'dept_member', 'accountant'].includes(body.role)) {
      res.status(400).json({ error: 'ትክክለኛ የስራ ድርሻ (Role) ይምረጡ።' });
      return;
    }
    role = body.role;
    if (role === 'student' && !grade && body.age) grade = gradeByAge(Number(body.age));
  } else if (actor.role === 'dept_head' && actor.department) {
    role = 'dept_member';
    dept = actor.department;
    grade = null;
  } else {
    res.status(403).json({ error: 'አዲስ አባል ወይም መምህር ለመመዝገብ ፈቃድ የለዎትም።' });
    return;
  }

  const salt = crypto.randomBytes(16);
  const id = nextId('users');
  const u = {
    id,
    username: String(body.username).trim(),
    passwordHash: await hashPassword(String(body.password), salt),
    passwordSalt: Array.from(salt),
    fullName: String(body.fullName).trim(),
    role,
    age: body.age ? Number(body.age) : null,
    educationLevel: body.educationLevel ? String(body.educationLevel).trim() : null,
    assignedGrade: grade,
    department: dept,
    subject: role === 'teacher' && body.subject ? String(body.subject).trim() : null,
    phone: body.phone ? String(body.phone).trim() : null,
    createdAt: now(),
  };
  store.users.set(id, u);
  res.status(201).json({ user: safeUser(u) });
});

app.patch('/api/users/:id', requireAuth, async (req: AuthedRequest, res) => {
  const actor = req.actor;
  const targetId = Number(req.params.id);
  const u = store.users.get(targetId);
  if (!u) {
    res.status(404).json({ error: 'ተጠቃሚው አልተገኘም።' });
    return;
  }
  if (actor.role !== 'head' && actor.id !== targetId) {
    res.status(403).json({ error: 'የሌላ ተጠቃሚ መረጃ ለማስተካከል ፈቃድ የለዎትም።' });
    return;
  }
  const body = req.body || {};
  const users = Array.from(store.users.values());
  if (body.username && body.username.trim() !== u.username && users.some((x) => x.id !== targetId && x.username === String(body.username).trim())) {
    res.status(409).json({ error: 'ይህ የመግቢያ ስም (Username) በሌላ ሰው ተይዟል።' });
    return;
  }

  if (actor.role === 'head') {
    if (body.role !== undefined && !['head', 'teacher', 'student', 'dept_head', 'dept_member', 'accountant'].includes(body.role)) {
      res.status(400).json({ error: 'ትክክለኛ የስራ ድርሻ (Role) ይምረጡ።' });
      return;
    }
    for (const k of ['fullName', 'username', 'age', 'educationLevel', 'assignedGrade', 'department', 'role', 'phone']) {
      if (body[k] !== undefined) {
        if (['fullName', 'username', 'educationLevel', 'department', 'phone'].includes(k)) {
          u[k] = body[k] ? String(body[k]).trim() : null;
        } else if (['age', 'assignedGrade'].includes(k)) {
          u[k] = body[k] === '' || body[k] === null ? null : Number(body[k]);
        } else {
          u[k] = body[k];
        }
      }
    }
    if (u.role === 'teacher' && body.subject !== undefined) u.subject = body.subject ? String(body.subject).trim() : null;
    else if (u.role !== 'teacher') u.subject = null;
  } else {
    for (const k of ['fullName', 'educationLevel', 'phone']) {
      if (body[k] !== undefined) u[k] = body[k] ? String(body[k]).trim() : null;
    }
  }

  if (body.password) {
    const salt = crypto.randomBytes(16);
    u.passwordHash = await hashPassword(String(body.password), salt);
    u.passwordSalt = Array.from(salt);
    delete u.password;
  }
  store.users.set(targetId, u);
  res.json({ user: safeUser(u) });
});

app.delete('/api/users/:id', requireAuth, (req: AuthedRequest, res) => {
  const targetId = Number(req.params.id);
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'መለያ ለመሰረዝ የሀላፊ ፈቃድ ያስፈልጋል።' });
    return;
  }
  if (req.actor.id === targetId) {
    res.status(400).json({ error: 'የራስዎን ዋና ሀላፊ መለያ መሰረዝ አይችሉም።' });
    return;
  }
  store.users.delete(targetId);
  for (const [token, s] of store.sessions.entries()) {
    if (s.userId === targetId) store.sessions.delete(token);
  }
  res.json({ ok: true });
});

// Resources
app.get('/api/resources', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  let rows = Array.from(store.resources.values())
    .map((r) => {
      const u = store.users.get(r.uploadedBy);
      return { ...r, uploaderName: u?.fullName || '', uploaderRole: u?.role || '' };
    })
    .sort(sortNewest);

  if (actor.role === 'student' && actor.assignedGrade) {
    const d = division(actor.assignedGrade);
    rows = rows.filter((r) => (r.targetGrade == null && ['all', d].includes(r.targetDivision)) || r.targetGrade === actor.assignedGrade);
  }
  res.json({ resources: rows.map((r) => publicFileRecord(r, 'resource')) });
});

app.post('/api/resources', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const body = req.body || {};
  if (!['head', 'teacher', 'dept_head'].includes(actor.role)) {
    res.status(403).json({ error: 'የትምህርት ግብአት ለመጫን ፈቃድ የለዎትም።' });
    return;
  }
  if (!String(body.title || '').trim()) {
    res.status(400).json({ error: 'እባክዎ የትምህርት ግብአቱን ርዕስ ያስገቡ።' });
    return;
  }
  const stored = finalizeToStoredFile(String(body.uploadId || '').trim(), actor.id);
  if (!stored) {
    res.status(400).json({ error: 'እባክዎ ፋይሉን በትክክል ይጫኑና ይጨርሱ።' });
    return;
  }
  const rType = resourceType(stored.fileName, stored.mimeType, body.resourceType || body.fileType);
  if (!rType) {
    res.status(400).json({ error: 'የተፈቀዱት የፋይል አይነቶች PDF፣ Audio እና Video ብቻ ናቸው።' });
    return;
  }

  let grade = body.targetGrade ? Number(body.targetGrade) : null;
  let div = body.targetDivision || 'all';
  if (actor.role === 'teacher' && actor.assignedGrade && !grade && div === 'all') grade = actor.assignedGrade;
  if (grade) div = division(grade);

  const rawGroupId = body.groupId ?? body.group_id;
  const groupId = rawGroupId ? String(rawGroupId).trim().slice(0, 80) : null;
  const rawPartIndex = body.partIndex ?? body.part_index;
  const parsedPartIndex = rawPartIndex !== undefined && rawPartIndex !== null && rawPartIndex !== '' ? Number(rawPartIndex) : null;
  const partIndex = parsedPartIndex !== null && Number.isInteger(parsedPartIndex) ? parsedPartIndex : null;
  const rawPartLabel = body.partLabel ?? body.part_label;
  const partLabel = rawPartLabel ? String(rawPartLabel).trim().slice(0, 127) : null;
  const rawPartFilename = body.partFilename ?? body.part_filename;
  const partFilename = rawPartFilename ? preserveFileName(rawPartFilename) : (groupId ? stored.fileName : null);

  const id = nextId('resources');
  const r = {
    id,
    title: String(body.title).trim(),
    description: String(body.description || '').trim(),
    resourceType: rType,
    fileUrl: '',
    fileName: stored.fileName,
    uploadId: stored.uploadId,
    storageKey: stored.fileKey,
    googleDriveFileIds: stored.googleDriveFileIds,
    expectedDriveChunks: stored.expectedDriveChunks,
    telegramFileIds: stored.telegramFileIds,
    telegramParts: stored.telegramParts,
    targetGrade: grade,
    targetDivision: div,
    uploadedBy: actor.id,
    groupId,
    partIndex,
    partLabel,
    partFilename,
    createdAt: now(),
  };
  store.resources.set(id, r);
  res.status(201).json({
    resource: { ...publicFileRecord(r, 'resource'), uploaderName: actor.fullName, uploaderRole: actor.role },
  });
});

app.delete('/api/resources/:id', requireAuth, (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const r = store.resources.get(id);
  if (!r) {
    res.status(404).json({ error: 'ግብአቱ አልተገኘም።' });
    return;
  }
  if (req.actor.role !== 'head' && r.uploadedBy !== req.actor.id) {
    res.status(403).json({ error: 'ይህን ግብአት ለመሰረዝ ፈቃድ የለዎትም።' });
    return;
  }
  if (r.uploadId) {
    const stage = store.uploads.get(r.uploadId);
    if (stage) {
      stage.cancelled = true;
      store.uploads.delete(r.uploadId);
    }
  }
  if (Array.isArray(r.googleDriveFileIds)) void trashGoogleDriveFiles(r.googleDriveFileIds);
  if (r.storageKey) store.storedFiles.delete(r.storageKey);
  store.resources.delete(id);
  res.json({ ok: true });
});

// Exams
app.get('/api/exams', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const grade = req.query.grade ? Number(req.query.grade) : null;
  let rows = Array.from(store.exams.values());

  if (actor.role === 'head') {
    if (grade) rows = rows.filter((e) => e.grade === grade);
  } else if (actor.role === 'teacher') {
    rows = actor.assignedGrade ? rows.filter((e) => e.grade === actor.assignedGrade) : [];
  } else if (actor.role === 'student') {
    rows = rows.filter((e) => e.studentId === actor.id);
  } else {
    rows = [];
  }

  rows = rows.map((e) => ({
    ...e,
    studentName: store.users.get(e.studentId)?.fullName || '',
    recordedByName: store.users.get(e.recordedBy)?.fullName || '',
  }));

  rows.sort((x, y) =>
    actor.role === 'teacher' || actor.role === 'head'
      ? x.grade - y.grade || String(x.studentName).localeCompare(String(y.studentName)) || y.id - x.id
      : y.id - x.id
  );
  res.json({ exams: rows });
});

app.post('/api/exams', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const body = req.body || {};
  if (!['head', 'teacher'].includes(actor.role)) {
    res.status(403).json({ error: 'የፈተና ውጤት ለመመዝገብ ፈቃድ የለዎትም።' });
    return;
  }
  const student = store.users.get(Number(body.studentId));
  if (!student || student.role !== 'student' || !student.assignedGrade) {
    res.status(404).json({ error: 'ተማሪው አልተገኘም።' });
    return;
  }
  if (actor.role === 'teacher' && actor.assignedGrade !== student.assignedGrade) {
    res.status(403).json({ error: 'እርስዎ ከተመደቡበት ክፍል ውጪ ላሉ ተማሪዎች ውጤት ማስገባት አይችሉም።' });
    return;
  }
  const score = Number(body.score);
  const max = Number(body.maxScore || 100);
  if (Number.isNaN(score) || score < 0 || score > max) {
    res.status(400).json({ error: `ውጤቱ ከ0 እስከ ${max} መካከል መሆን አለበት።` });
    return;
  }
  const id = nextId('exams');
  const e = {
    id,
    studentId: student.id,
    grade: student.assignedGrade,
    subject: String(body.subject || 'አጠቃላይ ትምህርት').trim(),
    examTitle: String(body.examTitle || 'ፈተና').trim(),
    score,
    maxScore: max,
    term: String(body.term || '1ኛ መንፈቅ ዓመት').trim(),
    remarks: String(body.remarks || '').trim(),
    recordedBy: actor.id,
    updatedAt: now(),
  };
  store.exams.set(id, e);
  res.status(201).json({ exam: { ...e, studentName: student.fullName, recordedByName: actor.fullName } });
});

app.patch('/api/exams/:id', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const id = Number(req.params.id);
  const e = store.exams.get(id);
  if (!e) {
    res.status(404).json({ error: 'የፈተና ውጤቱ አልተገኘም።' });
    return;
  }
  if (actor.role !== 'head' && !(actor.role === 'teacher' && actor.assignedGrade === e.grade)) {
    res.status(403).json({ error: 'ይህን ውጤት ለማስተካከል ፈቃድ የለዎትም።' });
    return;
  }
  const body = req.body || {};
  const max = body.maxScore !== undefined ? Number(body.maxScore) : e.maxScore;
  const score = body.score !== undefined ? Number(body.score) : e.score;
  if (Number.isNaN(score) || score < 0 || score > max) {
    res.status(400).json({ error: `ውጤቱ ከ0 እስከ ${max} መካከል መሆን አለበት።` });
    return;
  }
  for (const k of ['subject', 'examTitle', 'term', 'remarks']) {
    if (body[k] !== undefined) e[k] = String(body[k]).trim();
  }
  e.score = score;
  e.maxScore = max;
  e.updatedAt = now();
  store.exams.set(id, e);
  res.json({
    exam: {
      ...e,
      studentName: store.users.get(e.studentId)?.fullName || '',
      recordedByName: store.users.get(e.recordedBy)?.fullName || '',
    },
  });
});

app.delete('/api/exams/:id', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const id = Number(req.params.id);
  const e = store.exams.get(id);
  if (!e) {
    res.status(404).json({ error: 'የፈተና ውጤቱ አልተገኘም።' });
    return;
  }
  if (actor.role !== 'head' && !(actor.role === 'teacher' && actor.assignedGrade === e.grade)) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  store.exams.delete(id);
  res.json({ ok: true });
});

// Attendance
app.get('/api/attendance', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const date = req.query.date ? String(req.query.date) : null;
  const grade = req.query.grade ? Number(req.query.grade) : null;
  let rows = Array.from(store.attendance.values());

  if (actor.role === 'head') {
    if (grade) rows = rows.filter((x) => x.grade === grade);
    if (date) rows = rows.filter((x) => x.date === date);
  } else if (actor.role === 'teacher') {
    rows = actor.assignedGrade ? rows.filter((x) => x.grade === actor.assignedGrade && (!date || x.date === date)) : [];
  } else if (actor.role === 'student') {
    rows = rows.filter((x) => x.studentId === actor.id);
  } else {
    rows = [];
  }

  rows = rows
    .map((x) => ({
      ...x,
      studentName: store.users.get(x.studentId)?.fullName || '',
      recordedByName: store.users.get(x.recordedBy)?.fullName || '',
    }))
    .sort((x, y) => String(y.date).localeCompare(String(x.date)) || x.grade - y.grade || String(x.studentName).localeCompare(String(y.studentName)));

  res.json({ attendance: rows });
});

app.post('/api/attendance/bulk', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const body = req.body || {};
  if (!['head', 'teacher'].includes(actor.role)) {
    res.status(403).json({ error: 'አቴንዳንስ ለመመዝገብ ፈቃድ የለዎትም።' });
    return;
  }
  if (!body.date || !Array.isArray(body.entries) || !body.entries.length) {
    res.status(400).json({ error: 'እባክዎ ቀንና የተማሪዎችን አቴንዳንስ ያስገቡ።' });
    return;
  }

  for (const item of body.entries) {
    const s = store.users.get(Number(item.studentId));
    if (!s || s.role !== 'student' || !s.assignedGrade) continue;
    if (actor.role === 'teacher' && actor.assignedGrade !== s.assignedGrade) {
      res.status(403).json({ error: 'ከተመደቡበት ክፍል ውጪ አቴንዳንስ መመዝገብ አይችሉም።' });
      return;
    }
    const existing = Array.from(store.attendance.values()).find((x) => x.studentId === s.id && x.date === body.date);
    const id = existing?.id || nextId('attendance');
    const row = {
      ...(existing || {}),
      id,
      studentId: s.id,
      grade: s.assignedGrade,
      date: body.date,
      status: item.status,
      note: item.note || '',
      recordedBy: actor.id,
      createdAt: existing?.createdAt || now(),
    };
    store.attendance.set(id, row);
  }
  res.json({ ok: true });
});

// Reports
app.get('/api/reports', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  let rows = Array.from(store.reports.values()).map((r) => ({
    ...r,
    submitterName: store.users.get(r.submittedBy)?.fullName || '',
  }));
  if (actor.role === 'head') {
    // all
  } else if (actor.role === 'dept_head' && actor.department) {
    rows = rows.filter((x) => x.department === actor.department);
  } else {
    rows = [];
  }
  rows.sort(sortNewest);
  res.json({ reports: rows.map((r) => publicFileRecord(r, 'report')) });
});

app.post('/api/reports', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const body = req.body || {};
  if (actor.role !== 'dept_head' || !actor.department) {
    res.status(403).json({ error: 'ሪፖርት ማቅረብ የሚችሉት የክፍል ተመዳቢ ሀላፊዎች ብቻ ናቸው።' });
    return;
  }
  if (!body.title || !body.content) {
    res.status(400).json({ error: 'እባክዎ የሪፖርቱን ርዕስና የፅሁፍ ዝርዝር ያስገቡ።' });
    return;
  }

  let pdfName: string | null = null;
  let storageKey: string | null = null;
  let uploadId: string | null = null;
  let googleDriveFileIds: Array<string | null> = [];
  let expectedDriveChunks: number | undefined;
  let telegramFileIds: Array<string | null> = [];
  if (body.uploadId) {
    const stored = finalizeToStoredFile(String(body.uploadId).trim(), actor.id);
    if (!stored || resourceType(stored.fileName, stored.mimeType, 'pdf') !== 'pdf') {
      res.status(400).json({ error: 'ለሪፖርት ማያያዣ የተፈቀደው PDF ፋይል ብቻ ነው።' });
      return;
    }
    pdfName = stored.fileName;
    storageKey = stored.fileKey;
    uploadId = stored.uploadId;
    googleDriveFileIds = stored.googleDriveFileIds;
    expectedDriveChunks = stored.expectedDriveChunks;
    telegramFileIds = stored.telegramFileIds;
  }

  const id = nextId('reports');
  const r = {
    id,
    department: actor.department,
    submittedBy: actor.id,
    title: String(body.title).trim(),
    content: String(body.content).trim(),
    pdfUrl: null,
    pdfName,
    uploadId,
    storageKey,
    googleDriveFileIds,
    expectedDriveChunks,
    telegramFileIds,
    status: 'pending',
    createdAt: now(),
  };
  store.reports.set(id, r);
  res.status(201).json({ report: { ...publicFileRecord(r, 'report'), submitterName: actor.fullName } });
});

function handleReviewReport(req: AuthedRequest, res: Response) {
  if (req.actor.role !== 'head') {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  const r = store.reports.get(Number(req.params.id));
  if (r) {
    r.status = req.body?.status === 'reviewed' ? 'reviewed' : 'pending';
    store.reports.set(r.id, r);
  }
  res.json({ ok: true });
}

function handleDeleteReport(req: AuthedRequest, res: Response) {
  const id = Number(req.params.id);
  const r = store.reports.get(id);
  if (!r) {
    res.status(404).json({ error: 'ሪፖርቱ አልተገኘም።' });
    return;
  }
  if (req.actor.role !== 'head' && !(req.actor.role === 'dept_head' && r.submittedBy === req.actor.id)) {
    res.status(403).json({ error: 'ይህን ሪፖርት ለመሰረዝ ፈቃድ የለዎትም።' });
    return;
  }
  if (Array.isArray(r.googleDriveFileIds)) void trashGoogleDriveFiles(r.googleDriveFileIds);
  if (r.storageKey) store.storedFiles.delete(r.storageKey);
  store.reports.delete(id);
  res.json({ ok: true });
}

app.patch('/api/reports/:id', requireAuth, handleReviewReport);
app.patch('/api/departments/reports/:id', requireAuth, handleReviewReport);
app.delete('/api/reports/:id', requireAuth, handleDeleteReport);
app.delete('/api/departments/reports/:id', requireAuth, handleDeleteReport);

// Directives
app.get('/api/directives', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  let rows = Array.from(store.directives.values()).map((d) => {
    const u = store.users.get(d.senderId);
    return { ...d, senderName: u?.fullName || '', senderRole: u?.role || '' };
  });
  if (actor.role === 'head') {
    // all
  } else if (actor.role === 'dept_head' && actor.department) {
    rows = rows.filter((d) => d.targetDepartment === actor.department);
  } else if (actor.role === 'dept_member' && actor.department) {
    rows = rows.filter((d) => d.targetDepartment === actor.department && d.targetScope === 'dept_members');
  } else {
    rows = [];
  }
  rows.sort(sortNewest);
  res.json({ directives: rows });
});

app.post('/api/directives', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const body = req.body || {};
  if (!body.title || !body.body) {
    res.status(400).json({ error: 'እባክዎ የትዕዛዙን ርዕስና ዝርዝር መልእክት ያስገቡ።' });
    return;
  }
  let target: string;
  let scope: 'dept_head' | 'dept_members';
  if (actor.role === 'head') {
    if (!body.targetDepartment) {
      res.status(400).json({ error: 'እባክዎ ትዕዛዙ የሚላክለትን ክፍል ይምረጡ።' });
      return;
    }
    target = body.targetDepartment;
    scope = 'dept_head';
  } else if (actor.role === 'dept_head' && actor.department) {
    target = actor.department;
    scope = 'dept_members';
  } else {
    res.status(403).json({ error: 'ትዕዛዝ ለማስተላለፍ ፈቃድ የለዎትም።' });
    return;
  }
  const id = nextId('directives');
  const d = {
    id,
    senderId: actor.id,
    targetDepartment: target,
    targetScope: scope,
    title: String(body.title).trim(),
    body: String(body.body).trim(),
    status: 'active',
    createdAt: now(),
  };
  store.directives.set(id, d);
  res.status(201).json({ directive: { ...d, senderName: actor.fullName, senderRole: actor.role } });
});

app.patch('/api/directives/:id', requireAuth, (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const d = store.directives.get(id);
  if (!d) {
    res.status(404).json({ error: 'ትዕዛዙ አልተገኘም።' });
    return;
  }
  if (req.actor.role !== 'head' && req.actor.department !== d.targetDepartment) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  d.status = 'acknowledged';
  store.directives.set(id, d);
  res.json({ ok: true });
});

// Department materials
app.get('/api/dept-materials', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  let rows = Array.from(store.materials.values()).map((m) => ({
    ...m,
    uploaderName: store.users.get(m.uploadedBy)?.fullName || '',
  }));
  if (actor.role === 'head') {
    // all
  } else if (['dept_head', 'dept_member'].includes(actor.role) && actor.department) {
    rows = rows.filter((m) => m.department === actor.department);
  } else {
    rows = [];
  }
  rows.sort(sortNewest);
  res.json({ materials: rows.map((m) => publicFileRecord(m, 'material')) });
});

app.post('/api/dept-materials', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const body = req.body || {};
  if (actor.role !== 'dept_head' || !actor.department) {
    res.status(403).json({ error: 'ለክፍል አባላት ፋይል መስጠት የሚችሉት የክፍሉ ተመዳቢ ሀላፊዎች ብቻ ናቸው።' });
    return;
  }
  if (!body.title || !body.uploadId) {
    res.status(400).json({ error: 'እባክዎ ርዕስና ፋይል ያስገቡ።' });
    return;
  }
  const stored = finalizeToStoredFile(String(body.uploadId).trim(), actor.id);
  const rType = stored ? resourceType(stored.fileName, stored.mimeType, body.fileType || body.resourceType) : null;
  if (!stored || !rType) {
    res.status(400).json({ error: 'የማይታወቅ የፋይል አይነት ነው።' });
    return;
  }
  const dept = store.departments.get(actor.department);
  const allows = dept ? Boolean(dept.allowsMedia) : actor.department === 'choir';
  if (!allows && rType !== 'pdf') {
    res.status(400).json({ error: 'ለዚህ ክፍል ለአባላት መስጠት የሚፈቀደው የPDF ፋይል ብቻ ነው። (ኦዲዮና ቪዲዮ ለመዝሙር ክፍል ወይም ለተፈቀደለት ክፍል ብቻ ነው)' });
    return;
  }

  const rawGroupId = body.groupId ?? body.group_id;
  const groupId = rawGroupId ? String(rawGroupId).trim().slice(0, 80) : null;
  const rawPartIndex = body.partIndex ?? body.part_index;
  const parsedPartIndex = rawPartIndex !== undefined && rawPartIndex !== null && rawPartIndex !== '' ? Number(rawPartIndex) : null;
  const partIndex = parsedPartIndex !== null && Number.isInteger(parsedPartIndex) ? parsedPartIndex : null;
  const rawPartLabel = body.partLabel ?? body.part_label;
  const partLabel = rawPartLabel ? String(rawPartLabel).trim().slice(0, 127) : null;
  const rawPartFilename = body.partFilename ?? body.part_filename;
  const partFilename = rawPartFilename ? preserveFileName(rawPartFilename) : (groupId ? stored.fileName : null);

  const id = nextId('materials');
  const m = {
    id,
    department: actor.department,
    title: String(body.title).trim(),
    description: String(body.description || '').trim(),
    fileType: rType,
    fileUrl: '',
    fileName: stored.fileName,
    uploadId: stored.uploadId,
    storageKey: stored.fileKey,
    googleDriveFileIds: stored.googleDriveFileIds,
    expectedDriveChunks: stored.expectedDriveChunks,
    telegramFileIds: stored.telegramFileIds,
    telegramParts: stored.telegramParts,
    uploadedBy: actor.id,
    groupId,
    partIndex,
    partLabel,
    partFilename,
    createdAt: now(),
  };
  store.materials.set(id, m);
  res.status(201).json({ material: { ...publicFileRecord(m, 'material'), uploaderName: actor.fullName } });
});

function handleDeleteMaterial(req: AuthedRequest, res: Response) {
  const id = Number(req.params.id);
  const m = store.materials.get(id);
  if (!m) {
    res.status(404).json({ error: 'ፋይሉ አልተገኘም።' });
    return;
  }
  if (req.actor.role !== 'head' && m.uploadedBy !== req.actor.id) {
    res.status(403).json({ error: 'ፈቃድ የለዎትም።' });
    return;
  }
  if (m.uploadId) {
    const stage = store.uploads.get(m.uploadId);
    if (stage) {
      stage.cancelled = true;
      store.uploads.delete(m.uploadId);
    }
  }
  if (Array.isArray(m.googleDriveFileIds)) void trashGoogleDriveFiles(m.googleDriveFileIds);
  if (m.storageKey) store.storedFiles.delete(m.storageKey);
  store.materials.delete(id);
  res.json({ ok: true });
}

app.delete('/api/dept-materials/:id', requireAuth, handleDeleteMaterial);
app.delete('/api/departments/materials/:id', requireAuth, handleDeleteMaterial);

// Targeted messages
app.get('/api/messages', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  let rows = Array.from(store.messages.values())
    .map((m) => {
      const u = store.users.get(m.senderId);
      return { ...m, senderName: u?.fullName || '', senderRole: u?.role || '', senderDepartment: u?.department || null };
    })
    .sort(sortNewest);

  const can = actor.role === 'head' || (['dept_head', 'dept_member'].includes(actor.role) && actor.department === 'member_admin');
  if (!can) {
    rows = rows.filter((m) => {
      if (m.targetType === 'all') return true;
      if (actor.role === 'student' && actor.assignedGrade) {
        if (m.targetType === 'grade' && Number(m.targetValue) === actor.assignedGrade) return true;
        if (m.targetType === 'division' && m.targetValue === division(actor.assignedGrade)) return true;
      }
      if (actor.role === 'teacher') {
        if (m.targetType === 'teachers') return true;
        if (actor.assignedGrade && m.targetType === 'grade' && Number(m.targetValue) === actor.assignedGrade) return true;
        if (actor.assignedGrade && m.targetType === 'division' && m.targetValue === division(actor.assignedGrade)) return true;
      }
      if (['dept_head', 'dept_member'].includes(actor.role) && actor.department && m.targetType === 'department' && m.targetValue === actor.department) {
        return true;
      }
      return false;
    });
  }
  res.json({ messages: rows });
});

app.post('/api/messages', requireAuth, (req: AuthedRequest, res) => {
  const actor = req.actor;
  const body = req.body || {};
  const can = actor.role === 'head' || (['dept_head', 'dept_member'].includes(actor.role) && actor.department === 'member_admin');
  if (!can) {
    res.status(403).json({
      error: 'መልእክት ለሁሉም ክፍላት ማስተላለፍ የሚችሉት የሰንበት ትምህርት ቤት ሀላፊ፣ የአባላት አስተዳደር ሀላፊ እና የአባላት አስተዳደር ክፍል አባላት ብቻ ናቸው።',
    });
    return;
  }
  if (!body.targetType || !body.targetValue || !body.title || !body.body) {
    res.status(400).json({ error: 'እባክዎ ተቀባይ ክፍል፣ ርዕስ እና መልእክት ያስገቡ።' });
    return;
  }
  const id = nextId('messages');
  const m = {
    id,
    senderId: actor.id,
    targetType: String(body.targetType),
    targetValue: String(body.targetValue),
    title: String(body.title).trim(),
    body: String(body.body).trim(),
    createdAt: now(),
  };
  store.messages.set(id, m);
  res.status(201).json({
    message: { ...m, senderName: actor.fullName, senderRole: actor.role, senderDepartment: actor.department || null },
  });
});

// Finance
function financeAccess(actor: any, write = false): string | null {
  if (!['head', 'accountant'].includes(actor?.role)) return 'የፋይናንስ መረጃን ለማየት ፈቃድ የለዎትም።';
  if (write && actor.role !== 'accountant') return 'የሂሳብ መዝገብ ለመቀየር የሂሳብ ሹም ፈቃድ ያስፈልጋል።';
  return null;
}

function publicTransaction(tx: any) {
  const { receiptStorageKey: _rsk, ...rest } = tx;
  return rest;
}

app.get('/api/finance', requireAuth, (req: AuthedRequest, res) => {
  const denied = financeAccess(req.actor, false);
  if (denied) {
    res.status(403).json({ error: denied });
    return;
  }
  const month = String(req.query.month || new Date().toISOString().slice(0, 7));
  if (!/^\d{4}-\d{2}$/.test(month)) {
    res.status(400).json({ error: 'የወሩ ቅርጽ ትክክል አይደለም።' });
    return;
  }
  const from = String(req.query.from || '');
  const to = String(req.query.to || '');
  const type = String(req.query.type || '');
  const category = String(req.query.category || '');

  const allTx = Array.from(store.financeTransactions.values());
  const totalIncome = allTx.filter((t) => t.type === 'income').reduce((s, t) => s + Number(t.amount || 0), 0);
  const totalExpenses = allTx.filter((t) => t.type === 'expense').reduce((s, t) => s + Number(t.amount || 0), 0);

  let filtered = allTx;
  if (/^\d{4}-\d{2}-\d{2}$/.test(from)) filtered = filtered.filter((t) => t.transactionDate >= from);
  if (/^\d{4}-\d{2}-\d{2}$/.test(to)) filtered = filtered.filter((t) => t.transactionDate <= to);
  if (['income', 'expense'].includes(type)) filtered = filtered.filter((t) => t.type === type);
  if (/^[a-z_]{2,64}$/.test(category)) filtered = filtered.filter((t) => t.category === category);

  filtered.sort((a, b) => String(b.transactionDate).localeCompare(String(a.transactionDate)) || String(b.createdAt).localeCompare(String(a.createdAt)));

  const members = Array.from(store.users.values()).filter((u) => ['student', 'dept_member'].includes(u.role));
  const contributions = members
    .map((u) => {
      const c = store.memberContributions.get(`${u.id}:${month}`);
      return {
        memberId: u.id,
        memberName: u.fullName,
        role: u.role,
        grade: u.assignedGrade || null,
        status: c?.status || 'unpaid',
        amount: Number(c?.amount || 0),
        transactionId: c?.transactionId || null,
        paidAt: c?.paidAt || null,
      };
    })
    .sort((a, b) => a.memberName.localeCompare(b.memberName));

  res.json({
    transactions: filtered.map(publicTransaction),
    summary: { totalIncome, totalExpenses, balance: totalIncome - totalExpenses },
    contributions,
    month,
    canWrite: req.actor.role === 'accountant',
  });
});

app.post('/api/finance/transactions', requireAuth, (req: AuthedRequest, res) => {
  const denied = financeAccess(req.actor, true);
  if (denied) {
    res.status(403).json({ error: denied });
    return;
  }
  const body = req.body || {};
  const type = body.type;
  const category = String(body.category || '');
  const categories = ['monthly_contribution', 'donation', 'event_income', 'materials', 'other'];
  const amount = Number(body.amount);
  const date = String(body.transactionDate || '');

  if (!['income', 'expense'].includes(type) || !categories.includes(category) || !Number.isFinite(amount) || amount <= 0 || amount > 999999999999 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: 'የገቢ/ወጪ መረጃውን በትክክል ያስገቡ።' });
    return;
  }
  if (body.memberId) {
    const member = store.users.get(Number(body.memberId));
    if (!member || !['student', 'dept_member'].includes(member.role)) {
      res.status(400).json({ error: 'የተመረጠው አባል አልተገኘም።' });
      return;
    }
  }

  let receiptStorageKey: string | null = null;
  let receiptFileName: string | null = null;
  if (body.receiptUploadId) {
    const stored = finalizeToStoredFile(String(body.receiptUploadId).trim(), req.actor.id);
    if (!stored) {
      res.status(400).json({ error: 'የደረሰኙ ፋይል አልተገኘም፤ እባክዎ እንደገና ይጫኑ።' });
      return;
    }
    receiptStorageKey = stored.fileKey;
    receiptFileName = stored.fileName;
  }

  const id = crypto.randomUUID().replace(/-/g, '');
  const tx = {
    id,
    type,
    category,
    amount,
    description: String(body.description || '').trim(),
    partyName: String(body.partyName || '').trim(),
    memberId: body.memberId ? Number(body.memberId) : null,
    transactionDate: date,
    recordedBy: String(req.actor.id),
    receiptFileName,
    receiptStorageKey,
    createdAt: now(),
  };
  store.financeTransactions.set(id, tx);
  res.status(201).json({ transaction: publicTransaction(tx) });
});

app.patch('/api/finance/transactions/:id', requireAuth, (req: AuthedRequest, res) => {
  const denied = financeAccess(req.actor, true);
  if (denied) {
    res.status(403).json({ error: denied });
    return;
  }
  const id = req.params.id;
  const old = store.financeTransactions.get(id);
  if (!old) {
    res.status(404).json({ error: 'የሂሳብ መዝገቡ አልተገኘም።' });
    return;
  }
  const body = req.body || {};
  const type = body.type ?? old.type;
  const category = String(body.category ?? old.category);
  const amount = Number(body.amount ?? old.amount);
  const date = String(body.transactionDate ?? old.transactionDate);
  if (!['income', 'expense'].includes(type) || !['monthly_contribution', 'donation', 'event_income', 'materials', 'other'].includes(category) || !Number.isFinite(amount) || amount <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: 'የገቢ/ወጪ መረጃውን በትክክል ያስገቡ።' });
    return;
  }
  if (body.memberId) {
    const member = store.users.get(Number(body.memberId));
    if (!member || !['student', 'dept_member'].includes(member.role)) {
      res.status(400).json({ error: 'የተመረጠው አባል አልተገኘም።' });
      return;
    }
  }

  let receiptStorageKey = old.receiptStorageKey;
  let receiptFileName = old.receiptFileName;
  if (body.receiptUploadId) {
    const stored = finalizeToStoredFile(String(body.receiptUploadId).trim(), req.actor.id);
    if (!stored) {
      res.status(400).json({ error: 'የደረሰኙ ፋይል አልተገኘም።' });
      return;
    }
    receiptStorageKey = stored.fileKey;
    receiptFileName = stored.fileName;
  }

  const updated = {
    ...old,
    type,
    category,
    amount,
    description: String(body.description ?? old.description ?? '').trim(),
    partyName: String(body.partyName ?? old.partyName ?? '').trim(),
    memberId: body.memberId ? Number(body.memberId) : null,
    transactionDate: date,
    receiptStorageKey,
    receiptFileName,
  };
  store.financeTransactions.set(id, updated);
  res.json({ transaction: publicTransaction(updated) });
});

app.delete('/api/finance/transactions/:id', requireAuth, (req: AuthedRequest, res) => {
  const denied = financeAccess(req.actor, true);
  if (denied) {
    res.status(403).json({ error: denied });
    return;
  }
  const id = req.params.id;
  const tx = store.financeTransactions.get(id);
  if (tx?.receiptStorageKey) store.storedFiles.delete(tx.receiptStorageKey);
  store.financeTransactions.delete(id);
  for (const [key, c] of store.memberContributions.entries()) {
    if (c.transactionId === id) {
      c.transactionId = null;
      store.memberContributions.set(key, c);
    }
  }
  res.json({ ok: true });
});

app.post('/api/finance/contributions', requireAuth, (req: AuthedRequest, res) => {
  const denied = financeAccess(req.actor, true);
  if (denied) {
    res.status(403).json({ error: denied });
    return;
  }
  const body = req.body || {};
  const memberId = String(body.memberId || '');
  const month = String(body.month || '');
  const status = body.status === 'paid' ? 'paid' : 'unpaid';
  const amount = Number(body.amount || 0);

  if (!/^\d+$/.test(memberId) || !/^\d{4}-\d{2}$/.test(month) || !Number.isFinite(amount) || amount < 0) {
    res.status(400).json({ error: 'የወርሃዊ መዋጮ መረጃው ትክክል አይደለም።' });
    return;
  }
  const user = store.users.get(Number(memberId));
  if (!user || !['student', 'dept_member'].includes(user.role)) {
    res.status(404).json({ error: 'አባሉ አልተገኘም።' });
    return;
  }

  const key = `${memberId}:${month}`;
  const old = store.memberContributions.get(key);
  let transactionId: string | null = old?.transactionId || null;

  if (status === 'paid') {
    if (!transactionId) {
      transactionId = crypto.randomUUID().replace(/-/g, '');
      store.financeTransactions.set(transactionId, {
        id: transactionId,
        type: 'income',
        category: 'monthly_contribution',
        amount,
        description: `Monthly contribution ${month}`,
        partyName: user.fullName,
        memberId: Number(memberId),
        transactionDate: `${month}-01`,
        recordedBy: String(req.actor.id),
        receiptFileName: null,
        receiptStorageKey: null,
        createdAt: now(),
      });
    } else {
      const tx = store.financeTransactions.get(transactionId);
      if (tx) {
        tx.amount = amount;
        tx.transactionDate = `${month}-01`;
        tx.recordedBy = String(req.actor.id);
        store.financeTransactions.set(transactionId, tx);
      }
    }
  } else if (transactionId) {
    store.financeTransactions.delete(transactionId);
    transactionId = null;
  }

  store.memberContributions.set(key, {
    memberId: Number(memberId),
    month,
    status,
    amount,
    transactionId,
    recordedBy: String(req.actor.id),
    paidAt: status === 'paid' ? now().slice(0, 10) : null,
  });

  res.json({ ok: true, memberId: Number(memberId), month, status, amount, transactionId });
});

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

async function startServer() {
  await seedDatabase();

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`SENBET server listening on http://${HOST}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start SENBET server:', err);
  process.exit(1);
});
