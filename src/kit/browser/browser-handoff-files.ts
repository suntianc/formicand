import { open, realpath, stat } from "node:fs/promises";
import type { Socket } from "node:net";
import { basename, extname, isAbsolute, relative, sep } from "node:path";
import type { z } from "zod";
import type { handoffMedia } from "./browser-handoff-input.js";
import { writeMessage } from "./browser-handoff-wire.js";
import { saveTaskDownload } from "./task-download.js";

export type HandoffFiles = { task: string; roots: string[] };
type Upload = { name: string; type: string; data: Buffer };

// Chrome takes at most 1 MB per message toward the extension, so file contents go in parts.
const partBytes = 510 * 1024;
const maxUploadBytes = 20 * 1024 * 1024;
const mimeTypes: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".html": "text/html",
  ".zip": "application/zip",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation"
};

export async function readUploads(scope: HandoffFiles | undefined, paths: string[]) {
  if (!scope) throw Error("此会话不支持上传文件");
  const roots = await Promise.all(scope.roots.map((root) => realpath(root)));
  const files: Upload[] = [];
  let total = 0;
  for (const path of paths) {
    if (!isAbsolute(path)) throw Error("上传路径必须是绝对路径：" + path);
    const real = await realpath(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw Error("找不到文件：" + path);
      throw error;
    });
    if (
      !roots.some((root) => {
        const rel = relative(root, real);
        return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
      })
    )
      throw Error("只能上传项目或任务目录里的文件：" + path);
    const info = await stat(real);
    if (!info.isFile()) throw Error("不是文件：" + path);
    total += info.size;
    if (total > maxUploadBytes) throw Error("上传文件合计不能超过 20MB");
    const source = await open(real, "r");
    try {
      const current = await source.stat();
      if (current.dev !== info.dev || current.ino !== info.ino || current.size !== info.size)
        throw Error("上传文件已变化：" + path);
      // Read only the checked size, even if another process appends to this file.
      const data = Buffer.alloc(info.size);
      let at = 0;
      while (at < data.length) {
        const { bytesRead } = await source.read(data, at, data.length - at, at);
        if (!bytesRead) throw Error("上传文件已变化：" + path);
        at += bytesRead;
      }
      files.push({ name: basename(real), type: mimeTypes[extname(real).toLowerCase()] ?? "", data });
    } finally {
      await source.close();
    }
  }
  return files;
}

export function writeUploadParts(
  socket: Socket,
  id: string,
  input: { pageId: string; elementId: string },
  uploads: Upload[]
) {
  for (const [file, upload] of uploads.entries())
    for (let at = 0; at < upload.data.length; at += partBytes)
      writeMessage(socket, {
        type: "file-part",
        id,
        file,
        data: upload.data.subarray(at, at + partBytes).toString("base64")
      });
  return {
    operation: "upload",
    pageId: input.pageId,
    elementId: input.elementId,
    files: uploads.map(({ name, type, data }) => ({ name, type, size: data.length }))
  };
}

export async function saveHandoffDownload<R extends { ok: boolean; text: string; dispatchStatus?: string }>(
  scope: HandoffFiles | undefined,
  socket: Socket,
  result: R,
  download: NonNullable<z.infer<typeof handoffMedia.download>>,
  startedAt: number,
  signal?: AbortSignal
) {
  try {
    if (!scope) throw Error("此会话不支持保存下载");
    if (!isAbsolute(download.path)) throw Error("下载路径无效");
    if ((await stat(download.path)).mtimeMs < startedAt - 2000) throw Error("下载文件早于本次操作");
    const saved = await saveTaskDownload(
      scope.task,
      download.path,
      download.filename,
      signal ?? new AbortController().signal
    );
    if (!socket.destroyed) writeMessage(socket, { type: "download-saved", downloadId: download.downloadId });
    return {
      ...result,
      text: "下载完成。download.path 是任务目录下的相对文件路径。脚本外用 browse_workspace（mode=read）传原路径，或用 read 传绝对路径。可直接报告原路径，无需另存。",
      download: saved,
      check: { kind: "download", status: "condition_met" }
    };
  } catch (error) {
    return {
      ...result,
      ok: false,
      text:
        "文件已下载到浏览器的下载目录，但没能存进任务目录：" +
        (error instanceof Error ? error.message : String(error)),
      dispatchStatus: result.dispatchStatus ?? "unknown",
      check: { kind: "download", status: "unavailable" },
      requiresObservation: true
    } as const;
  }
}
