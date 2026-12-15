import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJson } from "./http.js";
import { InputStore, MAX_UPLOAD_BYTES } from "../workspace/input-store.js";
import { attachmentPreview } from "../kit/attachments/preview.js";
import { readFilePreview } from "../workspace/file-preview.js";
export async function handleUploadRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  store: InputStore
) {
  if (url.pathname === "/api/uploads" && request.method === "POST") {
    if (Number(request.headers["content-length"] || 0) > MAX_UPLOAD_BYTES) {
      sendJson(response, 413, { error: "文件超过25 MB" });
      return true;
    }
    const file = await store.receive(url.searchParams.get("name") || "", request);
    sendJson(response, 201, file);
    return true;
  }
  const preview = url.pathname.match(/^\/api\/uploads\/(upload-[a-f0-9-]{36})\/preview$/);
  if (preview && request.method === "GET") {
    const input = await store.read(preview[1]);
    const { file, absolutePath, bytes } = input;
    const page = url.searchParams.get("page");
    const raw = `/api/uploads/${file.uploadId}`;
    const notebook = file.kind === "text" && /\.ipynb$/i.test(file.name);
    if (notebook || ["archive", "audio", "video", "directory"].includes(file.kind)) {
      const result =
        file.kind === "directory"
          ? { previewKind: "text", content: bytes.toString("utf8") }
          : {
              previewKind: notebook ? "notebook" : file.kind,
              ...(await attachmentPreview(input, url.searchParams).catch((error: unknown) => {
                if (
                  notebook ||
                  file.kind === "archive" ||
                  url.searchParams.has("render") ||
                  url.searchParams.has("transcribe")
                )
                  throw error;
                return { notice: (error as Error).message };
              }))
            };
      sendJson(response, 200, {
        file,
        path: file.name,
        size: file.size,
        mimeType: file.mimeType,
        ...result,
        version: file.sha256,
        rawUrl: raw,
        downloadUrl: raw
      });
      return true;
    }
    sendJson(response, 200, {
      file,
      path: file.name,
      ...(await readFilePreview({
        absolutePath,
        bytes,
        name: file.name,
        size: file.size,
        mimeType: file.mimeType,
        ...(page === null ? {} : { page: Math.max(1, Math.floor(Number(page)) || 1) })
      })),
      version: file.sha256,
      rawUrl: raw,
      downloadUrl: raw
    });
    return true;
  }
  const match = url.pathname.match(/^\/api\/uploads\/(upload-[a-f0-9-]{36})$/);
  if (match && request.method === "GET") {
    const input = await store.read(match[1]);
    const { file } = input;
    const converted =
      file.kind === "image" &&
      /^image\/(heic|heif|avif)$/.test(file.mimeType) &&
      url.searchParams.get("display") === "1"
        ? await attachmentPreview(input, url.searchParams)
        : undefined;
    const bytes = converted?.image ? Buffer.from(converted.image, "base64") : input.bytes;
    response.writeHead(200, {
      "content-type": converted?.mimeType ?? file.mimeType,
      "content-length": bytes.length,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "content-disposition": `${file.kind === "image" ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name)}`
    });
    response.end(bytes);
    return true;
  }
  return false;
}
