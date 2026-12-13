import { artifactVersion, formatArtifactSize } from "../artifacts.js";
import { fileKind } from "../ui/file-icons.js";
import { escapeHtml as esc } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { createModal } from "../ui/modal.js";

const PAGE_SIZE = 30;
const kinds = new Map([
  ["all", "全部"],
  ["text", "文档"],
  ["table", "表格"],
  ["image", "图片"],
  ["other", "其他"]
]);
const order = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const nameOf = (file) => file.displayName || file.relativePath.split("/").at(-1);
function category(file) {
  const type = fileKind(file.relativePath);
  return kinds.has(type) ? type : "other";
}

// A folder is a path prefix, never a filesystem path supplied by the browser.
// Search the whole task, including the original name of a renamed export.
export function artifactListing(files, { folder = "", query = "", kind = "all", descending = false } = {}) {
  const prefix = folder ? folder + "/" : "";
  const term = query.trim().toLowerCase();
  const directories = new Map();
  const items = [];
  let total = 0;
  for (const file of files) {
    if (kind !== "all" && category(file) !== kind) continue;
    const path = file.relativePath;
    if (
      term
        ? ![path, file.displayName].some((value) => value?.toLowerCase().includes(term))
        : !path.startsWith(prefix)
    )
      continue;
    total++;
    const slash = term ? -1 : path.indexOf("/", prefix.length);
    if (slash < 0) {
      const name = nameOf(file);
      const base = path.slice(0, path.lastIndexOf("/") + 1);
      items.push({ name: term ? base + name : name, file });
    } else {
      const name = path.slice(prefix.length, slash);
      directories.set(name, (directories.get(name) ?? 0) + 1);
    }
  }
  const folders = Array.from(directories, ([name, count]) => ({ name, count, folder: prefix + name }));
  const compare = (a, b) => order.compare(a.name, b.name) * (descending ? -1 : 1);
  return { rows: [...folders.sort(compare), ...items.sort(compare)], total };
}

export function createArtifactCatalog({ openArtifact, attachmentRow }) {
  let layer, modal, view, files, taskId;
  const find = (selector) => layer.querySelector(selector);
  function position() {
    const box = document.querySelector("#work-entry").getBoundingClientRect();
    const side = window.innerWidth >= 1280 ? Math.max(10, window.innerWidth - box.right) : 10;
    layer.style.setProperty("--catalog-inset", side + "px");
    layer.style.setProperty("--catalog-top", Math.max(10, box.top) + "px");
  }

  function draw(keep = false) {
    const searching = Boolean(view.query.trim());
    const { rows, total } = artifactListing(files, view);
    const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    view.page = Math.max(0, Math.min(pages - 1, view.page));
    const start = view.page * PAGE_SIZE;
    find("[data-total]").textContent = String(files.length);
    find("[data-matches]").textContent = ui("{count} 项").replace("{count}", String(total));
    const up = find("[data-up]");
    up.hidden = searching || !view.folder;
    const path = find("[data-location]");
    path.textContent = searching
      ? ui("搜索结果")
      : view.folder
        ? ui("全部") + " / " + view.folder
        : ui("全部文件");
    path.title = path.textContent;
    for (const button of layer.querySelectorAll("[data-category]"))
      button.setAttribute("aria-pressed", String(button.dataset.category === view.kind));
    const list = find("[data-catalog-list]");
    const scroll = keep ? list.scrollTop : 0;
    const active = keep ? document.activeElement?.closest("[data-artifact],[data-enter]") : null;
    list.innerHTML =
      rows
        .slice(start, start + PAGE_SIZE)
        .map((row) =>
          row.file
            ? attachmentRow(row.file, row.name, formatArtifactSize(row.file.size))
            : `<button type="button" class="rp-folder" data-enter="${esc(row.folder)}">${icon("folder")}<span class="rp-attachment-name">${esc(row.name)}</span><span class="rp-spacer"></span><span class="rp-folder-count">${ui("{count} 项").replace("{count}", String(row.count))}</span>${icon("chevron-right")}</button>`
        )
        .join("") ||
      `<div class="catalog-empty">${icon("search")}<strong>${ui("没有匹配的文件")}</strong><button type="button" data-clear-catalog>${searching ? ui("清除搜索") : ui("清除筛选")}</button></div>`;
    list.scrollTop = scroll;
    if (active && !active.isConnected) {
      const match = Array.from(list.querySelectorAll("[data-artifact],[data-enter]")).find((node) =>
        active.dataset.artifact
          ? node.dataset.artifact === active.dataset.artifact
          : node.dataset.enter === active.dataset.enter
      );
      (match ?? find("input")).focus({ preventScroll: true });
    }
    find("[data-page]").textContent = pages > 1 ? `${view.page + 1} / ${pages}` : "";
    for (const button of layer.querySelectorAll("[data-step]")) {
      button.hidden = pages === 1;
      button.disabled = button.dataset.step === "1" ? view.page === pages - 1 : view.page === 0;
    }
    const folders = rows.filter((row) => !row.file).length;
    const counts = [
      folders ? ui("{count} 个文件夹").replace("{count}", String(folders)) : "",
      rows.length > folders || !folders
        ? ui("{count} 个文件").replace("{count}", String(rows.length - folders))
        : ""
    ].filter(Boolean);
    find("[data-range]").textContent = searching ? ui("搜索范围 · 全部文件") : counts.join(ui("，"));
  }

  function navigate(event) {
    const target = event.target.closest("button");
    if (!target || target.disabled) return;
    const { artifact, category: next, enter, step } = target.dataset;
    if (target.hasAttribute("data-clear-catalog")) {
      if (view.query.trim()) view.query = find("input").value = "";
      else view.kind = "all";
      view.page = 0;
      draw();
      find("input").focus();
      return;
    }
    if (artifact) {
      modal.close();
      openArtifact(artifact, { inApp: event.metaKey || event.ctrlKey });
      return;
    }
    if (next) view.kind = next;
    else if (enter) view.folder = enter;
    else if (target.hasAttribute("data-up")) view.folder = view.folder.split("/").slice(0, -1).join("/");
    else if (target.hasAttribute("data-sort")) {
      view.descending = !view.descending;
      target.setAttribute("aria-pressed", String(view.descending));
    } else if (!step) return;
    view.page = step ? view.page + Number(step) : 0;
    draw();
    if (enter || step || target.hidden || target.hasAttribute("data-up"))
      (find("[data-catalog-list] button") ?? find("input")).focus();
  }
  function mount() {
    layer = document.createElement("div");
    layer.className = "catalog-backdrop";
    layer.hidden = true;
    layer.innerHTML = `<section role="dialog" aria-modal="true" aria-label="${ui("交付物")}" class="artifact-catalog ui-drawer">
      <header>${icon("folder-open")}<strong>${ui("交付物")}</strong><span data-total></span>
        <button class="catalog-icon" aria-label="${ui("关闭")}" type="button" data-close>${icon("close")}</button>
      </header>
      <label class="catalog-search">${icon("search")}<input type="search" placeholder="${ui("搜索全部文件及路径")}" aria-label="${ui("搜索文件")}" /></label>
      <div class="catalog-path"><button class="catalog-icon" data-up type="button" aria-label="${ui("上一级")}" hidden>${icon("arrow-left")}</button><strong data-location></strong><span data-matches aria-live="polite"></span></div>
      <div class="ui-segmented catalog-kinds">${Array.from(kinds, ([key, label]) => `<button type="button" data-category="${key}">${ui(label)}</button>`).join("")}</div>
      <div class="catalog-columns"><button type="button" data-sort aria-pressed="false">${ui("名称")}${icon("chevron-down")}</button>${ui("大小")}</div>
      <div data-catalog-list></div>
      <footer><span data-range></span><button class="catalog-icon" data-step="-1" type="button" aria-label="${ui("上一页")}">${icon("chevron-left")}</button><span data-page></span><button class="catalog-icon" data-step="1" type="button" aria-label="${ui("下一页")}">${icon("chevron-right")}</button></footer>
    </section>`;
    document.body.append(layer);
    modal = createModal(layer, find("[data-close]"), {
      animateCard: false,
      onClose() {
        window.removeEventListener("resize", position);
        files = null;
        taskId = null;
        find("[data-catalog-list]").replaceChildren();
      }
    });
    find("input").addEventListener("input", (event) => {
      view.query = event.target.value;
      view.page = 0;
      draw();
    });
    layer.addEventListener("click", navigate);
  }

  return {
    open(task, artifacts, folder = "") {
      if (!layer) mount();
      taskId = task;
      files = artifacts;
      view = { folder, kind: "all", query: "", descending: false, page: 0 };
      find("input").value = "";
      find("[data-sort]").setAttribute("aria-pressed", "false");
      position();
      window.addEventListener("resize", position, { passive: true });
      draw();
      modal.open();
    },
    update(task, artifacts) {
      if (!files) return;
      if (task !== taskId || !artifacts?.length) modal.close({ restoreFocus: false });
      else if (artifacts !== files) {
        const changed =
          files.length !== artifacts.length ||
          artifacts.some((file, index) => {
            const old = files[index];
            return (
              file.relativePath !== old.relativePath ||
              file.displayName !== old.displayName ||
              artifactVersion(file) !== artifactVersion(old)
            );
          });
        files = artifacts;
        if (changed) draw(true);
      }
    },
    close() {
      modal?.close({ restoreFocus: false });
    }
  };
}
