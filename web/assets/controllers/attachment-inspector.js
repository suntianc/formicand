import { attachmentPatch } from "./attachment-patch.js";
import { previewSwitcher } from "./artifact-preview-content.js";
import { mountMarkdownAnchors, renderMarkdownDocument } from "./preview-markdown.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";

const button = (action, label, disabled = false) =>
  `<button type="button" class="app-button is-secondary" data-inspect="${action}"${disabled ? " disabled" : ""}>${esc(label)}</button>`;

export function imageSource(result) {
  if (!result.image || !/^image\/(png|jpeg|webp|gif|avif)$/.test(result.mimeType))
    throw new Error(ui("图片预览失败"));
  return `data:${result.mimeType};base64,${result.image}`;
}

function transcript(text) {
  const rows = text.split("\n").map((line) => {
    const match = /^\[(\d{1,6}\.\d{2})–(\d{1,6}\.\d{2}) s\] (.*)$/u.exec(line);
    if (!match) return esc(line);
    const [, start, end, words] = match;
    const stamp =
      Math.floor(+start / 60) +
      ":" +
      String(Math.floor(+start % 60)).padStart(2, "0") +
      "." +
      start.slice(-2);
    return `<div class="att-segment"><button type="button" data-att-seek="${start}" title="${start}–${end} s" aria-label="${esc(ui`定位到 ${stamp}`)}">${stamp}</button><span>${esc(words)}</span></div>`;
  });
  return `<div class="att-transcript">${rows.join("")}</div>`;
}
function renderSection(result, params, markdown) {
  const more = result.nextOffset != null ? button("more", ui("继续阅读")) : "";
  if (markdown && result.text) return renderMarkdownDocument(result.text) + more;
  const page = params.page ?? 1;
  const pages =
    result.pages > 1
      ? button("prev", ui("上一页"), page <= 1) +
        `<span>${page} / ${result.pages}</span>` +
        button("next", ui("下一页"), page >= result.pages)
      : "";
  const media = result.image
    ? `<img class="att-section-image" src="${esc(imageSource(result))}" alt="${esc(result.file?.name || ui("附件预览"))}">`
    : "";
  const patch = /\.(diff|patch)$/i.test(result.file?.name) ? attachmentPatch(result.text) : "";
  const label = result.cellType ? `<strong>${esc(result.cellType)}</strong>` : "";
  const copy =
    patch ||
    (result.text ? (params.transcribe ? transcript(result.text) : `<pre>${esc(result.text)}</pre>`) : "");
  const next = result.nextTime != null ? button("continue", ui("转写下一段")) : "";
  return `${pages || label ? `<div class="att-section-tools">${label}${pages}</div>` : ""}${media}${copy || (!media ? `<p>${ui("没有可显示的内容")}</p>` : "")}${more}${next}`;
}

/** Shared by the Main drawer and Queen preview. Keep the player mounted while another section loads. */
export function mountInspector(node, { initial, query = {}, read, source, kind }) {
  let result = initial;
  let params = query;
  let controller;
  const playable = ["video", "audio"].includes(kind);
  let markdown = kind === "md" && !initial.notice;
  const views = markdown
    ? previewSwitcher(
        "inspect",
        [
          ["preview", ui("预览")],
          ["source", ui("源码")]
        ],
        "preview"
      )
    : "";
  node.classList.add("att-inspector");
  const player =
    playable && source ? `<${kind} controls preload="metadata" src="${esc(source)}"></${kind}>` : "";
  const actions = playable
    ? `<div class="att-section-tools">${kind === "video" ? button("frame", ui("查看当前帧")) : ""}${initial.audio !== false ? button("transcript", ui("从此处转写")) : ""}</div>`
    : "";
  node.innerHTML =
    player +
    actions +
    views +
    '<div role="status" class="att-read-state" hidden></div><div class="att-section"></div>';
  const status = node.querySelector(".att-read-state");
  const body = node.querySelector(".att-section");
  const media = node.querySelector("video,audio");
  function failure(message) {
    status.hidden = false;
    status.textContent = message;
  }
  media?.addEventListener("error", () => failure(ui("当前播放器不支持此编码")));
  if (initial.notice) failure(initial.notice);
  function display(part, options) {
    body.innerHTML = renderSection(part, options, markdown);
    const article = body.querySelector(".artifact-markdown");
    if (article) mountMarkdownAnchors(article, node);
  }
  if (!initial.notice && (!playable || initial.text)) display(result, params);
  async function load(next, append = false) {
    controller?.abort();
    const current = new AbortController();
    controller = current;
    status.hidden = false;
    status.textContent = next.transcribe ? ui("正在转写…") : ui("正在读取文件…");
    try {
      const part = await read(next, current.signal);
      if (current.signal.aborted || !node.isConnected) return;
      if (append) part.text = (result.text || "") + (next.transcribe ? "\n" : "") + (part.text || "");
      display(part, next);
      params = next;
      result = part;
      status.hidden = true;
      if (!append) node.scrollTop = 0;
    } catch (error) {
      if (!current.signal.aborted) failure(ui(error.message));
    }
  }
  node.addEventListener("click", (event) => {
    const target = event.target.closest("button");
    if (!target) return;
    const { inspect, attSeek } = target.dataset;
    if (attSeek !== undefined && media) {
      media.currentTime = Number(attSeek);
      media.scrollIntoView({ block: "nearest" });
      return;
    }
    const time = Math.floor((media?.currentTime || 0) * 100) / 100;
    switch (inspect) {
      case "preview":
      case "source":
        if (target.getAttribute("aria-pressed") === "true") return;
        markdown = inspect === "preview";
        for (const view of target.parentElement.querySelectorAll("button"))
          view.setAttribute("aria-pressed", String(view === target));
        display(result, params);
        node.scrollTop = 0;
        break;
      case "frame":
        void load({ time, render: 1 });
        break;
      case "transcript":
        void load({ time, transcribe: 1 });
        break;
      case "continue":
        void load({ ...params, time: result.nextTime }, true);
        break;
      case "more":
        void load({ ...params, offset: result.nextOffset }, true);
        break;
      case "prev":
      case "next":
        void load({ ...params, page: (params.page ?? 1) + (inspect === "prev" ? -1 : 1), offset: 0 });
        break;
    }
  });
  return () => {
    controller?.abort();
    media?.pause();
  };
}
