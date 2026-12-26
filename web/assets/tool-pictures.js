import { countText, english, firstString, join } from "./tool-content.js";
import { record } from "./tool-diagnostics.js";
import { ui } from "./ui/language.js";

const readers = new Set(["read", "read_file", "read_image", "read_images", "crop_image", "list_images"]);
const screenshot = new Set([
  "computer_observe",
  "computer_act",
  "computer_wait",
  "browser_handoff",
  "browser_observe",
  "browser_wait",
  "browser_act"
]);

function imageName(...paths) {
  const name = firstString(...paths)
    .split(/[\\/]/)
    .at(-1);
  return /^img_[0-9a-f-]{36}$/.test(name) ? "" : name;
}

function pageLabel(source) {
  if (!/^https?:\/\//i.test(source) || !URL.canParse(source)) return "";
  const url = new URL(source);
  return url.host + url.pathname;
}

function caption(ctx, entry, index, amount, page) {
  const { name, args, result } = ctx;
  const data = result.data;
  const action = args.action;
  if (
    name === "computer_act" &&
    action?.type === "click" &&
    Number.isFinite(action.x) &&
    Number.isFinite(action.y)
  ) {
    const point = `(${action.x}, ${action.y})`;
    return english ? `After clicking ${point}` : `点击 ${point} 之后`;
  }
  const label = name.startsWith("browser_")
    ? page
    : imageName(
        entry?.path,
        entry?.source?.label,
        data.file?.name,
        args.images?.[index]?.path,
        args.paths?.[index],
        args.path
      );
  const w = entry?.width,
    h = entry?.height;
  const size = Number.isSafeInteger(w) && w > 0 && Number.isSafeInteger(h) && h > 0 ? `${w} × ${h}` : "";
  return (
    join(label, size) || (amount > 1 ? (english ? `Image ${index + 1}` : `第 ${index + 1} 张`) : ui("图片"))
  );
}

/** Captions come from the receipt. The only lookup key is the position of
 * the image in this call, including when the receipt mentions a local path. */
export function withToolPictures(ctx, content) {
  const { name, args, result, hint, callId, runId, taskId, includeDetails } = ctx;
  const { raw, data } = result;
  const entries = Array.isArray(data.images) ? data.images : [];
  const observed = record(data.observation) ? data.observation : data;
  const parts = Array.isArray(raw?.content) ? raw.content.filter((part) => part?.type === "image") : [];
  const registered = screenshot.has(name) && observed.imageRef && observed.imageHash;
  const count =
    parts.length ||
    (!includeDetails && Number.isSafeInteger(hint?.images) && hint.images > 0 ? hint.images : 0) ||
    (name === "list_images" ? entries.length : registered ? 1 : 0);
  if (!count) {
    if (name === "list_images" && !ctx.failed && (Array.isArray(data.images) || hint?.images === 0))
      return { subject: ui("没有图片"), flat: true, sections: [] };
    return content;
  }

  const url = name.startsWith("browser_")
    ? firstString(data.url, data.page?.url, data.snapshot?.url, data.observation?.url, args.url)
    : "";
  const page = pageLabel(url);
  const pictures = includeDetails && {
    kind: "pictures",
    taskId,
    runId,
    callId,
    url,
    items: Array.from({ length: count }, (_, i) => caption(ctx, entries[i] ?? observed, i, count, page))
  };
  if (readers.has(name) && !ctx.failed) {
    const file = imageName(
      entries[0]?.path,
      data.path,
      hint?.imageName,
      args.images?.[0]?.path,
      args.paths?.[0],
      args.path
    );
    const title =
      name === "read" || name === "read_file" || (name === "read_images" && !english)
        ? ui("查看图片")
        : undefined;
    const subject =
      name === "list_images" || !file
        ? countText(count, "张", "image")
        : count === 1
          ? file
          : english
            ? `${file} and ${countText(count - 1, "", "other")}`
            : `${file} 等 ${count} 张`;
    return { title, subject, hasDetails: true, sections: [pictures] };
  }

  // A mixed tool result can include instructions, a control log or an
  // accessibility tree. Keep these alongside the pictures.
  const sections = content.sections.filter(
    (part) => part && !(page && part.kind === "link" && part.url === url)
  );
  if (name === "read_attachment" && sections[0]?.kind === "rows" && data.file?.name) sections.shift();
  return {
    ...content,
    flat: false,
    hasDetails: true,
    summary: content.summary === ui("没有输出") ? "" : content.summary,
    sections: [pictures, ...sections]
  };
}
