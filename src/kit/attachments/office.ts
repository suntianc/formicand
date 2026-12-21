import { posix } from "node:path";
import { stripRtf } from "rtf-to-text";
import { SaxesParser } from "saxes";
import { FormatError, withZip, type ZipContents } from "./archive.js";
import { TextRange } from "./text-range.js";
import { readSource } from "./source.js";
import { readLegacyOffice } from "./legacy-office.js";

export interface OfficeRequest {
  source: string | Uint8Array;
  extension: string;
  page?: number;
  offset: number;
  limit: number;
}

interface Visitor {
  open?(tag: string, attributes: Partial<Record<string, string>>): void;
  text?(value: string): void;
  close?(tag: string): void;
}

function local(tag: string) {
  return tag.slice(tag.lastIndexOf(":") + 1);
}

// Parse only the parts that contain document text. No external resources,
// formulas, embedded objects or macros are evaluated.
function visit(bytes: Buffer, visitor: Visitor) {
  const parser = new SaxesParser({ xmlns: false });
  parser.on("doctype", () => {
    throw new FormatError("文档不支持外部声明");
  });
  parser.on("opentag", (tag) => visitor.open?.(local(tag.name), tag.attributes));
  parser.on("closetag", (tag) => visitor.close?.(local(tag.name)));
  if (visitor.text) {
    parser.on("text", visitor.text);
    parser.on("cdata", visitor.text);
  }
  const encoding = bytes[0] === 0xff ? "utf-16le" : bytes[0] === 0xfe ? "utf-16be" : "utf-8";
  const decoder = new TextDecoder(encoding, { fatal: true });
  const chunk = 65536;
  for (let i = 0; i < bytes.length; i += chunk)
    parser.write(decoder.decode(bytes.subarray(i, i + chunk), { stream: true }));
  parser.write(decoder.decode()).close();
}

type Emit = (text: string) => void;

function paragraphs(xml: Buffer, emit: Emit, odf = false) {
  let visible = false;
  let separator = "";
  let cell = false;
  function add(text: string) {
    if (!text) return;
    emit(separator + text);
    separator = "";
  }
  visit(xml, {
    open(tag, props) {
      if (odf) {
        if (tag === "p" || tag === "h") visible = true;
        if (visible && tag === "s")
          add(" ".repeat(Math.min(1000, Math.max(1, Number(props["text:c"]) || 1))));
      } else {
        if (tag === "t") visible = true;
        if (tag === "tr") cell = false;
        if (tag === "tc") {
          if (cell) separator = "\t";
          cell = true;
        }
      }
      if (tag === "tab") add("\t");
      if (tag === "br" || tag === "cr" || tag === "line-break") add("\n");
    },
    text(value) {
      if (visible) add(value);
    },
    close(tag) {
      if (tag === "t" && !odf) visible = false;
      if (tag === "p" || tag === "h" || tag === "tr") {
        if (odf) visible = false;
        separator = "\n";
      }
    }
  });
}

// Relationship IDs, not ZIP order or numbered filenames, determine slide and sheet order.
async function parts(zip: ZipContents, slides: boolean) {
  const base = slides ? "ppt" : "xl";
  const file = slides ? "presentation.xml" : "workbook.xml";
  const targets = new Map<string, string>();
  visit(await zip.read(base + "/_rels/" + file + ".rels"), {
    open(tag, attrs) {
      if (tag !== "Relationship" || attrs.TargetMode === "External") return;
      if (!attrs.Id || !attrs.Target) throw new FormatError("文档页引用无效");
      const target = posix.resolve("/" + base, attrs.Target).slice(1);
      if (target.startsWith(base + "/")) targets.set(attrs.Id, target);
    }
  });
  const list: { name: string; file: string }[] = [];
  const seen = new Set<string>();
  visit(await zip.read(base + "/" + file), {
    open(tag, attrs) {
      if (tag !== (slides ? "sldId" : "sheet")) return;
      const key = Object.keys(attrs).find((k) => k.endsWith(":id"));
      const id = key && attrs[key];
      const path = id && targets.get(id);
      if (!path || !zip.files.has(path) || seen.has(path)) throw new FormatError("文档页引用无效");
      seen.add(path);
      list.push({ file: path, name: attrs.name ?? "" });
    }
  });
  return list;
}

async function sharedStrings(zip: ZipContents) {
  const strings: string[] = [];
  const file = "xl/sharedStrings.xml";
  if (!zip.files.has(file)) return strings;
  let value = "",
    active = false;
  visit(await zip.read(file), {
    open(tag) {
      if (tag === "t") active = true;
    },
    text(text) {
      if (active) value += text;
    },
    close(tag) {
      if (tag === "t") active = false;
      if (tag === "si") {
        strings.push(value);
        value = "";
      }
    }
  });
  return strings;
}

function worksheet(xml: Buffer, strings: string[], emit: Emit) {
  let row = 0,
    column = 0;
  let type = "",
    field = "",
    value = "",
    formula = "";
  visit(xml, {
    open(tag, attrs) {
      if (tag === "row") {
        row = Number(attrs.r) || row + 1;
        column = 0;
        emit("\n[行 " + String(row) + "] ");
      }
      if (tag === "c") {
        const letters = /^[A-Z]{1,3}/.exec(attrs.r ?? "")?.[0];
        const next = letters
          ? [...letters].reduce((col, c) => col * 26 + c.charCodeAt(0) - 64, 0)
          : column + 1;
        if (next > 16384) throw new FormatError("工作表列数超过范围");
        emit("\t".repeat(Math.max(0, next - Math.max(1, column))));
        column = next;
        type = attrs.t ?? "";
        value = formula = "";
      }
      if (tag === "v" || tag === "f" || tag === "t") field = tag;
    },
    text(text) {
      if (field === "f") formula += text;
      if (field === "v" || field === "t") value += text;
    },
    close(tag) {
      if (tag === field) field = "";
      if (tag !== "c") return;
      if (formula) emit("=" + formula);
      else if (type === "s") emit(strings[Number(value)] ?? "");
      else if (type === "b") emit(value === "1" ? "True" : "False");
      else emit(value);
    }
  });
}

export async function readOffice({ source, extension, page, offset, limit }: OfficeRequest) {
  const bytes = await readSource(source);
  const range = new TextRange(offset, limit);
  // Reaching the requested end stops XML parsing and inflation of later sheets.
  const full = new Error("section complete");
  const emit: Emit = (text) => {
    if (!range.append(text)) throw full;
  };
  let pages: number | undefined;
  try {
    if (extension === "doc" || extension === "xls" || extension === "ppt") {
      pages = await readLegacyOffice(bytes, extension, page, (text) => range.append(text));
    } else if (extension === "rtf") {
      if (!bytes.subarray(0, 5).equals(Buffer.from("{\\rtf"))) throw new FormatError("RTF 文件格式不正确");
      emit(stripRtf(bytes.toString("latin1")));
    } else
      await withZip(bytes, async (zip) => {
        if (extension === "docx") return paragraphs(await zip.read("word/document.xml"), emit);
        if (extension === "odt" || extension === "ods")
          return paragraphs(await zip.read("content.xml"), emit, true);
        if (extension === "pptx") {
          const slides = await parts(zip, true);
          pages = slides.length;
          if (page !== undefined && (!Number.isSafeInteger(page) || page < 1 || page > pages))
            throw new FormatError("幻灯片页码超出范围");
          const first = page ?? 1;
          for (let n = first; n <= (page ?? pages); n++) {
            emit((n === first ? "" : "\n\n") + "[幻灯片 " + String(n) + "]\n");
            paragraphs(await zip.read(slides[n - 1].file), emit);
          }
        } else if (extension === "xlsx") {
          const strings = await sharedStrings(zip);
          let first = true;
          for (const sheet of await parts(zip, false)) {
            emit((first ? "" : "\n\n") + "[工作表 " + sheet.name + "]");
            first = false;
            worksheet(await zip.read(sheet.file), strings, emit);
          }
        } else throw new FormatError("不支持的文档格式");
      });
  } catch (error) {
    if (error !== full) throw error;
  }
  return { ...range.result(), ...(pages === undefined ? {} : { page, pages }) };
}
