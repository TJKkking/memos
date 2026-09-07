interface ZIPFile {
  path: string;
  method: number;
  crc: number;
  size: number;
  compressedSize: number;
  offset: number;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

function invalid(): never {
  throw new Error("导出文件校验失败，未标记为完成。请重试。");
}

// Verify the completed ZIP, not merely its HTTP status or first four bytes.
// Entries are decompressed sequentially to bound extra memory to one file.
export async function validateJournalExport(blob: Blob, signal?: AbortSignal): Promise<void> {
  const tailStart = Math.max(0, blob.size - 65557);
  const tail = new DataView(await blob.slice(tailStart).arrayBuffer());
  let end = tail.byteLength - 22;
  for (; end >= 0; end--) {
    if (tail.getUint32(end, true) === 0x06054b50 && end + 22 + tail.getUint16(end + 20, true) === tail.byteLength) break;
  }
  if (
    end < 0 ||
    tail.getUint16(end + 4, true) !== 0 ||
    tail.getUint16(end + 6, true) !== 0 ||
    tail.getUint16(end + 8, true) !== tail.getUint16(end + 10, true)
  )
    invalid();
  const count = tail.getUint16(end + 10, true);
  const centralSize = tail.getUint32(end + 12, true);
  const centralStart = tail.getUint32(end + 16, true);
  if (count === 0xffff || centralSize === 0xffffffff || centralStart === 0xffffffff) {
    throw new Error("单次导出超出 ZIP32 范围（约 4 GiB 或 65,535 个文件）。请缩小日期范围后分批导出。");
  }
  if (centralStart + centralSize !== tailStart + end) invalid();
  const bytes = new Uint8Array(await blob.slice(centralStart, centralStart + centralSize).arrayBuffer());
  const view = new DataView(bytes.buffer);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  let position = 0;
  const decoder = new TextDecoder();
  const files = new Map<string, ZIPFile>();
  for (let index = 0; index < count; index++) {
    if (position + 46 > centralSize || u32(position) !== 0x02014b50 || (u16(position + 8) & 1) !== 0) invalid();
    const nameLength = u16(position + 28);
    const next = position + 46 + nameLength + u16(position + 30) + u16(position + 32);
    if (next > centralSize) invalid();
    const path = decoder.decode(bytes.subarray(position + 46, position + 46 + nameLength));
    if (!path.startsWith("journal-export/") || path.split("/").includes("..") || files.has(path)) invalid();
    files.set(path, {
      path,
      method: u16(position + 10),
      crc: u32(position + 16),
      compressedSize: u32(position + 20),
      size: u32(position + 24),
      offset: u32(position + 42),
    });
    position = next;
  }
  if (position !== centralSize) invalid();
  const read = async (file: ZIPFile): Promise<Uint8Array<ArrayBuffer>> => {
    signal?.throwIfAborted();
    const start = file.offset;
    if (start + 30 > centralStart) invalid();
    const local = new DataView(await blob.slice(start, start + 30).arrayBuffer());
    if (local.getUint32(0, true) !== 0x04034b50 || local.getUint16(8, true) !== file.method || (local.getUint16(6, true) & 1) !== 0)
      invalid();
    const localName = decoder.decode(await blob.slice(start + 30, start + 30 + local.getUint16(26, true)).arrayBuffer());
    if (localName !== file.path) invalid();
    const dataStart = start + 30 + local.getUint16(26, true) + local.getUint16(28, true);
    if (dataStart + file.compressedSize > centralStart) invalid();
    const compressed = blob.slice(dataStart, dataStart + file.compressedSize);
    let content: Uint8Array<ArrayBuffer>;
    if (file.method === 0) content = new Uint8Array(await compressed.arrayBuffer());
    else if (file.method === 8) {
      if (typeof DecompressionStream === "undefined") throw new Error("此浏览器不支持 ZIP 校验，请使用较新的浏览器导出。");
      content = new Uint8Array(await new Response(compressed.stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer());
    } else invalid();
    signal?.throwIfAborted();
    if (content.byteLength !== file.size || crc32(content) !== file.crc) invalid();
    return content;
  };
  const manifestFile = files.get("journal-export/manifest.json");
  if (!manifestFile) invalid();
  const manifest = JSON.parse(decoder.decode(await read(manifestFile))) as {
    formatVersion?: number;
    sha256?: Record<string, string>;
    entries?: { path: string }[];
    images?: Record<string, string>;
  };
  if (manifest.formatVersion !== 1 || !manifest.sha256 || !Array.isArray(manifest.entries)) invalid();
  for (const [path, expected] of Object.entries(manifest.sha256)) {
    const file = files.get(`journal-export/${path}`);
    if (!file) invalid();
    const digest = await crypto.subtle.digest("SHA-256", await read(file));
    const actual = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (actual !== expected) invalid();
  }
  for (const entry of manifest.entries) if (!(entry.path in manifest.sha256)) invalid();
  for (const path of Object.values(manifest.images ?? {})) if (!(path in manifest.sha256)) invalid();
  for (const path of files.keys()) {
    if (path !== manifestFile.path && !path.endsWith("/") && !(path.slice("journal-export/".length) in manifest.sha256)) invalid();
  }
}
