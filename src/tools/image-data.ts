import type { ImageMimeType } from "../kit/image-data.js";
export {
  DEFAULT_MAX_IMAGE_BYTES,
  MAX_IMAGE_PIXELS,
  inspectImage,
  type ImageMimeType
} from "../kit/image-data.js";

export function assertImageActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("Image read cancelled", "AbortError");
}

export function imageMimeType(extension: string): ImageMimeType {
  const types: Record<string, ImageMimeType> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp"
  };
  const type = types[extension.toLowerCase()];
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- 扩展名由文件路径决定，未知扩展名在运行期返回 undefined，声明类型没有表达这一点
  if (!type) throw new Error("read_image supports PNG, JPEG, GIF, WebP, HEIC, HEIF and AVIF");
  return type;
}
