import { Blob as NodeBlob } from "node:buffer";
import { createHash, webcrypto } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { validateJournalExport } from "@/components/Journal/export-validation";

function crc(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let index = 0; index < 8; index++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return (value ^ 0xffffffff) >>> 0;
}
function zip(files: Record<string, string>, deflate = false): Uint8Array {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [path, content] of Object.entries(files)) {
    const name = Buffer.from(path);
    const bytes = Buffer.from(content);
    const compressed = deflate ? deflateRawSync(bytes) : bytes;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc(bytes), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, compressed);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(deflate ? 8 : 0, 10);
    record.writeUInt32LE(crc(bytes), 16);
    record.writeUInt32LE(compressed.length, 20);
    record.writeUInt32LE(bytes.length, 24);
    record.writeUInt16LE(name.length, 28);
    record.writeUInt32LE(offset, 42);
    central.push(record, name);
    offset += local.length + name.length + compressed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, directory, end]);
}
function archive(wrongHash = false, deflate = false): Blob {
  const path = "entries/2026-09-07/one.md";
  const content = "# 日记\n\n离线可读。";
  const manifest = {
    formatVersion: 1,
    entries: [{ uid: "one", path }],
    images: {},
    sha256: { [path]: wrongHash ? "0".repeat(64) : createHash("sha256").update(content).digest("hex") },
  };
  return new NodeBlob([
    zip({ [`journal-export/${path}`]: content, "journal-export/manifest.json": JSON.stringify(manifest) }, deflate),
  ]) as Blob;
}
beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
});

describe("Journal export integrity", () => {
  it("accepts an empty date-range export with an empty entries array", async () => {
    const blob = new NodeBlob([
      zip({ "journal-export/manifest.json": JSON.stringify({ formatVersion: 1, entries: [], images: {}, sha256: {} }) }),
    ]);
    await expect(validateJournalExport(blob as Blob)).resolves.toBeUndefined();
  });
  it("accepts a complete ZIP whose Markdown matches its manifest", async () => {
    await expect(validateJournalExport(archive())).resolves.toBeUndefined();
  });
  it("validates deflated ZIP entries like the Go export writer", async () => {
    await expect(validateJournalExport(archive(false, true))).resolves.toBeUndefined();
  });
  it("rejects an archive truncated after an otherwise successful download", async () => {
    const complete = archive();
    await expect(validateJournalExport(complete.slice(0, complete.size - 8))).rejects.toThrow("校验失败");
  });
  it("rejects a checksum mismatch even when ZIP CRCs are intact", async () => {
    await expect(validateJournalExport(archive(true))).rejects.toThrow("校验失败");
  });
  it("rejects corrupt file data and honours cancellation", async () => {
    const original = archive();
    const bytes = new Uint8Array(await original.arrayBuffer());
    bytes[60] ^= 1;
    await expect(validateJournalExport(new NodeBlob([bytes]) as Blob)).rejects.toThrow();
    const controller = new AbortController();
    controller.abort();
    await expect(validateJournalExport(original, controller.signal)).rejects.toThrow();
  });
});
