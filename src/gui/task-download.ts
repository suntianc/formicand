import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { BrowserUseError } from "./browser-contracts.js";

export const maxDownloadBytes = 20 * 1024 * 1024;

/** Copies a finished browser download into the Task's visual/downloads, never through a link. */
export async function saveTaskDownload(
  taskDirectory: string,
  source: string,
  suggestedName: string,
  signal: AbortSignal,
  limit = maxDownloadBytes
) {
  signal.throwIfAborted();
  const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  let destination: string | undefined,
    created = false;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit)
      throw new BrowserUseError(
        "download_limit",
        "Download exceeds the accepted file byte limit",
        "sent",
        true
      );
    const root = await realpath(taskDirectory);
    let directory = root;
    for (const part of ["visual", "downloads"]) {
      directory = join(directory, part);
      try {
        await mkdir(directory, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const stat = await lstat(directory),
        actual = await realpath(directory),
        rel = relative(root, actual);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        rel === ".." ||
        rel.startsWith(`..${sep}`) ||
        isAbsolute(rel)
      )
        throw new BrowserUseError("download_path", "Download directory escapes the Task", "sent", true);
    }
    const filename =
      basename(suggestedName)
        .replace(/[^\p{L}\p{N}_.-]/gu, "_")
        .slice(0, 120) || "download";
    const leaf = `dl_${randomUUID()}_${filename}`;
    destination = join(directory, leaf);
    const target = await open(destination, "wx", 0o600);
    created = true;
    const hash = createHash("sha256");
    let bytes = 0;
    try {
      const buffer = Buffer.alloc(64 * 1024);
      for (;;) {
        signal.throwIfAborted();
        const read = await file.read(buffer, 0, buffer.length, bytes);
        if (!read.bytesRead) break;
        if (bytes + read.bytesRead > limit)
          throw new BrowserUseError(
            "download_limit",
            "Download exceeds the accepted file byte limit",
            "sent",
            true
          );
        const chunk = buffer.subarray(0, read.bytesRead);
        hash.update(chunk);
        await target.writeFile(chunk, { signal });
        bytes += read.bytesRead;
      }
    } finally {
      await target.close();
    }
    signal.throwIfAborted();
    return { path: `visual/downloads/${leaf}`, scope: "task", filename, bytes, sha256: hash.digest("hex") };
  } catch (error) {
    // eslint-disable-next-line no-restricted-syntax -- 删除未完成的下载目标是失败路径上的清理；unlink 失败不能覆盖下面重新抛出的原始错误
    if (created && destination) await unlink(destination).catch(() => {});
    throw error;
  } finally {
    await file.close();
  }
}
