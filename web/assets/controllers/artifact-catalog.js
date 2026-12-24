import { artifactVersion, artifactRequestUrls, projectFileUrls, formatArtifactSize } from "../artifacts.js";
import { fileIcon, fileKind } from "../ui/file-icons.js";
import { escapeHtml as esc } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { sessionDate } from "../ui/time-format.js";
import { sessionUploads, mentionedFiles } from "./session-files.js";

const PAGE_SIZE = 30;
const kinds = new Map([
  ["all", "全部"],
  ["text", "文档"],
  ["table", "表格"],
  ["image", "图片"],
  ["code", "代码"],
  ["other", "其他"]
]);
const order = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const nameOf = (file) => file.displayName || file.relativePath.split("/").at(-1);
function category(file) {
  const type = fileKind(file.relativePath);
  if (["language", "shell", "json"].includes(type)) return "code";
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

const scopes = new Map([
  ["session", "本会话"],
  ["project", "项目"],
  ["changes", "变更"]
]);

function modified(file) {
  return file.mtimeMs ?? (Date.parse(file.createdAt) || 0);
}

function folderRow(folder, name, count) {
  return `<button type="button" class="rp-folder" data-enter="${esc(folder)}">${fileIcon(folder, { directory: true })}<span class="rp-attachment-name">${esc(name)}</span><span class="rp-spacer"></span><span class="rp-folder-count">${ui("{count} 项").replace("{count}", String(count))}</span>${icon("chevron-right")}</button>`;
}

function fileRow({ path, name, action, detail, download, active, label, at, directory }) {
  const title = action === "upload" ? name : path;
  return `<div class="rp-attachment"><button type="button" class="rp-attachment-open" data-${action}="${esc(path)}" title="${esc(title)}" ${active ? 'aria-current="true"' : ""}>
    <span class="reader-type">${fileIcon(name, { directory })}</span><span class="rp-attachment-name">${esc(label ?? name)}</span>${detail ? `<small>${esc(detail)}</small>` : ""}${at ? `<time>${esc(sessionDate(at))}</time>` : ""}
  </button>${download ? `<a class="rp-download" href="${esc(download)}" download="${esc(name)}" aria-label="${esc(ui`下载 ${name}`)}" title="${ui("下载")}">${icon("download")}</a>` : icon("chevron-right")}</div>`;
}

export function createArtifactCatalog({
  state,
  api,
  changedFiles,
  fileTarget,
  canOpenReference,
  select,
  back,
  close
}) {
  let layer,
    view,
    signature,
    active,
    sequence = 0,
    timer;
  const find = (selector) => layer.querySelector(selector);
  function snapshot() {
    return JSON.stringify([
      (state.detail?.artifacts ?? []).map((file) => [
        file.relativePath,
        file.displayName,
        artifactVersion(file)
      ]),
      [...sessionUploads(state).keys()],
      changedFiles().map((file) => [file.path, file.additions, file.deletions]),
      state.detail?.messages?.length
    ]);
  }
  function localPage() {
    const term = view.query.trim().toLowerCase();
    const matches = (name) => name.toLowerCase().includes(term);
    const groups = [];
    if (view.scope === "changes") {
      const changes = changedFiles().filter((file) => matches(file.path));
      groups.push([
        ui("变更"),
        changes.map((file) => ({
          path: file.path,
          name: file.path,
          action: "change",
          detail: `+${file.additions ?? 0}  −${file.deletions ?? 0}`,
          active: active === "change:" + file.path
        }))
      ]);
    } else {
      const { rows } = artifactListing(state.detail?.artifacts ?? [], {
        ...view,
        descending: view.sort === "desc"
      });
      if (view.sort === "recent")
        rows.sort((a, b) =>
          a.file && b.file
            ? modified(b.file) - modified(a.file)
            : Number(Boolean(b.folder)) - Number(Boolean(a.folder))
        );
      groups.push([
        ui("交付物"),
        rows.map(({ file, name, folder, count }) =>
          file
            ? {
                path: file.relativePath,
                name: nameOf(file),
                label: name,
                action: "artifact",
                detail: formatArtifactSize(file.size),
                at: modified(file),
                download: artifactRequestUrls(state.selected, file.relativePath, artifactVersion(file))
                  .downloadUrl,
                active: active === "attachment:" + file.relativePath
              }
            : { folder, name, count }
        )
      ]);
      if (!view.folder || term) {
        const keep = (path) =>
          matches(path) && (view.kind === "all" || category({ relativePath: path }) === view.kind);
        const uploads = [...sessionUploads(state).values()].filter((file) => keep(file.name));
        const byName = (a, b) => order.compare(a, b) * (view.sort === "desc" ? -1 : 1);
        uploads.sort((a, b) => (view.sort === "recent" ? modified(b) - modified(a) : byName(a.name, b.name)));
        groups.push([
          ui("我的上传"),
          uploads.map((file) => ({
            path: file.uploadId,
            name: file.name,
            action: "upload",
            at: modified(file),
            directory: file.kind === "directory",
            download:
              file.kind === "directory" ? undefined : `/api/uploads/${encodeURIComponent(file.uploadId)}`,
            detail: file.reference ? ui("本机引用") : formatArtifactSize(file.size),
            active: active === "upload:" + file.uploadId
          }))
        ]);
        const paths = mentionedFiles(state.detail?.messages, fileTarget, canOpenReference).filter(keep);
        if (view.sort !== "recent") paths.sort(byName);
        else paths.reverse();
        groups.push([
          ui("对话中提到的文件"),
          paths.map((path) => ({
            path,
            name: path,
            action: "reference",
            active: active === "project:" + path
          }))
        ]);
      }
    }
    const total = groups.reduce((n, [, items]) => n + items.length, 0);
    view.page = Math.min(view.page, Math.max(0, Math.ceil(total / PAGE_SIZE) - 1));
    const start = view.page * PAGE_SIZE;
    const result = [];
    let offset = 0,
      folders = 0;
    for (const [label, items] of groups) {
      const visible = items.slice(Math.max(0, start - offset), Math.max(0, start + PAGE_SIZE - offset));
      if (visible.length) {
        result.push(`<div class="catalog-group">${label} <span>${items.length}</span></div>`);
        for (const item of visible)
          result.push(item.folder ? folderRow(item.folder, item.name, item.count) : fileRow(item));
      }
      folders += items.filter((item) => item.folder).length;
      offset += items.length;
    }
    const counts = [
      folders ? ui("{count} 个文件夹").replace("{count}", String(folders)) : "",
      total > folders || !folders ? ui("{count} 个文件").replace("{count}", String(total - folders)) : ""
    ].filter(Boolean);
    return { html: result.join(""), total, range: counts.join(ui("，")) };
  }

  async function projectPage(request) {
    const params = new URLSearchParams({
      folder: view.folder,
      q: view.query,
      offset: String(view.page * PAGE_SIZE)
    });
    const data = await api(`/api/tasks/${encodeURIComponent(state.selected)}/project-files?${params}`, {
      cache: "no-store"
    });
    if (request !== sequence) return;
    if (data.total && data.offset >= data.total && view.page > 0) {
      view.page = Math.floor((data.total - 1) / data.pageSize);
      return projectPage(request);
    }
    view.page = Math.floor(data.offset / data.pageSize);
    return {
      total: data.total,
      range:
        ui("{count} 项").replace("{count}", String(data.total)) +
        (data.limited ? " · " + ui("已达索引上限") : ""),
      html: data.rows
        .map(({ path, count, size, mtimeMs, unavailable }) => {
          const name = path.split("/").at(-1);
          const label = view.query.trim() ? path : name;
          if (unavailable)
            return `<div class="rp-attachment"><button type="button" class="rp-attachment-open" disabled><span class="reader-type">${fileIcon(name)}</span><span class="rp-attachment-name">${esc(label)}</span><small>${ui("不可用")}</small></button></div>`;
          return count !== undefined
            ? folderRow(path, name, count)
            : fileRow({
                path,
                name,
                action: "project",
                label,
                at: mtimeMs,
                detail: formatArtifactSize(size),
                download: projectFileUrls(state.selected, path).downloadUrl,
                active: active === "project:" + path
              });
        })
        .join("")
    };
  }
  function draw(keep = false) {
    const request = ++sequence;
    clearTimeout(timer);
    const searching = Boolean(view.query.trim());
    const list = find("[data-catalog-list]");
    const scroll = keep ? list.scrollTop : view.scroll;
    view.scroll = 0;
    const path = find(".catalog-path");
    path.hidden = searching || !view.folder;
    find("[data-location]").textContent = view.folder;
    for (const button of layer.querySelectorAll("[data-scope]")) {
      button.setAttribute("aria-pressed", String(view.scope === button.dataset.scope));
      button.disabled = button.dataset.scope !== "session" && !state.selected;
    }
    find(".catalog-options").hidden = view.scope !== "session";
    find("[data-show-diff]").hidden = view.scope !== "changes" || !changedFiles().length;
    find("[data-sort]").value = view.sort;
    for (const button of layer.querySelectorAll("[data-category]"))
      button.setAttribute("aria-pressed", String(button.dataset.category === view.kind));
    function paint({ html, total, range }) {
      const pages = Math.ceil(total / PAGE_SIZE);
      const restoreScroll = scroll !== 0 || list.hasChildNodes();
      const focused = list.contains(document.activeElement)
        ? [...list.querySelectorAll("button,a")].indexOf(document.activeElement)
        : -1;
      list.innerHTML =
        html ||
        `<div class="catalog-empty">${icon("search")}<strong>${searching || view.kind !== "all" ? ui("没有匹配的文件") : view.scope === "changes" ? ui("暂无变更") : ui("暂无文件")}</strong>
        ${searching || view.kind !== "all" ? `<button type="button" data-clear-catalog>${searching ? ui("清除搜索") : ui("清除筛选")}</button>` : view.scope === "session" && state.selected ? `<button type="button" data-scope="project">${ui("浏览项目文件")}</button>` : ""}</div>`;
      find("[data-range]").textContent = range;
      find("[data-page]").textContent = pages > 1 ? `${view.page + 1} / ${pages}` : "";
      for (const button of layer.querySelectorAll("[data-step]")) {
        button.hidden = pages <= 1;
        button.disabled = button.dataset.step === "1" ? view.page >= pages - 1 : !view.page;
      }
      // Apply scroll and focus once the whole page has its final geometry.
      if (restoreScroll) list.scrollTop = scroll;
      if (focused !== -1)
        (list.querySelectorAll("button,a")[focused] ?? find("input")).focus({ preventScroll: true });
    }
    if (view.scope !== "project") return paint(localPage());
    paint({
      html: `<div class="drawer-state" role="status"><formicand-spinner class="editor-spinner"></formicand-spinner></div>`,
      total: 0,
      range: ""
    });
    timer = setTimeout(
      () => {
        projectPage(request)
          .then((result) => {
            if (result && request === sequence) paint(result);
          })
          .catch((error) => {
            if (request === sequence)
              paint({
                html: `<div class="catalog-empty" role="alert">${esc(error.message)}<button data-retry-list>${ui("重新加载")}</button></div>`,
                total: 0,
                range: ""
              });
          });
      },
      searching ? 120 : 0
    );
  }

  function navigate(event) {
    const button = event.target.closest("button");
    if (!button || button.disabled) return;
    const { scope, category: kind, enter, step } = button.dataset;
    if (button.hasAttribute("data-catalog-back")) return back();
    if (button.hasAttribute("data-close")) return close();
    for (const action of ["artifact", "upload", "reference", "project", "change", "showDiff"]) {
      if (Object.hasOwn(button.dataset, action)) {
        select(action, button.dataset[action], event.metaKey || event.ctrlKey);
        return;
      }
    }
    if (scope) {
      view.scope = scope;
      view.folder = "";
      view.kind = "all";
    } else if (kind) view.kind = kind;
    else if (enter) view.folder = enter;
    else if (button.hasAttribute("data-up")) view.folder = view.folder.split("/").slice(0, -1).join("/");
    else if (button.hasAttribute("data-clear-catalog")) {
      if (view.query.trim()) view.query = find("input").value = "";
      else view.kind = "all";
      find("input").focus();
    } else if (!step && !button.hasAttribute("data-retry-list")) return;
    view.page = step ? Math.max(0, view.page + Number(step)) : 0;
    draw();
    if (enter || step || button.hidden || button.hasAttribute("data-up"))
      (find("[data-catalog-list] button") ?? find("input")).focus();
  }

  function mount(drawer, tab) {
    active = tab?.id;
    signature = snapshot();
    drawer.innerHTML = `<section class="artifact-catalog" aria-label="${ui("文件")}">
      <header>${tab ? `<button class="catalog-icon" type="button" data-catalog-back aria-label="${ui("返回预览")}">${icon("chevron-left")}</button>` : icon("folder-open")}<strong>${ui("文件")}</strong>
        <button class="catalog-icon" aria-label="${ui("关闭")}" type="button" data-close>${icon("close")}</button>
      </header>
      <label class="catalog-search">${icon("search")}<input type="search" maxlength="512" placeholder="${ui("搜索文件名或路径")}" aria-label="${ui("搜索文件")}" /></label>
      <div class="catalog-tabs">
        <div class="ui-segmented catalog-kinds">${Array.from(scopes, ([key, label]) => `<button type="button" data-scope="${key}">${ui(label)}</button>`).join("")}</div>
        <button data-show-diff class="drawer-action" type="button">${ui("查看 diff")}</button>
        <div class="catalog-options">
          <select data-sort aria-label="${ui("排序方式")}">
            <option value="recent">${ui("最近修改")}</option>
            <option value="asc">${ui("名称升序")}</option>
            <option value="desc">${ui("名称降序")}</option>
          </select>
          <details><summary>${icon("sliders")}${ui("类型")}</summary><div>${Array.from(kinds, ([key, label]) => `<button type="button" data-category="${key}">${ui(label)}</button>`).join("")}</div></details>
        </div>
      </div>
      <div class="catalog-path"><button class="catalog-icon" data-up type="button" aria-label="${ui("上一级")}">${icon("arrow-left")}</button><strong data-location></strong></div>
      <div data-catalog-list></div>
      <footer><span data-range aria-live="polite"></span><button class="catalog-icon" data-step="-1" type="button" aria-label="${ui("上一页")}">${icon("chevron-left")}</button><span data-page></span><button class="catalog-icon" data-step="1" type="button" aria-label="${ui("下一页")}">${icon("chevron-right")}</button></footer>
    </section>`;
    layer = drawer.querySelector(".artifact-catalog");
    const input = find("input");
    find("[data-sort]").onchange = (event) => {
      view.sort = event.target.value;
      view.page = 0;
      draw();
    };
    input.value = view.query;
    input.addEventListener("input", () => {
      view.query = input.value;
      view.page = 0;
      draw();
    });
    layer.addEventListener("click", (event) => {
      if (!event.target.closest("summary")) find("details").open = false;
      navigate(event);
    });
    draw();
    input.focus({ preventScroll: true });
  }

  function leave() {
    sequence++;
    clearTimeout(timer);
    if (layer) view.scroll = find("[data-catalog-list]").scrollTop;
    layer = null;
  }
  return {
    enter(folder) {
      leave();
      if (!view || folder !== undefined)
        view = {
          scope: "session",
          folder: folder ?? "",
          query: "",
          kind: "all",
          sort: "recent",
          page: 0,
          scroll: 0
        };
    },
    render(drawer, tab) {
      if (!layer || active !== tab?.id) mount(drawer, tab);
      else if (view.scope !== "project") {
        const next = snapshot();
        if (signature !== next) {
          signature = next;
          draw(true);
        }
      }
    },
    leave,
    reset() {
      leave();
      view = undefined;
    },
    dismissFilter() {
      const details = layer && find("details[open]");
      if (!details) return false;
      details.open = false;
      details.querySelector("summary").focus();
      return true;
    }
  };
}
