import { readSource, SourceError } from "./source.js";
import { readFile } from "node:fs/promises";
import { parentPort, workerData } from "node:worker_threads";
import { type PDFiumDocument, PDFiumLibrary, PDFiumModule } from "@hyzyla/pdfium";
import { PNG } from "pngjs";
import type { PdfPage, PdfText, PdfRequest } from "./pdf-page.js";
import { TextRange } from "./text-range.js";

type Notice = { notice: string };

const INVALID = "PDF 已损坏或格式不正确。";

// PDFium searches its virtual filesystem for substitutes when a PDF omits
// a font. The Emscripten filesystem exports are absent from the package types.
interface FontFileSystem {
  FS_createPath(root: string, path: string, read: boolean, write: boolean): void;
  FS_createDataFile(
    path: string,
    name: string,
    data: Uint8Array,
    read: boolean,
    write: boolean,
    own: boolean
  ): void;
}

function hasFontFileSystem(module: object): module is FontFileSystem {
  return (
    "FS_createPath" in module &&
    typeof module.FS_createPath === "function" &&
    "FS_createDataFile" in module &&
    typeof module.FS_createDataFile === "function"
  );
}

function initPdfium() {
  return PDFiumLibrary.initBase({
    async vendor(options) {
      const [module, font] = await Promise.all([
        PDFiumModule(options),
        readFile(new URL("./fonts/FormicandSansSC-Regular.ttf", import.meta.url))
      ]);
      if (!hasFontFileSystem(module)) throw new Error("PDFium 无法加载内置字体");
      module.FS_createPath("/", "usr/share/fonts", true, true);
      module.FS_createDataFile("/usr/share/fonts", "FormicandSansSC-Regular.ttf", font, true, false, true);
      return module;
    }
  });
}

function extractText(
  document: PDFiumDocument,
  pages: number,
  request: Extract<PdfRequest, { target: "text" }>
): PdfText {
  const { offset, limit, page } = request;
  const range = new TextRange(offset, limit);
  const first = page ?? 1;
  for (let number = first; number <= (page ?? pages); number++) {
    if (!range.append((number === first ? "" : "\n\n") + "[第 " + String(number) + " 页]\n")) break;
    const selected = document.getPage(number - 1);
    try {
      const text = selected.getText().replace(/\r\n?/g, "\n");
      if (!range.append(text.trim() ? text : "（此页无可提取文字，可用 render=true 查看页面）")) break;
    } finally {
      selected.close();
    }
  }
  return { ...range.result(), pages, page };
}

async function parse(request: PdfRequest): Promise<PdfPage | PdfText | Notice> {
  const { source, page, target } = request;
  if (page !== undefined && (!Number.isSafeInteger(page) || page < 1))
    return { notice: "PDF 页码超出范围。" };
  const bytes = await readSource(source, "PDF");
  if (bytes.length === 0) return { notice: INVALID };
  const library = await initPdfium();
  try {
    const document = await library.loadDocument(bytes);
    try {
      const pages = document.getPageCount();
      if (pages < 1) return { notice: INVALID };
      if (page !== undefined && page > pages) return { notice: "PDF 页码超出范围。" };
      if (request.target === "text") return extractText(document, pages, request);
      const selected = document.getPage(request.page - 1);
      const { originalWidth, originalHeight } = selected.getOriginalSize();
      if (!(originalWidth > 0 && originalHeight > 0 && Number.isFinite(originalWidth + originalHeight)))
        return { notice: INVALID };
      const edge = target === "preview" ? 2048 : 1600;
      const scale = Math.min(
        target === "preview" ? 2.5 : 1.5,
        edge / Math.max(originalWidth, originalHeight)
      );
      const { data, width, height } = await selected.render({
        width: Math.min(edge, Math.ceil(originalWidth * scale)),
        height: Math.min(edge, Math.ceil(originalHeight * scale)),
        renderFormFields: true
      });
      const png = new PNG();
      png.width = width;
      png.height = height;
      png.data = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      const image = PNG.sync.write(png, { deflateLevel: 3 }).toString("base64");
      return { image, page: request.page, pages };
    } finally {
      document.destroy();
    }
  } finally {
    library.destroy();
  }
}

// PDFium's wrapper reports load failures as plain Errors. Only send known
// messages to the client, never a filesystem path or a parser diagnostic.
function failure(error: unknown): Notice {
  if (error instanceof Error) {
    if (error instanceof SourceError) return { notice: error.message };
    if (error.message === "Password required or incorrect password")
      return { notice: "此 PDF 需要密码，请用其他应用打开。" };
    if (error.message === "Unsupported security scheme")
      return { notice: "此 PDF 的加密方式不受支持，请用其他应用打开。" };
    if (error.message === "File not in PDF format or corrupted") return { notice: INVALID };
  }
  throw error;
}

const port = parentPort;
if (!port) throw new Error("PDF 预览只能在工作线程里运行");
const result = await parse(workerData).catch(failure);
port.postMessage("notice" in result ? result : { value: result });
