import { escapeHtml as esc } from "./ui/html.js";
import { icon } from "./ui/icons.js";
import { ui } from "./ui/language.js";
import { highlightCode } from "./ui/highlight.js";
import { fileIcon, fileKind } from "./ui/file-icons.js";
import { isDrivePath, normalizeDrivePath } from "./ui/file-path.js";
import { formatArtifactSize } from "./artifacts.js";
import { linkPreview } from "./link-previews.js";
import { previewUiSource } from "./genui/spec.js";

/**
 * Markup for the richer blocks a reply can carry: code, diffs, terminal
 * output, diagrams, tables, file references and callouts.
 *
 * Everything here is a pure function of the Markdown source. Behaviour (copy,
 * wrap, view switches, expanding, zoom, drawing diagrams) comes from one
 * delegated controller, ui/code-blocks.js. A block's root carries
 * `data-ui-owned` with a hash of its source: while the source is unchanged the
 * conversation's reconciler leaves the block alone, so a reader's choices and a
 * drawn diagram survive re-renders.
 */

/** FNV-1a; only distinguishes one block's source from its next version. */
export function sourceKey(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

const action = (attribute, symbol, label, title = label, extra = "") =>
  `<button type="button" class="code-block-action" ${attribute} title="${title}"${extra}>${icon(symbol)}<span>${label}</span></button>`;
export const copyAction = (title) =>
  `<button type="button" class="code-block-action" data-code-copy title="${title}">${icon("copy")}<span data-code-copy-label>${ui("复制")}</span></button>`;

const TERMINAL_LANGUAGES = new Set(["terminal", "console", "ansi", "shell-session", "output"]);
const DIFF_LANGUAGES = new Set(["diff", "patch"]);
const CODE_VISIBLE_LINES = 15;
// eslint-disable-next-line no-control-regex -- ANSI 控制序列由 ESC 字符引入。
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/;

function fenceKind(language, code, options) {
  const kind = language.toLowerCase();
  if (kind === "ui" && options.genui) return "genui";
  if (kind === "queen-jsx" && options.genui) return "sandbox";
  if (DIFF_LANGUAGES.has(kind)) return "diff";
  if (kind === "mermaid") return "mermaid";
  if (TERMINAL_LANGUAGES.has(kind) || ANSI.test(code)) return "terminal";
  return "code";
}

/**
 * A fenced block, by its info string: language first, then an optional title.
 * `options.genui` lets a ```ui block become an interactive view; elsewhere it
 * stays code.
 */
export function fencedBlock(info, code, options = {}) {
  const [language = "", ...rest] = String(info || "")
    .trim()
    .split(/\s+/);
  const kind = fenceKind(language, code, options);
  const title = rest.join(" ");
  if (options.unclosed && (kind === "sandbox" || kind === "genui")) {
    const draft = kind === "genui" && previewUiSource(code);
    return draft ? genuiBlock(draft, "draft") : codeBlock(language, code, options);
  }
  if (kind === "genui") return genuiBlock(code);
  if (kind === "sandbox") return genuiBlock(code, "sandbox");
  if (kind === "diff") return diffBlock(code, title);
  if (kind === "mermaid") return mermaidBlock(code);
  if (kind === "terminal") return terminalBlock(code, title);
  return codeBlock(language, code, options);
}

// A labelled text summary reads like a paragraph. Preserve the fixed grid for
// unlabelled fences, columns, indented examples, logs and box drawings.
function proseFence(language, code) {
  return (
    /^(text|plaintext|txt)$/i.test(language) &&
    /[。！？：；]|[.!?](?:\s|$)/.test(code) &&
    !/\t| {2}|[│┌└─|]|^ |^\[?(?:\d{4}-\d\d-\d\d|\d\d:\d\d:|INFO\b|WARN\b|ERROR\b|DEBUG\b|TRACE\b)/m.test(code)
  );
}

// Stop at the first hidden line, even while a long fence is still streaming.
// Keep one highlighted source for wrapping, selection and full-block copy.
function codeBody(language, code, html, fold) {
  const content = `<code class="language-${esc(language)}">${html}</code>`;
  const plain = `<pre>${content}</pre>`;
  if (!fold) return plain;
  let end = -1;
  for (let line = 0; line < CODE_VISIBLE_LINES; line += 1) {
    end = code.indexOf("\n", end + 1);
    if (end < 0) return plain;
  }
  // The visible prefix stays stable while the rest of the source arrives.
  const key = sourceKey(`${language}\n${code.slice(0, end)}`);
  return `<pre data-code-preview-length="${end}">${content}</pre><button type="button" class="code-block-toggle" data-code-toggle data-ui-owned="code-toggle:${key}" aria-expanded="false"><span>${ui("展开全文")}</span>${icon("chevron-down")}</button>`;
}

export function codeBlock(language, code, options = {}) {
  const prose = proseFence(language, code);
  const wrap = `data-code-wrap aria-pressed="${prose}"`;
  const body = codeBody(language, code, highlightCode(language, code), options.foldCode !== false);
  return `<figure class="code-block${prose ? " is-prose is-wrapped" : ""}" data-ui-owned="${sourceKey(`code:${language}\n${code}`)}"><figcaption class="code-block-head"><span class="code-block-language">${esc(language || "text")}</span>${action(wrap, "wrap-text", ui("换行"), ui("自动换行"))}${copyAction(ui("复制代码"))}</figcaption>${body}</figure>`;
}

/**
 * Lightweight fence while its closing marker has not arrived yet: plain text
 * without syntax token spans, Mermaid renders or split-diff duplication, so
 * streaming does not allocate throwaway DOM or pollute caches per token.
 */
export function streamingCodeBlock(info, code, options = {}) {
  const [language = ""] = String(info || "")
    .trim()
    .split(/\s+/);
  const kind = fenceKind(language, code, options);
  if (kind === "genui" || kind === "sandbox") {
    const draft = kind === "genui" && previewUiSource(code);
    return draft
      ? genuiBlock(draft, "draft")
      : `<figure class="genui-block is-streaming">${genuiSkeleton()}</figure>`;
  }
  const prose = proseFence(language, code);
  const fold = options.foldCode !== false && kind === "code";
  return `<figure class="code-block is-streaming${prose ? " is-prose is-wrapped" : ""}"><figcaption class="code-block-head"><span class="code-block-language">${esc(language || "text")}</span></figcaption>${codeBody(language, code, esc(code), fold)}</figure>`;
}

/* Interactive views ------------------------------------------------------- */

/** Stands in while a ```ui block is written or its renderer loads; shows after 180ms. */
const genuiSkeleton = () =>
  `<div class="gu-skeleton" role="status" aria-label="${ui("正在生成界面")}"><span></span><span></span><span></span></div>`;

/**
 * A ```ui block: the JSON stays in the markup and ui/genui-blocks.js draws it.
 * The source key keeps a drawn view, and what the reader set, across repaints.
 */
export function genuiBlock(code, kind = "ui") {
  const key = sourceKey(`${kind}\n${code}`);
  return `<figure class="genui-block${kind === "draft" ? " is-streaming" : ""}" data-genui="${key}" data-genui-kind="${kind}" data-ui-owned="${key}"><div class="genui-canvas" data-genui-canvas data-ui-owned="genui-canvas">${genuiSkeleton()}</div><pre class="genui-source" data-genui-source hidden>${esc(code)}</pre></figure>`;
}

/* Terminal output -------------------------------------------------------- */

const ANSI_COLORS = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
const TERMINAL_VISIBLE_LINES = 12;

/** Turns SGR colour and weight codes into spans; every other escape is dropped. */
export function ansiToHtml(text) {
  let open = false;
  let output = "";
  const style = { fg: "", bold: false, dim: false };
  const close = () => {
    if (open) output += "</span>";
    open = false;
  };
  const start = () => {
    const classes = [
      style.fg && `ansi-${style.fg}`,
      style.bold && "ansi-bold",
      style.dim && "ansi-dim"
    ].filter(Boolean);
    if (!classes.length) return;
    output += `<span class="${classes.join(" ")}">`;
    open = true;
  };
  // eslint-disable-next-line no-control-regex -- 按完整 ESC 序列拆分终端文本。
  for (const part of String(text).split(/(\u001b\[[0-9;?]*[A-Za-z])/)) {
    // eslint-disable-next-line no-control-regex -- 读取 ESC 序列的参数和指令。
    const escape = /^\u001b\[([0-9;?]*)([A-Za-z])$/.exec(part);
    if (!escape) {
      // eslint-disable-next-line no-control-regex -- 渲染纯文本前去掉未识别的 ESC。
      output += esc(part.replace(/\u001b/g, ""));
      continue;
    }
    if (escape[2] !== "m") continue;
    close();
    const codes = escape[1] ? escape[1].split(";").map(Number) : [0];
    for (let index = 0; index < codes.length; index += 1) {
      const code = codes[index];
      if (code === 0) Object.assign(style, { fg: "", bold: false, dim: false });
      else if (code === 1) style.bold = true;
      else if (code === 2) style.dim = true;
      else if (code === 22) style.bold = style.dim = false;
      else if (code === 39) style.fg = "";
      else if (code >= 30 && code <= 37) style.fg = ANSI_COLORS[code - 30];
      else if (code >= 90 && code <= 97) style.fg = `bright-${ANSI_COLORS[code - 90]}`;
      else if (code === 38 || code === 48) index += codes[index + 1] === 5 ? 2 : 4;
    }
    start();
  }
  close();
  return output;
}

// eslint-disable-next-line no-control-regex -- 纯文本输出需要去掉 ANSI 控制序列。
export const stripAnsi = (text) => String(text).replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");

/**
 * Monospace output with its colours. A title such as `npm test exit=1` names
 * the command and its exit code; long output shows its first lines and a
 * control for the rest.
 */
export function terminalBlock(code, title = "", tool) {
  const exit = tool
    ? Number.isInteger(tool.exitCode)
      ? ["", String(tool.exitCode)]
      : null
    : /(?:^|\s)exit=(-?\d+)(?=\s|$)/.exec(title);
  const command = tool ? title : title.replace(/(?:^|\s)exit=-?\d+(?=\s|$)/, "").trim();
  const raw = String(code);
  const trailingNewline = raw.endsWith("\n");
  const lines = (trailingNewline ? raw.slice(0, -1) : raw).split("\n");
  const hidden = Math.max(0, lines.length - TERMINAL_VISIBLE_LINES);
  const row = (line) => {
    // Test runners mark results with ticks and crosses; a leading - or + is a list or package line.
    const tone = /^\s*[✓✔]\s/.test(line) ? "pass" : /^\s*[✕✖×✗]\s/.test(line) ? "fail" : "";
    return `<span class="terminal-line"${tone ? ` data-mark="${tone}"` : ""}>${ansiToHtml(line)}</span>`;
  };
  const body = (from, to) =>
    tool?.pages && lines.length > 80
      ? tool.pages(`terminal:\n${raw}`, {
          count: lines.length,
          size: 32,
          tag: "span",
          row: (i) => row(lines[i])
        })
      : lines.slice(from, to).map(row).join("");
  const more = hidden && tool ? tool.more(hidden) : "";
  const first = tool?.tail && !tool.expanded ? hidden : 0;
  const end = tool?.expanded || tool?.tail ? lines.length : TERMINAL_VISIBLE_LINES;
  const version = tool ? `:${tool.expanded}:${tool.exitCode}:${tool.tail}` : "";
  return `<figure class="code-block terminal-block${tool?.tail ? " is-tail" : ""}" data-ui-owned="${sourceKey(`terminal${version}:${title}\n${code}`)}"${
    trailingNewline ? ' data-terminal-trailing-newline="1"' : ""
  }><figcaption class="code-block-head">${icon("terminal")}<span class="code-block-language terminal-command">${esc(command || ui("终端输出"))}</span>${
    exit
      ? `<span class="terminal-exit${exit[1] === "0" ? "" : " is-failed"}">${ui`退出码 ${exit[1]}`}</span>`
      : ""
  }${copyAction(ui("复制输出"))}</figcaption>${tool?.tail ? more : ""}<pre class="terminal-output"><code>${body(first, end)}${
    hidden && !tool
      ? `<span class="terminal-rest" data-terminal-rest hidden>${body(TERMINAL_VISIBLE_LINES)}</span>`
      : ""
  }</code></pre>${tool && !tool.tail ? more : ""}${
    hidden && !tool
      ? `<button type="button" class="terminal-more" data-terminal-more aria-expanded="false">${icon("chevron-down")}<span>${ui`展开其余 ${hidden} 行`}</span></button>`
      : ""
  }</figure>`;
}

/* Diffs ------------------------------------------------------------------ */

/**
 * Reads a unified diff a model wrote. Unlike `git diff` output it may lack the
 * `diff --git` line, its file headers or even its hunk headers, so each part
 * is optional and lines without a hunk count from 1.
 */
export function parseDiffText(text, fallbackPath = "") {
  const rows = [];
  let path = fallbackPath;
  let oldLine = 1;
  let newLine = 1;
  for (const raw of String(text).replace(/\n$/, "").split("\n")) {
    if (raw.startsWith("diff --git ")) {
      path = /^diff --git a\/(.+) b\/(.+)$/.exec(raw)?.[2] || path;
      continue;
    }
    if (/^(index |new file mode |deleted file mode |similarity index |rename (from|to) )/.test(raw)) continue;
    if (raw.startsWith("--- ") || raw.startsWith("+++ ")) {
      const target = raw
        .slice(4)
        .trim()
        .replace(/^[ab]\//, "");
      if (target && target !== "/dev/null" && (raw.startsWith("+++ ") || !path)) path = target;
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      rows.push({ kind: "hunk", text: raw });
      continue;
    }
    if (raw.startsWith("+")) rows.push({ kind: "add", text: raw.slice(1), newNumber: newLine++ });
    else if (raw.startsWith("-")) rows.push({ kind: "remove", text: raw.slice(1), oldNumber: oldLine++ });
    else if (raw.startsWith("\\")) rows.push({ kind: "note", text: raw });
    else
      rows.push({
        kind: "context",
        text: raw.startsWith(" ") ? raw.slice(1) : raw,
        oldNumber: oldLine++,
        newNumber: newLine++
      });
  }
  return {
    path,
    rows,
    added: rows.filter((row) => row.kind === "add").length,
    removed: rows.filter((row) => row.kind === "remove").length
  };
}

/** Side by side: each run of removals pairs with the additions that follow it. */
function splitRows(rows) {
  const paired = [];
  for (let index = 0; index < rows.length;) {
    const row = rows[index];
    if (row.kind !== "remove" && row.kind !== "add") {
      paired.push([row, row]);
      index += 1;
      continue;
    }
    const removed = [];
    const added = [];
    while (rows[index]?.kind === "remove") removed.push(rows[index++]);
    while (rows[index]?.kind === "add") added.push(rows[index++]);
    for (let line = 0; line < Math.max(removed.length, added.length); line += 1)
      paired.push([removed[line], added[line]]);
  }
  return paired;
}

const diffCell = (row, side) => {
  if (!row) return `<span class="diff-cell is-empty"></span>`;
  if (row.kind === "hunk" || row.kind === "note")
    return `<span class="diff-cell is-${row.kind}"><span class="diff-text">${esc(row.text)}</span></span>`;
  const number = side === "old" ? row.oldNumber : row.newNumber;
  return `<span class="diff-cell is-${row.kind}"><span class="diff-number">${number ?? ""}</span><span class="diff-text">${esc(row.text) || " "}</span></span>`;
};

/** Side-by-side rows built lazily when the reader switches a diff to split view. */
export function renderDiffSplit(code, title = "", limit) {
  const diff = parseDiffText(code, title);
  return splitRows(limit ? diff.rows.slice(0, limit) : diff.rows)
    .map(([left, right]) =>
      left && left === right && (left.kind === "hunk" || left.kind === "note")
        ? `<span class="diff-pair is-${left.kind}">${diffCell(left, "old")}</span>`
        : `<span class="diff-pair">${diffCell(left?.kind === "add" ? undefined : left, "old")}${diffCell(right?.kind === "remove" ? undefined : right, "new")}</span>`
    )
    .join("");
}

export function diffBlock(code, title = "", tool) {
  const diff = parseDiffText(code, title);
  const sign = { add: "+", remove: "-", context: " " };
  const hidden = tool ? Math.max(0, diff.rows.length - 14) : 0;
  const limit = hidden && !tool.expanded ? 14 : undefined;
  const inline = (limit ? diff.rows.slice(0, limit) : diff.rows)
    .map((row) =>
      row.kind === "hunk" || row.kind === "note"
        ? `<span class="diff-row is-${row.kind}"><span class="diff-text">${esc(row.text)}</span></span>`
        : `<span class="diff-row is-${row.kind}"><span class="diff-number">${row.oldNumber ?? ""}</span><span class="diff-number">${row.newNumber ?? ""}</span><span class="diff-sign">${sign[row.kind]}</span><span class="diff-text">${esc(row.text) || " "}</span></span>`
    )
    .join("");
  const name = diff.path || ui("改动");
  return `<figure class="code-block diff-block" data-ui-owned="${sourceKey(`diff${limit || ""}:${title}\n${code}`)}" data-diff-view="inline"><figcaption class="code-block-head"><button type="button" class="diff-collapse" data-diff-collapse aria-expanded="true" title="${ui("折叠改动")}">${icon("chevron-down")}</button>${icon("file-code")}<span class="code-block-language diff-path" title="${esc(name)}">${esc(name)}</span><span class="diff-count is-add">+${diff.added}</span><span class="diff-count is-remove">-${diff.removed}</span><span class="diff-views" role="group" aria-label="${ui("改动视图")}"><button type="button" class="code-block-action" data-diff-view="inline" aria-pressed="true">${icon("square")}<span>${ui("内联")}</span></button><button type="button" class="code-block-action" data-diff-view="split" aria-pressed="false">${icon("panel-right")}<span>${ui("并排")}</span></button></span><button type="button" class="code-block-action is-icon" data-code-copy title="${ui("复制改动")}" aria-label="${ui("复制改动")}">${icon("copy")}</button></figcaption><div class="diff-body"><pre class="diff-inline"><code ${tool ? `data-diff-limit="${limit || ""}"` : `data-copy-text="${esc(code)}"`}>${inline}</code></pre><div class="diff-split" hidden></div></div>${hidden ? tool.more(hidden) : ""}</figure>`;
}

/* Diagrams --------------------------------------------------------------- */

/** The diagram is drawn later, in the page; until then, and if it fails, the source shows. */
export function mermaidBlock(code) {
  const key = sourceKey(`mermaid\n${code}`);
  return `<figure class="code-block diagram-block" data-ui-owned="${key}"><figcaption class="code-block-head"><span class="code-block-language">mermaid</span><button type="button" class="code-block-action" data-diagram-source aria-pressed="false">${icon("code")}<span>${ui("源码")}</span></button><button type="button" class="code-block-action is-icon" data-block-zoom title="${ui("放大查看")}" aria-label="${ui("放大查看")}">${icon("fit")}</button></figcaption><div class="diagram-canvas" data-diagram-canvas role="img" aria-label="${ui("Mermaid 图")}"></div><pre class="diagram-source"><code>${esc(code)}</code></pre></figure>`;
}

/* Tables ----------------------------------------------------------------- */

export function tableBlock(table, rows, columns) {
  return `<figure class="table-block" data-ui-owned="${sourceKey(`table\n${table}`)}"><figcaption class="code-block-head"><span class="code-block-language">${ui`${rows} 行 × ${columns} 列`}</span>${copyAction(ui("复制表格"))}<button type="button" class="code-block-action" data-block-zoom title="${ui("放大查看")}">${icon("fit")}<span>${ui("放大")}</span></button></figcaption><div class="table-scroll">${table}</div></figure>`;
}

/* File references -------------------------------------------------------- */

const CODE_EXTENSIONS =
  "ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|kt|kts|swift|c|h|cc|cpp|cxx|hpp|cs|rb|php|sh|bash|zsh|fish|ps1|bats|sql|vue|svelte|css|scss|less|html|htm|xml|dart|lua|scala|zig|nim|graphql|proto|ex|exs|erl|hs|clj|pl";
const CODE_FILE = new RegExp(`\\.(?:${CODE_EXTENSIONS})$`, "i");
const OTHER_EXTENSIONS =
  "json|jsonc|json5|md|mdx|markdown|rst|rtf|yml|yaml|toml|ini|txt|lock|svg|png|jpg|jpeg|gif|webp|bmp|ico|avif|heic|pdf|csv|tsv|xlsx|xls|docx|doc|pptx|zip|tar|gz|tgz|bz2|xz|7z|rar|ipynb|pen|diff|patch|mmd|mermaid";
const SPECIAL_FILENAMES =
  "makefile|dockerfile(?:\\.[\\p{L}\\p{N}_-]+)?|rakefile|gemfile|procfile|\\.(?:gitignore|gitattributes|gitmodules|dockerignore|npmignore|prettierignore|eslintignore|editorconfig|npmrc|nvmrc|prettierrc|eslintrc|env(?:\\.[\\p{L}\\p{N}_-]+)?)";
const LINE_SUFFIX = "(?::(\\d+)(?:[-:]\\d+)?|\\s*\\((?:line|行|第)\\s*(\\d+)\\s*行?\\))";
const BRACKETS = "（）【】《》「」";
// A copy the system numbered, such as `报表 (1).xlsx`, is still a file name; other spaces read as a command.
const FILE_REFERENCE = new RegExp(
  `^((?:\\.{0,2}/)?(?:[\\p{L}\\p{N}_@.+${BRACKETS}-]+/)*(?:\\.?[\\p{L}\\p{N}_@+${BRACKETS}-][\\p{L}\\p{N}_@.+${BRACKETS}-]*(?: ?\\(\\d+\\))?\\.(?:${CODE_EXTENSIONS}|${OTHER_EXTENSIONS})|${SPECIAL_FILENAMES}))${LINE_SUFFIX}?$`,
  "iu"
);
// A link says it points somewhere, so its file may carry any name a file can have.
const LINKED_BASENAME = new RegExp(
  `^((?:\\.?[^\\s.\\\\/:*?"<>|\\p{Cc}][^\\\\/:*?"<>|\\p{Cc}]*\\.(?:${CODE_EXTENSIONS}|${OTHER_EXTENSIONS}|log)|${SPECIAL_FILENAMES}))(?::(\\d+)(?:[-:]\\d+)?)?$`,
  "iu"
);

/**
 * What stands between a Markdown link's parentheses, for use in a pattern: a
 * target in angle brackets, or a plain one, each its own group. A plain target
 * may hold pairs of parentheses, and spaces when it names a file.
 */
export const LINK_TARGET = `[ \\t]*(?=\\S)(?:<([^<>\\r\\n]+)>|((?:\\([^\\s()]*\\)|[^\\s()])+|(?:\\([^()<>"\\r\\n]*\\)|[^()<>"\\r\\n])+?\\.(?:${CODE_EXTENSIONS}|${OTHER_EXTENSIONS}|log)(?::\\d+|#L\\d+)?|[^\\s)]+))[ \\t]*`;

/** `web/app.js:12`, `stages.json` or `useChangeStages.ts (line 222)`: a path and an optional line. */
export function fileReference(text) {
  const value = String(text).trim();
  if (isDrivePath(localFilePath(value))) return linkedFileReference(value);
  const shortened = /^(?:\.{3}|…)[\\/](.+)$/.exec(value);
  if (shortened) {
    const segments = shortened[1].split(/[\\/]/);
    const basename = LINKED_BASENAME.exec(segments.pop());
    if (
      !basename ||
      segments.some((segment) => !/^[\p{L}\p{N}_@.+ -]+$/u.test(segment) || /^\.+$/.test(segment))
    )
      return undefined;
    return { path: ["...", ...segments, basename[1]].join("/"), line: Number(basename[2]) || undefined };
  }
  const match = FILE_REFERENCE.exec(value);
  if (!match) return undefined;
  return { path: match[1], line: Number(match[2] || match[3]) || undefined };
}

/**
 * Turns a local link destination into a path: strips `file://` and
 * `file://localhost` when followed by an absolute path, and rejects remote
 * `file://` hosts, protocol-relative paths and other URI schemes.
 */
export function localFilePath(url) {
  const text = String(url);
  if (/^file:\/\//i.test(text)) {
    const match = /^file:\/\/(?:localhost)?(\/(?![/\\]).*)$/i.exec(text);
    return match ? normalizeDrivePath(match[1].replace(/^\/(?=[a-z]:\/)/i, "")) : undefined;
  }
  if (/^(?:\/[/\\]|\\)/.test(text)) return undefined;
  if (isDrivePath(text)) return normalizeDrivePath(text);
  // Reject URI schemes such as javascript: or data:, while keeping bare
  // filenames followed by a line number (`app.js:12`).
  if (/^[a-z][\w+.-]*:(?!\d+(?:[-:]\d+)?(?:$|#))/i.test(text)) return undefined;
  return text;
}

/** Decodes `%`-escapes in a file URL path; returns undefined when control characters remain. */
export function decodeFilePath(path) {
  let decoded = String(path);
  if (decoded.includes("%")) {
    try {
      decoded = decodeURIComponent(decoded);
      // eslint-disable-next-line no-restricted-syntax -- 链接路径可能含非法百分比转义，保留原路径继续匹配
    } catch {
      /* keep raw path */
    }
  }
  // eslint-disable-next-line no-control-regex -- 解码后的路径含控制字符时不识别为文件链接。
  return /[\x00-\x1f\x7f]/.test(decoded) ? undefined : decoded;
}

/** A local link's path, with a `#L12` or `:12` line, when it names a file. */
export function linkedFileReference(url) {
  const local = localFilePath(url);
  if (!local) return undefined;
  const [rawPath, fragment = ""] = local.split("#");
  const line = /^L(\d+)/.exec(fragment)?.[1];
  const decoded = decodeFilePath(rawPath);
  if (!decoded) return undefined;
  const slash = decoded.lastIndexOf("/");
  const dir = slash >= 0 ? decoded.slice(0, slash + 1) : "";
  const base = slash >= 0 ? decoded.slice(slash + 1) : decoded;
  const match = LINKED_BASENAME.exec(base);
  if (!match) return undefined;
  return { path: dir + match[1], line: Number(line || match[2]) || undefined };
}

// A labelled link can carry the same line in both the text and destination.
// Keep an explicit range or column, and never infer an open target from the label.
function fileCaption(path, line, label, codeReference) {
  const suffix = line && label && /(?::|#L)(\d+)([-:]L?\d+)?$/i.exec(label);
  const matching = suffix && suffix.index > 0 && Number(suffix[1]) === line;
  const name = matching
    ? label.slice(0, suffix.index)
    : label || (codeReference && !path.startsWith("/") && !isDrivePath(path) ? path : path.split("/").pop());
  const slash = codeReference ? Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\")) : -1;
  const caption =
    slash < 0
      ? esc(name)
      : `<span class="file-chip-dir"><bdi dir="ltr">${esc(name.slice(0, slash + 1))}</bdi></span><span>${esc(name.slice(slash + 1))}</span>`;
  const extra = matching && suffix[2];
  const locator = codeReference ? `L${line}${extra || ""}` : extra ? suffix[0] : `:${line}`;
  return `<span class="file-chip-name">${caption}</span>${line ? `<span class="file-chip-line">${esc(locator)}</span>` : ""}`;
}

/**
 * A file as a chip: its mark and name, the full path on hover. `openable`
 * makes it a button that previews the file; `link` makes it the registered
 * artifact's link.
 */
export function fileChip(
  { path, line },
  { openable = false, label, link, title: hover, inlineCode = false, codeReference = false } = {}
) {
  const title = hover || (line ? `${path}:${line}` : path);
  const folder = path.endsWith("/");
  const kindName = folder
    ? ui("目录")
    : Number.isFinite(link?.size)
      ? formatArtifactSize(link.size)
      : /\.([a-z0-9]{1,10})$/i.exec(path)?.[1].toUpperCase() || "";
  const code = codeReference || (inlineCode && (Boolean(line) || CODE_FILE.test(path)));
  const mark = code ? icon("file-code", "file-icon") : fileIcon(path, { directory: folder });
  const content = mark + fileCaption(path, line, label, code);
  const kind = `${code ? " data-code-reference" : ""} data-file-kind="${folder ? "directory" : fileKind(path)}" data-file-detail="${esc(kindName)}"`;
  if (link)
    return `<a class="file-chip" href="${esc(link.href)}" data-message-artifact="${esc(link.artifactPath)}" data-message-task="${esc(link.taskId)}"${line ? ` data-file-line="${Number(line)}"` : ""}${kind} title="${esc(title)}">${content}${icon("arrow-up-right", "file-chip-out")}</a>`;
  return openable
    ? `<button type="button" class="file-chip" data-file-ref="${esc(path)}"${line ? ` data-file-line="${line}"` : ""}${kind} title="${esc(ui`打开 ${title}`)}">${content}${icon("arrow-up-right", "file-chip-out")}</button>`
    : `<span class="file-chip"${kind} title="${esc(title)}">${content}</span>`;
}

/**
 * A web link as a chip: the site's icon, the page's title and its domain.
 * `labelHtml` is the Markdown label; a bare URL has none, so it shows the
 * address until the page's own title has been read. What was read is kept
 * in `link-previews.js`, so a re-render shows it at once.
 */
export function linkChip(url, labelHtml, { siteOnly = false } = {}) {
  let parsed;
  try {
    parsed = new URL(url);
    // eslint-disable-next-line no-restricted-syntax -- 消息里的链接文本可能不是合法 URL，此时按普通链接显示
  } catch {
    return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${labelHtml ?? esc(url)}</a>`;
  }
  const host = parsed.hostname.replace(/^www\./, "");
  // A file can contain private paths and query strings. Use only the site's
  // root for its icon and never substitute the home page title for a link.
  const previewUrl = siteOnly ? parsed.origin + "/" : url;
  const preview = linkPreview(previewUrl);
  const address = `${host}${parsed.pathname === "/" ? "" : parsed.pathname}${parsed.search}`;
  const title = labelHtml ?? (!siteOnly && preview?.title ? esc(preview.title) : undefined);
  const mark = preview?.icon
    ? `<img class="link-chip-favicon" src="${esc(preview.icon)}" alt="" width="14" height="14" decoding="async" data-fit="${preview.fit}" />`
    : icon("globe", "link-chip-globe");
  return `<a class="link-chip" href="${esc(url)}" target="_blank" rel="noopener noreferrer" data-link-preview="${esc(previewUrl)}"${
    labelHtml === undefined && !siteOnly ? " data-link-bare" : ""
  } title="${esc(url)}"><span class="link-chip-mark">${mark}</span><span class="link-chip-title">${
    title ?? esc(address)
  }</span>${title ? `<span class="link-chip-host">${esc(host)}</span>` : ""}${icon("arrow-up-right", "link-chip-out")}</a>`;
}

/* Callouts --------------------------------------------------------------- */

const CALLOUTS = {
  note: ["info", "注意"],
  tip: ["info", "提示"],
  important: ["info", "重要"],
  warning: ["triangle-alert", "警告"],
  caution: ["triangle-alert", "当心"]
};

/** `> [!WARNING]` and its kin; returns undefined for an ordinary quote. */
export function callout(kind, body) {
  const entry = CALLOUTS[String(kind).toLowerCase()];
  if (!entry) return undefined;
  const tone = entry[0] === "info" ? "info" : "warning";
  return `<aside class="callout is-${tone}" data-callout="${esc(kind.toLowerCase())}"><p class="callout-title">${icon(entry[0])}<span>${ui(entry[1])}</span></p><div class="callout-body">${body}</div></aside>`;
}
