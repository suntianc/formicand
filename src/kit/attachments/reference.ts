import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { RequestInputError } from "../request-input-error.js";
import { attachmentFormat, validateSignature } from "./formats.js";

async function describe(value: unknown, maxBytes: number, originalName?: string) {
  if (
    typeof value !== "string" ||
    !isAbsolute(value) ||
    /\p{Cc}/u.test(value) ||
    value.length > 4096 ||
    !basename(value)
  )
    throw new RequestInputError("请引用本机文件或文件夹");
  try {
    const info = await lstat(value);
    if (!info.isDirectory() && !info.isFile()) throw new RequestInputError("请直接选择原文件或文件夹");
    const path = await realpath(value);
    const name = basename(path);
    if (info.isDirectory()) return { name, path, kind: "directory", size: 0, mimeType: "text/plain" };
    const format = attachmentFormat(originalName ?? name);
    if (!format) throw new RequestInputError("当前文件格式不支持引用");
    if (info.size > maxBytes) throw new RequestInputError("引用的文件过大");
    return { name, path, kind: format.kind, mimeType: format.mimeType, size: info.size };
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? ""))
      throw new RequestInputError("本机引用已失效，请重新选择文件或文件夹");
    throw error;
  }
}

/** Inspect the signature at registration, without keeping an original or copying it into the draft. */
export async function localReference(value: unknown, maxBytes: number) {
  const item = await describe(value, maxBytes);
  if (item.kind === "directory") return item;
  const handle = await open(item.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) throw new RequestInputError("引用目标不合法或超过大小限制");
    const buffer = Buffer.alloc(Math.min(8192, info.size));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const head = buffer.subarray(0, bytesRead);
    const format = attachmentFormat(item.name);
    if (!format) throw new RequestInputError("引用目标格式不支持");
    validateSignature(format.extension, head);
    if (item.kind === "text") validateText(head, bytesRead < info.size);
    return item;
  } finally {
    await handle.close();
  }
}
function validateText(bytes: Buffer, stream = false) {
  try {
    if (new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream }).includes("\0"))
      throw new RequestInputError("文本文件包含二进制字符");
  } catch (error) {
    if (error instanceof TypeError) throw new RequestInputError("文件不是有效 UTF-8 文本");
    throw error;
  }
}

/** Recheck the selected path every time. A directory reference never uploads or walks its descendants. */
export async function readLocalReference(
  path: string,
  kind: string,
  maxBytes: number,
  originalName?: string
) {
  const current = await describe(path, maxBytes, originalName);
  if (current.path !== path || current.kind !== kind)
    throw new RequestInputError("引用目标已变更，请重新选择");
  if (kind === "directory") {
    const entries: string[] = [];
    for await (const entry of await opendir(path)) {
      if (entries.length >= 500) {
        entries.push("…（仅显示前 500 项）");
        break;
      }
      entries.push(entry.name + (entry.isDirectory() ? "/" : ""));
    }
    return Buffer.from(entries.join("\n"));
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) throw new RequestInputError("引用目标不合法或超过大小限制");
    const bytes = Buffer.alloc(info.size);
    let total = 0;
    while (total < info.size) {
      const { bytesRead } = await handle.read(bytes, total, info.size - total, total);
      if (!bytesRead) throw new RequestInputError("读取期间文件发生变化，请重试");
      total += bytesRead;
    }
    const format = attachmentFormat(originalName ?? path);
    if (!format) throw new RequestInputError("引用目标格式不支持");
    validateSignature(format.extension, bytes);
    if (kind === "text") validateText(bytes);
    return bytes;
  } finally {
    await handle.close();
  }
}
