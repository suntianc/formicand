import { readFile } from "node:fs/promises";
import { parentPort, workerData } from "node:worker_threads";
import {
  ImageMagick,
  initializeImageMagick,
  MagickFormat,
  MagickImageInfo,
  MagickReadSettings,
  ResourceLimits,
  MagickError
} from "@imagemagick/magick-wasm";
import { validateSignature } from "./formats.js";
import type { ImageRequest } from "./image.js";
import { readSource, SourceError } from "./source.js";
import { RequestInputError } from "../request-input-error.js";

const formats = new Map<string, MagickFormat>([
  ["png", MagickFormat.Png],
  ["gif", MagickFormat.Gif],
  ["jpeg", MagickFormat.Jpeg],
  ["webp", MagickFormat.WebP],
  ["heic", MagickFormat.Heic],
  ["heif", MagickFormat.Heif],
  ["avif", MagickFormat.Avif]
]);

async function convert({ source, mimeType, thumbnail }: ImageRequest) {
  const extension = mimeType.slice("image/".length);
  const format = formats.get(extension);
  if (!format) throw new Error("Unsupported image");
  const bytes = await readSource(source, "图片");
  validateSignature(extension, bytes);
  const wasm = await readFile(new URL(import.meta.resolve("@imagemagick/magick-wasm/magick.wasm")));
  await initializeImageMagick(wasm);
  // Decode a single frame with the expected raster codec, never arbitrary input formats.
  ResourceLimits.memory = 512n * 1024n * 1024n;
  ResourceLimits.disk = 0n;
  ResourceLimits.maxProfileSize = 16n * 1024n * 1024n;
  const settings = new MagickReadSettings({ format, frameIndex: 0, frameCount: 1 });
  const info = MagickImageInfo.create(bytes, settings);
  if (info.width * info.height > 50_000_000) return { notice: "图片像素过多，原文件已保留。" };
  return ImageMagick.read(bytes, settings, (image) => {
    image.autoOrient();
    const edge = thumbnail ? 256 : 2048;
    if (Math.max(image.width, image.height) > edge) image.thumbnail(edge, edge);
    image.strip();
    return image.write(MagickFormat.Png, (data) => ({ value: Uint8Array.from(data) }));
  });
}

if (!parentPort) throw new Error("图片处理只能在工作线程里运行");
parentPort.postMessage(
  await convert(workerData).catch((error: unknown) => {
    if (error instanceof SourceError) return { notice: error.message };
    if (!(error instanceof MagickError || error instanceof RequestInputError)) throw error;
    return { notice: "图片无法读取或格式不正确，原文件已保留。" };
  })
);
