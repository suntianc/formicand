import { escapeHtml as esc } from "./ui/html.js";
import { protectMath } from "./math.js";
import { ui } from "./ui/language.js";
import { isDrivePath } from "./ui/file-path.js";
import {
  LINK_TARGET,
  callout,
  decodeFilePath,
  fencedBlock,
  fileChip as renderFileChip,
  fileReference,
  linkChip,
  linkedFileReference,
  localFilePath,
  streamingCodeBlock,
  tableBlock
} from "./rich-blocks.js";

const CODE_OR_LINK = new RegExp(`(\`+)(.+?)\\1(?!\`)|!?\\[([^\\]]+)\\]\\(${LINK_TARGET}\\)`, "gi");
const TARGET_LINE = new RegExp(`^[ \\t]*\\(${LINK_TARGET}\\)`, "i");

/**
 * A model sometimes breaks a link between its label and its target:
 * `[耗时明细]` on one line and `(/path/file.tsv)` on the next. Those two lines
 * are one link.
 */
function isSplitLinkPair(previous, line) {
  return previous !== undefined && /\[[^\]]+\][ \t]*$/.test(previous) && TARGET_LINE.test(line);
}

function joinSplitLinks(lines) {
  const joined = [];
  for (const line of lines) {
    const previous = joined.at(-1);
    if (isSplitLinkPair(previous, line)) joined[joined.length - 1] = previous.trimEnd() + line.trimStart();
    else joined.push(line);
  }
  return joined;
}

/** An absolute path or `file://` URL written straight into prose, with an optional line locator. */
const BARE_PATH =
  /(^|[\s(（"'“‘：:，,])(file:\/\/(?:localhost)?)?(\/(?:(?:[\p{L}\p{N}_.@+~-]|%[0-9A-Fa-f]{2})+\/)+\.?(?:[\p{L}\p{N}_@+~-]|%[0-9A-Fa-f]{2})(?:[\p{L}\p{N}_.@+~-]|%[0-9A-Fa-f]{2})*\.[A-Za-z0-9]{1,10})(?:#L(\d+)(?:-L?\d+)?|:(\d+)(?:[-:]\d+)?)?(?=$|[\s)）"'”’，。；;:：!?！？,])/giu;
const BARE_DRIVE_PATH =
  /(^|[\s(（"'“‘：:，,])(file:\/\/(?:localhost)?\/)?([a-z]:[\\/](?:[\p{L}\p{N}_.@+~%-]+[\\/])*[\p{L}\p{N}_.@+~%-]+\.[a-z0-9]{1,10})(?:#L(\d+)(?:-L?\d+)?|:(\d+)(?:[-:]\d+)?)?(?=$|[\s)）"'”’，。；;:：!?！？,])/giu;

/**
 * Options: `resolveLocalLink(path)` maps an absolute link to a registered
 * artifact. `resolveArtifactPath(path)` identifies unambiguous references to
 * that Task's artifacts. `resolveFile(path)` says whether a file reference can open a
 * preview, which makes its chip a button. With `linkify: "sites"`, file
 * previews recognize bare web URLs and only look up each site's icon.
 * `linkify: true` also recognizes local paths and looks up page titles.
 * `codeReferences` formats code locations in prose and aligns lists with explanations.
 * `documentAnchors` enables same-document links for the file reader.
 */
export function renderMarkdown(source, options = {}) {
  // Input cannot forge the internal fragment sentinels.
  const math = protectMath(
    String(source ?? "")
      .replaceAll("\u0000", "")
      .replace(/\r\n?/g, "\n")
  );
  // Restore only after Markdown parsing so generated markup is never reinterpreted.
  // eslint-disable-next-line no-control-regex -- NUL 分隔数学占位符，渲染后按编号恢复。
  const mathToken = /\u0000math(\d+)\u0000/g;
  return renderBlocks(math.source, options).replace(
    mathToken,
    (_match, index) => math.fragments[Number(index)] || ""
  );
}

const TASK_ITEM = /^\[([ xX])\]\s+(.*)$/;
// Treat only empty, single-attribute bookmarks as Markdown navigation.
// Never give user-supplied names to the surrounding application's DOM.
const BOOKMARK = /<a\s+(?:id|name)\s*=\s*(["'])([^\s"'<>\p{Cc}]+)\1\s*>\s*<\/a\s*>/giu;
const BOOKMARK_LINE = new RegExp(`^\\s*${BOOKMARK.source}\\s*$`, "iu");
const bookmark = (name) => `<span data-markdown-anchor="${esc(name)}"></span>`;

function renderLine(value, options, describe = false) {
  const row = { describe };
  row.html = inlineMarkdown(value, options, row);
  return row;
}

function referenceMarkup(rows, options) {
  if (rows.length > 1 && options.resolveArtifactPath) {
    // Keep the first position, preferring a labelled, registered link over a bare mention.
    const unique = new Map();
    for (const row of rows) {
      const { path, line, link, label } = row.reference;
      const artifact = link?.artifactPath ?? (path && options.resolveArtifactPath(path));
      const key = artifact ? `${artifact}\0${line ?? ""}` : row;
      const previous = unique.get(key)?.reference;
      if (!previous || (link && (!previous.link || (label && !previous.label)))) unique.set(key, row);
    }
    rows = [...unique.values()];
  }
  // A file keeps its full row even when deduplication leaves just one.
  return rows.length === 1 && !rows[0].reference.openable
    ? `<p class="standalone-reference">${rows[0].html}</p>`
    : `<ul class="reference-list">${rows.map((row) => `<li>${row.html}</li>`).join("")}</ul>`;
}

// Group only adjacent locations. An unfinished next bullet must not turn the
// completed rows back into prose while a reply is still arriving.
function codeReferenceLists(entries, locations) {
  const lists = [];
  let start = 0;
  for (let index = 0; index < entries.length; index++) {
    if (!locations[index] || !locations[index + 1]) continue;
    if (index > start) lists.push(`<ul>${entries.slice(start, index).join("")}</ul>`);
    const rows = [];
    while (locations[index]) {
      const { file, description } = locations[index++];
      const chip = renderFileChip(file, { ...file, codeReference: true });
      rows.push(`<li>${chip}<span class="code-reference-description">${description}</span></li>`);
    }
    lists.push(`<ul class="code-references">${rows.join("")}</ul>`);
    start = index;
  }
  if (start < entries.length) lists.push(`<ul>${entries.slice(start).join("")}</ul>`);
  return lists.join("");
}

function listMarkup(type, items, options) {
  const tasks = items.map((item) => TASK_ITEM.exec(item));
  const isTaskList = tasks.every(Boolean);
  const references = [];
  const describe = options.codeReferences && type === "ul" && items.length > 1;
  const locations = [];
  const entries = items.map((item, index) => {
    const task = tasks[index];
    if (!task) {
      const row = renderLine(item, options, describe);
      if (row.reference) references.push(row);
      if (row.location) locations[index] = row.location;
      return `<li>${row.html}</li>`;
    }
    const done = task[1] !== " ";
    return `<li class="task-item${done ? " is-done" : ""}"><input type="checkbox" disabled${done ? " checked" : ""} aria-label="${done ? ui("已完成") : ui("未完成")}" /><span>${inlineMarkdown(task[2], options)}</span></li>`;
  });
  if (locations.length) return codeReferenceLists(entries, locations);
  if (
    type === "ul" &&
    references.length === items.length &&
    (references.length > 1 || references[0]?.reference.openable)
  )
    return referenceMarkup(references, options);
  const cls = isTaskList ? ' class="task-list"' : "";
  return `<${type}${cls}>${entries.join("")}</${type}>`;
}

function renderBlocks(source, options) {
  const lines = source.split("\n");
  const output = [];
  let paragraph = [];
  let listType = null;
  let listItems = [];
  let codeLines = null;
  let codeInfo = "";
  let codeFence = "";
  const flushParagraph = () => {
    if (paragraph.length) {
      const parts = joinSplitLinks(paragraph).map((line) => renderLine(line, options));
      if (parts.every((part) => part.reference)) {
        for (const part of parts) output.push(part);
      } else output.push(`<p>${parts.map((part) => part.html).join("<br />")}</p>`);
      paragraph = [];
    }
  };
  const flushList = () => {
    if (!listType) return;
    output.push(listMarkup(listType, listItems, options));
    listType = null;
    listItems = [];
  };
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    const fence = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (codeLines) {
      if (fence && fence[1][0] === codeFence[0] && fence[1].length >= codeFence.length && !fence[2].trim()) {
        const tailOpen = Boolean(options.openTailFence && lineIndex === lines.length - 1);
        output.push(
          tailOpen
            ? streamingCodeBlock(codeInfo, codeLines.join("\n"), options)
            : fencedBlock(codeInfo, codeLines.join("\n"), options)
        );
        codeLines = null;
        codeInfo = codeFence = "";
      } else codeLines.push(line);
      continue;
    }
    if (fence) {
      flushParagraph();
      flushList();
      codeLines = [];
      codeFence = fence[1];
      codeInfo = fence[2].trim();
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      flushList();
      continue;
    }
    if (
      /^\s*\|/.test(line) &&
      /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[lineIndex + 1] || "")
    ) {
      flushParagraph();
      flushList();
      const header = splitTableRow(line);
      const rows = [];
      lineIndex += 2;
      while (
        lineIndex < lines.length &&
        /^\s*\|/.test(lines[lineIndex]) &&
        lines[lineIndex].trim().endsWith("|")
      ) {
        rows.push(splitTableRow(lines[lineIndex]));
        lineIndex += 1;
      }
      lineIndex -= 1;
      output.push(
        tableBlock(
          `<table><thead><tr>${header.map((cell) => `<th>${inlineMarkdown(cell, options)}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${header.map((_cell, index) => tableCell(row[index] || "", options)).join("")}</tr>`).join("")}</tbody></table>`,
          rows.length,
          header.length
        )
      );
      continue;
    }
    const anchor = options.documentAnchors && BOOKMARK_LINE.exec(line);
    if (anchor) {
      flushParagraph();
      flushList();
      output.push(bookmark(anchor[2]));
      continue;
    }
    const heading = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      flushParagraph();
      flushList();
      const level = heading[1].length;
      output.push(`<h${level}>${inlineMarkdown(heading[2], options)}</h${level}>`);
      continue;
    }
    if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) {
      flushParagraph();
      flushList();
      output.push("<hr />");
      continue;
    }
    const unordered = line.match(/^\s*[-*+]\s+(.+)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (unordered || ordered) {
      flushParagraph();
      const nextType = ordered ? "ol" : "ul";
      if (listType && listType !== nextType) flushList();
      listType = nextType;
      listItems.push((unordered || ordered)[1]);
      continue;
    }
    if (listType && isSplitLinkPair(listItems.at(-1), line)) {
      listItems[listItems.length - 1] = listItems[listItems.length - 1].trimEnd() + line.trimStart();
      continue;
    }
    if (listType) flushList();
    if (/^\s*>/.test(line)) {
      flushParagraph();
      // Consecutive quoted lines are one quote, rendered as Markdown of its own.
      const quoted = [];
      while (lineIndex < lines.length && /^\s*>/.test(lines[lineIndex]))
        quoted.push(lines[lineIndex++].replace(/^\s*>\s?/, ""));
      lineIndex -= 1;
      const marker = /^\[!(\w+)\]\s*$/.exec(quoted[0].trim());
      const body = renderBlocks((marker ? quoted.slice(1) : quoted).join("\n"), options);
      output.push((marker && callout(marker[1], body)) || `<blockquote>${body}</blockquote>`);
      continue;
    }
    paragraph.push(line);
  }
  if (codeLines)
    output.push(
      options.openTailFence || options.streaming
        ? streamingCodeBlock(codeInfo, codeLines.join("\n"), options)
        : fencedBlock(codeInfo, codeLines.join("\n"), { ...options, unclosed: true })
    );
  flushParagraph();
  flushList();
  // Only adjacent, standalone references become rows. Inline prose, including
  // paragraphs with text before or after a chip, keeps its original rhythm.
  const blocks = [];
  for (let index = 0; index < output.length; index++) {
    const block = output[index];
    if (typeof block === "string") {
      blocks.push(block);
      continue;
    }
    const rows = [block];
    while (output[index + 1]?.reference) rows.push(output[++index]);
    blocks.push(referenceMarkup(rows, options));
  }
  return blocks.join("");
}

// Let a short date, version or identifier set its own minimum column width.
// Long text still wraps, and wide tables scroll inside their own frame.
function tableCell(value, options) {
  const compact = /^(?:\*\*|__|`)?[\w./:+-]{1,16}(?:\*\*|__|`)?$/.test(value);
  return `<td${compact ? ' class="table-value"' : ""}>${inlineMarkdown(value, options)}</td>`;
}

function splitTableRow(line) {
  return line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((cell) => cell.trim());
}

function resolveArtifactTarget(path, options) {
  if (!options.resolveLocalLink) return undefined;
  const exact = options.resolveLocalLink(path);
  if (exact) return { local: exact, line: undefined };
  const fragment = /(?:#L(\d+)(?:-L?\d+)?|:(\d+)(?:[-:]\d+)?)$/.exec(path);
  if (!fragment) return undefined;
  const stripped = options.resolveLocalLink(path.slice(0, fragment.index));
  return stripped ? { local: stripped, line: Number(fragment[1] || fragment[2]) || undefined } : undefined;
}

// Keep file targets until we know whether the line is prose or a standalone reference.
const fileFragment = (reference, display) => ({
  ...reference,
  ...display,
  openable: Boolean(display.link || display.openable)
});
const isReference = (fragment) => typeof fragment !== "string" || fragment.startsWith('<a class="link-chip"');

function inlineMarkdown(value, options, row) {
  const fragments = [];
  const webLink = (url, label) => linkChip(url, label, { siteOnly: options.linkify === "sites" });
  const protect = (fragment) => {
    const token = `\u0000${fragments.length}\u0000`;
    fragments.push(fragment);
    return token;
  };
  let text = String(value).replace(
    // Whichever comes first, so that code keeps a link written in it.
    CODE_OR_LINK,
    (match, ticks, code, label, wrappedUrl, plainUrl) => {
      if (code !== undefined) {
        const localPath = options.linkify === false ? undefined : localFilePath(code);
        const artifact = isDrivePath(localPath) && resolveArtifactTarget(localPath, options);
        if (artifact)
          return protect(
            fileFragment(
              { path: artifact.local.artifactPath, line: artifact.line },
              { link: artifact.local, title: code }
            )
          );
        const reference = options.linkify === false ? undefined : fileReference(code);
        return protect(
          reference
            ? fileFragment(reference, {
                openable: Boolean(options.resolveFile?.(reference.path)),
                ...(reference.path.startsWith(".../")
                  ? { label: code.replace(/:\d+(?:[-:]\d+)?$/, ""), title: code }
                  : {})
              })
            : `<code>${esc(code)}</code>`
        );
      }
      const url = wrappedUrl || plainUrl;
      // A model-supplied filesystem path is not a browser route or a native
      // open-file grant. Only the caller can resolve a registered artifact.
      // eslint-disable-next-line no-control-regex -- 链接目标含控制字符时按普通文本显示。
      if (/[\x00-\x1f\x7f]/.test(url)) return protect(esc(match));
      if (options.documentAnchors && url.startsWith("#") && !match.startsWith("!"))
        return protect(`<a href="${esc(url)}">${inlineMarkdown(label, { linkify: false })}</a>`);
      if (/^https?:\/\//i.test(url) && !match.startsWith("!"))
        return protect(webLink(url, inlineMarkdown(label, { ...options, linkify: false })));
      if (/^https?:\/\//i.test(url))
        return protect(
          `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${inlineMarkdown(label, { ...options, linkify: false })}</a>`
        );
      const localPath = localFilePath(url);
      const localMatch =
        localPath && (localPath.startsWith("/") || isDrivePath(localPath))
          ? resolveArtifactTarget(localPath, options)
          : undefined;
      if (localMatch)
        return protect(
          fileFragment(
            { path: localMatch.local.artifactPath, line: localMatch.line },
            {
              label: label.replace(/`/g, ""),
              link: localMatch.local
            }
          )
        );
      // A file the reader cannot open still reads as a file, not as raw Markdown.
      const reference = localPath ? linkedFileReference(localPath) : undefined;
      if (reference && !match.startsWith("!"))
        return protect(
          fileFragment(reference, {
            openable: Boolean(options.resolveFile?.(reference.path)),
            label: label.replace(/`/g, "")
          })
        );
      // A directory label is for reading. It grants no access to a local path.
      if (
        localPath &&
        !match.startsWith("!") &&
        /^(?:\.{0,2}\/)?(?:[\p{L}\p{N}_@.~ -]+\/)+$/u.test(localPath)
      ) {
        return protect(fileFragment({ path: localPath }, { label: label.replace(/`/g, "") }));
      }
      return protect(esc(match));
    }
  );
  if (options.documentAnchors)
    text = text.replace(BOOKMARK, (_match, _quote, name) => protect(bookmark(name)));
  if (options.linkify) {
    // Explicit links and inline code are already protected. Keep URL spelling
    // intact before emphasis processing, including underscores and query strings.
    // eslint-disable-next-line no-control-regex -- 裸链接到 NUL 占位符边界结束。
    text = text.replace(/https?:\/\/[^\s<>"'`*\u0000，。；：！？、（）【】]+/gi, (match) => {
      let url = match.replace(/[.,;:!?。，；：！？、]+$/, "");
      for (const [open, close] of [
        ["(", ")"],
        ["[", "]"],
        ["（", "）"],
        ["【", "】"]
      ]) {
        while (url.endsWith(close) && url.split(close).length > url.split(open).length)
          url = url.slice(0, -close.length);
      }
      try {
        const parsed = new URL(url);
        if (!parsed.hostname || parsed.username || parsed.password) return match;
        // eslint-disable-next-line no-restricted-syntax -- 链接化文本取自消息内容，可能不是合法 URL，此时保留原文不生成链接
      } catch {
        return match;
      }
      return protect(webLink(url)) + match.slice(url.length);
    });
  }
  if (options.linkify === true) {
    // A long path in prose reads as its file name; hovering shows the whole path.
    const bareFile = (match, lead, fileScheme, rawPath, hashLine, colonLine) => {
      const localPath = localFilePath(rawPath);
      const path = localPath && (fileScheme ? decodeFilePath(localPath) : localPath);
      if (!path) return match;
      const line = Number(hashLine || colonLine) || undefined;
      const local =
        options.resolveLocalLink?.(rawPath) ??
        (path !== rawPath ? options.resolveLocalLink?.(path) : undefined);
      return (
        lead +
        protect(
          local
            ? fileFragment(
                { path: local.artifactPath, line },
                {
                  link: { href: local.href, artifactPath: local.artifactPath, taskId: local.taskId },
                  title: line ? `${path}:${line}` : path
                }
              )
            : fileFragment({ path, line }, { openable: Boolean(options.resolveFile?.(path)) })
        )
      );
    };
    // A drive mentioned inside a remote file URL cannot become a local suffix.
    // eslint-disable-next-line no-control-regex -- Stop at an already-protected Markdown fragment.
    text = text.replace(/\bfile:\/\/(?!\/|localhost\/)[^\s<>"'`*\u0000，。；：！？、（）【】]+/gi, (url) =>
      protect(esc(url))
    );
    text = text.replace(BARE_DRIVE_PATH, bareFile).replace(BARE_PATH, bareFile);
  }
  text = esc(text)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_]+)__/g, "<strong>$1</strong>");
  text = text
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/(?<![\p{L}\p{N}])_([^_]+)_(?![\p{L}\p{N}])/gu, "<em>$1</em>");
  if (row && fragments.length === 1 && text.trim() === "\u00000\u0000" && isReference(fragments[0]))
    row.reference = typeof fragments[0] === "string" ? {} : fragments[0];
  const inlineCode = options.codeReferences && row && !row.reference;
  // NUL sentinels protect inline code and complete links, including attributes,
  // from emphasis substitutions. Text and attributes are escaped exactly once.
  // Inline-flex references allow a break on either side. Keep parentheses,
  // punctuation and the separator between references off their own line
  // without changing the text a reader copies.
  // eslint-disable-next-line no-control-regex -- 用 NUL 分隔的编号恢复已转义的内联片段。
  const token = /([（(]?)\u0000(\d+)\u0000([）)]?(?:[。，、！？；：,.!?;:]| ?·(?= *\u0000))?)/g;
  const restore = (source) =>
    source.replace(token, (_match, open, index, close) => {
      const fragment = fragments[Number(index)] || "";
      const html =
        typeof fragment === "string" ? fragment : renderFileChip(fragment, { ...fragment, inlineCode });
      if (!open && !close) return html;
      const content = open + html + close;
      return isReference(fragment) ? `<span class="inline-citation">${content}</span>` : content;
    });
  if (row?.describe && fragments.length) {
    // eslint-disable-next-line no-control-regex -- Match a protected leading file before restoring inline HTML.
    const lead = /^\s*\u0000(\d+)\u0000\s*(?:[:：—–]|-\s)\s*(?=\S)/.exec(text);
    const file = lead && fragments[Number(lead[1])];
    if (file?.line) row.location = { file, description: restore(text.slice(lead[0].length)) };
  }
  return restore(text);
}
