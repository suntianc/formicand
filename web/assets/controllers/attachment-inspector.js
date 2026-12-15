import { attachmentPatch } from "./attachment-patch.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { fileSymbol } from "../ui/attachment-cards.js";
import { formatArtifactSize } from "../artifacts.js";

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
function renderSection(result, params) {
  if (result.entries) {
    const start = params.start ?? 0;
    const rows = result.entries.map(
      (item) =>
        `<button type="button" class="att-entry" data-att-entry="${esc(item.name)}">${fileSymbol(item)}<span>${esc(item.name)}</span><small>${esc(formatArtifactSize(item.size))}</small>${icon("chevron-right")}</button>`
    );
    const pager =
      result.count > 100
        ? button("back", ui("上一页"), !start) + button("forward", ui("下一页"), start + 100 >= result.count)
        : "";
    return `<div class="att-section-tools"><strong>${ui("共 {n} 个文件").replace("{n}", String(result.count))}</strong>${pager}</div>${rows.join("")}`;
  }
  const back = params.entry
    ? button("root", ui("返回文件列表")) + `<strong>${esc(params.entry)}</strong>`
    : "";
  const page = params.page ?? 1;
  const pages =
    result.pages > 1
      ? button("prev", ui("上一页"), page <= 1) +
        `<span>${page} / ${result.pages}</span>` +
        button("next", ui("下一页"), page >= result.pages)
      : "";
  const media = result.image
    ? `<img class="att-section-image" src="${esc(imageSource(result))}" alt="${esc(params.entry || result.file?.name || ui("附件预览"))}">`
    : "";
  const patch = /\.(diff|patch)$/i.test(params.entry || result.file?.name)
    ? attachmentPatch(result.text)
    : "";
  const label = result.cellType ? `<strong>${esc(result.cellType)}</strong>` : "";
  const copy =
    patch ||
    (result.text ? (params.transcribe ? transcript(result.text) : `<pre>${esc(result.text)}</pre>`) : "");
  const more = result.nextOffset != null ? button("more", ui("继续阅读")) : "";
  const next = result.nextTime != null ? button("continue", ui("转写下一段")) : "";
  return `${back || pages || label ? `<div class="att-section-tools">${back}${label}${pages}</div>` : ""}${media}${copy || (!media ? `<p>${ui("没有可显示的内容")}</p>` : "")}${more}${next}`;
}

/** Shared by the Main drawer and Queen preview. Keep the player mounted while another section loads. */
export function mountInspector(node, { initial, query = {}, read, source, kind }) {
  let result = initial;
  let params = query;
  let listing;
  let controller;
  const playable = ["video", "audio"].includes(kind);
  node.classList.add("att-inspector");
  const player =
    playable && source ? `<${kind} controls preload="metadata" src="${esc(source)}"></${kind}>` : "";
  const actions = playable
    ? `<div class="att-section-tools">${kind === "video" ? button("frame", ui("查看当前帧")) : ""}${initial.audio !== false ? button("transcript", ui("从此处转写")) : ""}</div>`
    : "";
  node.innerHTML =
    player +
    actions +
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
  if (!initial.notice && (!playable || initial.text)) body.innerHTML = renderSection(result, params);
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
      const markup = renderSection(part, next);
      params = next;
      result = part;
      status.hidden = true;
      body.innerHTML = markup;
      if (!append) node.scrollTop = 0;
    } catch (error) {
      if (!current.signal.aborted) failure(error.message);
    }
  }
  node.addEventListener("click", (event) => {
    const target = event.target.closest("button");
    if (!target) return;
    const { attEntry, inspect, attSeek } = target.dataset;
    if (attSeek !== undefined && media) {
      media.currentTime = Number(attSeek);
      media.scrollIntoView({ block: "nearest" });
      return;
    }
    if (attEntry) {
      listing = { result, params, scroll: node.scrollTop, entry: attEntry };
      void load({ entry: attEntry, ...(/\.pdf$/i.test(attEntry) ? { render: 1, page: 1 } : {}) });
      return;
    }
    const time = Math.floor((media?.currentTime || 0) * 100) / 100;
    switch (inspect) {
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
      case "root":
        controller?.abort();
        result = listing.result;
        params = listing.params;
        body.innerHTML = renderSection(result, params);
        status.hidden = true;
        node.scrollTop = listing.scroll;
        body
          .querySelector('[data-att-entry="' + CSS.escape(listing.entry) + '"]')
          ?.focus({ preventScroll: true });
        listing = undefined;
        break;
      case "back":
      case "forward":
        void load({ start: (params.start ?? 0) + (inspect === "back" ? -100 : 100) });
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
