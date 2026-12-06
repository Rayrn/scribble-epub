/**
 * Minimal, zero-dependency ZIP archive builder using Web Streams CompressionStream("deflate-raw").
 * Supports uncompressed STORE entries (required for EPUB's leading `mimetype` entry)
 * and DEFLATE method-8 entries for XHTML/XML/CSS content.
 */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function deflateRaw(bytes) {
  const cs = new CompressionStream("deflate-raw");
  const writer = cs.writable.getWriter();
  writer.write(bytes);
  writer.close();

  const chunks = [];
  let total = 0;
  const reader = cs.readable.getReader();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function inflateRaw(bytes) {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  writer.write(bytes);
  writer.close();

  const chunks = [];
  let total = 0;
  const reader = ds.readable.getReader();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function dateToDos(date = new Date()) {
  const year = Math.max(1980, date.getUTCFullYear());
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

export class ZipArchive {
  constructor() {
    this.entries = [];
    this.encoder = new TextEncoder();
  }

  /**
   * Add a file to the archive.
   * @param {string} path Archive-relative POSIX path (no leading slash)
   * @param {string | Uint8Array} content UTF-8 string or raw bytes
   * @param {{ store?: boolean }} [options] Set store=true for uncompressed entries (e.g. `mimetype`)
   */
  add(path, content, { store = false } = {}) {
    const rawBytes =
      typeof content === "string" ? this.encoder.encode(content) : new Uint8Array(content);
    this.entries.push({ path, rawBytes, store });
  }

  async toUint8Array(timestamp = new Date()) {
    const { dosTime, dosDate } = dateToDos(timestamp);
    const localParts = [];
    const centralParts = [];
    let localOffset = 0;

    for (const entry of this.entries) {
      const nameBytes = this.encoder.encode(entry.path);
      const rawLen = entry.rawBytes.byteLength;
      const checksum = crc32(entry.rawBytes);

      let method = 0;
      let dataBytes = entry.rawBytes;
      if (!entry.store && rawLen > 0) {
        const compressed = await deflateRaw(entry.rawBytes);
        if (compressed.byteLength < rawLen) {
          method = 8;
          dataBytes = compressed;
        }
      }

      const compLen = dataBytes.byteLength;
      // Bit 11 = UTF-8 filename encoding; for ASCII `mimetype` keep flags = 0 for strict OCF readers
      const flags = entry.path === "mimetype" ? 0 : 0x0800;

      // Local file header (30 bytes + filename)
      const localHeader = new ArrayBuffer(30 + nameBytes.byteLength);
      const lv = new DataView(localHeader);
      lv.setUint32(0, 0x04034b50, true); // Local file header signature
      lv.setUint16(4, 20, true); // Version needed (2.0)
      lv.setUint16(6, flags, true); // General purpose bit flag
      lv.setUint16(8, method, true); // Compression method
      lv.setUint16(10, dosTime, true);
      lv.setUint16(12, dosDate, true);
      lv.setUint32(14, checksum, true);
      lv.setUint32(18, compLen, true);
      lv.setUint32(22, rawLen, true);
      lv.setUint16(26, nameBytes.byteLength, true);
      lv.setUint16(28, 0, true); // Extra field length MUST be 0 for EPUB mimetype
      new Uint8Array(localHeader, 30).set(nameBytes);

      const localHeaderBytes = new Uint8Array(localHeader);
      localParts.push(localHeaderBytes, dataBytes);

      // Central directory header (46 bytes + filename)
      const centralHeader = new ArrayBuffer(46 + nameBytes.byteLength);
      const cv = new DataView(centralHeader);
      cv.setUint32(0, 0x02014b50, true); // Central file header signature
      cv.setUint16(4, 20, true); // Version made by
      cv.setUint16(6, 20, true); // Version needed
      cv.setUint16(8, flags, true);
      cv.setUint16(10, method, true);
      cv.setUint16(12, dosTime, true);
      cv.setUint16(14, dosDate, true);
      cv.setUint32(16, checksum, true);
      cv.setUint32(20, compLen, true);
      cv.setUint32(24, rawLen, true);
      cv.setUint16(28, nameBytes.byteLength, true);
      cv.setUint16(30, 0, true); // Extra field length
      cv.setUint16(32, 0, true); // File comment length
      cv.setUint16(34, 0, true); // Disk number start
      cv.setUint16(36, 0, true); // Internal file attributes
      cv.setUint32(38, 0, true); // External file attributes
      cv.setUint32(42, localOffset, true); // Relative offset of local header
      new Uint8Array(centralHeader, 46).set(nameBytes);

      centralParts.push(new Uint8Array(centralHeader));
      localOffset += localHeaderBytes.byteLength + compLen;
    }

    let centralSize = 0;
    for (const part of centralParts) {
      centralSize += part.byteLength;
    }

    // End of central directory record (22 bytes)
    const eocd = new ArrayBuffer(22);
    const ev = new DataView(eocd);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true); // Number of this disk
    ev.setUint16(6, 0, true); // Disk where central directory starts
    ev.setUint16(8, this.entries.length, true);
    ev.setUint16(10, this.entries.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, localOffset, true);
    ev.setUint16(20, 0, true); // Comment length
    const eocdBytes = new Uint8Array(eocd);

    const totalSize = localOffset + centralSize + eocdBytes.byteLength;
    const result = new Uint8Array(totalSize);
    let cursor = 0;
    for (const part of localParts) {
      result.set(part, cursor);
      cursor += part.byteLength;
    }
    for (const part of centralParts) {
      result.set(part, cursor);
      cursor += part.byteLength;
    }
    result.set(eocdBytes, cursor);

    return result;
  }
}

/**
 * Extract all files from a standard ZIP archive (STORE method 0 and DEFLATE method 8),
 * verifying CRC32 checksums and blocking path-traversal segments.
 * @param {Uint8Array} zipBytes
 * @returns {Promise<Array<{ path: string, bytes: Uint8Array }>>}
 */
export async function unzipEntries(zipBytes) {
  const bytes = zipBytes instanceof Uint8Array ? zipBytes : new Uint8Array(zipBytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder("utf-8");

  // Locate End of Central Directory (0x06054b50), scanning backwards up to 65KB comment window
  let eocdOffset = -1;
  const minEocd = Math.max(0, bytes.byteLength - 65557);
  for (let i = bytes.byteLength - 22; i >= minEocd; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive: End of Central Directory not found.");
  }

  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  const extracted = [];
  let cdCursor = cdOffset;

  for (let idx = 0; idx < entryCount; idx++) {
    if (view.getUint32(cdCursor, true) !== 0x02014b50) {
      throw new Error("Invalid ZIP Central Directory entry signature.");
    }
    const method = view.getUint16(cdCursor + 10, true);
    const expectedCrc = view.getUint32(cdCursor + 16, true);
    const compSize = view.getUint32(cdCursor + 20, true);
    const uncompSize = view.getUint32(cdCursor + 24, true);
    const nameLen = view.getUint16(cdCursor + 28, true);
    const extraLen = view.getUint16(cdCursor + 30, true);
    const commentLen = view.getUint16(cdCursor + 32, true);
    const localHeaderOffset = view.getUint32(cdCursor + 42, true);

    const rawPath = decoder.decode(bytes.subarray(cdCursor + 46, cdCursor + 46 + nameLen));
    cdCursor += 46 + nameLen + extraLen + commentLen;

    const cleanPath = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!cleanPath || cleanPath.endsWith("/")) {
      continue; // Skip directory entries
    }
    const segments = cleanPath.split("/");
    if (cleanPath.startsWith("/") || segments.some((s) => s === ".." || s === "")) {
      throw new Error(`Unsafe path in ZIP archive: ${rawPath}`);
    }

    if (view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      throw new Error(`Invalid local file header for ${cleanPath}.`);
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compSlice = bytes.subarray(dataStart, dataStart + compSize);

    let fileBytes;
    if (method === 0) {
      fileBytes = new Uint8Array(compSlice);
    } else if (method === 8) {
      fileBytes = await inflateRaw(compSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${cleanPath}.`);
    }

    if (fileBytes.byteLength !== uncompSize) {
      throw new Error(`Size mismatch extracting ${cleanPath}.`);
    }
    if (crc32(fileBytes) !== expectedCrc) {
      throw new Error(`CRC32 checksum mismatch extracting ${cleanPath}.`);
    }

    extracted.push({ path: cleanPath, bytes: fileBytes });
  }

  return extracted;
}
