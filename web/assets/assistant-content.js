// Display-only projection of assistant messages. Callers must keep user
// messages and the persisted provider content unchanged.

// Sticky patterns check a candidate without copying the rest of the text.
const fenceAt = /[ \t]*(`{3,}|~{3,})[^\n]*(?:\n|$)/y;
const indentedAt = /(?: {4}|\t)[^\n]*(?:\n|$)/y;
const backticksAt = /`+/y;
const quotes = { '"': '"', "'": "'", "“": "”", "‘": "’", "「": "」", "『": "』" };
const apostropheAt = /(?<=[\p{L}\p{N}])'(?=[\p{L}\p{N}])/uy;
const matchAt = (pattern, source, index) => {
  pattern.lastIndex = index;
  return pattern.exec(source);
};

function protectedRanges(source, { recovering = false, streaming = false } = {}) {
  const ranges = [];
  // Skip prose between possible Markdown delimiters. Only recovery also
  // treats quotes in prose and JSON as literal examples.
  const starts = recovering ? /^[ \t~]|[`\\$"'“‘「『]/gm : /^[ \t~]|[`\\$]/gm;
  for (let start = starts.exec(source); start; start = starts.exec(source)) {
    const index = start.index;
    const lineStart = index === 0 || source[index - 1] === "\n";
    const fence = lineStart && matchAt(fenceAt, source, index);
    if (fence) {
      const delimiter = fence[1];
      const closing = new RegExp(`^[ \\t]*${delimiter[0]}{${delimiter.length},}[ \\t]*(?:\\n|$)`, "gm");
      closing.lastIndex = index + fence[0].length;
      const match = closing.exec(source);
      const end = match ? match.index + match[0].length : source.length;
      ranges.push([index, end]);
      starts.lastIndex = end;
      continue;
    }
    const indented = lineStart && matchAt(indentedAt, source, index);
    if (indented) {
      const end = index + indented[0].length;
      ranges.push([index, end]);
      starts.lastIndex = end;
      continue;
    }
    const escaped = index > 0 && source[index - 1] === "\\";
    const quote = recovering && !escaped && quotes[source[index]];
    if (quote && !matchAt(apostropheAt, source, index)) {
      let end = index + 1;
      while (end < source.length && source[end] !== "\n") {
        if (source[end++] === quote) break;
        if (source[end - 1] === "\\" && end < source.length) end += 1;
      }
      ranges.push([index, end]);
      starts.lastIndex = end;
      continue;
    }
    const backticks = !escaped && source[index] === "`" && matchAt(backticksAt, source, index)[0];
    if (backticks) {
      let end = source.indexOf(backticks, index + backticks.length);
      end = end < 0 ? source.length : end + backticks.length;
      ranges.push([index, end]);
      starts.lastIndex = end;
      continue;
    }
    const math =
      !escaped && source.startsWith("$$", index)
        ? ["$$", "$$"]
        : !escaped && source[index] === "$"
          ? ["$", "$"]
          : source.startsWith("\\(", index)
            ? ["\\(", "\\)"]
            : source.startsWith("\\[", index)
              ? ["\\[", "\\]"]
              : undefined;
    if (math) {
      const closing = source.indexOf(math[1], index + math[0].length);
      // A formula's closing delimiter can arrive after an example tag.
      // Don't delay the reply for a price such as $3.
      if (closing < 0 && streaming && (math[0] !== "$" || !/[\d\s]/.test(source[index + 1]))) {
        ranges.push([index, source.length]);
        break;
      }
      if (closing >= 0) {
        // As in the Markdown renderer, a price starting the next phrase
        // cannot close inline math across a reasoning boundary.
        if (
          recovering &&
          math[0] === "$" &&
          (/\s/.test(source[closing - 1]) || /\d/.test(source[closing + 1]))
        )
          continue;
        const end = closing + math[1].length;
        ranges.push([index, end]);
        starts.lastIndex = end;
      }
    }
  }
  return ranges;
}

const protectedAt = (index, ranges) => ranges.some(([start, end]) => index >= start && index < end);

// A provider can consume a quoted </think> as its delimiter. The opening
// quote (sometimes followed by a literal \n) stays in thinking, the matching
// quote starts text, and the actual delimiter arrives later in that text.
function quotedThinkingBoundary(thinking, text, streaming) {
  if (!thinking || !/^[`"'”’」』]/.test(text) || text[1] === text[0]) return;
  const opening = /([`"'“‘「『])(?:\\r)?(?:\\n)?$/.exec(thinking);
  if (!opening || (quotes[opening[1]] ?? opening[1]) !== text[0]) return;
  // A balanced span ending just before an answer that begins with code is normal.
  if (protectedRanges(thinking, { recovering: true }).at(-1)?.[0] !== opening.index) return;

  // The first quote closes the previous span. Parsing it as a new opener
  // would hide the real end marker and expose examples inside the span.
  const rest = text.slice(1);
  let ranges;
  for (const tag of rest.matchAll(/<\/?think(?:ing)?>/gi)) {
    ranges ??= protectedRanges(rest, { recovering: true, streaming });
    const before = rest[tag.index - 1];
    if (before === "\\" || protectedAt(tag.index, ranges)) continue;
    if (tag[0][1] !== "/") return;
    const end = tag.index + tag[0].length;
    // A standalone word in a sentence may be a literal mention of the tag.
    if (/[ \t]/.test(before) && /[ \t]/.test(rest[end])) continue;
    if (rest.slice(0, tag.index).trim() && rest.slice(end).trim())
      return { start: tag.index + 1, end: end + 1 };
  }
  // A snapshot, interruption or following tool releases unconfirmed text.
  if (streaming) return { pending: true };
}

const envelopeBoundary = (source, cursor, index) => {
  const before = source.slice(cursor, index);
  return !before.trim() || /\n[ \t]*\n[ \t]*$/.test(before);
};
const tagPrefix = (value) =>
  ["<thinking>", "<think>", "</thinking>", "</think>"].some((tag) => tag.startsWith(value.toLowerCase()));

function splitEnvelopes(source, { streaming = false } = {}) {
  if (!source.includes("<")) return [{ type: "text", text: source }];
  const parts = [];
  const ranges = protectedRanges(source);
  const opening = /<(thinking|think)>/gi;
  let cursor = 0;
  let match;
  while ((match = opening.exec(source))) {
    if (protectedAt(match.index, ranges) || !envelopeBoundary(source, cursor, match.index)) continue;
    const bodyStart = opening.lastIndex;
    const closing = new RegExp(`</${match[1]}>`, "gi");
    closing.lastIndex = bodyStart;
    let end;
    while ((end = closing.exec(source))) if (!protectedAt(end.index, ranges)) break;
    const body = source.slice(bodyStart, end?.index ?? source.length);
    // Completed unclosed prose such as "<thinking> is an HTML element" is
    // ambiguous. Only provider-like compact/heading/newline envelopes or an
    // active stream establish ownership without a matching closing tag.
    if (!end && !streaming && !/^(?:\S|[ \t]*\n)/.test(body)) continue;
    if (source.slice(cursor, match.index).trim())
      parts.push({ type: "text", text: source.slice(cursor, match.index) });
    const rawStart = source.slice(cursor, match.index).trim() ? match.index : cursor;
    const rawEnd = end && source.slice(closing.lastIndex).trim() ? closing.lastIndex : source.length;
    let thinking = body;
    const pending = /<\/?[a-z]*$/i.exec(thinking);
    if (
      pending &&
      (pending[0].startsWith("</") || (streaming && pending[0] === "<")) &&
      tagPrefix(pending[0]) &&
      !protectedAt(bodyStart + pending.index, ranges)
    )
      thinking = thinking.slice(0, pending.index);
    parts.push({
      type: "thinking",
      thinking: thinking.trim(),
      closed: Boolean(end),
      rawText: source.slice(rawStart, rawEnd)
    });
    cursor = end ? closing.lastIndex : source.length;
    opening.lastIndex = cursor;
    if (!end) break;
  }
  const rest = source.slice(cursor);
  const pending = /<[a-z]*$/i.exec(rest);
  if (
    (streaming || (pending && pending[0].length >= 4)) &&
    pending &&
    tagPrefix(pending[0]) &&
    !protectedAt(cursor + pending.index, ranges) &&
    envelopeBoundary(source, cursor, cursor + pending.index)
  ) {
    if (rest.slice(0, pending.index).trim()) parts.push({ type: "text", text: rest.slice(0, pending.index) });
    parts.push({ type: "thinking", thinking: "", closed: false, rawText: rest });
  } else if (rest || !parts.length) parts.push({ type: "text", text: rest });
  return parts;
}

function normalizeProse(source, removeEmptyMarkers) {
  if (!/^[ \t]*(?:\*\*|__)/m.test(source)) return source;
  const ranges = protectedRanges(source);
  let result = source.replace(/^[ \t]*(?:\*\*|__)[^\n]*$/gm, (line, offset) => {
    if (ranges.some(([start, end]) => offset < end && offset + line.length > start)) return line;
    const value = line.trim();
    const headings = [];
    let cursor = 0;
    while (value.startsWith("**", cursor) || value.startsWith("__", cursor)) {
      const marker = value.slice(cursor, cursor + 2);
      const end = value.indexOf(marker, cursor + 2);
      const body = value.slice(cursor + 2, end < 0 ? value.length : end);
      if (end < 0) {
        // A complete heading followed immediately by a new opening marker
        // already establishes a paragraph, even before its streamed end.
        if (headings.length && /^[^*_]*[*_]?$/.test(body)) {
          const text = body.replace(/[*_]$/, "");
          return [...headings, ...(text ? [text] : [])].join("\n\n");
        }
        break;
      }
      if (!body || /[*_]/.test(body)) break;
      headings.push(value.slice(cursor, end + 2));
      cursor = end + 2;
    }
    if (headings.length && /^(?:\*{1,2}|_{1,2})$/.test(value.slice(cursor))) return headings.join("\n\n");
    return headings.length > 1 && cursor === value.length ? headings.join("\n\n") : line;
  });
  if (removeEmptyMarkers && result.includes("****")) {
    const updatedRanges = result === source ? ranges : protectedRanges(result);
    result = result.replace(/(^|\n)([ \t]*\*{4,}[ \t]*)(?=\n|$)/g, (line, before, markers, offset) =>
      protectedAt(offset + before.length, updatedRanges) ? line : before
    );
  }
  return result;
}

// A streamed conversation redraws every frame, and each frame lays out the
// same thoughts several times; only the one being written changes. Keep the
// streaming bucket tiny so intermediate prefixes do not linger after a turn.
const recentReasoning = [new Map(), new Map()];
const rememberedLimits = [200, 4];

/** Readable Markdown for a known thinking block; never writes its original. */
export function normalizeReasoningDisplay(reasoning, options = {}) {
  const source = String(reasoning ?? "");
  const bucket = options.streaming ? 1 : 0;
  const remembered = recentReasoning[bucket];
  const known = remembered.get(source);
  if (known !== undefined) return known;
  const display = layoutReasoning(source, options);
  if (remembered.size >= rememberedLimits[bucket]) remembered.delete(remembered.keys().next().value);
  remembered.set(source, display);
  return display;
}

function layoutReasoning(source, options) {
  const parts = splitEnvelopes(source, options);
  const hasEnvelope = parts.some((part) => part.type === "thinking");
  const display = hasEnvelope
    ? parts
        .map((part) => part.thinking ?? part.text)
        .filter((text) => text.trim())
        .join("\n\n")
    : source;
  const normalized = normalizeProse(display, true);
  return hasEnvelope ? normalized.trim() : normalized;
}

const completeHeading = (source) =>
  /^(?:\*\*[^*\n]+\*\*|__[^_\n]+__|#{1,6}[ \t]+[^\n]+)$/.test(source.trim());
function joinTextParts(parts, skip = 0) {
  let previous = "";
  return parts.reduce((text, part) => {
    const raw = String(part.text ?? "");
    const next = raw.slice(skip);
    skip = Math.max(0, skip - raw.length);
    const separator = previous && completeHeading(previous) && completeHeading(next) ? "\n\n" : "";
    previous = next;
    return text + separator + next;
  }, "");
}

/**
 * Returns fresh Pi-shaped display parts (thinking/text/toolCall/etc). Text
 * fragments are joined before recognizing tags or Markdown, so a split token
 * remains one token. Only complete independent heading blocks gain a boundary.
 * includeRaw retains source bytes for optional nested diagnostics. This
 * function is exclusively for assistant content, never user content.
 */
export function assistantDisplayContent(content, options = {}) {
  const input = typeof content === "string" ? [{ type: "text", text: content }] : content;
  if (!Array.isArray(input)) return [];
  const result = [];
  for (let index = 0; index < input.length; index += 1) {
    const part = input[index];
    if (part?.type === "thinking") {
      result.push({
        ...part,
        ...(options.includeRaw ? { rawText: part.rawText ?? part.thinking } : {}),
        thinking: normalizeReasoningDisplay(part.thinking, options)
      });
      continue;
    }
    if (part?.type !== "text") {
      if (part && typeof part === "object") result.push({ ...part });
      continue;
    }
    const previous = input[index - 1];
    const group = [part];
    while (input[index + 1]?.type === "text") group.push(input[++index]);
    let rawGroup = group.map((entry) => String(entry.text ?? "")).join("");
    const boundary =
      previous?.type === "thinking"
        ? quotedThinkingBoundary(previous.thinking, rawGroup, options.streaming && index === input.length - 1)
        : undefined;
    if (boundary?.pending) continue;
    if (boundary) {
      const thought = result.at(-1);
      thought.thinking = normalizeReasoningDisplay(
        previous.thinking + rawGroup.slice(0, boundary.start),
        options
      );
      if (options.includeRaw) thought.rawText += rawGroup.slice(0, boundary.end);
      rawGroup = rawGroup.slice(boundary.end);
    }
    const joined = joinTextParts(group, boundary?.end);
    const segments = splitEnvelopes(joined, options);
    const hasEnvelope = segments.some((segment) => segment.type === "thinking");
    const counters = { thinking: 0, text: 0 };
    for (const segment of segments) {
      const display = { ...part, type: segment.type };
      if (part.key !== undefined && hasEnvelope)
        display.key = `${part.key}:${segment.type}:${counters[segment.type]++}`;
      if ("complete" in part || group.some((entry) => "complete" in entry))
        display.complete = segment.closed || group.every((entry) => entry.complete);
      delete display.text;
      delete display.thinking;
      if (segment.type === "thinking") {
        display.thinking = normalizeProse(segment.thinking, true).trim();
        if (options.includeRaw) display.rawText = joined === rawGroup ? segment.rawText : rawGroup;
      } else display.text = normalizeProse(segment.text, false);
      result.push(display);
    }
  }
  return result;
}
