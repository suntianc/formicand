import { RequestInputError } from "../request-input-error.js";
import { readAttachment, type AttachmentOptions } from "./reader.js";

/** Both preview transports expose the same bounded sections, never the executable or its paths. */
export function previewOptions(query: URLSearchParams): AttachmentOptions {
  return {
    supportsImages: true,
    limit: 20000,
    offset: Number(query.get("offset") ?? 0),
    page: query.has("page") ? Number(query.get("page")) : undefined,
    entryStart: Number(query.get("start") ?? 0),
    render: query.get("render") === "1",
    time: Number(query.get("time") ?? 0),
    entry: query.get("entry") ?? undefined,
    transcribe: query.get("transcribe") === "1",
    thumbnail: query.get("thumbnail") === "1"
  };
}
export async function attachmentPreview(input: Parameters<typeof readAttachment>[0], query: URLSearchParams) {
  try {
    return await readAttachment(input, previewOptions(query));
  } catch (error) {
    throw new RequestInputError((error as Error).message);
  }
}
