const PNG = Buffer.from("89504e470d0a1a0a", "hex");

// An ICO directory describes independent PNG or DIB images. Keep just one
// complete frame for the 14–26px marks, even if a different entry is damaged.
function smallIcon(bytes: Buffer): Buffer | undefined {
  if (bytes.length < 22 || bytes.readUInt32LE(0) !== 0x00010000) return;
  const count = bytes.readUInt16LE(4);
  const firstImage = 6 + 16 * count;
  if (firstImage >= bytes.length) return;
  let best: { entry: number; image: Buffer; size: number; depth: number } | undefined;
  for (let entry = 6; entry < firstImage; entry += 16) {
    const length = bytes.readUInt32LE(entry + 8);
    const offset = bytes.readUInt32LE(entry + 12);
    if (offset < firstImage || !length || offset + length > bytes.length) continue;
    const image = bytes.subarray(offset, offset + length);
    const width = bytes[entry] || 256;
    const height = bytes[entry + 1] || 256;
    if (image.subarray(0, 8).equals(PNG)) {
      if (length < 33 || image.readUInt32BE(16) !== width || image.readUInt32BE(20) !== height) continue;
    } else if (
      length < 40 ||
      image.readUInt32LE(0) < 40 ||
      image.readUInt32LE(0) >= length ||
      image.readUInt32LE(4) !== width ||
      image.readUInt32LE(8) !== 2 * height
    )
      continue;
    // Prefer the smallest frame at least 32px across, then the largest below it.
    const size = Math.min(width, height);
    const depth = bytes.readUInt16LE(entry + 6);
    if (
      !best ||
      (best.size < 32 ? size > best.size : size >= 32 && size < best.size) ||
      (best.size === size && depth > best.depth)
    )
      best = { entry, image, size, depth };
  }
  if (!best) return;
  const single = Buffer.concat([
    bytes.subarray(0, 6),
    bytes.subarray(best.entry, best.entry + 16),
    best.image
  ]);
  single.writeUInt16LE(1, 4);
  single.writeUInt32LE(22, 18);
  return single;
}

// Some sites label an error page as an image or serve an ICO as a download.
// Reject mismatches before caching them. The renderer still confirms decoding.
export function previewIcon(type: string, bytes: Buffer): string {
  if (!bytes.length) return "";
  const ico = smallIcon(bytes);
  if (ico) return `data:image/x-icon;base64,${ico.toString("base64")}`;
  if (type === "application/octet-stream") return "";
  let mime;
  if (bytes.subarray(0, 8).equals(PNG) && bytes.length >= 33) mime = "image/png";
  else if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) mime = "image/jpeg";
  else if (/^GIF8[79]a/.test(bytes.toString("ascii", 0, 6))) mime = "image/gif";
  else if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP")
    mime = "image/webp";
  else if (bytes.toString("ascii", 4, 12) === "ftypavif") mime = "image/avif";
  else if (bytes.toString("ascii", 0, 2) === "BM") mime = "image/bmp";
  else if (type === "image/svg+xml" && /<svg[\s>]/i.test(bytes.toString("utf8"))) mime = type;
  else return "";
  return `data:${mime};base64,${bytes.toString("base64")}`;
}
