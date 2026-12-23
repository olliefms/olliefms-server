import { promisify } from "node:util";
import { constants, crc32, deflateRaw } from "node:zlib";

// A ZIP written as it is sent, so an export of any size takes little memory
// (PKWARE APPNOTE 6.3.10). A file whose bytes are at hand is stored as it is
// (PDFs and photos don't shrink); text that comes in pieces is deflated, with
// its size and checksum after it. The archive may pass 4 GB or 65,535 files
// (ZIP64); one entry may not. src/ifta/zip.ts makes small archives in memory.

export type StreamEntry =
  | { name: string; bytes: Uint8Array }
  // Pieces of text, each deflated on its own: give pieces of 100 KB or so.
  | { name: string; text: AsyncIterable<string> };

const deflate = promisify<Uint8Array, { finishFlush: number }, Buffer>(deflateRaw);
const MAX32 = 0xffffffff;
const MAX16 = 0xffff;
const UTF8_NAME = 0x0800;
const SIZES_AFTER = 0x0008;
// The end of a deflate stream: a last, empty block.
const DEFLATE_END = Buffer.from([0x03, 0x00]);
const PIECE = 256 * 1024;

type Written = {
  name: Buffer;
  flags: number;
  method: number;
  crc: number;
  packed: number;
  raw: number;
  at: number;
};

export async function* zipStream(
  entries: AsyncIterable<StreamEntry>,
  at: Date,
  // When ZIP64 records are written. Tests lower them.
  limits: { offset: number; count: number } = { offset: MAX32, count: MAX16 },
): AsyncGenerator<Uint8Array> {
  const time = (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | Math.floor(at.getUTCSeconds() / 2);
  const date = ((at.getUTCFullYear() - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate();
  const written: Written[] = [];
  let offset = 0;
  const local = (e: Written) => {
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(e.flags, 6);
    head.writeUInt16LE(e.method, 8);
    head.writeUInt16LE(time, 10);
    head.writeUInt16LE(date, 12);
    head.writeUInt32LE(e.crc, 14);
    head.writeUInt32LE(e.packed, 18);
    head.writeUInt32LE(e.raw, 22);
    head.writeUInt16LE(e.name.length, 26);
    return Buffer.concat([head, e.name]);
  };
  for await (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const e: Written = { name, flags: UTF8_NAME, method: 0, crc: 0, packed: 0, raw: 0, at: offset };
    if ("bytes" in entry) {
      const { bytes } = entry;
      if (bytes.byteLength >= MAX32) throw new Error(`export: ${entry.name} is too large for a ZIP entry`);
      e.crc = crc32(bytes);
      e.packed = e.raw = bytes.byteLength;
      const head = local(e);
      yield head;
      for (let i = 0; i < bytes.byteLength; i += PIECE) yield bytes.subarray(i, i + PIECE);
      offset += head.length + e.packed;
    } else {
      e.flags |= SIZES_AFTER;
      e.method = 8;
      const head = local(e);
      yield head;
      for await (const text of entry.text) {
        const raw = Buffer.from(text, "utf8");
        if (!raw.length) continue;
        const packed = await deflate(raw, { finishFlush: constants.Z_SYNC_FLUSH });
        e.crc = crc32(raw, e.crc);
        e.raw += raw.length;
        e.packed += packed.length;
        yield packed;
      }
      e.packed += DEFLATE_END.length;
      if (e.raw >= MAX32 || e.packed >= MAX32)
        throw new Error(`export: ${entry.name} is too large for a ZIP entry`);
      const after = Buffer.alloc(16);
      after.writeUInt32LE(0x08074b50, 0);
      after.writeUInt32LE(e.crc, 4);
      after.writeUInt32LE(e.packed, 8);
      after.writeUInt32LE(e.raw, 12);
      yield Buffer.concat([DEFLATE_END, after]);
      offset += head.length + e.packed + after.length;
    }
    written.push(e);
  }

  const directoryAt = offset;
  let directorySize = 0;
  for (const e of written) {
    const far = e.at >= limits.offset;
    const extra = Buffer.alloc(far ? 12 : 0);
    if (far) {
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(8, 2);
      extra.writeBigUInt64LE(BigInt(e.at), 4);
    }
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(far ? 45 : 20, 4);
    dir.writeUInt16LE(far ? 45 : 20, 6);
    dir.writeUInt16LE(e.flags, 8);
    dir.writeUInt16LE(e.method, 10);
    dir.writeUInt16LE(time, 12);
    dir.writeUInt16LE(date, 14);
    dir.writeUInt32LE(e.crc, 16);
    dir.writeUInt32LE(e.packed, 20);
    dir.writeUInt32LE(e.raw, 24);
    dir.writeUInt16LE(e.name.length, 28);
    dir.writeUInt16LE(extra.length, 30);
    dir.writeUInt32LE(far ? MAX32 : e.at, 42);
    directorySize += dir.length + e.name.length + extra.length;
    yield Buffer.concat([dir, e.name, extra]);
  }
  const many = written.length >= limits.count;
  const big = directoryAt >= limits.offset || directorySize >= MAX32;
  if (many || big) {
    const end64 = Buffer.alloc(56);
    end64.writeUInt32LE(0x06064b50, 0);
    end64.writeBigUInt64LE(44n, 4);
    end64.writeUInt16LE(45, 12);
    end64.writeUInt16LE(45, 14);
    end64.writeBigUInt64LE(BigInt(written.length), 24);
    end64.writeBigUInt64LE(BigInt(written.length), 32);
    end64.writeBigUInt64LE(BigInt(directorySize), 40);
    end64.writeBigUInt64LE(BigInt(directoryAt), 48);
    const where = Buffer.alloc(20);
    where.writeUInt32LE(0x07064b50, 0);
    where.writeBigUInt64LE(BigInt(directoryAt + directorySize), 8);
    where.writeUInt32LE(1, 16);
    yield Buffer.concat([end64, where]);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(many ? MAX16 : written.length, 8);
  end.writeUInt16LE(many ? MAX16 : written.length, 10);
  end.writeUInt32LE(big ? MAX32 : directorySize, 12);
  end.writeUInt32LE(big ? MAX32 : directoryAt, 16);
  yield end;
}
