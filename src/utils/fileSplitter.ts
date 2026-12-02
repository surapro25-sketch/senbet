import { PDFDocument } from 'pdf-lib';
import { formatTimestampForFile, formatTimestampLabel, splitMediaFile } from './mediaSplitter';

export const SPLIT_THRESHOLD_BYTES = 15_000_000;
export const TARGET_PDF_ESTIMATE_BYTES = 14_200_000;
export const MAX_PART_BYTES = 14_500_000;

export interface PreparedUploadPart {
  file: File;
  partIndex: number;
  partLabel: string | null;
  partFilename: string;
}

export interface PreparedUploadBatch {
  isSplit: boolean;
  groupId: string | null;
  parts: PreparedUploadPart[];
}

function stripExtension(fileName: string): { base: string; ext: string } {
  const clean = fileName.trim() || 'file';
  const dot = clean.lastIndexOf('.');
  if (dot <= 0) return { base: clean, ext: '' };
  return { base: clean.slice(0, dot), ext: clean.slice(dot + 1).toLowerCase() };
}

function hasPdfHeader(bytes: Uint8Array, allowOffset = false): boolean {
  if (bytes.length < 5) return false;
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d) {
    return true;
  }
  if (!allowOffset) return false;
  const limit = Math.min(bytes.length - 5, 1024);
  for (let i = 1; i <= limit; i++) {
    if (
      bytes[i] === 0x25 &&
      bytes[i + 1] === 0x50 &&
      bytes[i + 2] === 0x44 &&
      bytes[i + 3] === 0x46 &&
      bytes[i + 4] === 0x2d
    ) {
      return true;
    }
  }
  return false;
}

function assertValidPdfBytes(bytes: Uint8Array, label: string): void {
  if (!hasPdfHeader(bytes, false)) {
    throw new Error(`የተፈጠረው PDF ክፍል (${label}) ትክክለኛ የPDF ቅርጸት (%PDF-) የለውም።`);
  }
}

async function buildPdfSubset(srcDoc: PDFDocument, fromIdx: number, toIdx: number): Promise<Uint8Array> {
  const subDoc = await PDFDocument.create();
  const indices: number[] = [];
  for (let i = fromIdx; i <= toIdx; i++) indices.push(i);
  const copied = await subDoc.copyPages(srcDoc, indices);
  for (const page of copied) subDoc.addPage(page);
  const bytes = await subDoc.save();
  assertValidPdfBytes(bytes, `Pages ${fromIdx + 1}-${toIdx + 1}`);
  return bytes;
}

async function splitPdfByPageRange(
  file: File,
  maxPartBytes: number,
  onProgress?: (status: string, percent: number) => void
): Promise<PreparedUploadPart[]> {
  const { base } = stripExtension(file.name);
  onProgress?.('PDF ገጾችን በማዘጋጀት ላይ...', 5);

  const srcBytes = await file.arrayBuffer();
  const srcDoc = await PDFDocument.load(srcBytes, { ignoreEncryption: true });
  const totalPages = srcDoc.getPageCount();
  if (totalPages === 0) {
    throw new Error('የተመረጠው PDF ፋይል ምንም ገጽ የለውም።');
  }

  const targetEstimateBytes =
    maxPartBytes === MAX_PART_BYTES
      ? TARGET_PDF_ESTIMATE_BYTES
      : Math.max(2048, Math.round(maxPartBytes * (TARGET_PDF_ESTIMATE_BYTES / MAX_PART_BYTES)));

  let avgBytesPerPage = Math.max(1024, file.size / totalPages);
  const parts: PreparedUploadPart[] = [];
  let startIdx = 0;

  while (startIdx < totalPages) {
    // Fast single-pass estimation: 14.2 MB / avgBytesPerPage
    const estPages = Math.max(1, Math.floor(targetEstimateBytes / avgBytesPerPage));
    let bestEnd = Math.min(totalPages - 1, startIdx + estPages - 1);

    let bestBytes = await buildPdfSubset(srcDoc, startIdx, bestEnd);

    // Only adjust downward if the single-pass saved PDF exceeds 14.5 MB
    while (bestBytes.byteLength > maxPartBytes && bestEnd > startIdx) {
      const currentPages = bestEnd - startIdx + 1;
      const actualPerPage = bestBytes.byteLength / currentPages;
      const adjustedPages = Math.max(
        1,
        Math.min(currentPages - 1, Math.floor(targetEstimateBytes / actualPerPage))
      );
      bestEnd = startIdx + adjustedPages - 1;
      bestBytes = await buildPdfSubset(srcDoc, startIdx, bestEnd);
    }

    const pagesInPart = bestEnd - startIdx + 1;
    const observedPerPage = Math.max(1024, bestBytes.byteLength / pagesInPart);
    avgBytesPerPage = Math.max(1024, avgBytesPerPage * 0.35 + observedPerPage * 0.65);

    if (bestBytes.byteLength > SPLIT_THRESHOLD_BYTES) {
      throw new Error(
        `ገጽ ${startIdx + 1} ብቻውን ከ15 MB (${(bestBytes.byteLength / 1_000_000).toFixed(1)} MB) በላይ ስለሆነ መጫን አልተቻለም።`
      );
    }

    const startPage = startIdx + 1;
    const endPage = bestEnd + 1;
    const partFilename = `${base}_Pages_${startPage}-${endPage}.pdf`;
    const partLabel = startPage === endPage ? `Page ${startPage}` : `Pages ${startPage}–${endPage}`;
    assertValidPdfBytes(bestBytes, partFilename);
    const partFile = new File([new Uint8Array(bestBytes)], partFilename, { type: 'application/pdf' });

    parts.push({
      file: partFile,
      partIndex: parts.length + 1,
      partLabel,
      partFilename,
    });

    startIdx = bestEnd + 1;
    const pct = Math.min(95, Math.round((startIdx / totalPages) * 90) + 5);
    onProgress?.(`PDF ክፍል ${parts.length} ተዘጋጅቷል (${partLabel})`, pct);
    if (startIdx < totalPages) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  return parts;
}

export async function prepareUploadParts(
  file: File,
  onProgress?: (status: string, percent: number) => void
): Promise<PreparedUploadBatch> {
  const { base, ext } = stripExtension(file.name);
  const isPdf = ext === 'pdf' || file.type === 'application/pdf';

  if (isPdf) {
    const headerBytes = new Uint8Array(await file.slice(0, 1024).arrayBuffer());
    if (!hasPdfHeader(headerBytes, true)) {
      throw new Error('የተመረጠው ፋይል ትክክለኛ PDF (%PDF-) አይደለም ወይም ተበላሽቷል።');
    }
  }

  if (file.size <= SPLIT_THRESHOLD_BYTES) {
    return {
      isSplit: false,
      groupId: null,
      parts: [
        {
          file,
          partIndex: 1,
          partLabel: null,
          partFilename: file.name,
        },
      ],
    };
  }

  const isMedia =
    file.type.startsWith('audio/') ||
    file.type.startsWith('video/') ||
    ['mp3', 'wav', 'm4a', 'ogg', 'aac', 'flac', 'mp4', 'webm', 'mov', 'mkv', 'avi'].includes(ext);

  if (isPdf) {
    const parts = await splitPdfByPageRange(file, MAX_PART_BYTES, onProgress);
    if (parts.length === 1) {
      const singleBytes = new Uint8Array(await parts[0].file.arrayBuffer());
      assertValidPdfBytes(singleBytes, file.name);
      return {
        isSplit: false,
        groupId: null,
        parts: [{ ...parts[0], partLabel: null, partFilename: file.name, file: new File([singleBytes], file.name, { type: 'application/pdf' }) }],
      };
    }
    return {
      isSplit: true,
      groupId: crypto.randomUUID(),
      parts,
    };
  }

  if (isMedia) {
    onProgress?.('የድምጽ/ቪዲዮ ፋይሉን በሰዓት ክፍሎች በመከፋፈል ላይ...', 15);
    const segments = await splitMediaFile(file, MAX_PART_BYTES);
    if (segments.length === 1) {
      return {
        isSplit: false,
        groupId: null,
        parts: [
          {
            file,
            partIndex: 1,
            partLabel: null,
            partFilename: file.name,
          },
        ],
      };
    }

    const parts: PreparedUploadPart[] = segments.map((seg, idx) => {
      const startFile = formatTimestampForFile(seg.startSec);
      const endFile = formatTimestampForFile(seg.endSec);
      const partFilename = `${base}_${startFile}-${endFile}.${seg.extension}`;
      const partLabel = `${formatTimestampLabel(seg.startSec)} – ${formatTimestampLabel(seg.endSec)}`;
      const partFile = new File([seg.blob], partFilename, { type: seg.mimeType });
      return {
        file: partFile,
        partIndex: idx + 1,
        partLabel,
        partFilename,
      };
    });

    onProgress?.(`${parts.length} የድምጽ/ቪዲዮ ክፍሎች ተዘጋጅተዋል።`, 95);
    return {
      isSplit: true,
      groupId: crypto.randomUUID(),
      parts,
    };
  }

  throw new Error('ከ15 MB በላይ የሆኑ ፋይሎችን መከፋፈል የሚቻለው ለPDF፣ Audio እና Video ፋይሎች ብቻ ነው።');
}

const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'mkv', 'avi']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'ogg', 'aac', 'flac']);

export function isVideoFile(file: File | null | undefined): boolean {
  if (!file) return false;
  const { ext } = stripExtension(file.name);
  return file.type.startsWith('video/') || VIDEO_EXTS.has(ext);
}

export function isMediaFile(file: File | null | undefined): boolean {
  if (!file) return false;
  const { ext } = stripExtension(file.name);
  return (
    file.type.startsWith('video/') ||
    file.type.startsWith('audio/') ||
    VIDEO_EXTS.has(ext) ||
    AUDIO_EXTS.has(ext)
  );
}

export async function prepareMediaTelegramParts(
  file: File,
  onProgress?: (status: string, percent: number) => void
): Promise<PreparedUploadPart[]> {
  const { base } = stripExtension(file.name);
  if (file.size <= SPLIT_THRESHOLD_BYTES) {
    return [
      {
        file,
        partIndex: 0,
        partLabel: null,
        partFilename: file.name,
      },
    ];
  }

  onProgress?.('ለTelegram ቋሚ ማከማቻ (<15 MB) በሰዓት በመቁረጥ ላይ...', 15);
  const segments = await splitMediaFile(file, MAX_PART_BYTES);
  const parts: PreparedUploadPart[] = segments.map((seg, idx) => {
    const startFile = formatTimestampForFile(seg.startSec);
    const endFile = formatTimestampForFile(seg.endSec);
    const partFilename = `${base}_${startFile}-${endFile}.${seg.extension}`;
    const partLabel = `${formatTimestampLabel(seg.startSec)} – ${formatTimestampLabel(seg.endSec)}`;
    const partFile = new File([seg.blob], partFilename, { type: seg.mimeType });
    return {
      file: partFile,
      partIndex: idx,
      partLabel,
      partFilename,
    };
  });

  onProgress?.(`ለTelegram ${parts.length} ክፍሎች (<15 MB) ተዘጋጅተዋል።`, 95);
  return parts;
}

export const prepareVideoTelegramParts = prepareMediaTelegramParts;

