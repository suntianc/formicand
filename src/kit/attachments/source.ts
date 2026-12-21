import { constants } from "node:fs";
import { open } from "node:fs/promises";

const MAX_BYTES = 128 * 1024 * 1024;
export class SourceError extends Error {}

// Attachment bytes were verified at ingestion. For a workspace file, read a
// bounded snapshot through a single descriptor even if its path is replaced.
export async function readSource(source: string | Uint8Array, label = "文档"): Promise<Buffer> {
  const tooLarge = label + " 超过 128 MiB，请用其他应用打开。";
  if (typeof source !== "string") {
    if (source.length > MAX_BYTES) throw new SourceError(tooLarge);
    return Buffer.from(source.buffer, source.byteOffset, source.byteLength);
  }
  const unreadable = "无法读取 " + label + "，请检查文件是否仍可访问。";
  const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: unknown) => {
    if (
      error instanceof Error &&
      "code" in error &&
      ["ENOENT", "EACCES", "ELOOP", "EPERM", "EISDIR"].includes(String(error.code))
    )
      throw new SourceError(unreadable);
    throw error;
  });
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new SourceError(unreadable);
    if (stat.size > MAX_BYTES) throw new SourceError(tooLarge);
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new SourceError(unreadable);
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}
