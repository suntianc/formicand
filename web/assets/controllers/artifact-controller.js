import { createDrawerInteractions } from "./artifact-drawer-interactions.js";
import {
  createArtifactPreviewContent,
  fileBaseName,
  fileLanguage,
  isImagePath,
  previewable,
  downloadText,
  linesPerPage
} from "./artifact-preview-content.js";
import { copyFromButton, showCopyError } from "../ui/copy.js";
import { agentName } from "../agent-names.js";
import {
  artifactRequestUrls,
  artifactVersion,
  invalidateArtifactCache,
  formatArtifactSize,
  normalizeArtifactPreview,
  projectFileUrls
} from "../artifacts.js";
import { parseUnifiedDiff } from "../diff-view.js";
import { isDrivePath, normalizeDrivePath } from "../ui/file-path.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { createOpenWith } from "./open-with.js";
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
  previewImage,
  readFile,
  getDelivery = () => undefined
}) {
  let drawerOpen = false;
  let drawerTab, drawerFile, drawerLine, drawerTrigger;
  let openFiles = [];
  let viewerTaskId = null;
  const artifactCache = new Map();
  /** Previews of project files, by session and path. */
  let pageOwner;
  let linePage = 0;
  const projectCache = new Map();
  /** Rendered PDF pages, and the page each PDF shows. */
  const pdfPages = new Map();
  const pdfPage = new Map();
  /** A file reference that matched several project files, waiting for a choice. */
  let choosing = null;
  const attachResize = createDrawerResize();
  const office = readFile ? createOfficePreview({ read: readFile }) : undefined;
  const openWith = createOpenWith({
    bridge: globalThis.window?.formicandDesktop?.files,
    fileOpenWith: globalThis.window?.formicandDesktop?.capabilities?.fileOpenWith,
    showToast,
    onChange: () => renderArtifactDrawer()
  });
  const projectKey = (path) => `${state.selected}\0${path}`;

  const bindDrawer = createDrawerInteractions({
    changeLinePage(value, drawer) {
      const previous = linePage;
      linePage = value;
      renderArtifactDrawer();
      const lines = drawer.querySelector(".drawer-change-main");
      if (lines) lines.scrollIntoView({ block: "start" });
      else drawer.querySelector(".drawer-content").scrollTop = 0;
      const next = drawer.querySelector(
        `[data-line-page="${linePage + Math.sign(linePage - previous)}"]:not(:disabled)`
      );
      (next ?? drawer.querySelector("[data-line-page]:not(:disabled)"))?.focus();
    },
    showTab(id) {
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
    showPdfPage(file, page) {
      pdfPage.set(file.key, page);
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
    close: () => closeArtifactDrawer(true),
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

  function downloadArtifact(artifact) {
    const urls = artifactRequestUrls(state.selected, artifact.relativePath, artifactVersion(artifact));
    const link = document.createElement("a");
    link.href = urls.downloadUrl;
    link.download = artifact.displayName || fileBaseName(artifact.relativePath);
    document.body.append(link);
    link.click();
    link.remove();
  }

  function artifactSource(artifact) {
    if (artifact.producerAgentId === "main") return "Formicand";
    const agents = state.detail?.progress?.agents || state.detail?.coordination?.calls || [];
    const agent = agents.find((entry) => entry.agentId === artifact.producerAgentId);
    if (!agent) return "";
    return agentName(agent);
  }

  /** `inApp` (a ⌘/Ctrl click) hands the file to the system's default application where the desktop can. */
  function openArtifact(path, { inApp = false } = {}) {
    if (!path) return;
    const artifact = state.detail?.artifacts?.find((entry) => entry.relativePath === path);
    if (!artifact) return;
    if (inApp && openWith.openDefault(state.selected, { source: "artifact", path })) return;
    if (String(artifact.mimeType || "").startsWith("image/")) {
      const urls = artifactRequestUrls(state.selected, path, artifactVersion(artifact));
      previewImage({
        name: artifact.displayName || fileBaseName(path),
        source: urls.rawUrl,
        download: urls.downloadUrl
      });
      return;
    }
    // A file the preview cannot show is offered as a download instead of an
    // empty pane.
    if (!previewable(artifact)) return downloadArtifact(artifact);
    showTab(`attachment:${path}`);
    ensureArtifactLoaded(path);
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
    rememberDrawerTrigger();
    if (!openFiles.includes(id)) openFiles.push(id);
    drawerTab = id;
    drawerOpen = true;
    renderRightPanel();
  }

  function closeTab(id) {
    const index = openFiles.indexOf(id);
    openFiles = openFiles.filter((entry) => entry !== id);
    if (id === "choose") choosing = null;
    if (drawerTab === id) drawerTab = openFiles[Math.min(index, openFiles.length - 1)] ?? null;
    if (openFiles.length) renderRightPanel();
    else closeArtifactDrawer(true);
  }

  /** The panel's change: the whole change, or one file of it opened on its diff. */
  function openPreview({ tab, path } = {}) {
    if (!state.selected) return;
    if (tab === "diff") showTab("diff");
    else if (tab === "file" && path) openChangeFile(path, { view: "diff" });
  }

  /** One file of the change in its own tab, on its content or its diff. */
  function openChangeFile(path, { view, line } = {}) {
    if (isImagePath(path)) return previewChangeImage(path);
    drawerLine = line ? { path, line } : null;
    if (view) changeViews.set(projectKey(path), view);
    showTab(`change:${path}`);
  }

  /** A changed image opens in the viewer as the change left it. */
  function previewChangeImage(path) {
    const entry = loadChangeFile(path);
    if (!entry) return;
    const taskId = state.selected;
    const show = () => {
      if (state.selected !== taskId || changeFiles.get(entry.key) !== entry) return;
      if (entry.status === "error") return showToast(entry.error);
      const content = entry.content;
      if (content?.kind === "image" && content.data)
        previewImage({
          name: fileBaseName(path),
          source: `data:${content.mimeType};base64,${content.data}`
        });
      else
        showToast(content?.kind === "deleted" ? ui("这张图片在这次改动里已删除") : ui("图片太大，无法预览"));
    };
    if (entry.status === "loading") void entry.done.then(show);
    else show();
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

  /** Registered artifacts already have their own link; other drive paths must name this project. */
  function canOpenReference(path) {
    if (!state.selected) return false;
    const project = state.detail?.workspaceRoot;
    if (!isDrivePath(path) || !project) return true;
    const root = normalizeDrivePath(project).toLowerCase().replace(/\/+$/, "");
    return normalizeDrivePath(path)
      .toLowerCase()
      .startsWith(root + "/");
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
      drawerLine = line ? { path: target.path, line } : null;
      if (target.kind === "attachment") openArtifact(target.path);
      else openChangeFile(target.path, { view: "content", line });
      revealLine();
      return true;
    }
    const taskId = state.selected;
    if (!taskId) return false;
    const reference = shortened ? path.slice(4) : path;
    api(
      `/api/tasks/${encodeURIComponent(taskId)}/project-file/resolve?path=${encodeURIComponent(reference)}`,
      {
        cache: "no-store"
      }
    )
      .then(({ matches }) => {
        if (state.selected !== taskId) return;
        if (!matches?.length) return showToast(ui("项目里找不到这个文件"));
        if (matches.length === 1) {
          if (!inApp || !openWith.openDefault(taskId, { source: "project", path: matches[0] }))
            openProjectFile(matches[0], line);
          return;
        }
        choosing = { taskId, reference: String(path), line, matches, inApp };
        showTab("choose");
      })
      .catch((error) => {
        if (state.selected === taskId) showToast(error.message);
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
    if (isImagePath(path)) {
      const urls = projectFileUrls(taskId, path);
      previewImage({ name: fileBaseName(path), source: urls.rawUrl, download: urls.downloadUrl });
      return;
    }
    projectCache.delete(projectKey(path));
    drawerLine = line ? { path, line } : null;
    showTab(`project:${path}`);
    ensureProjectLoaded(path);
  }

  function ensureProjectLoaded(path) {
    const taskId = state.selected;
    const key = projectKey(path);
    if (projectCache.has(key)) return;
    const pending = { status: "loading" };
    projectCache.set(key, pending);
    api(projectFileUrls(taskId, path).previewUrl, { cache: "no-store" })
      .then((result) => {
        if (projectCache.get(key) !== pending) return;
        const entry = { ...normalizeArtifactPreview(result), status: "ready", signature: result.version };
        projectCache.set(key, entry);
        loadMedia(projectCache, key, projectFileUrls(taskId, path, result.version, result));
        if (state.selected === taskId) renderArtifactDrawer();
      })
      .catch((error) => {
        if (projectCache.get(key) !== pending) return;
        projectCache.set(key, { status: "error", error: error.message });
        if (state.selected === taskId) renderArtifactDrawer();
      });
  }

  function revealLine() {
    const wanted = drawerLine;
    if (!wanted) return;
    const node = $("#artifact-drawer")?.querySelector(`[data-preview-line="${Number(wanted.line)}"]`);
    if (!node) return;
    drawerLine = null;
    for (const previous of node.parentElement.querySelectorAll(".is-target"))
      previous.classList.remove("is-target");
    node.classList.add("is-target");
    node.scrollIntoView({ block: "center" });
  }

  /** Closing the preview returns the reader to the control that opened it. */
  function rememberDrawerTrigger() {
    // Switching tabs inside an open drawer keeps the original trigger.
    if (drawerOpen) return;
    const active = document.activeElement;
    drawerTrigger = active && active !== document.body ? active : null;
  }

  function closeArtifactDrawer(restoreFocus = false) {
    drawerOpen = false;
    renderArtifactDrawer();
    if (!restoreFocus) return;
    const trigger = drawerTrigger;
    drawerTrigger = null;
    if (trigger?.isConnected) trigger.focus();
  }

  /**
   * Binary previews are fetched through the bound backend, which may be another
   * local origin the page's own URL cannot reach. The bytes become one object
   * URL per versioned request; a version change asks for a new URL.
   */
  /** Image and PDF bytes become an object URL once the preview says what the file is. */
  function loadMedia(cache, key, urls) {
    const entry = cache.get(key);
    if (!mediaUrl || !entry || entry.status !== "ready") return;
    if (!["pdf", "image"].includes(entry.previewKind) || entry.mediaPending || entry.mediaError) return;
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

  function ensureArtifactLoaded(path) {
    const artifact = state.detail?.artifacts?.find((entry) => entry.relativePath === path);
    if (!artifact) return;
    const signature = artifactVersion(artifact);
    const cached = artifactCache.get(path);
    if (cached?.signature === signature) return;
    const taskId = state.selected;
    const pending = { status: "loading", signature };
    artifactCache.set(path, pending);
    api(artifactRequestUrls(taskId, path, signature).previewUrl, { cache: "no-store" })
      .then((result) => {
        if (state.selected !== taskId || artifactCache.get(path) !== pending) return;
        artifactCache.set(path, { ...normalizeArtifactPreview(result), status: "ready", signature });
        loadMedia(artifactCache, path, artifactRequestUrls(taskId, path, signature));
        if (drawerTab === `attachment:${path}`) renderArtifactDrawer();
      })
      .catch((error) => {
        if (state.selected !== taskId || artifactCache.get(path) !== pending) return;
        artifactCache.set(path, { status: "error", signature, error: error.message });
        if (drawerTab === `attachment:${path}`) renderArtifactDrawer();
      });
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
        if (tab.kind === "choose") return choosing?.taskId === state.selected;
        return true;
      })
      .map((tab) => ({
        ...tab,
        label:
          tab.kind === "diff"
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
    createArtifactPreviewContent({ getLinePage: () => linePage, projectKey, selectedFile, changeViews });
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
    if (tab.kind === "attachment") {
      const artifact = (state.detail?.artifacts || []).find((entry) => entry.relativePath === tab.path) || {};
      const cached = artifactCache.get(tab.path);
      return {
        cache: artifactCache,
        key: tab.path,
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

  /** One rendered page of a PDF, read once per file version and page. */
  function pdfPageEntry(file, page) {
    const key = `${file.key}\0${file.cached?.version ?? ""}\0${page}`;
    const entry = pdfPages.get(key);
    if (entry) return entry;
    const pending = { status: "loading" };
    pdfPages.set(key, pending);
    api(`${file.urls.previewUrl}&page=${page}`, { cache: "no-store" })
      .then((result) => {
        if (pdfPages.get(key) !== pending) return;
        pdfPages.set(key, { status: "ready", image: result.image, pages: result.pages });
        renderArtifactDrawer();
      })
      .catch((error) => {
        if (pdfPages.get(key) !== pending) return;
        pdfPages.set(key, { status: "error", error: error.message });
        renderArtifactDrawer();
      });
    return pending;
  }

  function renderPdf(file, name) {
    const page = pdfPage.get(file.key) ?? 1;
    const entry = pdfPageEntry(file, page);
    if (entry.status === "loading")
      return `<div class="drawer-state"><formicand-spinner class="editor-spinner" aria-hidden="true"></formicand-spinner><strong>${ui`正在打开 ${esc(
        name
      )}`}</strong></div>`;
    // Without a rendered page (no PDF parser here, or a damaged file) the header's Open and Download remain.
    if (entry.status === "error" || !entry.image)
      return `<div class="drawer-state"><strong>${esc(name)}</strong><p>${ui("无法预览这个 PDF。")}</p></div>`;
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

  function renderArtifactDrawer() {
    const drawer = $("#artifact-drawer");
    if (!drawer) return;
    const attachments = state.detail?.artifacts || [];
    const tabs = drawerTabs();
    const tab = currentTab(tabs);
    if (!drawerOpen || !tab) {
      bindDrawer(drawer, null);
      drawer.hidden = true;
      drawer.innerHTML = "";
      delete drawer.dataset.signature;
      delete drawer.dataset.tab;
      return;
    }
    const isChange = tab.kind === "diff" || tab.kind === "change";
    const isFile = tab.kind === "attachment" || tab.kind === "project";
    const artifact = attachments.find((entry) => entry.relativePath === tab.path) || {};
    const file = isFile ? fileEntry(tab) : undefined;
    const cached = file?.cached;
    if (file) loadMedia(file.cache, file.key, file.urls);
    const changePath = tab.kind === "diff" ? selectedFile() : tab.path;
    const change = isChange && changePath ? loadChangeFile(changePath) : undefined;
    const view = tab.kind === "change" ? changeView(tab, change) : undefined;
    const target = openTarget(tab);
    const pdf = cached?.status === "ready" && cached.previewKind === "pdf";
    const pdfState = pdf
      ? pdfPages.get(`${file.key}\0${cached.version ?? ""}\0${pdfPage.get(file.key) ?? 1}`)
      : undefined;
    const owner = JSON.stringify([state.selected, tab.id, changePath, view, cached?.version, change?.key]);
    if (pageOwner !== owner) {
      pageOwner = owner;
      linePage = 0;
    }
    if (drawerLine?.path === tab.path && (view === "content" || isFile))
      linePage = Math.max(0, Math.floor((drawerLine.line - 1) / linesPerPage));
    const signature = JSON.stringify([
      linePage,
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
      pdf ? [pdfPage.get(file.key) ?? 1, pdfState?.status] : null,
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
    // The selected file finished loading. Keep the whole-change toolbar,
    // copy feedback, focus and the moving selection in the file list.
    if (samePreview) {
      const content = drawer.querySelector(".drawer-content");
      content.querySelector(":scope > .artifact-preview-note")?.remove();
      if (change.truncated) content.insertAdjacentHTML("afterbegin", previewNotice(true));
      content.querySelector(".drawer-change-main").innerHTML = renderSelectedDiff(change, changePath);
      return;
    }
    const sameTab = drawer.dataset.tab === tab.id;
    const focused = sameTab && drawer.contains(document.activeElement) ? document.activeElement : null;
    const control = focused?.getAttributeNames().find((name) => name.startsWith("data-"));
    drawer.dataset.changePath = changePath ?? "";
    const scrollTop =
      drawer.dataset.tab === tab.id ? drawer.querySelector(".drawer-content")?.scrollTop || 0 : 0;
    drawer.dataset.signature = signature;
    drawer.dataset.tab = tab.id;
    const files = changedFiles();
    const changed = files.find((entry) => entry.path === tab.path);
    const totalAdds = files.reduce((sum, entry) => sum + Number(entry.additions || 0), 0);
    const totalDels = files.reduce((sum, entry) => sum + Number(entry.deletions || 0), 0);
    const commit = String(getDelivery()?.view?.diff?.candidateCommit || "").slice(0, 8);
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
            : `${tab.kind === "project" ? `${tab.path} · ` : ""}${fileLanguage(tab.path)} · ${formatArtifactSize(file.size)}`;
    const urls = file?.urls ?? { previewUrl: "", rawUrl: "", downloadUrl: "" };
    const downloadHref = pdf && cached.mediaHref ? cached.mediaHref : urls.downloadUrl;
    const canCopy = isFile && cached?.status === "ready" && ["text", "office"].includes(cached.previewKind);
    // Word and Excel draw from their bytes, also where the backend could not extract their text.
    const drawOffice =
      Boolean(office) &&
      isFile &&
      cached?.status === "ready" &&
      ["office", "download"].includes(cached.previewKind) &&
      drawsOffice(tab.path, file.size);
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
      : isFile
        ? `<a class="drawer-action is-icon" href="${esc(downloadHref)}" download="${esc(
            fileBaseName(tab.path)
          )}" aria-label="${ui("下载")}" title="${ui("下载")}">${icon("download")}</a>`
        : "";
    let content;
    if (tab.kind === "diff") content = renderWholeChange(files, change, totalAdds, totalDels);
    else if (tab.kind === "change") content = renderChangeTab(tab, change);
    else if (tab.kind === "choose") content = renderChoices();
    else if (!cached || cached.status === "loading")
      content = `<div class="drawer-state"><formicand-spinner class="editor-spinner" aria-hidden="true"></formicand-spinner><strong>${ui`正在打开 ${esc(
        title
      )}`}</strong></div>`;
    else if (cached.status === "error" || cached.mediaError)
      content = `<div class="drawer-state is-error"><strong>${ui("文件读取失败")}</strong><p>${esc(
        cached.mediaError || cached.error || ui("未知错误")
      )}</p><button class="drawer-action" data-retry-artifact>${ui("重新加载")}</button></div>`;
    else if (pdf) content = renderPdf(file, title);
    else
      content = renderArtifactDocument(
        cached,
        tab.path,
        { ...urls, rawUrl: cached.mediaHref || (mediaUrl ? "" : urls.rawUrl) },
        { drawOffice }
      );
    const partial = isChange
      ? view === "content"
        ? change?.content?.truncated
        : change?.status === "ready" && change.truncated
      : cached?.truncated && !drawOffice;
    const previewNote = partial ? previewNotice(isChange && view !== "content") : "";
    drawer.hidden = false;
    drawer.innerHTML = `<header class="artifact-drawer-head">${icon(
      isChange ? "git-branch" : "file"
    )}<div class="artifact-drawer-title"><strong>${esc(title)}</strong><span>${esc(
      meta
    )}</span></div><span class="rp-spacer"></span><div class="drawer-actions">${openWith.markup(
      state.selected,
      target
    )}${copyAction}${downloadAction}<button type="button" class="drawer-close" data-close-drawer aria-label="${ui(
      "关闭预览"
    )}" title="${ui("关闭预览")}">${icon("close")}</button></div></header><nav class="drawer-tabs" ${tabs.length === 1 ? "hidden" : ""} role="tablist" aria-label="${ui(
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
          } title="${esc(entry.path ?? entry.label)}">${esc(entry.label)}</button><button type="button" class="drawer-tab-close" data-close-tab="${esc(
            entry.id
          )}" aria-label="${esc(ui`关闭 ${entry.label}`)}" title="${ui("关闭")}">${icon("close")}</button></span>`
      )
      .join("")}</nav><div class="artifact-drawer-body"><div class="drawer-content ${
      pdf ? "is-pdf" : ""
    }">${previewNote}${content}</div></div>`;
    drawer.querySelector(".drawer-content").scrollTop = scrollTop;
    if (control)
      drawer
        .querySelector("[" + control + '="' + CSS.escape(focused.getAttribute(control)) + '"]:not(:disabled)')
        ?.focus({ preventScroll: true });
    if (view === "content" || isFile) revealLine();
    bindDrawer(drawer, { tab, file, cached, change, urls, files });
    openWith.bind(drawer, state.selected, target);
    attachResize(drawer);
    const officeSlot = drawer.querySelector("[data-office-view]");
    if (officeSlot) office?.mount(officeSlot, { key: urls.rawUrl, path: tab.path });
    if (tab.kind === "attachment" && !cached) ensureArtifactLoaded(tab.path);
    if (tab.kind === "project" && !cached) ensureProjectLoaded(tab.path);
  }

  function resetTask(taskId = null) {
    viewerTaskId = taskId;
    drawerOpen = false;
    drawerFile = undefined;
    drawerTab = drawerLine = drawerTrigger = null;
    openFiles = [];
    artifactCache.clear();
    choosing = null;
    pageOwner = undefined;
    pdfPage.clear();
    changeFiles.clear();
    changeViews.clear();
    projectCache.clear();
    pdfPages.clear();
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
    reconcileAttachments,
    fileTarget,
    canOpenReference,
    openFileReference,
    openProjectFile,
    fileBaseName,
    artifactSource,
    openArtifact,
    downloadArtifact,
    closeArtifactDrawer,
    ensureArtifactLoaded,
    renderArtifactDrawer,
    openPreview
  };
}
