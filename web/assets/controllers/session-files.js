import { splitUploadedFiles } from "../uploaded-files.js";
import { splitReferences } from "../references.js";
import { fileReference, linkedFileReference } from "../rich-blocks.js";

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
    for (const match of text.matchAll(/`([^`\n]+)`|\[[^\]\n]*\]\(([^)\n]+)\)|(?:^|\s)@(\S+)/g)) {
      const ref = match[2] ? linkedFileReference(match[2]) : fileReference(match[1] ?? match[3]);
      if (!ref || !canOpen(ref.path) || fileTarget(ref.path)) continue;
      paths.delete(ref.path);
      paths.add(ref.path);
    }
  }
  return [...paths];
}
