import {
  article,
  countText,
  english,
  firstString,
  linesText,
  list,
  rows,
  shortDate
} from "./tool-content.js";
import { ui } from "./ui/language.js";

function fileMatches({ args, result, hint, includeDetails }) {
  const subject = firstString(args.pattern, args.query, result.data.query);
  const matches = result.data.matches ?? (Array.isArray(result.value) ? result.value : undefined);
  if (/^No matches found\.?$/i.test(result.text.trim()) || (Array.isArray(matches) && !matches.length))
    return { subject, summary: ui("没有结果"), sections: [], flat: true };
  const groups = new Map();
  let found = 0;
  const add = (path, line, text) => {
    if (!path || !Number.isSafeInteger(line) || line < 0 || typeof text !== "string") return;
    if (!groups.has(path)) groups.set(path, []);
    if (includeDetails) groups.get(path).push([line, text]);
    found++;
  };
  if (Array.isArray(matches)) {
    for (const match of list(matches))
      add(firstString(match.path, match.file), match.line ?? match.lineNumber, match.text ?? match.snippet);
  } else if (result.text) {
    // Pi grep uses colons for hits, hyphens for surrounding context.
    for (const row of result.text.split(/\r?\n/)) {
      const match = /^(.+?):(\d+): ?(.*)$/.exec(row);
      if (match) add(match[1], Number(match[2]), match[3]);
    }
  }
  const files = groups.size || hint?.files;
  const total = found || hint?.hits;
  if (!total || !files) return;
  const truncated =
    result.data.truncated || result.data.matchLimitReached || result.data.truncation?.truncated;
  return {
    subject,
    summary: english
      ? `${countText(total, "", "match")} in ${countText(files, "", "file")}`
      : `${files} 个文件 ${total} 处`,
    hasDetails: true,
    sections: [
      found && { kind: "hits", groups, query: subject, total: found },
      truncated && article(ui("列表已截断"))
    ]
  };
}

function sources({ args, result, hint, includeDetails }) {
  const data = result.data;
  const records = data.sources ?? data.results ?? (Array.isArray(result.value) ? result.value : undefined);
  if (!Array.isArray(records) && hint?.sources == null) return;
  const items = list(records);
  if (records?.length && !items.length) return;
  const count = items.length || hint?.sources || 0;
  return {
    subject: firstString(args.query, data.query),
    summary: count ? countText(count, "个来源", "source") : ui("没有结果"),
    flat: !count,
    hasDetails: count > 0,
    sections: [
      includeDetails &&
        rows(
          items.map((item) => ({
            icon: "globe",
            url: firstString(item.url, item.link),
            title: firstString(item.title, item.url, item.link, ui("网页")),
            description: firstString(item.snippet, item.description, item.text),
            side: shortDate(item.date || item.publishedDate)
          })),
          { limit: 4, unit: "个来源", noun: "source", sources: true }
        )
    ]
  };
}

function webPage({ args, result, source }) {
  const data = result.data;
  const url = firstString(data.url, source?.url, args.url);
  const title = firstString(data.title, source?.title);
  const text = firstString(result.text, data.content, data.text, data.markdown, data.body);
  if (!text && !title) return;
  return {
    subject: title || url,
    sections: [url && { kind: "link", url }, article(text), data.truncated && article(ui("内容已截断"))]
  };
}

function history({ args, result, hint }) {
  const matches = result.data.matches ?? result.value;
  const items = list(matches);
  const count = result.data.count ?? hint?.items ?? items.length;
  if (!Number.isSafeInteger(count)) return;
  if (!Array.isArray(matches) && result.data.count == null && !hint?.items) return;
  if (!items.length && result.text) return;
  return {
    subject: firstString(args.query, args.tool),
    summary: count ? countText(count, "条", "result") : ui("没有结果"),
    sections: [
      rows(
        items.map((item) => {
          const user = item.role === "user";
          return {
            icon: user ? "chat" : "bot",
            title: user
              ? ui("你")
              : item.role === "assistant"
                ? "Maestro"
                : firstString(item.toolName, item.role, ui("记录")),
            side: shortDate(item.timestamp, true),
            description: firstString(item.snippet, item.text, item.content)
          };
        })
      )
    ]
  };
}

export function searchContent(ctx) {
  const { name, args, result, failed } = ctx;
  if (failed) return;
  if (name === "grep" || name === "search_files" || (name === "browse_workspace" && args.mode === "search")) {
    const content = fileMatches(ctx);
    if (content && name === "browse_workspace") content.title = ui("搜索文件内容");
    return content;
  }
  if (name === "browse_workspace" && args.mode === "read" && typeof result.data.content === "string") {
    const text = result.data.content.replace(/\r\n?/g, "\n").replace(/\n$/, "");
    return {
      title: ui("读取文件"),
      summary: text ? linesText(text.split("\n").length) : ui("没有输出"),
      sections: [
        text && { kind: "code", text, path: ctx.subject, start: 1 },
        result.data.truncated && article(ui("内容已截断"))
      ]
    };
  }
  if (name === "search_history") return history(ctx);
  if (name === "search" || name === "web_search") return sources(ctx);
  if (["visit", "fetch", "web_fetch", "fetch_url", "read_browser_page"].includes(name)) return webPage(ctx);
  if (name === "tool_search") {
    const entries = list(result.data.tools ?? result.value);
    if (entries.length)
      return {
        subject: firstString(args.query),
        summary: countText(entries.length),
        sections: [
          rows(
            entries.map((tool) => ({
              icon: "wrench",
              title: firstString(tool.name, tool.label),
              description: tool.description
            }))
          )
        ]
      };
  }
  if (name === "read_history" || name === "codegraph_explore" || name.endsWith("__codegraph_explore")) {
    if (result.text)
      return { subject: firstString(args.query, args.symbol), sections: [article(result.text)] };
  }
}
