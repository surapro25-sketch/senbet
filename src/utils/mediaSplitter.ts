/**
 * Container-aware client-side Audio & Video splitter.
 * Produces valid standalone playable segments under maxPartBytes (~14.5 MB)
 * named with exact start and stop timestamps.
 */

export interface MediaSegment {
  blob: Blob;
  startSec: number;
  endSec: number;
  extension: string;
  mimeType: string;
}

export function formatTimestampForFile(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) {
    return `${pad(hrs)}h${pad(mins)}m${pad(secs)}s`;
  }
  return `${pad(mins)}m${pad(secs)}s`;
}

export function formatTimestampLabel(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) {
    return `${hrs}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}

// ============================================================================
// 1. ISO BMFF (MP4 / M4A / MOV) Splitter
// ============================================================================
interface IsoBox {
  type: string;
  start: number;
  end: number;
  headerSize: number;
}

function readAscii(bytes: Uint8Array, start: number, len: number): string {
  let s = '';
  for (let i = 0; i < len; i++) s += String.fromCharCode(bytes[start + i]);
  return s;
}

function readU32(view: DataView, offset: number): number {
  return view.getUint32(offset, false);
}

function readU64(view: DataView, offset: number): number {
  const hi = view.getUint32(offset, false);
  const lo = view.getUint32(offset + 4, false);
  return hi * 4294967296 + lo;
}

function parseBoxes(bytes: Uint8Array, view: DataView, start: number, end: number): IsoBox[] {
  const boxes: IsoBox[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    const size32 = readU32(view, pos);
    const type = readAscii(bytes, pos + 4, 4);
    let headerSize = 8;
    let boxSize = size32;
    if (size32 === 1) {
      if (pos + 16 > end) break;
      boxSize = readU64(view, pos + 8);
      headerSize = 16;
    } else if (size32 === 0) {
      boxSize = end - pos;
    }
    if (boxSize < headerSize || pos + boxSize > end) break;
    boxes.push({ type, start: pos, end: pos + boxSize, headerSize });
    pos += boxSize;
  }
  return boxes;
}

function makeBox(type: string, ...parts: Uint8Array[]): Uint8Array {
  let payloadLen = 0;
  for (const p of parts) payloadLen += p.byteLength;
  const out = new Uint8Array(8 + payloadLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, 8 + payloadLen, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let offset = 8;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function makeFullBox(type: string, version: number, flags: number, ...parts: Uint8Array[]): Uint8Array {
  const header = new Uint8Array(4);
  header[0] = version & 0xff;
  header[1] = (flags >> 16) & 0xff;
  header[2] = (flags >> 8) & 0xff;
  header[3] = flags & 0xff;
  return makeBox(type, header, ...parts);
}

interface ParsedTrack {
  trackId: number;
  tkhdBytes: Uint8Array;
  mdhdBytes: Uint8Array;
  hdlrBytes: Uint8Array;
  handlerType: string;
  mediaHeaderBoxBytes: Uint8Array | null; // vmhd / smhd / nmhd / hmhd
  dinfBytes: Uint8Array | null;
  stsdBytes: Uint8Array;
  timescale: number;
  sampleOffsets: number[];
  sampleSizes: number[];
  sampleDts: number[];
  sampleDurations: number[];
  cttsVersion: number;
  sampleCtsOffsets: number[] | null;
  syncSamples: Set<number> | null; // 0-based sample indices; null means all sync
}

function parseMoovTracks(bytes: Uint8Array, view: DataView, moovBox: IsoBox) {
  const moovChildren = parseBoxes(bytes, view, moovBox.start + moovBox.headerSize, moovBox.end);
  const mvhdBox = moovChildren.find((b) => b.type === 'mvhd');
  const mvexBox = moovChildren.find((b) => b.type === 'mvex');
  if (!mvhdBox) return null;

  const mvhdPayload = mvhdBox.start + mvhdBox.headerSize;
  if (mvhdPayload + 16 > mvhdBox.end) return null;
  const mvhdVersion = bytes[mvhdPayload];
  const mvhdTimescaleOff = mvhdPayload + (mvhdVersion === 1 ? 20 : 12);
  if (mvhdTimescaleOff + 4 > mvhdBox.end) return null;
  const mvhdTimescale = readU32(view, mvhdTimescaleOff) || 1000;
  const mvhdBytes = bytes.slice(mvhdBox.start, mvhdBox.end);

  const trackTimescales = new Map<number, number>();
  const tracks: ParsedTrack[] = [];
  for (const trakBox of moovChildren.filter((b) => b.type === 'trak')) {
    const trakChildren = parseBoxes(bytes, view, trakBox.start + trakBox.headerSize, trakBox.end);
    const tkhdBox = trakChildren.find((b) => b.type === 'tkhd');
    const mdiaBox = trakChildren.find((b) => b.type === 'mdia');
    if (!tkhdBox || !mdiaBox) continue;

    const tkhdPayload = tkhdBox.start + tkhdBox.headerSize;
    let trackId = 0;
    if (tkhdPayload + 16 <= tkhdBox.end) {
      const tkhdVer = bytes[tkhdPayload];
      const idOff = tkhdPayload + (tkhdVer === 1 ? 20 : 12);
      if (idOff + 4 <= tkhdBox.end) trackId = readU32(view, idOff);
    }

    const mdiaChildren = parseBoxes(bytes, view, mdiaBox.start + mdiaBox.headerSize, mdiaBox.end);
    const mdhdBox = mdiaChildren.find((b) => b.type === 'mdhd');
    const hdlrBox = mdiaChildren.find((b) => b.type === 'hdlr');
    const minfBox = mdiaChildren.find((b) => b.type === 'minf');
    if (!mdhdBox || !hdlrBox || !minfBox) continue;

    const hdlrPayload = hdlrBox.start + hdlrBox.headerSize;
    if (hdlrPayload + 12 > hdlrBox.end) continue;
    const handlerType = readAscii(bytes, hdlrPayload + 8, 4);
    if (handlerType !== 'vide' && handlerType !== 'soun') continue;

    const mdhdPayload = mdhdBox.start + mdhdBox.headerSize;
    if (mdhdPayload + 16 > mdhdBox.end) continue;
    const mdhdVersion = bytes[mdhdPayload];
    const timescaleOff = mdhdPayload + (mdhdVersion === 1 ? 20 : 12);
    if (timescaleOff + 4 > mdhdBox.end) continue;
    const timescale = readU32(view, timescaleOff);
    if (!timescale) continue;
    if (trackId > 0) trackTimescales.set(trackId, timescale);

    const minfChildren = parseBoxes(bytes, view, minfBox.start + minfBox.headerSize, minfBox.end);
    const mediaHeaderBox = minfChildren.find((b) => ['vmhd', 'smhd', 'nmhd', 'hmhd'].includes(b.type));
    const dinfBox = minfChildren.find((b) => b.type === 'dinf');
    const stblBox = minfChildren.find((b) => b.type === 'stbl');
    if (!stblBox) continue;

    const stblChildren = parseBoxes(bytes, view, stblBox.start + stblBox.headerSize, stblBox.end);
    const stsdBox = stblChildren.find((b) => b.type === 'stsd');
    const sttsBox = stblChildren.find((b) => b.type === 'stts');
    const stscBox = stblChildren.find((b) => b.type === 'stsc');
    const stszBox = stblChildren.find((b) => b.type === 'stsz');
    const stcoBox = stblChildren.find((b) => b.type === 'stco');
    const co64Box = stblChildren.find((b) => b.type === 'co64');
    const stssBox = stblChildren.find((b) => b.type === 'stss');
    const cttsBox = stblChildren.find((b) => b.type === 'ctts');
    if (!stsdBox || !sttsBox || !stscBox || !stszBox || (!stcoBox && !co64Box)) continue;

    // Sample sizes
    const stszP = stszBox.start + stszBox.headerSize;
    if (stszP + 12 > stszBox.end) continue;
    const constSize = readU32(view, stszP + 4);
    const sampleCount = readU32(view, stszP + 8);
    if (sampleCount === 0) continue;
    if (constSize === 0 && stszP + 12 + sampleCount * 4 > stszBox.end) continue;

    const sampleSizes = new Array<number>(sampleCount);
    if (constSize > 0) {
      sampleSizes.fill(constSize);
    } else {
      for (let i = 0; i < sampleCount; i++) {
        sampleSizes[i] = readU32(view, stszP + 12 + i * 4);
      }
    }

    // Chunk offsets
    const chunkOffsets: number[] = [];
    if (stcoBox) {
      const p = stcoBox.start + stcoBox.headerSize;
      if (p + 8 > stcoBox.end) continue;
      const count = Math.min(readU32(view, p + 4), Math.floor((stcoBox.end - (p + 8)) / 4));
      for (let i = 0; i < count; i++) chunkOffsets.push(readU32(view, p + 8 + i * 4));
    } else if (co64Box) {
      const p = co64Box.start + co64Box.headerSize;
      if (p + 8 > co64Box.end) continue;
      const count = Math.min(readU32(view, p + 4), Math.floor((co64Box.end - (p + 8)) / 8));
      for (let i = 0; i < count; i++) chunkOffsets.push(readU64(view, p + 8 + i * 8));
    }

    // Sample to chunk
    const stscP = stscBox.start + stscBox.headerSize;
    if (stscP + 8 > stscBox.end) continue;
    const stscCount = Math.min(readU32(view, stscP + 4), Math.floor((stscBox.end - (stscP + 8)) / 12));
    const stscEntries: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
    for (let i = 0; i < stscCount; i++) {
      stscEntries.push({
        firstChunk: readU32(view, stscP + 8 + i * 12),
        samplesPerChunk: readU32(view, stscP + 12 + i * 12),
      });
    }

    const sampleOffsets = new Array<number>(sampleCount);
    let sIdx = 0;
    let entryIdx = 0;
    for (let c = 0; c < chunkOffsets.length && sIdx < sampleCount; c++) {
      const chunkNum = c + 1;
      while (entryIdx + 1 < stscEntries.length && stscEntries[entryIdx + 1].firstChunk <= chunkNum) {
        entryIdx++;
      }
      const spc = stscEntries[entryIdx]?.samplesPerChunk || 0;
      let offset = chunkOffsets[c];
      for (let k = 0; k < spc && sIdx < sampleCount; k++) {
        sampleOffsets[sIdx] = offset;
        offset += sampleSizes[sIdx];
        sIdx++;
      }
    }
    if (sIdx < sampleCount) continue;
    let validBounds = true;
    for (let i = 0; i < sampleCount; i++) {
      if (sampleOffsets[i] < 0 || sampleOffsets[i] + sampleSizes[i] > bytes.byteLength) {
        validBounds = false;
        break;
      }
    }
    if (!validBounds) continue;

    // Decoding timestamps
    const sttsP = sttsBox.start + sttsBox.headerSize;
    if (sttsP + 8 > sttsBox.end) continue;
    const sttsCount = Math.min(readU32(view, sttsP + 4), Math.floor((sttsBox.end - (sttsP + 8)) / 8));
    const sampleDts = new Array<number>(sampleCount);
    const sampleDurations = new Array<number>(sampleCount);
    let dts = 0;
    let dIdx = 0;
    for (let i = 0; i < sttsCount && dIdx < sampleCount; i++) {
      const cnt = readU32(view, sttsP + 8 + i * 8);
      const delta = readU32(view, sttsP + 12 + i * 8);
      for (let k = 0; k < cnt && dIdx < sampleCount; k++) {
        sampleDts[dIdx] = dts;
        sampleDurations[dIdx] = delta;
        dts += delta;
        dIdx++;
      }
    }
    while (dIdx < sampleCount) {
      sampleDts[dIdx] = dts;
      sampleDurations[dIdx] = 0;
      dIdx++;
    }

    // Composition offsets
    let cttsVersion = 0;
    let sampleCtsOffsets: number[] | null = null;
    if (cttsBox && cttsBox.start + cttsBox.headerSize + 8 <= cttsBox.end) {
      const cttsP = cttsBox.start + cttsBox.headerSize;
      cttsVersion = bytes[cttsP];
      const cttsCount = Math.min(readU32(view, cttsP + 4), Math.floor((cttsBox.end - (cttsP + 8)) / 8));
      sampleCtsOffsets = new Array<number>(sampleCount).fill(0);
      let cIdx = 0;
      for (let i = 0; i < cttsCount && cIdx < sampleCount; i++) {
        const cnt = readU32(view, cttsP + 8 + i * 8);
        const off = cttsVersion === 1 ? view.getInt32(cttsP + 12 + i * 8, false) : readU32(view, cttsP + 12 + i * 8);
        for (let k = 0; k < cnt && cIdx < sampleCount; k++) {
          sampleCtsOffsets[cIdx++] = off;
        }
      }
    }

    // Sync samples
    let syncSamples: Set<number> | null = null;
    if (stssBox && stssBox.start + stssBox.headerSize + 8 <= stssBox.end) {
      const stssP = stssBox.start + stssBox.headerSize;
      const stssCount = Math.min(readU32(view, stssP + 4), Math.floor((stssBox.end - (stssP + 8)) / 4));
      syncSamples = new Set<number>();
      for (let i = 0; i < stssCount; i++) {
        syncSamples.add(readU32(view, stssP + 8 + i * 4) - 1);
      }
    }

    tracks.push({
      trackId,
      tkhdBytes: bytes.slice(tkhdBox.start, tkhdBox.end),
      mdhdBytes: bytes.slice(mdhdBox.start, mdhdBox.end),
      hdlrBytes: bytes.slice(hdlrBox.start, hdlrBox.end),
      handlerType,
      mediaHeaderBoxBytes: mediaHeaderBox ? bytes.slice(mediaHeaderBox.start, mediaHeaderBox.end) : null,
      dinfBytes: dinfBox ? bytes.slice(dinfBox.start, dinfBox.end) : null,
      stsdBytes: bytes.slice(stsdBox.start, stsdBox.end),
      timescale,
      sampleOffsets,
      sampleSizes,
      sampleDts,
      sampleDurations,
      cttsVersion,
      sampleCtsOffsets,
      syncSamples,
    });
  }

  return { mvhdBytes, mvhdTimescale, isFragmented: Boolean(mvexBox), tracks, trackTimescales };
}

function updateBoxDuration(boxBytes: Uint8Array, durationValue: number): Uint8Array {
  const copy = new Uint8Array(boxBytes);
  const view = new DataView(copy.buffer);
  const size32 = readU32(view, 0);
  const headerSize = size32 === 1 ? 16 : 8;
  if (headerSize >= copy.byteLength) return copy;
  const version = copy[headerSize];
  const type = readAscii(copy, 4, 4);
  let durOffset: number;
  if (type === 'tkhd') {
    durOffset = headerSize + (version === 1 ? 28 : 20);
  } else {
    // mvhd or mdhd
    durOffset = headerSize + (version === 1 ? 24 : 16);
  }
  const needed = version === 1 ? 8 : 4;
  if (durOffset + needed > copy.byteLength) return copy;
  if (version === 1) {
    const hi = Math.floor(durationValue / 4294967296);
    const lo = durationValue >>> 0;
    view.setUint32(durOffset, hi, false);
    view.setUint32(durOffset + 4, lo, false);
  } else {
    view.setUint32(durOffset, Math.min(0xffffffff, Math.max(0, Math.round(durationValue))), false);
  }
  return copy;
}

function buildIsoSegment(
  ftypBytes: Uint8Array,
  mvhdBytes: Uint8Array,
  mvhdTimescale: number,
  tracks: ParsedTrack[],
  sourceBytes: Uint8Array,
  trackSampleIndices: number[][],
  durationSec: number
): Uint8Array {
  const buildMoov = (chunkOffsetsPerTrack: number[]) => {
    const updatedMvhd = updateBoxDuration(mvhdBytes, Math.round(durationSec * mvhdTimescale));
    const trakBoxes: Uint8Array[] = [];

    for (let t = 0; t < tracks.length; t++) {
      const tr = tracks[t];
      const indices = trackSampleIndices[t];
      if (!indices.length) continue;

      let totalTrackDur = 0;
      const sttsRuns: Array<[number, number]> = [];
      for (const idx of indices) {
        const d = tr.sampleDurations[idx];
        totalTrackDur += d;
        if (sttsRuns.length && sttsRuns[sttsRuns.length - 1][1] === d) {
          sttsRuns[sttsRuns.length - 1][0]++;
        } else {
          sttsRuns.push([1, d]);
        }
      }

      const sttsData = new Uint8Array(4 + sttsRuns.length * 8);
      const sttsView = new DataView(sttsData.buffer);
      sttsView.setUint32(0, sttsRuns.length, false);
      sttsRuns.forEach(([cnt, delta], i) => {
        sttsView.setUint32(4 + i * 8, cnt, false);
        sttsView.setUint32(8 + i * 8, delta, false);
      });
      const sttsBox = makeFullBox('stts', 0, 0, sttsData);

      let cttsBox: Uint8Array | null = null;
      if (tr.sampleCtsOffsets) {
        const cttsRuns: Array<[number, number]> = [];
        for (const idx of indices) {
          const off = tr.sampleCtsOffsets[idx];
          if (cttsRuns.length && cttsRuns[cttsRuns.length - 1][1] === off) {
            cttsRuns[cttsRuns.length - 1][0]++;
          } else {
            cttsRuns.push([1, off]);
          }
        }
        const cttsData = new Uint8Array(4 + cttsRuns.length * 8);
        const cttsView = new DataView(cttsData.buffer);
        cttsView.setUint32(0, cttsRuns.length, false);
        cttsRuns.forEach(([cnt, off], i) => {
          cttsView.setUint32(4 + i * 8, cnt, false);
          if (tr.cttsVersion === 1) cttsView.setInt32(8 + i * 8, off, false);
          else cttsView.setUint32(8 + i * 8, off >>> 0, false);
        });
        cttsBox = makeFullBox('ctts', tr.cttsVersion, 0, cttsData);
      }

      // stsc: 1 chunk holding all samples for this track
      const stscData = new Uint8Array(16);
      const stscView = new DataView(stscData.buffer);
      stscView.setUint32(0, 1, false);
      stscView.setUint32(4, 1, false);
      stscView.setUint32(8, indices.length, false);
      stscView.setUint32(12, 1, false);
      const stscBox = makeFullBox('stsc', 0, 0, stscData);

      // stsz
      const stszData = new Uint8Array(8 + indices.length * 4);
      const stszView = new DataView(stszData.buffer);
      stszView.setUint32(0, 0, false);
      stszView.setUint32(4, indices.length, false);
      indices.forEach((idx, i) => {
        stszView.setUint32(8 + i * 4, tr.sampleSizes[idx], false);
      });
      const stszBox = makeFullBox('stsz', 0, 0, stszData);

      // stco
      const stcoData = new Uint8Array(8);
      const stcoView = new DataView(stcoData.buffer);
      stcoView.setUint32(0, 1, false);
      stcoView.setUint32(4, chunkOffsetsPerTrack[t] >>> 0, false);
      const stcoBox = makeFullBox('stco', 0, 0, stcoData);

      // stss (if present)
      let stssBox: Uint8Array | null = null;
      if (tr.syncSamples) {
        const localSync: number[] = [];
        indices.forEach((origIdx, localIdx) => {
          if (tr.syncSamples!.has(origIdx)) localSync.push(localIdx + 1);
        });
        if (localSync.length > 0 && localSync.length < indices.length) {
          const stssData = new Uint8Array(4 + localSync.length * 4);
          const stssView = new DataView(stssData.buffer);
          stssView.setUint32(0, localSync.length, false);
          localSync.forEach((s, i) => stssView.setUint32(4 + i * 4, s, false));
          stssBox = makeFullBox('stss', 0, 0, stssData);
        }
      }

      const stblParts = [tr.stsdBytes, sttsBox, ...(cttsBox ? [cttsBox] : []), stscBox, stszBox, stcoBox, ...(stssBox ? [stssBox] : [])];
      const stblBox = makeBox('stbl', ...stblParts);
      const minfParts = [
        ...(tr.mediaHeaderBoxBytes ? [tr.mediaHeaderBoxBytes] : []),
        ...(tr.dinfBytes ? [tr.dinfBytes] : []),
        stblBox,
      ];
      const minfBox = makeBox('minf', ...minfParts);
      const updatedMdhd = updateBoxDuration(tr.mdhdBytes, totalTrackDur);
      const mdiaBox = makeBox('mdia', updatedMdhd, tr.hdlrBytes, minfBox);
      const updatedTkhd = updateBoxDuration(tr.tkhdBytes, Math.round(durationSec * mvhdTimescale));
      trakBoxes.push(makeBox('trak', updatedTkhd, mdiaBox));
    }

    return makeBox('moov', updatedMvhd, ...trakBoxes);
  };

  // Pass 1: measure moov size with placeholder offsets
  const dummyMoov = buildMoov(new Array(tracks.length).fill(0));
  const mdatPayloadStart = ftypBytes.byteLength + dummyMoov.byteLength + 8;

  let mdatBytesTotal = 0;
  const realOffsets: number[] = [];
  for (let t = 0; t < tracks.length; t++) {
    realOffsets.push(mdatPayloadStart + mdatBytesTotal);
    for (const idx of trackSampleIndices[t]) {
      mdatBytesTotal += tracks[t].sampleSizes[idx];
    }
  }

  // Pass 2: build moov with real offsets
  const finalMoov = buildMoov(realOffsets);
  const mdatHeader = new Uint8Array(8);
  const mdatView = new DataView(mdatHeader.buffer);
  mdatView.setUint32(0, 8 + mdatBytesTotal, false);
  mdatHeader[4] = 'm'.charCodeAt(0);
  mdatHeader[5] = 'd'.charCodeAt(0);
  mdatHeader[6] = 'a'.charCodeAt(0);
  mdatHeader[7] = 't'.charCodeAt(0);

  const output = new Uint8Array(ftypBytes.byteLength + finalMoov.byteLength + 8 + mdatBytesTotal);
  let pos = 0;
  output.set(ftypBytes, pos);
  pos += ftypBytes.byteLength;
  output.set(finalMoov, pos);
  pos += finalMoov.byteLength;
  output.set(mdatHeader, pos);
  pos += 8;

  for (let t = 0; t < tracks.length; t++) {
    const tr = tracks[t];
    for (const idx of trackSampleIndices[t]) {
      const start = tr.sampleOffsets[idx];
      const len = tr.sampleSizes[idx];
      output.set(sourceBytes.subarray(start, start + len), pos);
      pos += len;
    }
  }

  return output;
}

function estimateMoofDurationSec(
  bytes: Uint8Array,
  view: DataView,
  moofBox: IsoBox,
  trackTimescales: Map<number, number>
): number {
  const children = parseBoxes(bytes, view, moofBox.start + moofBox.headerSize, moofBox.end);
  for (const traf of children) {
    if (traf.type !== 'traf') continue;
    const trafChildren = parseBoxes(bytes, view, traf.start + traf.headerSize, traf.end);
    const tfhd = trafChildren.find((b) => b.type === 'tfhd');
    let trackId = 0;
    let defaultSampleDuration = 0;
    if (tfhd && tfhd.start + tfhd.headerSize + 8 <= tfhd.end) {
      const p = tfhd.start + tfhd.headerSize;
      const flags = (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3];
      trackId = readU32(view, p + 4);
      let cursor = p + 8;
      if (flags & 0x000001) cursor += 8; // base_data_offset
      if (flags & 0x000002) cursor += 4; // sample_description_index
      if ((flags & 0x000008) && cursor + 4 <= tfhd.end) {
        defaultSampleDuration = readU32(view, cursor);
      }
    }
    const timescale = trackTimescales.get(trackId) || 90000;
    let totalDurTicks = 0;
    for (const trun of trafChildren.filter((b) => b.type === 'trun')) {
      const p = trun.start + trun.headerSize;
      if (p + 8 > trun.end) continue;
      const flags = (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3];
      const sampleCount = readU32(view, p + 4);
      let cursor = p + 8;
      if (flags & 0x000001) cursor += 4; // data_offset
      if (flags & 0x000004) cursor += 4; // first_sample_flags
      const hasDur = Boolean(flags & 0x000100);
      const hasSize = Boolean(flags & 0x000200);
      const hasFlags = Boolean(flags & 0x000400);
      const hasCts = Boolean(flags & 0x000800);
      const entryStride = (hasDur ? 4 : 0) + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCts ? 4 : 0);
      if (hasDur && entryStride > 0) {
        for (let i = 0; i < sampleCount && cursor + entryStride <= trun.end; i++) {
          totalDurTicks += readU32(view, cursor);
          cursor += entryStride;
        }
      } else if (defaultSampleDuration > 0) {
        totalDurTicks += sampleCount * defaultSampleDuration;
      }
    }
    if (totalDurTicks > 0 && timescale > 0) {
      return totalDurTicks / timescale;
    }
  }
  return 0;
}

function splitIsoBmff(
  bytes: Uint8Array,
  maxPartBytes: number,
  extension: string,
  mimeType: string
): MediaSegment[] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const topBoxes = parseBoxes(bytes, view, 0, bytes.byteLength);
  const ftypBox = topBoxes.find((b) => b.type === 'ftyp');
  const moovBox = topBoxes.find((b) => b.type === 'moov');
  if (!moovBox) return null;

  const ftypBytes = ftypBox
    ? bytes.slice(ftypBox.start, ftypBox.end)
    : makeBox('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d]));

  const parsed = parseMoovTracks(bytes, view, moovBox);
  if (!parsed) return null;

  // Fragmented MP4 (fMP4): group (moof + ... + mdat) units even when sidx/free boxes sit in between
  if (parsed.isFragmented) {
    const initBytes = new Uint8Array(ftypBytes.byteLength + (moovBox.end - moovBox.start));
    initBytes.set(ftypBytes, 0);
    initBytes.set(bytes.subarray(moovBox.start, moovBox.end), ftypBytes.byteLength);

    const fragments: Array<{ start: number; end: number; durSec: number }> = [];
    for (let i = 0; i < topBoxes.length; i++) {
      if (topBoxes[i].type === 'moof') {
        let mdatIdx = -1;
        for (let j = i + 1; j < topBoxes.length; j++) {
          if (topBoxes[j].type === 'moof') break;
          if (topBoxes[j].type === 'mdat') {
            mdatIdx = j;
            break;
          }
        }
        if (mdatIdx >= 0) {
          const durSec = estimateMoofDurationSec(bytes, view, topBoxes[i], parsed.trackTimescales);
          fragments.push({ start: topBoxes[i].start, end: topBoxes[mdatIdx].end, durSec });
          i = mdatIdx;
        }
      }
    }

    if (fragments.length > 0) {
      const groups: Array<{ startIdx: number; endIdx: number }> = [];
      let gStart = 0;
      while (gStart < fragments.length) {
        let acc = initBytes.byteLength;
        let gEnd = gStart;
        while (gEnd < fragments.length) {
          const fragSize = fragments[gEnd].end - fragments[gEnd].start;
          if (acc + fragSize > maxPartBytes && gEnd > gStart) break;
          acc += fragSize;
          gEnd++;
        }
        groups.push({ startIdx: gStart, endIdx: gEnd - 1 });
        gStart = gEnd;
      }

      const segs: MediaSegment[] = [];
      let prevTime = 0;
      for (let g = 0; g < groups.length; g++) {
        const { startIdx, endIdx } = groups[g];
        let bodyLen = 0;
        let knownDur = 0;
        for (let k = startIdx; k <= endIdx; k++) {
          bodyLen += fragments[k].end - fragments[k].start;
          knownDur += fragments[k].durSec;
        }
        const totalSize = initBytes.byteLength + bodyLen;
        if (totalSize <= maxPartBytes) {
          const out = new Uint8Array(totalSize);
          out.set(initBytes, 0);
          let p = initBytes.byteLength;
          for (let k = startIdx; k <= endIdx; k++) {
            out.set(bytes.subarray(fragments[k].start, fragments[k].end), p);
            p += fragments[k].end - fragments[k].start;
          }
          const segSec = knownDur > 0 ? knownDur : Math.max(1, (endIdx - startIdx + 1) * 2);
          segs.push({
            blob: new Blob([out], { type: mimeType }),
            startSec: prevTime,
            endSec: prevTime + segSec,
            extension,
            mimeType,
          });
          prevTime += segSec;
        }
      }
      if (segs.length === groups.length && segs.length > 0) {
        return segs;
      }
    }
  }

  if (parsed.tracks.length === 0) return null;

  const { mvhdBytes, mvhdTimescale, tracks } = parsed;
  const primary = tracks.find((t) => t.handlerType === 'vide') || tracks[0];
  const primaryTotalDurSec =
    primary.sampleDts.length > 0
      ? (primary.sampleDts[primary.sampleDts.length - 1] + primary.sampleDurations[primary.sampleDurations.length - 1]) /
        primary.timescale
      : 0;
  if (primaryTotalDurSec <= 0) return null;

  // Determine strictly increasing candidate split timestamps (in seconds)
  const splitPoints: number[] = [];
  const pushSplitPoint = (t: number) => {
    if (!Number.isFinite(t) || t < 0) return;
    if (splitPoints.length === 0 || t > splitPoints[splitPoints.length - 1] + 0.0005) {
      splitPoints.push(t);
    }
  };

  if (primary.handlerType === 'vide' && primary.syncSamples && primary.syncSamples.size > 1) {
    const sortedSync = Array.from(primary.syncSamples).sort((a, b) => a - b);
    for (const s of sortedSync) {
      if (s >= 0 && s < primary.sampleDts.length) {
        pushSplitPoint(primary.sampleDts[s] / primary.timescale);
      }
    }
  } else {
    // Audio-only or all-sync: step roughly every 0.5s using sample boundaries
    let lastT = -1;
    for (let i = 0; i < primary.sampleDts.length; i++) {
      const t = primary.sampleDts[i] / primary.timescale;
      if (lastT < 0 || t - lastT >= 0.5) {
        pushSplitPoint(t);
        lastT = t;
      }
    }
  }
  if (splitPoints.length === 0 || splitPoints[0] > 0.01) {
    splitPoints.unshift(0);
  }
  const endSentinel = primaryTotalDurSec + 0.001;
  if (endSentinel > splitPoints[splitPoints.length - 1] + 0.0005) {
    splitPoints.push(endSentinel);
  }

  // Exact static moov + ftyp header size budget across all tracks
  let staticContainerBytes = ftypBytes.byteLength + mvhdBytes.byteLength + 128;
  for (const tr of tracks) {
    staticContainerBytes +=
      tr.tkhdBytes.byteLength +
      tr.mdhdBytes.byteLength +
      tr.hdlrBytes.byteLength +
      (tr.mediaHeaderBoxBytes?.byteLength || 0) +
      (tr.dinfBytes?.byteLength || 0) +
      tr.stsdBytes.byteLength +
      256;
  }

  // Precompute sample times in seconds for each track
  const trackTimesSec = tracks.map((tr) => tr.sampleDts.map((dts) => dts / tr.timescale));
  const trackNextPtr = tracks.map(() => 0);

  const collectTrackRanges = (tStart: number, tEnd: number, isLast: boolean) => {
    const perTrack: number[][] = tracks.map(() => []);
    let mediaBytes = 0;
    let tableOverheadBytes = 0;
    for (let t = 0; t < tracks.length; t++) {
      const times = trackTimesSec[t];
      const sizes = tracks[t].sampleSizes;
      let idx = trackNextPtr[t];
      while (idx < times.length && (isLast || times[idx] < tEnd - 0.0005)) {
        if (times[idx] >= tStart - 0.0005) {
          perTrack[t].push(idx);
          mediaBytes += sizes[idx];
          tableOverheadBytes += 16; // stsz + stts/ctts + stss upper bound
        }
        idx++;
      }
    }
    const estimatedTotal = staticContainerBytes + tableOverheadBytes + mediaBytes;
    return { perTrack, estimatedTotal };
  };

  const segments: MediaSegment[] = [];
  let pointIdx = 0;

  while (pointIdx < splitPoints.length - 1) {
    const segStart = splitPoints[pointIdx];
    let bestEndPointIdx = pointIdx + 1;

    for (let probe = pointIdx + 1; probe < splitPoints.length; probe++) {
      const isLast = probe === splitPoints.length - 1;
      const { estimatedTotal } = collectTrackRanges(segStart, splitPoints[probe], isLast);
      if (estimatedTotal <= maxPartBytes) {
        bestEndPointIdx = probe;
      } else {
        break;
      }
    }

    const savedPtrs = trackNextPtr.slice();
    let isLast = bestEndPointIdx === splitPoints.length - 1;
    let segEnd = isLast ? primaryTotalDurSec : splitPoints[bestEndPointIdx];
    let { perTrack } = collectTrackRanges(segStart, splitPoints[bestEndPointIdx], isLast);

    if (perTrack.every((arr) => arr.length === 0)) {
      pointIdx = bestEndPointIdx;
      continue;
    }

    let segBytes = buildIsoSegment(
      ftypBytes,
      mvhdBytes,
      mvhdTimescale,
      tracks,
      bytes,
      perTrack,
      Math.max(0.1, segEnd - segStart)
    );

    // Strictly guarantee segBytes <= maxPartBytes by backing up candidate split point if metadata pushed over budget
    while (segBytes.byteLength > maxPartBytes && bestEndPointIdx > pointIdx + 1) {
      bestEndPointIdx -= 1;
      isLast = bestEndPointIdx === splitPoints.length - 1;
      segEnd = isLast ? primaryTotalDurSec : splitPoints[bestEndPointIdx];
      perTrack = collectTrackRanges(segStart, splitPoints[bestEndPointIdx], isLast).perTrack;
      if (perTrack.every((arr) => arr.length === 0)) break;
      segBytes = buildIsoSegment(
        ftypBytes,
        mvhdBytes,
        mvhdTimescale,
        tracks,
        bytes,
        perTrack,
        Math.max(0.1, segEnd - segStart)
      );
    }

    // If a single keyframe interval itself exceeds maxPartBytes, subdivide it at sample boundaries so <15 MB is always satisfied
    if (segBytes.byteLength > maxPartBytes && bestEndPointIdx === pointIdx + 1) {
      const pTimes = trackTimesSec[tracks.indexOf(primary)];
      const intervalEnd = splitPoints[bestEndPointIdx];
      const candidates: number[] = [];
      let prevPt = segStart;
      for (let i = 0; i < pTimes.length; i++) {
        const pt = pTimes[i];
        if (pt > prevPt + 0.0005 && pt < intervalEnd - 0.0005) {
          candidates.push(pt);
          prevPt = pt;
        }
      }
      const stride = candidates.length > 128 ? Math.ceil(candidates.length / 128) : 1;
      const finePoints: number[] = [];
      for (let i = stride - 1; i < candidates.length; i += stride) {
        finePoints.push(candidates[i]);
      }
      if (finePoints.length > 0) {
        splitPoints.splice(pointIdx + 1, 0, ...finePoints);
        for (let t = 0; t < tracks.length; t++) trackNextPtr[t] = savedPtrs[t];
        continue;
      }
    }

    if (segBytes.byteLength > maxPartBytes) {
      throw new Error(
        `የቪዲዮው አንድ ክፍል (${formatTimestampLabel(segStart)}–${formatTimestampLabel(segEnd)}) ከ${(maxPartBytes / 1_000_000).toFixed(1)} MB በላይ ነው።`
      );
    }

    for (let t = 0; t < tracks.length; t++) {
      if (perTrack[t].length > 0) {
        trackNextPtr[t] = perTrack[t][perTrack[t].length - 1] + 1;
      }
    }

    segments.push({
      blob: new Blob([segBytes.slice()], { type: mimeType }),
      startSec: segStart,
      endSec: segEnd,
      extension,
      mimeType,
    });

    pointIdx = bestEndPointIdx;
  }

  return segments.length > 0 ? segments : null;
}

// ============================================================================
// 2. MP3 (MPEG Audio Frame) Splitter
// ============================================================================
const MP3_BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MP3_BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MP3_BITRATES_V1_L2 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0];
const MP3_BITRATES_V1_L1 = [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0];
const MP3_BITRATES_V2_L1 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0];
const MP3_SAMPLERATES: Record<number, number[]> = {
  3: [44100, 48000, 32000], // MPEG 1
  2: [22050, 24000, 16000], // MPEG 2
  0: [11025, 12000, 8000],  // MPEG 2.5
};

function parseMp3FrameHeader(bytes: Uint8Array, offset: number): { frameLen: number; durSec: number } | null {
  if (offset + 4 > bytes.length) return null;
  if (bytes[offset] !== 0xff || (bytes[offset + 1] & 0xe0) !== 0xe0) return null;

  const versionBits = (bytes[offset + 1] >> 3) & 0x03;
  const layerBits = (bytes[offset + 1] >> 1) & 0x03;
  const bitrateIdx = (bytes[offset + 2] >> 4) & 0x0f;
  const sampleIdx = (bytes[offset + 2] >> 2) & 0x03;
  const padding = (bytes[offset + 2] >> 1) & 0x01;

  if (versionBits === 1 || layerBits === 0 || bitrateIdx === 0 || bitrateIdx === 15 || sampleIdx === 3) {
    return null;
  }

  const sampleRate = MP3_SAMPLERATES[versionBits]?.[sampleIdx];
  if (!sampleRate) return null;

  const isV1 = versionBits === 3;
  let bitrateKbps = 0;
  let samplesPerFrame = 1152;
  let frameLen = 0;

  if (layerBits === 3) {
    // Layer I
    bitrateKbps = (isV1 ? MP3_BITRATES_V1_L1 : MP3_BITRATES_V2_L1)[bitrateIdx];
    samplesPerFrame = 384;
    frameLen = Math.floor(((12 * bitrateKbps * 1000) / sampleRate + padding) * 4);
  } else if (layerBits === 2) {
    // Layer II
    bitrateKbps = (isV1 ? MP3_BITRATES_V1_L2 : MP3_BITRATES_V2_L3)[bitrateIdx];
    samplesPerFrame = 1152;
    frameLen = Math.floor((144 * bitrateKbps * 1000) / sampleRate + padding);
  } else {
    // Layer III
    bitrateKbps = (isV1 ? MP3_BITRATES_V1_L3 : MP3_BITRATES_V2_L3)[bitrateIdx];
    samplesPerFrame = isV1 ? 1152 : 576;
    const coef = isV1 ? 144 : 72;
    frameLen = Math.floor((coef * bitrateKbps * 1000) / sampleRate + padding);
  }

  if (!bitrateKbps || frameLen < 4 || offset + frameLen > bytes.length) return null;
  return { frameLen, durSec: samplesPerFrame / sampleRate };
}

function splitMp3ByFrames(bytes: Uint8Array, maxPartBytes: number, mimeType: string): MediaSegment[] | null {
  let pos = 0;
  // Skip ID3v2 tag if present
  if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    const tagSize =
      ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
    pos = Math.min(bytes.length, 10 + tagSize);
  }

  // Strip trailing ID3v1 tag if present
  let endLimit = bytes.length;
  if (endLimit >= 128 && readAscii(bytes, endLimit - 128, 3) === 'TAG') {
    endLimit -= 128;
  }

  const frames: Array<{ offset: number; len: number; durSec: number }> = [];
  while (pos + 4 <= endLimit) {
    const info = parseMp3FrameHeader(bytes, pos);
    if (info && pos + info.frameLen <= endLimit) {
      // Confirm sync of next frame (or end of stream)
      if (pos + info.frameLen === endLimit || parseMp3FrameHeader(bytes, pos + info.frameLen) !== null) {
        frames.push({ offset: pos, len: info.frameLen, durSec: info.durSec });
        pos += info.frameLen;
        continue;
      }
    }
    pos++;
  }

  if (frames.length < 10) return null;

  const segments: MediaSegment[] = [];
  let idx = 0;
  let elapsed = 0;
  while (idx < frames.length) {
    const segStart = elapsed;
    const firstByte = frames[idx].offset;
    let lastByte = firstByte;
    let segSize = 0;
    while (idx < frames.length) {
      const f = frames[idx];
      if (segSize + f.len > maxPartBytes && segSize > 0) break;
      segSize += f.len;
      lastByte = f.offset + f.len;
      elapsed += f.durSec;
      idx++;
    }
    const slice = bytes.slice(firstByte, lastByte);
    segments.push({
      blob: new Blob([slice], { type: mimeType || 'audio/mpeg' }),
      startSec: segStart,
      endSec: elapsed,
      extension: 'mp3',
      mimeType: mimeType || 'audio/mpeg',
    });
  }
  return segments;
}

// ============================================================================
// 3. WAV (RIFF PCM) Splitter
// ============================================================================
function splitWavByBytes(bytes: Uint8Array, maxPartBytes: number, mimeType: string): MediaSegment[] | null {
  if (bytes.length < 44 || readAscii(bytes, 0, 4) !== 'RIFF' || readAscii(bytes, 8, 4) !== 'WAVE') {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 12;
  let fmtChunk: Uint8Array | null = null;
  let byteRate = 0;
  let blockAlign = 1;
  let dataStart = -1;
  let dataLen = 0;

  while (pos + 8 <= bytes.length) {
    const id = readAscii(bytes, pos, 4);
    const size = view.getUint32(pos + 4, true);
    if (id === 'fmt ') {
      fmtChunk = bytes.slice(pos, pos + 8 + size);
      byteRate = view.getUint32(pos + 16, true);
      blockAlign = Math.max(1, view.getUint16(pos + 20, true));
    } else if (id === 'data') {
      dataStart = pos + 8;
      dataLen = Math.min(size, bytes.length - dataStart);
      break;
    }
    pos += 8 + size + (size % 2);
  }

  if (!fmtChunk || !byteRate || dataStart < 0 || dataLen <= 0) return null;

  const headerOverhead = 12 + fmtChunk.byteLength + 8;
  const maxPayload = Math.floor((maxPartBytes - headerOverhead) / blockAlign) * blockAlign;
  if (maxPayload <= 0) return null;

  const segments: MediaSegment[] = [];
  let offset = 0;
  while (offset < dataLen) {
    const len = Math.min(maxPayload, dataLen - offset);
    const out = new Uint8Array(headerOverhead + len);
    const outView = new DataView(out.buffer);
    // RIFF header
    out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    outView.setUint32(4, headerOverhead - 8 + len, true);
    out.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
    out.set(fmtChunk, 12);
    const dOff = 12 + fmtChunk.byteLength;
    out.set([0x64, 0x61, 0x74, 0x61], dOff); // data
    outView.setUint32(dOff + 4, len, true);
    out.set(bytes.subarray(dataStart + offset, dataStart + offset + len), headerOverhead);

    segments.push({
      blob: new Blob([out], { type: mimeType || 'audio/wav' }),
      startSec: offset / byteRate,
      endSec: (offset + len) / byteRate,
      extension: 'wav',
      mimeType: mimeType || 'audio/wav',
    });
    offset += len;
  }
  return segments;
}

// ============================================================================
// 4. AAC (ADTS) Splitter
// ============================================================================
const ADTS_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function splitAdtsByFrames(bytes: Uint8Array, maxPartBytes: number, mimeType: string): MediaSegment[] | null {
  const frames: Array<{ offset: number; len: number; durSec: number }> = [];
  let pos = 0;
  while (pos + 7 <= bytes.length) {
    if (bytes[pos] === 0xff && (bytes[pos + 1] & 0xf0) === 0xf0) {
      const sampleIdx = (bytes[pos + 2] >> 2) & 0x0f;
      const sampleRate = ADTS_SAMPLE_RATES[sampleIdx];
      const frameLen = ((bytes[pos + 3] & 0x03) << 11) | (bytes[pos + 4] << 3) | ((bytes[pos + 5] >> 5) & 0x07);
      if (sampleRate && frameLen >= 7 && pos + frameLen <= bytes.length) {
        frames.push({ offset: pos, len: frameLen, durSec: 1024 / sampleRate });
        pos += frameLen;
        continue;
      }
    }
    pos++;
  }
  if (frames.length < 10) return null;

  const segments: MediaSegment[] = [];
  let idx = 0;
  let elapsed = 0;
  while (idx < frames.length) {
    const startSec = elapsed;
    const first = frames[idx].offset;
    let last = first;
    let size = 0;
    while (idx < frames.length) {
      const f = frames[idx];
      if (size + f.len > maxPartBytes && size > 0) break;
      size += f.len;
      last = f.offset + f.len;
      elapsed += f.durSec;
      idx++;
    }
    segments.push({
      blob: new Blob([bytes.slice(first, last)], { type: mimeType || 'audio/aac' }),
      startSec,
      endSec: elapsed,
      extension: 'aac',
      mimeType: mimeType || 'audio/aac',
    });
  }
  return segments;
}

// ============================================================================
// 5. OGG (Vorbis / Opus) Splitter
// ============================================================================
function splitOggByPages(bytes: Uint8Array, maxPartBytes: number, mimeType: string): MediaSegment[] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pages: Array<{ start: number; end: number; granule: number; headerType: number }> = [];
  let pos = 0;
  let sampleRate = 48000;

  while (pos + 27 <= bytes.length) {
    if (readAscii(bytes, pos, 4) !== 'OggS') break;
    const headerType = bytes[pos + 5];
    const granuleLo = view.getUint32(pos + 6, true);
    const granuleHi = view.getInt32(pos + 10, true);
    const granule = granuleHi < 0 ? 0 : granuleHi * 4294967296 + granuleLo;
    const segCount = bytes[pos + 26];
    if (pos + 27 + segCount > bytes.length) break;
    let bodyLen = 0;
    for (let i = 0; i < segCount; i++) bodyLen += bytes[pos + 27 + i];
    const end = pos + 27 + segCount + bodyLen;
    if (end > bytes.length) break;

    if (pages.length === 0) {
      const bodyStart = pos + 27 + segCount;
      if (bodyLen >= 16 && readAscii(bytes, bodyStart + 1, 6) === 'vorbis') {
        sampleRate = view.getUint32(bodyStart + 12, true) || 44100;
      } else if (bodyLen >= 19 && readAscii(bytes, bodyStart, 8) === 'OpusHead') {
        sampleRate = 48000;
      }
    }

    pages.push({ start: pos, end, granule, headerType });
    pos = end;
  }

  if (pages.length < 4) return null;
  const headerPages = pages.filter((p) => p.granule === 0);
  const dataPages = pages.filter((p) => p.granule > 0);
  if (!headerPages.length || !dataPages.length) return null;

  let headerLen = 0;
  for (const hp of headerPages) headerLen += hp.end - hp.start;
  const headerBytes = new Uint8Array(headerLen);
  let hpOff = 0;
  for (const hp of headerPages) {
    headerBytes.set(bytes.subarray(hp.start, hp.end), hpOff);
    hpOff += hp.end - hp.start;
  }

  const segments: MediaSegment[] = [];
  let idx = 0;
  let prevSec = 0;
  while (idx < dataPages.length) {
    const startSec = prevSec;
    const startIdx = idx;
    let acc = headerBytes.byteLength;
    while (idx < dataPages.length) {
      const len = dataPages[idx].end - dataPages[idx].start;
      if (acc + len > maxPartBytes && idx > startIdx) break;
      acc += len;
      idx++;
    }
    const lastPage = dataPages[idx - 1];
    const endSec = Math.max(startSec + 1, lastPage.granule / sampleRate);
    const out = new Uint8Array(acc);
    out.set(headerBytes, 0);
    let p = headerBytes.byteLength;
    for (let k = startIdx; k < idx; k++) {
      const slice = bytes.subarray(dataPages[k].start, dataPages[k].end);
      out.set(slice, p);
      p += slice.byteLength;
    }
    segments.push({
      blob: new Blob([out], { type: mimeType || 'audio/ogg' }),
      startSec,
      endSec,
      extension: 'ogg',
      mimeType: mimeType || 'audio/ogg',
    });
    prevSec = endSec;
  }
  return segments;
}

// ============================================================================
// 6. WebM / MKV (EBML Cluster) Splitter
// ============================================================================
function readEbmlId(bytes: Uint8Array, pos: number): { id: number; len: number } | null {
  if (pos >= bytes.length) return null;
  const first = bytes[pos];
  let len = 1;
  let mask = 0x80;
  while (len <= 4 && (first & mask) === 0) {
    mask >>= 1;
    len++;
  }
  if (len > 4 || pos + len > bytes.length) return null;
  let id = 0;
  for (let i = 0; i < len; i++) id = id * 256 + bytes[pos + i];
  return { id, len };
}

function readEbmlSize(bytes: Uint8Array, pos: number): { size: number; len: number; unknown: boolean } | null {
  if (pos >= bytes.length) return null;
  const first = bytes[pos];
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len++;
  }
  if (len > 8 || pos + len > bytes.length) return null;
  let size = first & (mask - 1);
  let allOnes = size === mask - 1;
  for (let i = 1; i < len; i++) {
    const b = bytes[pos + i];
    if (b !== 0xff) allOnes = false;
    size = size * 256 + b;
  }
  return { size, len, unknown: allOnes };
}

function splitEbmlByClusters(
  bytes: Uint8Array,
  maxPartBytes: number,
  extension: string,
  mimeType: string
): MediaSegment[] | null {
  const ebmlId = readEbmlId(bytes, 0);
  if (!ebmlId || ebmlId.id !== 0x1a45dfa3) return null;
  const ebmlSize = readEbmlSize(bytes, ebmlId.len);
  if (!ebmlSize) return null;
  const ebmlEnd = ebmlId.len + ebmlSize.len + ebmlSize.size;

  const segId = readEbmlId(bytes, ebmlEnd);
  if (!segId || segId.id !== 0x18538067) return null;
  const segSize = readEbmlSize(bytes, segId.len + ebmlEnd);
  if (!segSize) return null;
  const segPayloadStart = ebmlEnd + segId.len + segSize.len;
  const segEnd = segSize.unknown ? bytes.length : Math.min(bytes.length, segPayloadStart + segSize.size);

  let pos = segPayloadStart;
  let timecodeScale = 1_000_000; // ns
  const headerChunks: Uint8Array[] = [];
  const clusters: Array<{ start: number; end: number; timeSec: number }> = [];

  while (pos < segEnd) {
    const elId = readEbmlId(bytes, pos);
    if (!elId) break;
    const elSize = readEbmlSize(bytes, pos + elId.len);
    if (!elSize) break;
    const elStart = pos;
    const payloadStart = pos + elId.len + elSize.len;
    const elEnd = elSize.unknown ? segEnd : Math.min(segEnd, payloadStart + elSize.size);

    if (elId.id === 0x1549a966) {
      // Info
      headerChunks.push(bytes.subarray(elStart, elEnd));
      let ip = payloadStart;
      while (ip < elEnd) {
        const cid = readEbmlId(bytes, ip);
        if (!cid) break;
        const cs = readEbmlSize(bytes, ip + cid.len);
        if (!cs) break;
        const cp = ip + cid.len + cs.len;
        if (cid.id === 0x2ad7b1 && cs.size <= 8) {
          let val = 0;
          for (let i = 0; i < cs.size; i++) val = val * 256 + bytes[cp + i];
          if (val > 0) timecodeScale = val;
        }
        ip = cp + cs.size;
      }
    } else if (elId.id === 0x1654ae6b) {
      // Tracks
      headerChunks.push(bytes.subarray(elStart, elEnd));
    } else if (elId.id === 0x1f43b675) {
      // Cluster
      let clusterTimeSec = clusters.length ? clusters[clusters.length - 1].timeSec : 0;
      let cp = payloadStart;
      while (cp < Math.min(elEnd, payloadStart + 64)) {
        const cid = readEbmlId(bytes, cp);
        if (!cid) break;
        const cs = readEbmlSize(bytes, cp + cid.len);
        if (!cs) break;
        const cPayload = cp + cid.len + cs.len;
        if (cid.id === 0xe7 && cs.size <= 8) {
          let tc = 0;
          for (let i = 0; i < cs.size; i++) tc = tc * 256 + bytes[cPayload + i];
          clusterTimeSec = (tc * timecodeScale) / 1e9;
          break;
        }
        cp = cPayload + cs.size;
      }
      clusters.push({ start: elStart, end: elEnd, timeSec: clusterTimeSec });
    }

    if (elEnd <= pos) break;
    pos = elEnd;
  }

  if (!headerChunks.length || clusters.length < 2) return null;

  // EBML header + Segment(unknown size) + Info + Tracks
  const segHeader = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  let headerTotal = ebmlEnd + segHeader.byteLength;
  for (const h of headerChunks) headerTotal += h.byteLength;
  const initBytes = new Uint8Array(headerTotal);
  initBytes.set(bytes.subarray(0, ebmlEnd), 0);
  initBytes.set(segHeader, ebmlEnd);
  let hOff = ebmlEnd + segHeader.byteLength;
  for (const h of headerChunks) {
    initBytes.set(h, hOff);
    hOff += h.byteLength;
  }

  const totalDurEst = clusters[clusters.length - 1].timeSec + 2;
  const segments: MediaSegment[] = [];
  let idx = 0;
  while (idx < clusters.length) {
    const startIdx = idx;
    const startSec = clusters[startIdx].timeSec;
    let acc = initBytes.byteLength;
    while (idx < clusters.length) {
      const len = clusters[idx].end - clusters[idx].start;
      if (acc + len > maxPartBytes && idx > startIdx) break;
      acc += len;
      idx++;
    }
    const endSec = idx < clusters.length ? clusters[idx].timeSec : totalDurEst;
    const out = new Uint8Array(acc);
    out.set(initBytes, 0);
    let p = initBytes.byteLength;
    for (let k = startIdx; k < idx; k++) {
      const slice = bytes.subarray(clusters[k].start, clusters[k].end);
      out.set(slice, p);
      p += slice.byteLength;
    }
    segments.push({
      blob: new Blob([out], { type: mimeType }),
      startSec,
      endSec: Math.max(startSec + 1, endSec),
      extension,
      mimeType,
    });
  }
  return segments;
}

// ============================================================================
// Public entry point
// ============================================================================
export async function splitMediaFile(
  file: File,
  maxPartBytes = 14_500_000
): Promise<MediaSegment[]> {
  const ext = (file.name.toLowerCase().split('.').pop() || '').trim();
  const mime = file.type || (ext === 'mp3' ? 'audio/mpeg' : ext === 'm4a' ? 'audio/mp4' : 'video/mp4');
  const bytes = new Uint8Array(await file.arrayBuffer());

  // Magic-byte sniffing so misnamed files (e.g. WebM saved as .mp4) still split cleanly
  const isEbmlMagic =
    bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  const isIsoMagic =
    bytes.length >= 8 &&
    ['ftyp', 'moov', 'mdat', 'free', 'wide'].includes(readAscii(bytes, 4, 4));

  let segments: MediaSegment[] | null = null;
  if (isEbmlMagic) {
    segments = splitEbmlByClusters(bytes, maxPartBytes, 'webm', 'video/webm');
  } else if (
    isIsoMagic ||
    ext === 'mp4' ||
    ext === 'm4a' ||
    ext === 'mov' ||
    mime === 'video/mp4' ||
    mime === 'audio/mp4' ||
    mime === 'video/quicktime'
  ) {
    segments = splitIsoBmff(bytes, maxPartBytes, ext || (mime.startsWith('audio/') ? 'm4a' : 'mp4'), mime);
  } else if (ext === 'mp3' || mime === 'audio/mpeg') {
    segments = splitMp3ByFrames(bytes, maxPartBytes, mime);
  } else if (ext === 'wav' || mime === 'audio/wav') {
    segments = splitWavByBytes(bytes, maxPartBytes, mime);
  } else if (ext === 'aac' || mime === 'audio/aac') {
    segments = splitAdtsByFrames(bytes, maxPartBytes, mime);
  } else if (ext === 'ogg' || mime === 'audio/ogg') {
    segments = splitOggByPages(bytes, maxPartBytes, mime);
  } else if (ext === 'webm' || ext === 'mkv' || mime === 'video/webm' || mime === 'video/x-matroska') {
    segments = splitEbmlByClusters(bytes, maxPartBytes, ext || 'webm', mime);
  }

  if (!segments || segments.length === 0) {
    throw new Error(
      `ይህን ${ext.toUpperCase() || 'media'} ፋይል ከ15 MB በታች ባሉ ትክክለኛ ክፍሎች መከፋፈል አልተቻለም። እባክዎ MP4፣ M4A፣ MOV፣ WebM፣ MP3፣ WAV፣ OGG ወይም AAC ፋይል ይጠቀሙ።`
    );
  }
  return segments;
}
