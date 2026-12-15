import { readTaskInput, type InputFile } from "./input-store.js";
import { readAttachment, type AttachmentOptions, type ExtractedDocument } from "../kit/attachments/reader.js";
export { extractDocument, type ExtractedDocument } from "../kit/attachments/reader.js";

export interface InputDocument extends ExtractedDocument {
  file: InputFile;
  absolutePath: string;
}
export async function readInputDocument(
  taskRoot: string,
  uploadId: string,
  options: AttachmentOptions = {}
): Promise<InputDocument> {
  return readStoredDocument(await readTaskInput(taskRoot, uploadId), options);
}
export async function readStoredDocument(
  input: { file: InputFile; bytes: Buffer; absolutePath: string },
  options: AttachmentOptions = {}
): Promise<InputDocument> {
  return { file: input.file, absolutePath: input.absolutePath, ...(await readAttachment(input, options)) };
}
