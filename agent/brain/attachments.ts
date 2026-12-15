import { randomUUID } from "node:crypto";
import { lstat, mkdir, opendir, readFile, realpath, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { attachmentFormat } from "../../src/kit/attachments/formats.js";
import { localReference, readLocalReference } from "../../src/kit/attachments/reference.js";
import { attachmentUsage, readAttachment, type AttachmentOptions } from "../../src/kit/attachments/reader.js";
import { containsFilePath } from "../../src/kit/file-path.js";
import { RequestInputError } from "../../src/kit/request-input-error.js";
import { brainPaths } from "./launch.js";
import { MAX_MESSAGE_FILES, MAX_UPLOAD_BYTES, messageFiles, type MessageFile } from "./uploads.js";

const REFERENCE = /^references\/[0-9a-f-]{36}$/;
const WORK = "work/";
const noFile = () => new RequestInputError("找不到 Queen 上的文件，请重新选择");
const invalid = () => new RequestInputError("仅可引用 Queen 工作目录或本机选定的文件");

/** Keep the Agent's private storage paths off the device link and out of model errors. */
function fileError(error: unknown): never {
  if (
    ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "ENAMETOOLONG"].includes(
      (error as NodeJS.ErrnoException).code ?? ""
    )
  )
    throw noFile();
  throw error;
}

async function selected(home: string, value: unknown) {
  const item = await localReference(value, MAX_UPLOAD_BYTES);
  if (
    containsFilePath(await realpath(home), item.path) &&
    !containsFilePath(await realpath(brainPaths(home).work), item.path)
  )
    throw invalid();
  return item;
}

/** Only the owner-only control channel registers originals. The device link sees opaque handles. */
export async function keepReference(home: string, value: unknown): Promise<MessageFile> {
  const item = await selected(home, value);
  const id = randomUUID();
  const folder = join(home, "references");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  if (!(await lstat(folder)).isDirectory()) throw invalid();
  await writeFile(join(folder, id), JSON.stringify({ path: item.path, kind: item.kind }), {
    mode: 0o600,
    flag: "wx"
  });
  return { name: item.name, path: "references/" + id, kind: item.kind, reference: true, size: item.size };
}

async function resolveFile(home: string, path: string) {
  const { work } = brainPaths(home);
  if (REFERENCE.test(path)) {
    const target = join(await realpath(home), path);
    if ((await realpath(target)) !== target || !(await lstat(target)).isFile()) throw invalid();
    const saved = await readFile(target, "utf8");
    const record = JSON.parse(saved) as { path: string; kind: string };
    const item = await selected(home, record.path);
    if (item.path !== record.path || item.kind !== record.kind) throw invalid();
    return {
      file: { name: item.name, path, size: item.size, kind: item.kind, reference: true },
      absolutePath: item.path
    };
  }
  if (path.startsWith(WORK)) {
    const parts = path.slice(WORK.length).split("/");
    if (parts.some((part) => !part || part === "." || part === ".." || /[\\:\x00-\x1f]/.test(part)))
      throw invalid();
    const root = await realpath(work);
    const full = join(root, ...parts);
    if (!containsFilePath(root, full) || (await realpath(full)) !== full) throw invalid();
    const item = await localReference(full, MAX_UPLOAD_BYTES);
    return {
      file: { name: item.name, path, size: item.size, kind: item.kind, reference: true },
      absolutePath: item.path
    };
  }
  const [file] = await messageFiles(work, [path]);
  const root = await realpath(work);
  const absolutePath = join(root, file.path);
  if ((await realpath(absolutePath)) !== absolutePath) throw invalid();
  return { file, absolutePath };
}

export async function attachedFiles(home: string, value: unknown): Promise<MessageFile[]> {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string") ||
    value.length > MAX_MESSAGE_FILES
  )
    throw new RequestInputError("一条消息最多带 10 个文件");
  return Promise.all(
    (value as string[]).map(async (path) => (await resolveFile(home, path).catch(fileError)).file)
  );
}

/** @ completes one directory at a time, entirely on this Queen. */
export function queenPaths(home: string, query: string) {
  return listPaths(home, query).catch(fileError);
}

async function listPaths(home: string, query: string) {
  const { work } = brainPaths(home);
  await mkdir(work, { recursive: true, mode: 0o700 });
  const root = await realpath(work);
  const parts = query.split("/");
  const needle = parts.pop()?.toLowerCase() ?? "";
  if (query.length > 512 || /[\\:\x00-\x1f]/.test(query) || parts.some((p) => !p || p === "." || p === ".."))
    throw invalid();
  const directory = join(root, ...parts);
  if (!containsFilePath(root, directory) || (await realpath(directory)) !== directory) throw invalid();
  const result = [];
  let scanned = 0;
  for await (const item of await opendir(directory)) {
    if (++scanned > 3000 || result.length >= 30) break;
    if (!item.name.toLowerCase().includes(needle) || item.name.startsWith(".") || item.isSymbolicLink())
      continue;
    if (!item.isDirectory() && (!item.isFile() || !attachmentFormat(item.name))) continue;
    const key = relative(root, join(directory, item.name)).split(sep).join("/");
    const target = await lstat(join(directory, item.name));
    if (target.isFile() && target.size > MAX_UPLOAD_BYTES) continue;
    result.push({
      name: item.name,
      path: WORK + key,
      size: item.isDirectory() ? 0 : target.size,
      kind: item.isDirectory() ? "directory" : attachmentFormat(item.name)?.kind,
      reference: true
    });
  }
  return result;
}

export async function queenAttachment(home: string, path: string) {
  const { file, absolutePath } = await resolveFile(home, path).catch(fileError);
  const format =
    file.kind === "directory" ? { kind: "directory", mimeType: "text/plain" } : attachmentFormat(file.name);
  if (!format) throw new RequestInputError("该格式暂不支持预览，原件已保留");
  const bytes = await readLocalReference(absolutePath, format.kind, MAX_UPLOAD_BYTES, file.name).catch(
    fileError
  );
  return { file: { ...file, kind: format.kind, mimeType: format.mimeType }, bytes, absolutePath };
}

export async function queenRead(home: string, path: string, options: AttachmentOptions) {
  const input = await queenAttachment(home, path);
  const { file } = input;
  const content = await readAttachment(input, options);
  return { file, ...content };
}

export function registerAttachmentTool(pi: ExtensionAPI, home: string, supportsImages: boolean) {
  pi.registerTool({
    name: "read_attachment",
    label: "Read attachment",
    description: "Use the exact path from a <file> in the owner's message. " + attachmentUsage,
    parameters: Type.Object(
      {
        path: Type.String(),
        entry: Type.Optional(Type.String()),
        entryStart: Type.Optional(Type.Integer({ minimum: 0, maximum: 2048 })),
        offset: Type.Optional(Type.Number()),
        limit: Type.Optional(Type.Number()),
        page: Type.Optional(Type.Number()),
        render: Type.Optional(Type.Boolean()),
        time: Type.Optional(Type.Number()),
        transcribe: Type.Optional(Type.Boolean())
      },
      { additionalProperties: false }
    ),
    async execute(_id, params) {
      const { image, mimeType, ...details } = await queenRead(home, params.path, {
        entry: params.entry,
        entryStart: params.entryStart,
        offset: params.offset,
        limit: params.limit,
        page: params.page,
        render: params.render,
        time: params.time,
        transcribe: params.transcribe,
        supportsImages
      });
      const text = { type: "text" as const, text: JSON.stringify(details) };
      return {
        content: image && mimeType ? [text, { type: "image" as const, data: image, mimeType }] : [text],
        details
      };
    }
  });
}
