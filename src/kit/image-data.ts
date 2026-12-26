export const DEFAULT_MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 16 * 1024 * 1024;

export type ImageMimeType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export class InvalidImageError extends Error {}

/** Check bytes before decoding. PNG screenshots also have a decoded pixel budget. */
export function inspectImage(data: Buffer, mimeType: string, maxBytes = DEFAULT_MAX_IMAGE_BYTES) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new InvalidImageError("Invalid image byte limit");
  if (data.length > maxBytes) throw new InvalidImageError("Image exceeds the configured byte limit");
  const signature =
    mimeType === "image/png"
      ? data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
      : mimeType === "image/jpeg"
        ? data[0] === 255 && data[1] === 216 && data[2] === 255
        : mimeType === "image/gif"
          ? /^GIF8[79]a$/.test(data.subarray(0, 6).toString("ascii"))
          : mimeType === "image/webp" &&
            data.subarray(0, 4).toString("ascii") === "RIFF" &&
            data.subarray(8, 12).toString("ascii") === "WEBP";
  if (!signature) throw new InvalidImageError("Image header does not match its format");
  if (mimeType !== "image/png") return {};
  if (data.length < 33 || data.readUInt32BE(8) !== 13 || data.subarray(12, 16).toString() !== "IHDR")
    throw new InvalidImageError("Invalid PNG header");
  const width = data.readUInt32BE(16),
    height = data.readUInt32BE(20);
  if (!width || !height || width * height > MAX_IMAGE_PIXELS)
    throw new InvalidImageError("PNG exceeds the decoded pixel limit");
  return { width, height };
}
