import { mountInspector } from "./attachment-inspector.js";
import { createDrawerInteractions } from "./artifact-drawer-interactions.js";
import {
  createArtifactPreviewContent,
  fileBaseName,
  fileLanguage,
  isImagePath,
  downloadText
} from "./artifact-preview-content.js";
import { copyFromButton, showCopyError } from "../ui/copy.js";
import { createPreviewRequests } from "./preview-requests.js";
import {
  artifactRequestUrls,
  artifactVersion,
  invalidateArtifactCache,
  formatArtifactSize,
  projectFileUrls
} from "../artifacts.js";
import { parseUnifiedDiff } from "../diff-view.js";
import { isDrivePath, isWindowsBackend } from "../ui/file-path.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { createOpenWith } from "./open-with.js";
import { createArtifactCatalog } from "./artifact-catalog.js";
import { sessionUploads } from "./session-files.js";
import { uploadUrls } from "../uploaded-files.js";
import { createReaderTools } from "./reader-tools.js";
import { isPrimaryModifier } from "../ui/keyboard-shortcuts.js";
import { createDrawerResize } from "./artifact-drawer-resize.js";
import { createOfficePreview, drawsOffice } from "./office-preview.js";

/**
 * Owns the read-only file preview beside a conversation: published artifacts,
 * files of the project folder, and the files of a development change. It
 * never writes a file.
 */
export function createArtifactController({
  state,
  $,
  api,
  showToast,
  renderRightPanel,
  mediaUrl,
  hasMedia,
  getBackend,
  previewImage,
  readFile,
  getDelivery = () => undefined
}) {
  let drawerOpen = false;
  let browsing = false;
  let navigation = 0;
  let unmountInspector;
  let referenceVersion = 0;
  const uploads = new Map();
  const uploadCache = new Map();
  let drawerTab, drawerFile, drawerLine, drawerTrigger;
  let openFiles = [];
  let viewerTaskId = null;
  const artifactCache = new Map();
  /** Previews of project files, by session and path. */
  const projectCache = new Map();
  const requests = createPreviewRequests({ api, render: renderArtifactDrawer });
  /** A file reference that matched several project files, waiting for a choice. */
  let choosing = null;
  const attachResize = createDrawerResize(() => reader.anchorConversation());
  const office = readFile ? createOfficePreview({ read: readFile }) : undefined;
  const openWith = createOpenWith({
    bridge: globalThis.window?.formicandDesktop?.files,
    fileOpenWith: globalThis.window?.formicandDesktop?.capabilities?.fileOpenWith,
    showToast,
    onChange: () => renderArtifactDrawer()
  });
  const projectKey = (path) => `${state.selected}\0${path}`;

  const reader = createReaderTools({
    $,
    state,
    getBackend,
    render: renderArtifactDrawer,
    openFiles: showFiles,
    previewImage,
    shortcut,
    fileTarget
  });
  const catalog = createArtifactCatalog({
    state,
    api,
    changedFiles,
    fileTarget,
    canOpenReference,
    back() {
      browsing = false;
      renderArtifactDrawer();
    },
    close: () => closeArtifactDrawer({ restoreFocus: true }),
    select(action, path, inApp) {
      if (action === "artifact") openArtifact(path, { inApp });
      else if (action === "project") {
        if (!inApp || !openWith.openDefault(state.selected, { source: "project", path }))
          openProjectFile(path);
      } else if (action === "reference") openFileReference(path, undefined, { inApp });
      else if (action === "upload") openUpload(path);
      else if (action === "change") openChangeFile(path, { view: "diff" });
      else if (action === "showDiff") showTab("diff");
    }
  });

  function shortcut(event) {
    if (event.key === "Escape") {
      event.preventDefault();
      if (catalog.dismissFilter()) return;
      if (browsing && currentTab(drawerTabs())) {
        browsing = false;
        renderArtifactDrawer();
        $("#artifact-drawer [data-reader-files]")?.focus({ preventScroll: true });
        return;
      }
      if (reader.escape()) return;
      closeArtifactDrawer({ restoreFocus: true });
    } else if (isPrimaryModifier(event) && event.key.toLowerCase() === "f") {
      const field = $("#artifact-drawer .catalog-search input");
      const button = $("#artifact-drawer [data-find-file]");
      if (!field && !button) return;
      event.preventDefault();
      if (field) {
        field.focus();
        field.select();
      } else button.click();
    }
  }

  function showFiles(folder) {
    navigation++;
    rememberDrawerTrigger();
    catalog.enter(folder);
    drawerOpen = true;
    browsing = true;
    // Opening the catalog does not change the progress panel it covers.
    renderArtifactDrawer();
  }

  const bindDrawer = createDrawerInteractions({
    showTab(id) {
      navigation++;
      drawerLine = null;
      drawerTab = id;
      renderArtifactDrawer();
    },
    closeTab,
    selectChange(path, drawer) {
      drawerFile = selectedFile() === path ? null : path;
      renderArtifactDrawer();
      drawer.querySelector(`[data-change-select="${CSS.escape(path)}"]`)?.focus();
    },
    previewChangeImage,
    selectedFile,
    viewChange(tab, view) {
      changeViews.set(projectKey(tab.path), view);
      renderArtifactDrawer();
    },
    retryChange(change) {
      changeFiles.delete(change.key);
      renderArtifactDrawer();
    },
    chooseFile(path) {
      if (choosing?.inApp && openWith.openDefault(state.selected, { source: "project", path }))
        closeTab("choose");
      else openProjectFile(path, choosing?.line);
    },
    showPdfPage(page) {
      reader.changePage(page - 1);
      renderArtifactDrawer();
      $("#artifact-drawer .drawer-content").scrollTop = 0;
    },
    downloadDiff(tab, change) {
      if (tab.kind === "change") {
        if (change?.status === "ready") downloadText(change.patch, `${fileBaseName(tab.path)}.diff`);
        return;
      }
      changeRequest()
        .then((result) => downloadText(result.diff.patch, "changes.diff"))
        .catch((error) => showToast(error.message));
    },
    close: () => closeArtifactDrawer({ restoreFocus: true }),
    retryFile(file) {
      file.cache.delete(file.key);
      renderArtifactDrawer();
    },
    async copyChange(button) {
      try {
        const { diff } = await changeRequest();
        return copyFromButton(button, diff.patch, diff.truncated);
      } catch (error) {
        showCopyError(button, error.message);
      }
    },
    copyFile(button, file) {
      const preview = file.cache.get(file.key);
      if (!["text", "office"].includes(preview?.previewKind)) return;
      return copyFromButton(button, preview.content, preview.truncated);
    }
  });

  /** `inApp` (a ⌘/Ctrl click) hands the file to the system's default application where the desktop can. */
  function openArtifact(path, { inApp = false, line } = {}) {
    if (!path) return;
    const artifact = state.detail?.artifacts?.find((entry) => entry.relativePath === path);
    if (!artifact) return;
    if (inApp && openWith.openDefault(state.selected, { source: "artifact", path })) return;
    drawerLine = line ? { path, line } : null;
    showTab(`attachment:${path}`);
  }

  /** A tab's id names what it shows: `diff`, `choose`, or `<kind>:<path>`. */
  function parseTab(id) {
    if (id === "diff" || id === "choose") return { id, kind: id };
    const split = id.indexOf(":");
    return { id, kind: id.slice(0, split), path: id.slice(split + 1) };
  }

  /**
   * Shows `id` in the drawer, after the tabs already open. Only what the
   * reader opened gets a tab; opening it again selects the same tab.
   *
   * The drawer is the work entry's own preview, so opening it never navigates
   * away from the conversation and closing it returns to the same reading
   * position.
   */
  function showTab(id) {
    navigation++;
    browsing = false;
    rememberDrawerTrigger();
    if (!openFiles.includes(id)) openFiles.push(id);
    drawerTab = id;
    drawerOpen = true;
    renderRightPanel();
  }

  function closeTab(id) {
    navigation++;
    const index = openFiles.indexOf(id);
    openFiles = openFiles.filter((entry) => entry !== id);
    if (id === "choose") choosing = null;
    if (drawerTab === id) drawerTab = openFiles[Math.min(index, openFiles.length - 1)] ?? null;
    if (openFiles.length) renderRightPanel();
    else closeArtifactDrawer({ restoreFocus: true });
  }

  /** The panel's change: the whole change, or one file of it opened on its diff. */
  function openPreview({ tab, path } = {}) {
    if (!state.selected) return;
    if (tab === "diff") showTab("diff");
    else if (tab === "file" && path) openChangeFile(path, { view: "diff" });
  }

  /** One file of the change in its own tab, on its content or its diff. */
  function openChangeFile(path, { view, line } = {}) {
    drawerLine = line ? { path, line } : null;
    if (view) changeViews.set(projectKey(path), view);
    showTab(`change:${path}`);
  }

  function previewChangeImage(path) {
    openChangeFile(path, { view: "content" });
  }

  /** A file a reply names that this page already knows: an artifact, or a file of the change. */
  function fileTarget(path) {
    const clean = String(path).replace(/^\.\//, "");
    // Absolute Windows references must resolve in their own project or Task storage.
    // A same-named artifact elsewhere is a different file.
    if (isDrivePath(clean)) return;
    const matches = (candidate) =>
      typeof candidate === "string" &&
      (candidate === clean || candidate.endsWith(`/${clean}`) || clean.endsWith(`/${candidate}`));
    const artifact = (state.detail?.artifacts || []).find(
      (entry) => entry.taskId === state.selected && matches(entry.relativePath)
    );
    if (artifact) return { kind: "attachment", path: artifact.relativePath };
    const changed = changedFiles().find((file) => matches(file.path));
    if (changed) return { kind: "file", path: changed.path };
  }

  /**
   * A file a reply names previews from the project folder, or from anywhere on
   * the computer it ran on by its full path; a drive path names a file only on Windows.
   */
  function canOpenReference(path) {
    return Boolean(state.selected) && (!isDrivePath(path) || isWindowsBackend());
  }

  /**
   * Opens the preview a file chip points at, at its line once the text is
   * there. A name this page does not know is looked up in the project folder:
   * one match opens, several are offered to choose from.
   */
  function openFileReference(path, line, { inApp = false } = {}) {
    // An ellipsis stands for missing directories. Let the project resolver offer every match.
    const shortened = path.startsWith(".../");
    const target = shortened ? undefined : fileTarget(path);
    if (target) {
      const tab = { kind: target.kind === "attachment" ? "attachment" : "change", path: target.path };
      if (inApp && openWith.openDefault(state.selected, openTarget(tab))) return true;
      if (target.kind === "attachment") openArtifact(target.path, { line });
      else openChangeFile(target.path, { view: "content", line });
      revealLine();
      return true;
    }
    const taskId = state.selected;
    if (!taskId) return false;
    const ticket = ++navigation;
    const reference = shortened ? path.slice(4) : path;
    api(
      `/api/tasks/${encodeURIComponent(taskId)}/project-file/resolve?path=${encodeURIComponent(reference)}`,
      {
        cache: "no-store"
      }
    )
      .then(({ matches }) => {
        if (state.selected !== taskId || ticket !== navigation) return;
        if (!matches?.length)
          return showToast(
            ui(/^\//.test(reference) || isDrivePath(reference) ? "找不到这个文件" : "项目里找不到这个文件")
          );
        if (matches.length === 1) {
          if (!inApp || !openWith.openDefault(taskId, { source: "project", path: matches[0] }))
            openProjectFile(matches[0], line);
          return;
        }
        choosing = { taskId, reference: String(path), line, matches, inApp };
        showTab("choose");
      })
      .catch((error) => {
        if (state.selected === taskId && ticket === navigation) showToast(error.message);
      });
    return true;
  }

  /** Opens one file of the project folder in its own tab, reading it afresh. */
  function openProjectFile(path, line) {
    const taskId = state.selected;
    if (!taskId || !path) return;
    if (choosing) {
      choosing = null;
      openFiles = openFiles.filter((entry) => entry !== "choose");
    }
    projectCache.delete(projectKey(path));
    drawerLine = line ? { path, line } : null;
    showTab(`project:${path}`);
  }

  function revealLine() {
    const wanted = drawerLine;
    if (!wanted) return;
    // Code and file contents are drawn a chunk at a time; the list draws the line's chunk first.
    const node = $("#artifact-drawer")
      ?.querySelector("formicand-lines:has(> [data-chunk] > [data-preview-line])")
      ?.mark(Number(wanted.line) - 1);
    if (!node) return;
    drawerLine = null;
    node.scrollIntoView({ block: "center" });
  }

  /** Closing the preview returns the reader to the control that opened it. */
  function rememberDrawerTrigger() {
    // Switching tabs inside an open drawer keeps the original trigger.
    if (drawerOpen) return;
    const active = document.activeElement;
    drawerTrigger = active && active !== document.body ? active : null;
  }

  function closeArtifactDrawer({ restoreFocus, afterClose } = {}) {
    navigation++;
    drawerOpen = browsing = false;
    drawerLine = null;
    if (!restoreFocus && !afterClose) return renderArtifactDrawer();
    const trigger = drawerTrigger;
    drawerTrigger = null;
    const active = document.activeElement;
    renderArtifactDrawer({
      afterClose() {
        // A trigger in the progress panel is visible again only after the drawer leaves.
        if (document.activeElement !== active && document.activeElement !== document.body) return;
        if (afterClose) return afterClose();
        const focus =
          trigger?.isConnected && trigger.getClientRects().length ? trigger : $("#files-pane-toggle");
        focus?.focus({ preventScroll: true });
      }
    });
  }

  /**
   * Binary previews are fetched through the bound backend, which may be another
   * local origin the page's own URL cannot reach. The bytes become one object
   * URL per versioned request; a version change asks for a new URL.
   */
  function loadMedia(cache, key, urls) {
    const entry = cache.get(key);
    if (!mediaUrl || !entry || entry.status !== "ready") return;
    if (!["image", "audio", "video"].includes(entry.previewKind) || entry.mediaPending || entry.mediaError)
      return;
    if (entry.mediaHref && (!hasMedia || hasMedia(urls.rawUrl))) return;
    entry.mediaHref = undefined;
    entry.mediaPending = true;
    void mediaUrl(urls.rawUrl).then(
      (href) => {
        if (cache.get(key) !== entry) return;
        entry.mediaPending = false;
        entry.mediaHref = href;
        renderArtifactDrawer();
      },
      (error) => {
        if (cache.get(key) !== entry) return;
        entry.mediaPending = false;
        entry.mediaError = error.message || ui("无法读取产出物内容");
        renderArtifactDrawer();
      }
    );
  }

  function openUpload(id, name) {
    if (!/^upload-[a-f0-9-]{36}$/.test(id)) return;
    const file = sessionUploads(state).get(id);
    if (!file) return;
    drawerLine = null;
    if (file.reference) uploadCache.delete(id);
    uploads.set(id, { ...file, name: file.name || name, revision: file.reference ? ++referenceVersion : 0 });
    showTab("upload:" + id);
  }

  function updateUploads() {
    const files = sessionUploads(state);
    for (const id of uploads.keys())
      if (!files.has(id)) {
        uploads.delete(id);
        uploadCache.delete(id);
        openFiles = openFiles.filter((tab) => tab !== "upload:" + id);
      }
    renderArtifactDrawer();
  }

  function changedFiles() {
    return getDelivery()?.view?.diff?.files || [];
  }

  /** The file the whole-change tab shows. */
  function selectedFile() {
    const files = changedFiles();
    if (drawerFile === null) return undefined;
    return (
      files.find((file) => file.path === drawerFile)?.path ??
      files.find((file) => !isImagePath(file.path))?.path
    );
  }

  /** The tabs the reader opened that still have something to show, in opening order. */
  function drawerTabs() {
    const artifacts = state.detail?.artifacts || [];
    const changed = new Set(changedFiles().map((file) => file.path));
    return openFiles
      .map(parseTab)
      .filter((tab) => {
        if (tab.kind === "diff") return changed.size > 0;
        if (tab.kind === "change") return changed.has(tab.path);
        if (tab.kind === "attachment") return artifacts.some((entry) => entry.relativePath === tab.path);
        if (tab.kind === "upload") return uploads.has(tab.path);
        if (tab.kind === "choose") return choosing?.taskId === state.selected;
        return true;
      })
      .map((tab) => ({
        ...tab,
        label:
          tab.kind === "upload"
            ? (uploadCache.get(tab.path)?.file?.name ?? uploads.get(tab.path).name)
            : tab.kind === "diff"
              ? ui("改动")
              : tab.kind === "choose"
                ? fileBaseName(choosing.reference)
                : tab.kind === "attachment"
                  ? artifacts.find((entry) => entry.relativePath === tab.path)?.displayName ||
                    fileBaseName(tab.path)
                  : fileBaseName(tab.path)
      }));
  }

  function currentTab(tabs) {
    return tabs.find((entry) => entry.id === drawerTab) ?? tabs.at(-1);
  }

  /**
   * One file of the change: its patch and what it holds at the candidate,
   * read once per candidate. Each file is read on its own, so a large change
   * never has to arrive whole before one file can be shown.
   */
  const changeFiles = new Map();
  /** Whether each opened file of the change shows its content or its diff. */
  const changeViews = new Map();
  const { changeView, renderWholeChange, renderSelectedDiff, renderChangeTab, renderArtifactDocument } =
    createArtifactPreviewContent({ projectKey, selectedFile, changeViews });
  function changeRequest(path) {
    const developmentId = getDelivery()?.view?.development?.developmentId;
    return api(`/api/tasks/${encodeURIComponent(state.selected)}/deliveries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "diff", developmentId, ...(path === undefined ? {} : { path }) })
    });
  }
  function changeKey(path) {
    const view = getDelivery()?.view;
    const developmentId = view?.development?.developmentId;
    if (!developmentId || !view?.diff) return undefined;
    return `${state.selected}\0${developmentId}\0${view.diff.candidateCommit}\0${path}`;
  }
  function loadChangeFile(path) {
    const key = changeKey(path);
    if (!key) return undefined;
    const existing = changeFiles.get(key);
    if (existing) return existing;
    const entry = { key, status: "loading" };
    changeFiles.set(key, entry);
    entry.done = changeRequest(path)
      .then((result) => {
        Object.assign(entry, {
          status: "ready",
          file: parseUnifiedDiff(result.diff.patch)[0],
          content: result.diff.contents?.[0],
          patch: result.diff.patch,
          truncated: Boolean(result.diff.truncated)
        });
      })
      .catch((error) => {
        Object.assign(entry, { status: "error", error: error.message });
      })
      .then(() => {
        if (changeFiles.get(key) === entry) renderArtifactDrawer();
      });
    return entry;
  }

  /** The preview entry behind a file tab, with the URLs its source serves it from. */
  function fileEntry(tab) {
    if (tab.kind === "upload") {
      const upload = uploads.get(tab.path);
      return {
        cache: uploadCache,
        key: tab.path,
        cached: uploadCache.get(tab.path),
        size: upload?.kind === "directory" ? undefined : (uploadCache.get(tab.path)?.size ?? upload?.size),
        urls: uploadUrls(tab.path, upload?.name, upload?.revision)
      };
    }
    if (tab.kind === "attachment") {
      const artifact = (state.detail?.artifacts || []).find((entry) => entry.relativePath === tab.path) || {};
      const cached = artifactCache.get(tab.path);
      return {
        cache: artifactCache,
        key: tab.path,
        signature: artifactVersion(artifact),
        cached,
        size: cached?.size ?? artifact.size,
        urls: artifactRequestUrls(
          state.selected,
          tab.path,
          cached?.version || artifactVersion(artifact),
          cached
        )
      };
    }
    const cached = projectCache.get(projectKey(tab.path));
    return {
      cache: projectCache,
      key: projectKey(tab.path),
      cached,
      size: cached?.size,
      urls: projectFileUrls(state.selected, tab.path, cached?.version, cached)
    };
  }

  /** What the "Open" button hands to the desktop for this tab, if anything. */
  function openTarget(tab) {
    if (tab.kind === "attachment") return { source: "artifact", path: tab.path };
    if (tab.kind === "project") return { source: "project", path: tab.path };
    const developmentId = getDelivery()?.view?.development?.developmentId;
    if (tab.kind === "change" && developmentId) return { source: "change", path: tab.path, developmentId };
    return undefined;
  }

  function renderPdf(entry, page, name) {
    if (entry.status === "loading")
      return `<div class="drawer-state"><formicand-spinner class="editor-spinner" aria-hidden="true"></formicand-spinner><strong>${ui`正在打开 ${esc(
        name
      )}`}</strong></div>`;
    if (entry.status === "error" || !entry.image) {
      const notice = entry.status === "error" ? "无法读取 PDF，请检查文件是否仍可访问。" : entry.notice;
      return `<div class="drawer-state"><strong>${esc(name)}</strong><p>${esc(ui(notice || "无法预览这个 PDF。"))}</p></div>`;
    }
    const pages = Number(entry.pages) || 1;
    const pager =
      pages > 1
        ? `<nav class="drawer-pdf-pager" aria-label="${ui("PDF 翻页")}"><button type="button" class="drawer-action is-icon" data-pdf-page="${
            page - 1
          }" aria-label="${ui("上一页")}" title="${ui("上一页")}"${page <= 1 ? " disabled" : ""}>${icon(
            "chevron-left"
          )}</button><span>${page} / ${pages}</span><button type="button" class="drawer-action is-icon" data-pdf-page="${
            page + 1
          }" aria-label="${ui("下一页")}" title="${ui("下一页")}"${page >= pages ? " disabled" : ""}>${icon(
            "chevron-right"
          )}</button></nav>`
        : "";
    return `${pager}<div class="drawer-pdf-page"><img src="data:image/png;base64,${String(
      entry.image
    ).replace(/[^A-Za-z0-9+/=]/g, "")}" alt="${page} / ${pages}" /></div>`;
  }

  function renderChoices() {
    return `<div class="drawer-choices" role="list">${choosing.matches
      .map(
        (path) =>
          `<button type="button" role="listitem" class="drawer-choice" data-choose-file="${esc(path)}">${icon(
            "file"
          )}<span>${esc(path)}</span></button>`
      )
      .join("")}</div>`;
  }

  function previewNotice(diff) {
    return `<div class="artifact-preview-note" role="status">${
      diff
        ? ui("改动较大，仅显示前部分内容。下载可查看完整改动。")
        : ui("文件较大，仅显示前部分内容。下载可查看完整文件。")
    }</div>`;
  }

  function renderDrawerTabs(tabs, tab) {
    return `<nav class="drawer-tabs" ${tabs.length === 1 ? "hidden" : ""} role="tablist" aria-label="${ui(
      "预览内容"
    )}">${tabs
      .map(
        (entry) =>
          `<span class="drawer-tab${entry.id === tab.id ? " active" : ""}"><button type="button" role="tab" aria-selected="${
            entry.id === tab.id
          }" data-drawer-tab="${esc(entry.id)}" ${
            entry.kind === "attachment" || entry.kind === "project" || entry.kind === "change"
              ? `data-drawer-file="${esc(entry.path)}"`
              : ""
          } title="${esc(entry.kind === "upload" ? entry.label : (entry.path ?? entry.label))}">${esc(entry.label)}</button><button type="button" class="drawer-tab-close" data-close-tab="${esc(
            entry.id
          )}" aria-label="${esc(ui`关闭 ${entry.label}`)}" title="${ui("关闭")}">${icon("close")}</button></span>`
      )
      .join("")}</nav>`;
  }

  /** What the drawer's header says of the open tab: its name, and where it is from and how big. */
  function describeTab(tab, { file, path, commit, changed }) {
    const artifact = state.detail?.artifacts?.find((entry) => entry.relativePath === tab.path) || {};
    const title =
      tab.kind === "diff"
        ? [ui("改动"), commit].filter(Boolean).join(" · ")
        : tab.kind === "attachment"
          ? artifact.displayName || tab.label
          : tab.label;
    const meta =
      tab.kind === "diff"
        ? ""
        : tab.kind === "change"
          ? [
              tab.path === tab.label ? "" : tab.path,
              changed ? `+${changed.additions} −${changed.deletions}` : ""
            ]
              .filter(Boolean)
              .join(" · ")
          : tab.kind === "choose"
            ? ui`${choosing.matches.length} 个同名文件`
            : [
                tab.kind === "project"
                  ? tab.path
                  : tab.kind === "upload"
                    ? uploads.get(tab.path)?.reference
                      ? ui("本机引用")
                      : ui("我的上传")
                    : ui("交付物"),
                tab.kind === "upload" && uploads.get(tab.path)?.kind === "directory"
                  ? ui("文件夹")
                  : fileLanguage(path),
                file.size != null ? formatArtifactSize(file.size) : ""
              ]
                .filter(Boolean)
                .join(" · ");
    return { title, meta };
  }

  /** Copy and download, for a tab that offers them. */
  function renderTabActions(tab, { isChange, isFile, cached, path, downloadHref }) {
    const canCopy = isFile && cached?.status === "ready" && ["text", "office"].includes(cached.previewKind);
    const copyAction =
      tab.kind === "diff" || canCopy
        ? `<button type="button" class="drawer-action is-icon" data-copy-drawer aria-label="${ui(
            "复制内容"
          )}" title="${ui("复制内容")}">${icon("copy")}</button>`
        : "";
    const downloadAction = isChange
      ? `<button type="button" class="drawer-action is-icon" data-download-diff aria-label="${ui(
          "下载"
        )}" title="${ui("下载")}">${icon("download")}</button>`
      : isFile && !(tab.kind === "upload" && uploads.get(tab.path)?.kind === "directory")
        ? `<a class="drawer-action is-icon" href="${esc(downloadHref)}" download="${esc(
            fileBaseName(path)
          )}" aria-label="${ui("下载")}" title="${ui("下载")}">${icon("download")}</a>`
        : "";
    return copyAction + downloadAction;
  }

  /** The open tab itself, or how far it is from being readable. */
  function renderTabContent(tab, shown) {
    const { files, change, cached, title, path, urls, info, pdf, pdfState, drawOffice } = shown;
    if (tab.kind === "diff") return renderWholeChange(files, change);
    if (tab.kind === "change") return renderChangeTab(tab, change);
    if (tab.kind === "choose") return renderChoices();
    if (!cached || cached.status === "loading")
      return `<div class="drawer-state"><formicand-spinner class="editor-spinner" aria-hidden="true"></formicand-spinner><strong>${ui`正在打开 ${esc(
        title
      )}`}</strong></div>`;
    if (cached.status === "error" || cached.mediaError)
      return `<div class="drawer-state is-error" role="alert"><strong>${ui("文件读取失败")}</strong><p>${esc(
        cached.mediaError || cached.error || ui("未知错误")
      )}</p><button class="drawer-action" data-retry-artifact>${ui("重新加载")}</button></div>`;
    if (["video", "audio", "notebook"].includes(cached.previewKind))
      return "<div data-attachment-inspector></div>";
    if (pdf) return renderPdf(pdfState, info.position.page + 1, title);
    return renderArtifactDocument(
      cached,
      path,
      { ...urls, rawUrl: cached.mediaHref || (mediaUrl ? "" : urls.rawUrl) },
      { drawOffice, source: info.raw }
    );
  }

  /** The selected file of a whole change finished loading; the toolbar and file list stay as they are. */
  function fillSelectedChange(drawer, { change, changePath, info, controls }) {
    const content = drawer.querySelector(".drawer-content");
    content.querySelector(":scope > .artifact-preview-note")?.remove();
    if (change.truncated) content.insertAdjacentHTML("afterbegin", previewNotice(true));
    content.querySelector(".drawer-change-main").innerHTML = renderSelectedDiff(change, changePath);
    if (info.ready) {
      // Loading kept the header and file list alive, but had no reading tools yet.
      drawer.querySelector(".drawer-actions").insertAdjacentHTML("afterbegin", controls.find);
      const bar = drawer.querySelector(".reader-bar");
      bar.insertAdjacentHTML("beforeend", reader.toolbar(info));
      bar.hidden = false;
      bar.insertAdjacentHTML("afterend", reader.findBar(info));
      reader.mount(info, {});
    }
  }

  /** Give videos, notebooks and documents drawn in the page their own view. */
  function mountViews(drawer, { cached, urls, path }) {
    const inspector = drawer.querySelector("[data-attachment-inspector]");
    if (inspector)
      unmountInspector = mountInspector(inspector, {
        kind: cached.previewKind,
        initial: cached,
        source: cached.mediaHref || (mediaUrl ? "" : urls.rawUrl),
        read: (params, signal) =>
          api(urls.previewUrl + (urls.previewUrl.includes("?") ? "&" : "?") + new URLSearchParams(params), {
            signal,
            cache: "no-store"
          })
      });
    const officeSlot = drawer.querySelector("[data-office-view]");
    return officeSlot ? office?.mount(officeSlot, { key: urls.rawUrl, path }) : undefined;
  }

  function renderArtifactDrawer({ afterClose } = {}) {
    const drawer = $("#artifact-drawer");
    if (!drawer) return;
    const tabs = drawerTabs();
    const tab = currentTab(tabs);
    if (!drawerOpen || browsing || !tab) {
      unmountInspector?.();
      unmountInspector = undefined;
    }
    if (drawerOpen && browsing) {
      requests.cancel();
      reader.leave();
      reader.layoutMode("catalog", tab);
      bindDrawer(drawer, null);
      delete drawer.dataset.signature;
      delete drawer.dataset.tab;
      catalog.render(drawer, tab);
      attachResize(drawer);
      return;
    }
    catalog.leave();
    if (!drawerOpen || !tab) {
      requests.cancel();
      drawerOpen = false;
      reader.leave();
      bindDrawer(drawer, null);
      delete drawer.dataset.signature;
      delete drawer.dataset.tab;
      reader.hide(afterClose);
      return;
    }
    reader.layoutMode("file", tab);
    const isChange = tab.kind === "diff" || tab.kind === "change";
    const isFile = ["attachment", "project", "upload"].includes(tab.kind);
    const path = tab.kind === "upload" ? tab.label : tab.path;
    // Unlike published artifacts, a project file can change outside the session.
    if (tab.kind === "project" && drawer.dataset.tab !== tab.id) projectCache.delete(projectKey(tab.path));
    const file = isFile ? fileEntry(tab) : undefined;
    const cached = requests.preview(file);
    if (file) loadMedia(file.cache, file.key, file.urls);
    const changePath = tab.kind === "diff" ? selectedFile() : tab.path;
    const change = isChange && changePath ? loadChangeFile(changePath) : undefined;
    const view = tab.kind === "change" ? changeView(tab, change) : undefined;
    const target = openTarget(tab);
    const pdf = cached?.status === "ready" && cached.previewKind === "pdf";
    const drawOffice =
      Boolean(office) &&
      isFile &&
      cached?.status === "ready" &&
      ["office", "download"].includes(cached.previewKind) &&
      drawsOffice(path, file.size);
    const info = reader.describe({
      tab,
      cached,
      change,
      view,
      changePath,
      pendingLine: drawerLine?.path === tab.path,
      drawOffice
    });
    const pdfState = pdf ? requests.page(file, info.position.page + 1) : undefined;
    const signature = JSON.stringify([
      pdf ? info.position.page : 0,
      info.raw,
      info.version,
      state.selected,
      tabs.map((entry) => [entry.id, entry.label]),
      tab.id,
      changePath,
      isChange ? getDelivery()?.view?.diff?.candidateCommit : undefined,
      change?.key,
      tab.kind === "diff" ? undefined : change?.status,
      view,
      cached?.status,
      cached?.version,
      cached?.mediaHref,
      cached?.mediaError,
      cached?.error,
      pdfState?.status,
      tab.kind === "choose" ? choosing?.matches : null,
      openWith.signature(state.selected, target)
    ]);
    // Polling task status must not reload a PDF or reset the reader every 3.5 s.
    const samePreview = drawer.dataset.signature === signature;
    const diffState = tab.kind === "diff" ? (change?.status ?? "") : "";
    if (samePreview && drawer.dataset.diffState === diffState) {
      if (view === "content" || isFile) revealLine();
      return;
    }
    drawer.dataset.diffState = diffState;
    const controls = reader.controls(info, isChange);
    // Keep the whole-change toolbar, copy feedback, focus and the moving
    // selection in the file list.
    if (samePreview) {
      fillSelectedChange(drawer, { change, changePath, info, controls });
      return;
    }
    const sameTab = drawer.dataset.tab === tab.id;
    const focused = sameTab && drawer.contains(document.activeElement) ? document.activeElement : null;
    const control = focused?.getAttributeNames().find((name) => name.startsWith("data-"));
    drawer.dataset.changePath = changePath ?? "";
    reader.leave(true);
    drawer.dataset.signature = signature;
    drawer.dataset.tab = tab.id;
    const files = changedFiles();
    const changed = files.find((entry) => entry.path === tab.path);
    const commit = String(getDelivery()?.view?.diff?.candidateCommit || "").slice(0, 8);
    const { title, meta } = describeTab(tab, { file, path, commit, changed });
    const urls = file?.urls ?? { previewUrl: "", rawUrl: "", downloadUrl: "" };
    const downloadHref = urls.downloadUrl;
    const actions = renderTabActions(tab, { isChange, isFile, cached, path, downloadHref });
    const content = renderTabContent(tab, {
      files,
      change,
      cached,
      title,
      path,
      urls,
      info,
      pdf,
      pdfState,
      drawOffice
    });
    const partial = isChange
      ? view === "content"
        ? change?.content?.truncated
        : change?.status === "ready" && change.truncated
      : cached?.truncated && !drawOffice;
    const previewNote = partial ? previewNotice(isChange && view !== "content") : "";
    const tools = reader.toolbar(info, cached);
    unmountInspector?.();
    unmountInspector = undefined;
    drawer.innerHTML = `<header class="artifact-drawer-head">${controls.lead}<div class="artifact-drawer-title"><strong>${esc(title)}</strong><span>${esc(
      meta
    )}</span></div><span class="rp-spacer"></span><div class="drawer-actions">${controls.find}${controls.expand}${openWith.markup(
      state.selected,
      target
    )}${actions}<button type="button" class="drawer-close" data-close-drawer aria-label="${ui(
      "关闭预览"
    )}" title="${ui("关闭预览")}">${icon("close")}</button></div></header><div class="reader-bar"${tabs.length === 1 && !tools ? " hidden" : ""}>${renderDrawerTabs(tabs, tab)}${tools}</div>${reader.findBar(info)}<div class="artifact-drawer-body"><div class="drawer-content ${
      pdf ? "is-pdf" : ""
    }">${previewNote}${content}</div></div>`;
    if (control)
      drawer
        .querySelector("[" + control + '="' + CSS.escape(focused.getAttribute(control)) + '"]:not(:disabled)')
        ?.focus({ preventScroll: true });
    bindDrawer(drawer, { tab, file, cached, change, urls, files });
    openWith.bind(drawer, state.selected, target);
    attachResize(drawer);
    const officeDraw = mountViews(drawer, { cached, urls, path });
    reader.mount(info, { preview: cached, officeDraw, download: downloadHref });
    if (view === "content" || isFile) revealLine();
  }

  function resetTask(taskId = null) {
    viewerTaskId = taskId;
    navigation++;
    drawerOpen = browsing = false;
    reader.leave();
    reader.layoutMode();
    catalog.reset();
    uploads.clear();
    uploadCache.clear();
    drawerFile = undefined;
    drawerTab = drawerLine = drawerTrigger = null;
    openFiles = [];
    artifactCache.clear();
    choosing = null;
    requests.clear();
    changeFiles.clear();
    changeViews.clear();
    projectCache.clear();
    office?.clear();
    openWith.clear();
  }
  function reconcileAttachments(artifacts) {
    const artifactPaths = new Set(artifacts.map((artifact) => artifact.relativePath));
    invalidateArtifactCache(artifactCache, artifacts);
    // A tab of an attachment the session no longer has closes with it.
    openFiles = openFiles.filter(
      (id) => !id.startsWith("attachment:") || artifactPaths.has(id.slice("attachment:".length))
    );
  }
  return {
    resetTask,
    adoptTask(taskId) {
      if (viewerTaskId === taskId) return false;
      resetTask(taskId);
      return true;
    },
    isOpen: () => drawerOpen,
    openFiles: showFiles,
    shortcut,
    openUpload,
    updateUploads,
    reconcileAttachments,
    fileTarget,
    canOpenReference,
    openFileReference,
    openProjectFile,
    fileBaseName,
    openArtifact,
    closeArtifactDrawer,
    renderArtifactDrawer,
    openPreview
  };
}
