import { language, ui } from "./ui/language.js";
import { formatArtifactSize } from "./artifacts.js";
import { record } from "./tool-diagnostics.js";

export const english = language === "en";
export const firstString = (...values) => values.find((v) => typeof v === "string" && v.trim()) || "";
export const list = (value) => (Array.isArray(value) ? value.filter(record) : []);
export const countText = (n, unit = "项", noun = "item") =>
  english ? `${n} ${plural(noun, n)}` : `${n} ${unit}`;
export const plural = (noun, n) => (n === 1 ? noun : noun + (noun.endsWith("match") ? "es" : "s"));
export function shortDate(value, withTime = false) {
  if ((typeof value !== "string" && typeof value !== "number") || !Number.isFinite(new Date(value).getTime()))
    return "";
  return new Date(value).toLocaleString(english ? "en-US" : "zh-CN", {
    month: "short",
    day: "numeric",
    ...(withTime ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } : {})
  });
}
export const linesText = (n) => countText(n, "行", "line");
export const join = (...values) => values.filter(Boolean).join(" · ");
export const article = (text) => (firstString(text) ? { kind: "article", text } : undefined);
export const rows = (items, options) => (items.length ? { kind: "rows", items, ...options } : undefined);
export const fileRow = (file) => ({
  file: true,
  title: firstString(file?.path, file?.name, file?.displayName, file),
  directory: file?.type === "directory" || file?.kind === "directory" || file?.isDirectory === true,
  side: Number.isFinite(file?.size) ? formatArtifactSize(file.size) : ""
});

const internalKey = /^(?:id|[a-zA-Z]+Id|.*_id|sha256|absolutePath|archivedOutput)$/;
export function fields(value, exclude = []) {
  if (!record(value)) return;
  const entries = Object.entries(value).filter(
    ([key, item]) =>
      !exclude.includes(key) &&
      !internalKey.test(key) &&
      item != null &&
      item !== "" &&
      !(key === "data" && ["audio", "image"].includes(value.type)) &&
      (!Array.isArray(item) || item.length) &&
      (!record(item) || Object.keys(item).length)
  );
  if (entries.length) return { kind: "fields", entries };
}

function collection(items) {
  if (!items.length) return;
  if (items.every(record)) {
    const headers = [...new Set(items.flatMap((item) => Object.keys(item)))].filter(
      (key) => !internalKey.test(key) && items.some((item) => item[key] != null)
    );
    if (
      headers.length &&
      headers.length <= 10 &&
      items.every((item) => headers.every((key) => !record(item[key])))
    )
      return { kind: "table", headers, items };
  }
  return { kind: "list", items };
}

// Handle both the MCP structured result and older plain or JSON text results.
// The same arguments/result can be read in full through the raw record button.
export function fallbackContent({ args, result, subject, completed, omitted, hint }) {
  const value = result.value;
  const text = firstString(result.text);
  const param = fields(args);
  const output = fields(value);
  const arrays = output?.entries.filter(([, item]) => Array.isArray(item)) ?? [];
  const [key, items] = Array.isArray(value)
    ? ["", value]
    : arrays.length === 1 && (arrays[0][1].some(record) || output.entries.length === 1)
      ? arrays[0]
      : [];
  const sections = [];
  const input = firstString(subject, args.title, args.label);
  if (param && (param.entries.length > 1 || param.entries[0][1] !== input)) sections.push(param);
  if (items) {
    sections.push(fields(value, [key]), collection(items));
  } else {
    if (text && text !== input && typeof value !== "string") sections.push(article(text));
    if (output) sections.push(output);
    else if (typeof value === "string" && value !== input) sections.push(article(value));
    else if (typeof value === "boolean" || typeof value === "number") sections.push(article(String(value)));
  }
  const hasBody = sections.some(Boolean);
  return {
    subject: input,
    summary: items
      ? items.length
        ? countText(items.length)
        : ui("没有结果")
      : hint?.items
        ? countText(hint.items)
        : !hasBody && completed && !omitted && !text && !output
          ? ui("没有输出")
          : "",
    sections
  };
}

export const commands = new Set([
  "bash",
  "powershell",
  "exec_command",
  "run_tests",
  "start_job",
  "check_job",
  "kill_job"
]);

function commandContent({ name, args, result, subject, completed, failed, omitted, detail }) {
  const { data, content } = result;
  const job = name.endsWith("_job");
  if (job && Array.isArray(data.jobs)) {
    const jobs = list(data.jobs);
    return {
      subject: countText(jobs.length),
      sections: [
        rows(
          jobs.map((j) => ({
            icon: "terminal",
            title: j.command,
            side: jobState(j)
          }))
        )
      ]
    };
  }
  const known =
    job &&
    detail?.jobs?.find(
      (entry) =>
        entry.jobId &&
        entry.jobId === (data.jobId ?? args.jobId) &&
        (!data.logPath || entry.logPath === data.logPath)
    );
  const cmd = firstString(args.command, args.cmd, job && data.command, known?.command);
  const command = [
    cmd,
    ...(Array.isArray(args.args) ? args.args.filter((arg) => typeof arg === "string") : [])
  ].join(" ");
  if (job && !failed && !cmd && !data.state && !known) return;
  if (name === "check_job" || name === "kill_job") subject = cmd.split(/\s+--\s+/)[0];
  else if (
    !subject ||
    args.cmd ||
    /^git (?:fetch|pull|push|status|diff|log|add|commit|checkout|switch)\b[^;&|$\n]*$/.test(cmd)
  )
    subject = cmd;
  const testFile = /^(?:npm|pnpm|yarn|bun) (?:run )?test (?:-- )?([^\s;&|$]+\.[\w.]+)$/.exec(cmd)?.[1];
  if (testFile) subject = testFile;
  const state = name === "start_job" ? known : data;
  const exit = Number.isInteger(state?.exitCode) ? state.exitCode : undefined;
  const rawOutput =
    job && !failed
      ? firstString(data.tail)
      : firstString(content, data.output, data.stderr, data.stdout, data.error);
  const suffix = failed && /(?:^|\r?\n(?:\r?\n)?)Command exited with code (-?\d+)\s*$/.exec(rawOutput);
  const exitCode = suffix ? Number(suffix[1]) : exit;
  const output = suffix ? rawOutput.slice(0, suffix.index) : rawOutput;
  const quiet = !output.trim() || output.trim() === "(no output)";
  const status = job ? jobState(state) : "";
  const summary = status || (quiet && completed && !failed && !omitted && !job ? ui("没有输出") : "");
  const sections = quiet
    ? []
    : [
        {
          kind: "terminal",
          text: output,
          command,
          exitCode,
          tail: failed || (exitCode !== undefined && exitCode !== 0)
        }
      ];
  return {
    subject,
    summary,
    ...(job ? { useToolName: true } : {}),
    sections
  };
}

function jobState(data) {
  if (data?.state === "running") {
    if (!Number.isFinite(data.elapsedMs)) return ui("后台运行中");
    const s = Math.floor(data.elapsedMs / 1000);
    const time = english ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
    return english ? `Running for ${time}` : `已运行 ${time}`;
  }
  if (data?.signal) return ui("已停止");
  if (Number.isInteger(data?.exitCode)) return ui`退出码 ${data.exitCode}`;
  return "";
}

function fileContent({ name, args, result, subject, completed, omitted, hint }) {
  const { data, content } = result;
  const write = name === "write" || name === "write_file";
  const source = write ? (args.content ?? args.text) : content || firstString(data.content, data.text);
  const text = typeof source === "string" ? source.replace(/\r\n?/g, "\n").replace(/\n$/, "") : "";
  if (!text && !omitted && !write && !completed) return;
  if (!text && !omitted && write && typeof source !== "string") return;
  if (!text && !omitted && !write && !content && fields(result.value)) return;
  const length = text ? text.split("\n").length : hint?.lines;
  const start = !write && Number.isSafeInteger(args.offset) && args.offset > 0 ? args.offset : 1;
  const summary = length ? linesText(length) : completed && !omitted ? ui("没有输出") : "";
  return { summary, sections: text ? [{ kind: "code", text, path: subject, start }] : [] };
}

function fileList({ result, args, hint, omitted, name, includeDetails }) {
  const { data, text } = result;
  const entries =
    data.entries ??
    data.files ??
    (Array.isArray(result.value)
      ? result.value
      : text && !/^(?:No files found|Directory is empty)/i.test(text)
        ? text.trim().split(/\r?\n/)
        : undefined);
  if (!Array.isArray(entries) && !hint?.items && !/^(?:No files found|Directory is empty)/i.test(text))
    return;
  const items = includeDetails ? (entries ?? []).map(fileRow).filter((item) => item.title) : [];
  const count = omitted && hint?.items != null ? hint.items : (entries?.length ?? 0);
  const scope = firstString(args.pattern, args.path !== "." && args.path);
  return {
    subject: name === "find" ? firstString(args.pattern, scope) : scope,
    summary: count ? countText(count) : ui("没有结果"),
    hasDetails: count > 0,
    sections: [rows(items, { compact: true }), data.truncated && article(ui("列表已截断"))]
  };
}

// Prefer the row and tab delimiters supplied by the Office reader. Whitespace
// inside a cell is ordinary text, never evidence of a column boundary.
function attachmentSections(text) {
  if (!text) return [];
  return text.split(/\n\n(?=\[工作表 )/).flatMap((part) => {
    const sheet = /^\[工作表 ([^\n]+)\]\n/.exec(part);
    const body = sheet ? part.slice(sheet[0].length) : part;
    const lines = body.trimEnd().split(/\r?\n/);
    if (lines.length < 2 || !lines[0].includes("\t")) return [article(part)];
    const [headers, ...items] = lines.map((line) => line.replace(/^\[行 \d+\] /, "").split("\t"));
    return [sheet && article(sheet[1]), { kind: "table", headers, items }];
  });
}

function changeContent({ name, args, result, subject, hint, preview, omitted }) {
  if (omitted && !preview && hint?.added != null) {
    return { summary: `+${hint.added} −${hint.removed}`, sections: [] };
  }
  const draft = preview ? result.data.direct : result.data;
  const patch = firstString(draft.patch, draft.diff, name === "apply_patch" && args.patch);
  if (preview) {
    const checks = list(draft.checks).map((check) => ({
      icon: check.exitCode === 0 ? "check" : "close",
      title: firstString(check.name, check.command),
      note: check.name ? check.command : "",
      side: check.exitCode === 0 ? ui("通过") : ui("失败"),
      tone: check.exitCode === 0 ? "good" : "bad",
      description: check.output
    }));
    return {
      ...preview,
      sections: [
        rows(checks, { compact: true }),
        article(draft.reviewReason),
        patch
          ? { kind: "diff", text: patch }
          : rows(
              draft.files.map(fileRow).filter((file) => file.title),
              { compact: true }
            ),
        draft.truncated && article(ui("完整改动保留在工作目录中"))
      ]
    };
  }
  if (!patch) return;
  const added = patch.match(/^\+(?!\+\+ )/gm)?.length ?? 0;
  const removed = patch.match(/^-(?!-- )/gm)?.length ?? 0;
  return {
    summary: `+${added} −${removed}`,
    sections: [{ kind: "diff", text: patch, path: subject }]
  };
}

export function toolContent(ctx) {
  const { name, result, args, failed, preview, hint } = ctx;
  const { data } = result;
  if (commands.has(name)) return commandContent(ctx);
  if (failed) {
    if (
      ["read", "read_file"].includes(name) &&
      /ENOENT|No such file or directory|File does not exist/i.test(result.content)
    )
      return { failureReason: ui("文件不存在"), sections: [], flat: true };
    return;
  }
  if (["read", "read_file", "write", "write_file"].includes(name)) return fileContent(ctx);
  if (preview || name === "edit" || name === "apply_patch") return changeContent(ctx);
  if (
    ["ls", "list_files", "find"].includes(name) ||
    (name === "browse_workspace" && (!args.mode || args.mode === "tree"))
  )
    return fileList(ctx);
  if (name === "read_attachment") {
    const file = data.file;
    if (!file?.name && !hint?.filename && !data.text) return;
    return {
      subject: firstString(file?.name, hint?.filename),
      sections: [
        file?.name && rows([fileRow(file)]),
        ...attachmentSections(firstString(data.text)),
        Array.isArray(data.entries) && rows(data.entries.map(fileRow), { compact: true })
      ]
    };
  }
  if (["load_skill", "ui_reference"].includes(name)) {
    const body = firstString(data.content, data.markdown, result.text);
    if (body)
      return {
        subject: firstString(args.name, data.name, args.component, args.topic, data.topic),
        sections: [article(body)]
      };
  }
}
