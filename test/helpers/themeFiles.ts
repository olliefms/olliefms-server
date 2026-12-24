// A 1x1 PNG, and one that says it has another size.
export const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
    "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
  "hex",
);
export function png(width: number, height: number): Buffer {
  const b = Buffer.from(PNG);
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

// What passes for a WOFF2 font of so many bytes by its header.
export function font(length: number, fill = 0, flavor = 0x00010000): Buffer {
  const b = Buffer.alloc(length, fill);
  b.write("wOF2", 0, "latin1");
  b.writeUInt32BE(flavor, 4);
  b.writeUInt32BE(length, 8);
  b.writeUInt16BE(10, 12);
  b.writeUInt32BE(length * 2, 16);
  return b;
}
