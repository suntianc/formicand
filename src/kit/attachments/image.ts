import { parseInWorker } from "./parser.js";

export function needsImageConversion(mimeType: string) {
  return /^image\/(heic|heif|avif)$/.test(mimeType);
}

export interface ImageRequest {
  source: string | Uint8Array;
  mimeType: string;
  thumbnail: boolean;
}

/** The same PNG representation for attachment cards, file previews and read_image. */
export async function convertToPng(source: ImageRequest["source"], mimeType: string, thumbnail = false) {
  const request: ImageRequest = { source, mimeType, thumbnail };
  const data = await parseInWorker<Uint8Array>(
    new URL("./image-worker.js", import.meta.url),
    request,
    "无法处理图片。"
  );
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}
