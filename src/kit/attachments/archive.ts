import { once } from "node:events";
import { buffer } from "node:stream/consumers";
import { crc32, gunzipSync } from "node:zlib";
import { Parser } from "tar";
import { fromBufferPromise, type Entry } from "yauzl";
import { TextRange } from "./text-range.js";

// The same limits apply to compressed documents and files sent to an agent.
// No member name is ever used as a path on the host.
const MAX_EXPANDED = 128 * 1024 * 1024;
const MAX_MEMBER = 25 * 1024 * 1024;
const MAX_ENTRIES = 2048;
const TOO_LARGE = "压缩包解压后过大或包含太多文件";
const UNSAFE = "压缩包包含不安全的文件名";
export class FormatError extends Error {}

function memberName(path: string) {
  const name = path.replace(/^\.\//, "").replace(/\/$/, "");
  if (
    path.length > 1024 ||
    /[\\:]/.test(name) ||
    Array.from(name).some((c) => c.charCodeAt(0) < 32) ||
    name.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new FormatError(UNSAFE);
  return name;
}

class Members {
  readonly files = new Map<string, number>();
  private expanded = 0;
  private count = 0;
  add(path: string, size: number, directory: boolean) {
    this.expanded += size;
    if (!Number.isSafeInteger(size) || size < 0 || ++this.count > MAX_ENTRIES || this.expanded > MAX_EXPANDED)
      throw new FormatError(TOO_LARGE);
    if (directory && (path === "." || path === "./")) return;
    const name = memberName(path);
    if (directory) return;
    if (this.files.has(name)) throw new FormatError("压缩包包含重名文件");
    this.files.set(name, size);
    return name;
  }
}

export interface ZipContents {
  files: ReadonlyMap<string, number>;
  read(name: string): Promise<Buffer>;
}

/** Enumerate and check *all* entries before reading any requested member. */
export async function withZip<T>(data: Buffer, inspect: (zip: ZipContents) => Promise<T>): Promise<T> {
  const archive = await fromBufferPromise(data, { strictFileNames: true });
  try {
    if (archive.entryCount > MAX_ENTRIES) throw new FormatError(TOO_LARGE);
    const entries = new Map<string, Entry>();
    const members = new Members();
    for await (const item of archive.eachEntry()) {
      if (item.isEncrypted() || ((item.externalFileAttributes >>> 16) & 0xf000) === 0xa000)
        throw new FormatError("压缩包包含加密文件或符号链接");
      const name = members.add(item.fileName, item.uncompressedSize, item.fileName.endsWith("/"));
      if (name) entries.set(name, item);
    }
    return await inspect({
      files: members.files,
      async read(name) {
        const item = entries.get(name);
        if (!item) throw new FormatError("压缩包内没有这个文件");
        const data = await buffer(await archive.openReadStreamPromise(item));
        if (data.length !== item.uncompressedSize || crc32(data) !== item.crc32)
          throw new FormatError("压缩文件校验失败");
        return data;
      }
    });
  } catch (error) {
    if (
      error instanceof Error &&
      /^(invalid relative path|absolute path|invalid characters in fileName):/.test(error.message)
    )
      throw new FormatError(UNSAFE);
    throw error;
  } finally {
    archive.close();
  }
}

function checkSize(size: number) {
  if (size > MAX_MEMBER) throw new FormatError("单个压缩文件展开后超过 25 MB");
}

async function tarMembers(bytes: Buffer, selected?: string) {
  // Include padding, PAX records and headers in the actual inflation limit.
  const raw = gunzipSync(bytes, { maxOutputLength: MAX_EXPANDED });
  if (raw[0] === 0x1f && raw[1] === 0x8b) throw new FormatError("不展开嵌套压缩包");
  const members = new Members();
  const chunks: Buffer[] = [];
  const parser = new Parser({
    strict: true,
    brotli: false,
    zstd: false,
    onReadEntry(entry) {
      const directory = entry.type === "Directory";
      if (!directory && entry.type !== "File" && entry.type !== "OldFile")
        throw new FormatError("压缩包包含链接或不支持的条目");
      const name = members.add(entry.path, entry.size, directory);
      if (name && name === selected) {
        checkSize(entry.size);
        entry.on("data", (chunk: Buffer) => chunks.push(chunk));
      }
      entry.resume();
    }
  });
  parser.on("ignoredEntry", () => {
    throw new FormatError("压缩包包含链接或不支持的条目");
  });
  const done = once(parser, "end");
  parser.end(raw);
  await done;
  return { files: members.files, data: Buffer.concat(chunks) };
}

export interface ArchiveRequest {
  zip: boolean;
  bytes: Uint8Array;
  entry?: string;
  start: number;
  offset: number;
  limit: number;
}

export async function readArchive({ zip, bytes, entry, start, offset, limit }: ArchiveRequest) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const selected = entry === undefined ? undefined : memberName(entry);
  function list(files: ReadonlyMap<string, number>) {
    const entries = Array.from(files, ([name, size]) => ({ name, size }));
    const range = new TextRange(offset, limit);
    range.append(entries.map((item) => item.name + "\t" + String(item.size) + " B").join("\n"));
    return { entries: entries.slice(start, start + 100), count: files.size, ...range.result() };
  }
  if (zip)
    return withZip(data, async (archive) => {
      if (!selected) return list(archive.files);
      checkSize(archive.files.get(selected) ?? 0);
      return { entry: selected, bytes: await archive.read(selected) };
    });
  const tar = await tarMembers(data, selected);
  if (!selected) return list(tar.files);
  if (!tar.files.has(selected)) throw new FormatError("压缩包内没有这个文件");
  if (tar.data.length !== tar.files.get(selected)) throw new FormatError("压缩文件大小不符");
  return { entry: selected, bytes: tar.data };
}
