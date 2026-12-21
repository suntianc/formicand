import { parseInWorker } from "./parser.js";
import type { TextRange } from "./text-range.js";

interface PageRequest {
  source: string | Uint8Array;
  page: number;
  target: "preview" | "model";
}
interface TextRequest {
  source: string | Uint8Array;
  page?: number;
  offset: number;
  limit: number;
  target: "text";
}
export type PdfRequest = PageRequest | TextRequest;
export type PdfPage = { image: string; page: number; pages: number };
export type PdfText = ReturnType<TextRange["result"]> & { pages: number; page?: number };
const worker = new URL("./pdf-page-worker.js", import.meta.url);

export async function renderPdfPage(request: PageRequest): Promise<PdfPage | { notice: string }> {
  try {
    return await parseInWorker<PdfPage>(worker, request, "无法预览这个 PDF。");
  } catch (error) {
    if (error instanceof Error) return { notice: error.message };
    throw error;
  }
}

export function readPdfText(options: Omit<TextRequest, "target">) {
  const request: TextRequest = { ...options, target: "text" };
  return parseInWorker<PdfText>(worker, request, "无法提取 PDF 文字。");
}
