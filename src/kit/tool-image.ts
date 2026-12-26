import type { ServerResponse } from "node:http";
import { DEFAULT_MAX_IMAGE_BYTES, inspectImage, InvalidImageError } from "./image-data.js";
import { isRecord } from "./is-record.js";
import { RequestInputError } from "./request-input-error.js";

export interface ToolImage {
  mimeType: string;
  data: Buffer;
}

export interface ToolImageQuery {
  runId: string;
  callId: string;
  index: number;
}

export function parseToolImageIndex(index: string | null) {
  if (!index || !/^(?:0|[1-9]\d{0,5})$/.test(index)) throw new RequestInputError("无效的工具图片标识");
  return Number(index);
}

/** A location in a tool result. No filename, image reference or URL comes from the client. */
export function parseToolImageQuery(query: URLSearchParams): ToolImageQuery {
  const runId = query.get("runId");
  const callId = query.get("callId");
  if (
    query.size !== 3 ||
    !runId ||
    runId.length > 256 ||
    !/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(runId) ||
    !callId?.trim() ||
    callId.length > 256 ||
    /[\0\r\n]/.test(callId)
  )
    throw new RequestInputError("无效的工具图片标识");
  return { runId, callId, index: parseToolImageIndex(query.get("index")) };
}

/** Only top-level image parts count. Arguments, text and nested tool values are not images. */
export function imageParts(result: unknown): Record<string, unknown>[] {
  if (!isRecord(result) || !Array.isArray(result.content)) return [];
  return result.content.filter(
    (part: unknown): part is Record<string, unknown> => isRecord(part) && part.type === "image"
  );
}

export function decodeToolImage(part: Record<string, unknown>): ToolImage | undefined {
  const { data: encoded, mimeType } = part;
  if (
    part.type !== "image" ||
    typeof mimeType !== "string" ||
    typeof encoded !== "string" ||
    !encoded ||
    encoded.length > Math.ceil(DEFAULT_MAX_IMAGE_BYTES / 3) * 4
  )
    return;
  const data = Buffer.from(encoded, "base64");
  // Buffer.from by itself also accepts non-base64 characters and truncated data.
  if (data.toString("base64") !== encoded) return;
  try {
    inspectImage(data, mimeType);
  } catch (error) {
    if (error instanceof InvalidImageError) return;
    throw error;
  }
  return { data, mimeType };
}

export function sendToolImage(response: ServerResponse, image: ToolImage) {
  response.writeHead(200, {
    "content-type": image.mimeType,
    "content-length": image.data.length,
    "cache-control": "private, no-store",
    "content-security-policy": "default-src 'none'; sandbox",
    "x-content-type-options": "nosniff"
  });
  response.end(image.data);
}
