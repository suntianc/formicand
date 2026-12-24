import { splitUploadedFiles } from "../uploaded-files.js";
import { splitReferences } from "../references.js";
import { LINK_TARGET, fileReference, linkedFileReference } from "../rich-blocks.js";

const MENTION = new RegExp(`\`([^\`\\n]+)\`|\\[[^\\]\\n]*\\]\\(${LINK_TARGET}\\)|(?:^|\\s)@(\\S+)`, "gi");

function messageText(content) {
  return Array.isArray(content)
    ? content
        .map((part) => (typeof part === "string" ? part : part?.type === "text" ? part.text : ""))
        .join("")
    : typeof content === "string"
      ? content
      : "";
}

// Assistant text can mention project paths, but it cannot register an upload.
export function messageUploads(message) {
  if (message.role !== "user") return [];
  const { text } = splitReferences(messageText(message.content));
  return splitUploadedFiles(text).files;
}

export function sessionUploads(state) {
  const files = new Map();
  for (const item of state.detail?.messages ?? []) {
    for (const file of messageUploads(item)) files.set(file.uploadId, file);
  }
  for (const item of state.localMessages ?? []) {
    for (const file of item.localUploads ?? []) files.set(file.uploadId, file);
  }
  for (const file of state.attachments ?? []) {
    if (file.uploadId) files.set(file.uploadId, file);
  }
  return files;
}

// The transcript may be virtualized. Collect references from loaded turns,
// including turns which currently have no DOM, using the file chip grammar.
export function mentionedFiles(messages, fileTarget, canOpen) {
  const paths = new Set();
  for (const item of messages ?? []) {
    if (item.role !== "assistant" && item.role !== "user") continue;
    const text = messageText(item.content);
    for (const [, code, wrapped, plain, named] of text.matchAll(MENTION)) {
      const target = wrapped ?? plain;
      const ref = target ? linkedFileReference(target) : fileReference(code ?? named);
      if (!ref || !canOpen(ref.path) || fileTarget(ref.path)) continue;
      paths.delete(ref.path);
      paths.add(ref.path);
    }
  }
  return [...paths];
}
