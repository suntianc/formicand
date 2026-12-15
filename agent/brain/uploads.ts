import { randomBytes } from "node:crypto";
import { lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { RequestInputError } from "../../src/kit/request-input-error.js";

/** The largest file the owner can hand the brain in one message. */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
/** The most one request may carry of a file. */
export const UPLOAD_CHUNK_BYTES = 1024 * 1024;
/** How many files one message may carry. */
export const MAX_MESSAGE_FILES = 10;
const MAX_NAME_CHARS = 120;
const FOLDER = "uploads";

/** A file the owner sent with a message, kept in the brain's working folder. */
export interface MessageFile {
  name: string;
  /** Relative to the working folder, e.g. `uploads/k3x9a2-report.pdf`. */
  path: string;
  size: number;
  kind?: string;
  reference?: boolean;
}

/** The file's own name, without folders, characters a path cannot hold, or quotes that would end the brain's `<file>` line. */
function cleanName(value: string | null): string {
  const name = basename(String(value ?? "").replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f\u007f/:"<>]/g, "")
    .trim();
  if (!name || name === "." || name === "..") throw new RequestInputError("文件名不能为空");
  return Array.from(name).slice(-MAX_NAME_CHARS).join("");
}

/** Where an uploaded file named by its `uploads/…` path is; any other path is refused. */
function uploadedFile(work: string, path: string): string {
  const parts = path.split("/");
  if (parts.length !== 2 || parts[0] !== FOLDER || !/^[0-9a-f]{8}-[^/\\]+$/.test(parts[1]))
    throw new RequestInputError(`不是上传的文件：${path}`);
  return join(work, FOLDER, parts[1]);
}

async function sizeOf(file: string, path: string): Promise<number> {
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new RequestInputError(`文件不在了：${path}`);
    throw error;
  }
  if (!info.isFile()) throw new RequestInputError(`不是上传的文件：${path}`);
  return info.size;
}

/**
 * Take one piece of an uploaded file. The first piece (`name`) starts the
 * file under `uploads/`, with a short random prefix so two files of the same
 * name both stay; each next one (`path`, `offset`) adds to it where the last
 * ended. A file is sent in pieces because the link drops a request whose
 * unread body piles up past a few MB. A refused piece removes the file.
 */
export async function saveUpload(
  work: string,
  query: URLSearchParams,
  body: AsyncIterable<Buffer>
): Promise<MessageFile> {
  const continued = query.get("path");
  let file: string;
  let path: string;
  let start = 0;
  if (continued === null) {
    const name = cleanName(query.get("name"));
    await mkdir(join(work, FOLDER), { recursive: true, mode: 0o700 });
    path = `${FOLDER}/${randomBytes(4).toString("hex")}-${name}`;
    file = uploadedFile(work, path);
  } else {
    path = continued;
    file = uploadedFile(work, path);
    start = await sizeOf(file, path);
  }
  try {
    if (continued !== null && query.get("offset") !== String(start))
      throw new RequestInputError(`文件接续的位置不对：${path}`);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of body) {
      size += chunk.length;
      if (size > UPLOAD_CHUNK_BYTES) throw new RequestInputError("这一段文件太大");
      if (start + size > MAX_UPLOAD_BYTES)
        throw new RequestInputError(`文件太大，最多 ${String(MAX_UPLOAD_BYTES / 1024 / 1024)} MB`);
      chunks.push(chunk);
    }
    await writeFile(file, Buffer.concat(chunks), { flag: continued === null ? "wx" : "a", mode: 0o600 });
    return { name: path.slice(FOLDER.length + 10), path, size: start + size };
  } catch (error) {
    await rm(file, { force: true });
    throw error;
  }
}

/** The files a message names, each one uploaded earlier. */
export async function messageFiles(work: string, value: unknown): Promise<MessageFile[]> {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string"))
    throw new RequestInputError("files 须为文件路径列表");
  const paths = value as string[];
  if (paths.length > MAX_MESSAGE_FILES)
    throw new RequestInputError(`一条消息最多带 ${String(MAX_MESSAGE_FILES)} 个文件`);
  return Promise.all(
    paths.map(async (path) => ({
      name: path.slice(FOLDER.length + 10),
      path,
      size: await sizeOf(uploadedFile(work, path), path)
    }))
  );
}
