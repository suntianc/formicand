import { readFile } from "node:fs/promises";
import { z } from "zod";
import { FormatError } from "./archive.js";
import { validateSignature } from "./formats.js";

// The binary PowerPoint reader represents each slide, including empty slides,
// as a section. Use the section boundaries instead of splitting plain text.
const presentation = z.object({
  sections: z.array(z.object({ elements: z.array(z.unknown()) }))
});
function slideText(item: unknown): string {
  if (!item || typeof item !== "object") return "";
  if ("text" in item && typeof item.text === "string") return item.text.replace(/\r\n?/g, "\n");
  if ("content" in item && Array.isArray(item.content)) return item.content.map(slideText).join("");
  if ("rows" in item && Array.isArray(item.rows)) return item.rows.map(slideText).join("\n");
  if ("cells" in item && Array.isArray(item.cells)) return item.cells.map(slideText).join("\t");
  return "";
}

export async function readLegacyOffice(
  bytes: Buffer,
  extension: string,
  page: number | undefined,
  emit: (value: string) => boolean
) {
  validateSignature(extension, bytes);
  // Load the WASM bytes explicitly so both Node and Electron use the packaged
  // implementation without a URL fetch, subprocess, or temporary document.
  const { default: init, WasmDocument } = await import("office-oxide-wasm/web");
  const wasm = new URL("./office_oxide_bg.wasm", import.meta.resolve("office-oxide-wasm/web"));
  await init({ module_or_path: await readFile(wasm) });
  let document;
  try {
    document = new WasmDocument(bytes, extension);
  } catch (error) {
    if (typeof error !== "string" && !(error instanceof WebAssembly.RuntimeError)) throw error;
    throw new FormatError("旧版 Office 文件损坏或格式不受支持。");
  }
  try {
    if (extension !== "ppt") {
      emit(document.plainText());
      return;
    }
    const { sections } = presentation.parse(document.toIr());
    const first = page ?? 1;
    if (!Number.isSafeInteger(first) || first < 1 || first > sections.length)
      throw new FormatError("幻灯片页码超出范围");
    for (let n = first; n <= (page ?? sections.length); n++) {
      if (!emit((n === first ? "" : "\n\n") + "[幻灯片 " + String(n) + "]\n")) break;
      if (!emit(sections[n - 1].elements.map(slideText).join("\n"))) break;
    }
    return sections.length;
  } finally {
    document.free();
  }
}
