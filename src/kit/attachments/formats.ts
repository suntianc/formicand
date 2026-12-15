import { basename, extname } from "node:path";
import { RequestInputError } from "../request-input-error.js";

const types = new Map<string, [string, string]>([
  ["png", ["image", "image/png"]],
  ["jpg", ["image", "image/jpeg"]],
  ["jpeg", ["image", "image/jpeg"]],
  ["webp", ["image", "image/webp"]],
  ["gif", ["image", "image/gif"]],
  ["heic", ["image", "image/heic"]],
  ["heif", ["image", "image/heif"]],
  ["avif", ["image", "image/avif"]],
  ["pdf", ["pdf", "application/pdf"]],
  ["docx", ["office", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"]],
  ["pptx", ["office", "application/vnd.openxmlformats-officedocument.presentationml.presentation"]],
  ["xlsx", ["office", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]],
  ["doc", ["office", "application/msword"]],
  ["xls", ["office", "application/vnd.ms-excel"]],
  ["ppt", ["office", "application/vnd.ms-powerpoint"]],
  ["odt", ["office", "application/vnd.oasis.opendocument.text"]],
  ["ods", ["office", "application/vnd.oasis.opendocument.spreadsheet"]],
  ["rtf", ["office", "application/rtf"]],
  ["zip", ["archive", "application/zip"]],
  ["tar.gz", ["archive", "application/gzip"]],
  ["tgz", ["archive", "application/gzip"]],
  ["mp3", ["audio", "audio/mpeg"]],
  ["wav", ["audio", "audio/wav"]],
  ["m4a", ["audio", "audio/mp4"]],
  ["mp4", ["video", "video/mp4"]],
  ["mov", ["video", "video/quicktime"]],
  ["webm", ["video", "video/webm"]]
]);
const textExtensions = new Set(
  (
    "txt md markdown csv tsv json jsonl yaml yml xml html htm mmd mermaid css js mjs cjs ts tsx jsx py sh sql log ini toml tex svg " +
    "diff patch go rs java c h cc cpp cxx hpp hxx cs kt kts swift vue scss ipynb bash zsh rb php svelte dart lua r less sass graphql proto gradle"
  ).split(" ")
);
const textNames = new Set([
  "dockerfile",
  "makefile",
  ".gitignore",
  ".dockerignore",
  "cmakelists.txt",
  "license"
]);

export function attachmentFormat(name: string) {
  const filename = basename(name).toLowerCase();
  const extension = filename.endsWith(".tar.gz") ? "tar.gz" : extname(filename).slice(1);
  const type = types.get(extension);
  if (type) return { extension, kind: type[0], mimeType: type[1] };
  if (textNames.has(filename) || textExtensions.has(extension))
    return { extension: extension || "txt", kind: "text", mimeType: "text/plain; charset=utf-8" };
  return undefined;
}

export function validateSignature(extension: string, head: Buffer) {
  const prefix = head.toString("latin1", 0, 16);
  const brand = head.toString("latin1", 8, 32);
  const iso = prefix.slice(4, 8) === "ftyp";
  const matches = () => {
    switch (extension) {
      case "png":
        return prefix.startsWith("\x89PNG\r\n\x1a\n");
      case "jpeg":
      case "jpg":
        return prefix.startsWith("\xff\xd8\xff");
      case "gif":
        return /^GIF8[79]a/.test(prefix);
      case "webp":
        return prefix.startsWith("RIFF") && prefix.slice(8, 12) === "WEBP";
      case "pdf":
        return prefix.startsWith("%PDF-");
      case "heif":
      case "heic":
        return iso && /hei[cfsx]|hev[cx]|mif1|msf1/.test(brand);
      case "avif":
        return iso && /avi[fs]/.test(brand);
      case "zip":
        return /^PK(?:\x03\x04|\x05\x06)/.test(prefix);
      case "docx":
      case "pptx":
      case "xlsx":
      case "odt":
      case "ods":
        return prefix.startsWith("PK\x03\x04");
      case "doc":
      case "ppt":
      case "xls":
        return prefix.startsWith("\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1");
      case "rtf":
        return prefix.startsWith("{\\rtf");
      case "tgz":
      case "tar.gz":
        return prefix.startsWith("\x1f\x8b\x08");
      case "mp3":
        return prefix.startsWith("ID3") || (head[0] === 255 && (head[1] & 224) === 224);
      case "wav":
        return /^(RIFF|RF64)/.test(prefix) && prefix.slice(8, 12) === "WAVE";
      case "m4a":
      case "mp4":
      case "mov":
        return (
          (iso && !/^(hei.|mif1|msf1|avi[fs])/.test(brand)) ||
          (extension === "mov" && /^(moov|mdat|wide)/.test(prefix.slice(4)))
        );
      case "webm":
        return prefix.startsWith("\x1a\x45\xdf\xa3");
      default:
        return true;
    }
  };
  if (!matches()) throw new RequestInputError("文件内容与扩展名不一致，未添加");
}
