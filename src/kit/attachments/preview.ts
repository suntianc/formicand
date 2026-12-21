import { RequestInputError } from "../request-input-error.js";
import { readAttachment, type AttachmentOptions } from "./reader.js";

/** Both preview transports expose the same bounded sections, never the executable or its paths. */
export function previewOptions(query: URLSearchParams): AttachmentOptions {
  return {
    supportsImages: true,
    pdfPreview: true,
    limit: 20000,
    offset: Number(query.get("offset") ?? 0),
    page: query.has("page") ? Number(query.get("page")) : undefined,
    render: query.get("render") === "1",
    time: Number(query.get("time") ?? 0),
    transcribe: query.get("transcribe") === "1",
    thumbnail: query.get("thumbnail") === "1"
  };
}
export async function attachmentPreview(input: Parameters<typeof readAttachment>[0], query: URLSearchParams) {
  // Archive members are available to read_attachment only, never to either preview transport.
  if (input.file.kind === "archive") throw new RequestInputError("压缩包仅支持下载原文件");
  try {
    return await readAttachment(input, previewOptions(query));
  } catch (error) {
    throw new RequestInputError((error as Error).message);
  }
}
