import { ui } from "../ui/language.js";
import { icon } from "../ui/icons.js";
import { escapeHtml as esc } from "../ui/html.js";
import { formatStamp } from "../ui/time-format.js";
import { reconcileMarkup } from "../ui/reconcile.js";

const MB = 1024 * 1024;

/**
 * Host-owned updates without paths, commands or download URLs on the page: the About section in
 * settings, a bar in the lower right when an update needs a decision, and a pill while one downloads.
 */
export function installDesktopUpdates({ host, runningTasks = () => 0 } = {}) {
  const desktop = window.formicandDesktop;
  const about = document.querySelector("#profile-settings-about");
  if (!desktop?.updateStatus || !desktop?.checkUpdates || !desktop?.applyUpdate || !about) return;
  const panel = document.querySelector("#settings-entry");
  const settingsButton = document.querySelector("#user-menu-button");
  const status = about.querySelector("[data-update-status]");
  const autoCheck = about.querySelector("[data-update-auto-check]");
  const autoDownload = about.querySelector("[data-update-auto-download]");
  const history = about.querySelector("[data-update-history]");
  for (const element of about.querySelectorAll("[data-update-desktop]")) element.hidden = false;
  const corner = document.createElement("div");
  corner.className = "update-corner";
  corner.dataset.updateCorner = "";
  document.body.append(corner);
  // Version strings and translated actions can wrap. Only reserve the space actually in use.
  const layout = document.querySelector(".app-layout");
  const cornerSize = new ResizeObserver(([entry]) => {
    const height = entry.borderBoxSize[0].blockSize;
    if (height) layout.style.setProperty("--update-space", `${height}px`);
    else layout.style.removeProperty("--update-space");
  });
  cornerSize.observe(corner, { box: "border-box" });

  let state = { phase: "idle" };
  let pending = false;
  let revision = 0;
  let locked = false;
  let restoreInert = [];
  let disposed = false;
  let failedWhileInstalling = false;
  let restartRequested = false;
  // The host refused a restart because a task was running; the page says so for a while.
  let blockedUntil = 0;
  let tasksRunning = false;
  let noticeShown = false;
  // The backend was left running by another build; restarting it is offered until it is replaced.
  let backendOutdated = false;
  let backendRestarting = false;
  let backendFailure = "";
  let rate;
  // Bars closed with × stay closed until the next start; a skipped release stays skipped.
  const dismissed = new Set();

  function lockEditors(value) {
    if (locked === value) return;
    locked = value;
    if (value) {
      restoreInert = [...document.body.children]
        .filter((element) => element !== panel && !element.matches("script, svg, .notification-stack"))
        .map((element) => [element, element.inert]);
      for (const [element] of restoreInert) element.inert = true;
    } else {
      for (const [element, previous] of restoreInert) element.inert = previous;
      restoreInert = [];
    }
    const back = document.querySelector("#settings-back");
    if (back) back.disabled = value;
  }

  const source = () => state.mode === "source";
  const preferences = () => ({ autoCheck: true, autoDownload: true, ...state.preferences });
  const target = () => (source() ? state.remoteCommit : state.version);
  const label = () => (source() ? ui("新的开发提交") : state.version || ui("新版本"));
  const opensPage = () => !source() && state.installMethod === "download";
  const finished = () => Boolean(state.updated && !state.error);
  const busy = () => pending || state.busy === true;
  const prepared = () => state.prepared === true && !finished();
  const skipped = () => Boolean(target()) && preferences().skipped === target();
  const downloading = () => state.phase === "updating" && !state.applying;
  // With automatic downloads, an installable release goes straight to the pill.
  const downloadsItself = () =>
    !source() && !opensPage() && preferences().autoCheck && preferences().autoDownload;

  function progressText() {
    const { downloaded, total } = state.progress ?? {};
    if (!Number.isFinite(downloaded) || !Number.isFinite(total) || total <= 0)
      return state.progress?.message || "";
    const sizes = `${(downloaded / MB).toFixed(1)} / ${(total / MB).toFixed(1)} MB`;
    if (!rate?.speed) return sizes;
    const seconds = Math.max(1, Math.round((total - downloaded) / rate.speed));
    const left = seconds < 60 ? ui`约 ${seconds} 秒` : ui`约 ${Math.ceil(seconds / 60)} 分钟`;
    return `${sizes} · ${left}`;
  }

  function sample() {
    const downloaded = state.progress?.downloaded;
    if (!downloading() || !Number.isFinite(downloaded)) {
      rate = undefined;
      return;
    }
    const now = performance.now();
    if (rate && downloaded > rate.downloaded && now > rate.at) {
      const speed = ((downloaded - rate.downloaded) * 1000) / (now - rate.at);
      rate = { downloaded, at: now, speed: rate.speed ? rate.speed * 0.7 + speed * 0.3 : speed };
    } else if (!rate || downloaded < rate.downloaded) rate = { downloaded, at: now };
  }

  const percent = () =>
    Number.isFinite(state.progress?.percent) ? Math.min(100, Math.max(0, state.progress.percent)) : undefined;

  function button(action, text, kind = "secondary", blocked = false) {
    return `<button class="app-button is-${kind}" type="button" data-update-do="${action}"${blocked ? " disabled data-update-blocked" : ""}>${esc(text)}</button>`;
  }
  const spinner = '<formicand-spinner class="update-spinner" aria-hidden="true"></formicand-spinner>';
  const waitingForTasks = () => tasksRunning || Date.now() < blockedUntil;
  // An installed update is retried by restarting, which a running task holds the same way.
  const retryHeld = () => prepared() && tasksRunning;
  const restarting = () => finished() || Boolean(state.applying) || (pending && restartRequested);

  /* ------------------------------------------------------------- settings */

  function line(iconName, tone, title, meta, actions = "") {
    const mark =
      iconName === "spinner"
        ? '<formicand-spinner class="update-spinner" aria-hidden="true"></formicand-spinner>'
        : iconName
          ? icon(iconName, `about-status-icon${tone ? ` is-${tone}` : ""}`)
          : "";
    return `<div class="about-status-line">${mark}<span class="about-status-title">${esc(title)}</span>${meta ? `<span class="about-status-meta">${esc(meta)}</span>` : ""}<span class="about-status-actions">${actions}</span></div>`;
  }

  function steps() {
    const current = state.step === "verify" ? 1 : 0;
    const names = [ui("下载"), ui("校验"), ui("准备重启")];
    return `<ol class="update-steps">${names
      .map(
        (name, index) =>
          `<li${index === current ? ' aria-current="step"' : ""}${index < current ? ' class="is-done"' : ""}>${esc(name)}</li>`
      )
      .join("")}</ol>`;
  }

  function statusMarkup() {
    if (finished())
      return line("spinner", "", state.needsRelaunch === false ? ui("更新已安装") : ui("正在重新打开…"));
    if (state.applying) return line("spinner", "", ui("正在安装更新…"));
    if (downloading()) {
      const value = percent();
      const title = source() ? ui("正在更新源码") : ui`正在更新到 ${state.version}`;
      return `${line(
        "",
        "",
        title,
        progressText(),
        value === undefined ? "" : `<span class="about-status-percent">${Math.round(value)}%</span>`
      )}<div class="update-track" role="progressbar" aria-label="${esc(ui("更新进度"))}"${value === undefined ? "" : ` aria-valuenow="${Math.round(value)}" aria-valuemin="0" aria-valuemax="100"`}><span style="transform:scaleX(${(value ?? 0) / 100})"></span></div>${source() ? "" : steps()}`;
    }
    if (state.phase === "error" || (typeof state.error === "string" && state.error)) {
      const actions =
        (source() ? "" : button("page", ui("前往下载"), "quiet")) +
        button("retry", ui("重试"), "secondary", retryHeld());
      const detail = typeof state.error === "string" ? state.error : "";
      return `${line("circle-alert", "danger", ui("更新没有完成"), "", actions)}${detail ? `<p class="about-status-error" role="alert" data-update-error>${esc(detail)}</p>` : ""}`;
    }
    if (prepared())
      return line(
        "circle-check",
        "ok",
        ui`${label()} 已准备好`,
        waitingForTasks() ? ui("有任务在运行，结束后再重启") : ui("重启后生效"),
        button("restart", ui("立即重启"), "primary", tasksRunning)
      );
    if (state.phase === "checking" || (busy() && state.phase !== "available"))
      return line("spinner", "", ui("正在检查更新…"));
    if (state.phase === "available") {
      if (skipped())
        return line(
          "ban",
          "muted",
          ui`已跳过 ${label()}`,
          "",
          button("unskip", ui("恢复提醒"), "quiet") +
            button("update", opensPage() ? ui("前往下载") : ui("立即更新"))
        );
      const published = state.publishedAt ? ui`发布于 ${formatStamp(state.publishedAt)}` : "";
      const highlights = Array.isArray(state.highlights) ? state.highlights : [];
      const notes = source()
        ? ""
        : `<button class="about-notes-link" type="button" data-update-do="notes">${esc(ui("完整更新说明"))}${icon("arrow-up-right")}</button>`;
      return `${line("download", "", ui`${label()} 可以更新`, published)}${
        highlights.length
          ? `<ul class="about-highlights">${highlights.map((entry) => `<li>${esc(entry)}</li>`).join("")}</ul>`
          : ""
      }<div class="about-status-foot">${notes}<span class="about-status-actions">${button("skip", ui("跳过此版本"), "quiet")}${button("update", opensPage() ? ui("前往下载") : ui("立即更新"), "primary")}</span></div>`;
    }
    const checked = state.checkedAt ? ui`上次检查 ${formatStamp(state.checkedAt)}` : "";
    if (state.phase === "up-to-date")
      return line(
        "circle-check",
        "ok",
        state.message || ui("已是最新版本"),
        checked,
        button("check", ui("检查更新"), "primary")
      );
    return line("", "", "", "", button("check", ui("检查更新"), "primary"));
  }

  /* --------------------------------------------------------------- corner */

  function bar(key, kind, title, actions, closable = true) {
    const badge = { ready: "check", error: "triangle-alert" }[kind];
    const accessibleName = kind === "available" ? ui("Formicand 有新版本") : "Formicand";
    const detail = kind === "error" && typeof state.error === "string" ? ` title="${esc(state.error)}"` : "";
    // A new key is a new node, so each bar enters once and then updates in place.
    return `<div class="update-bar is-${kind} is-entering" data-view-key="${esc(key)}" role="${kind === "error" ? "alert" : "status"}" aria-label="${esc(accessibleName)}">
      <span class="update-bar-icon">${icon("formicand-mark")}${badge ? `<span class="update-bar-badge">${icon(badge)}</span>` : ""}</span>
      <span class="update-bar-title"${detail}>${esc(title)}</span>
      <span class="update-bar-actions">${actions}</span>
      ${closable ? `<button class="update-bar-close notice-close" type="button" data-update-do="dismiss" aria-label="${esc(ui("关闭"))}" title="${esc(ui("关闭"))}">${icon("close")}</button>` : ""}
    </div>`;
  }

  function cornerView() {
    // Everything else is locked from here on, so the bar itself says what is happening.
    if (restarting()) {
      const title = !finished()
        ? ui("正在安装更新…")
        : state.needsRelaunch === false
          ? ui("更新已安装")
          : ui("正在重新打开…");
      return { key: "applying", html: bar("applying", "applying", title, spinner, false) };
    }
    if (downloading()) {
      const value = percent();
      return {
        key: "pill",
        html: `<button class="update-pill is-entering" type="button" data-view-key="pill" data-update-do="open" aria-label="${esc(ui("查看更新进度"))}">${value === undefined ? '<formicand-spinner class="update-spinner" aria-hidden="true"></formicand-spinner>' : `<span class="update-ring" style="--value:${value.toFixed(1)}"></span>`}<span class="update-pill-label">${esc(ui("正在更新"))}</span>${value === undefined ? "" : `<span class="update-pill-percent">${Math.round(value)}%</span>`}</button>`
      };
    }
    if (state.phase === "error" && failedWhileInstalling) {
      const key = `error:${target()}:${state.error}`;
      if (dismissed.has(key)) return { key: "" };
      const actions =
        (source() ? "" : button("page", ui("前往下载"))) +
        button("retry", ui("重试"), "primary", retryHeld());
      return { key, dismiss: key, html: bar(key, "error", ui`${label()} 更新失败`, actions) };
    }
    if (backendOutdated) {
      const key = "backend-outdated";
      if (backendRestarting)
        return { key, html: bar(key, "backend", ui("正在重启后台服务…"), spinner, false) };
      if (!dismissed.has(key)) {
        const title =
          backendFailure ||
          (waitingForTasks()
            ? ui("有任务在运行，结束后再重启")
            : ui("后台服务和应用不是同一个版本，重启服务后才能正常使用"));
        return {
          key,
          dismiss: key,
          html: bar(
            key,
            "backend",
            title,
            button("later", ui("稍后")) + button("restart-backend", ui("重启服务"), "primary", tasksRunning),
            false
          )
        };
      }
    }
    if (prepared() && state.phase !== "error") {
      const key = `ready:${target()}`;
      if (dismissed.has(key)) return { key: "" };
      return {
        key,
        dismiss: key,
        html: bar(
          key,
          "ready",
          waitingForTasks() ? ui("有任务在运行，结束后再重启") : ui`${label()} 已准备好`,
          button("later", ui("稍后")) + button("restart", ui("立即重启"), "primary", tasksRunning),
          false
        )
      };
    }
    if (state.phase === "available" && !busy() && !skipped() && !downloadsItself()) {
      const key = `available:${target()}`;
      if (dismissed.has(key)) return { key: "" };
      const actions =
        button("skip", ui("跳过此版本")) +
        button("update", opensPage() ? ui("前往下载") : ui("立即更新"), "primary");
      return { key, dismiss: key, html: bar(key, "available", ui`${label()} 可以更新`, actions) };
    }
    return { key: "" };
  }

  let dismissKey;
  function renderCorner() {
    const view = cornerView();
    dismissKey = view.dismiss;
    reconcileMarkup(corner, view.html ?? "");
  }

  /* --------------------------------------------------------------- render */

  function render() {
    if (disposed) return;
    sample();
    tasksRunning = (prepared() || backendOutdated) && runningTasks() > 0;
    noticeShown = Date.now() < blockedUntil;
    lockEditors(finished() || Boolean(state.applying) || (source() && downloading()));
    const version = about.querySelector("[data-update-version]");
    version.textContent = state.currentVersion || ui("版本信息暂不可用");
    document.querySelector("[data-about-version]").textContent = version.textContent;
    about.querySelector("[data-update-channel]").hidden = !/-/.test(state.currentVersion ?? "");
    about.querySelector("[data-update-source]").hidden = !source();
    reconcileMarkup(status, statusMarkup());
    const prefs = preferences();
    autoCheck.setAttribute("aria-checked", String(prefs.autoCheck));
    autoDownload.setAttribute("aria-checked", String(prefs.autoDownload && prefs.autoCheck));
    autoDownload.disabled = !prefs.autoCheck;
    about.querySelector("[data-update-auto-download-row]").hidden = source();
    for (const control of status.querySelectorAll("button"))
      control.disabled = control.hasAttribute("data-update-blocked") || (busy() && !downloading());
    renderCorner();
    const attention = prepared() || (state.phase === "available" && !skipped() && !downloadsItself());
    // The dot stands in for a bar the person put away.
    settingsButton?.classList.toggle("has-update", attention && !corner.firstElementChild);
  }

  function reflect(value) {
    if (disposed || !value || typeof value !== "object") return;
    revision += 1;
    if (value.phase === "error" && state.phase !== "error")
      failedWhileInstalling =
        state.phase === "updating" || state.applying === true || state.prepared === true;
    state = value;
    render();
  }

  async function operation(run) {
    if (disposed || pending || state.busy) return;
    pending = true;
    state = { ...state, error: undefined };
    render();
    try {
      reflect(await run());
    } catch (failure) {
      reflect({
        ...state,
        phase: "error",
        busy: false,
        applying: false,
        error: failure?.message || ui("更新暂时不可用，请稍后重试")
      });
    } finally {
      pending = false;
      render();
    }
  }

  async function setPreferences(patch) {
    if (!desktop.setUpdatePreferences) return;
    try {
      reflect(await desktop.setUpdatePreferences(patch));
    } catch (failure) {
      reflect({ ...state, phase: "error", error: failure?.message || ui("无法保存更新设置") });
    }
  }

  const runCheck = () => operation(() => desktop.checkUpdates({}));
  const download = () =>
    operation(() =>
      opensPage() || !desktop.downloadUpdate ? desktop.applyUpdate() : desktop.downloadUpdate()
    );
  const actions = {
    check: runCheck,
    update: download,
    restart: async () => {
      if (tasksRunning) return;
      blockedUntil = 0;
      restartRequested = true;
      try {
        await operation(async () => {
          const value = await desktop.applyUpdate();
          if (value?.blocked === true) blockedUntil = Date.now() + 15_000;
          return value;
        });
      } finally {
        restartRequested = false;
        render();
      }
    },
    "restart-backend": async () => {
      if (tasksRunning || backendRestarting) return;
      blockedUntil = 0;
      backendFailure = "";
      backendRestarting = true;
      render();
      try {
        // A restart that goes through reloads this page; only a refusal or a failure comes back.
        const value = await desktop.restartBackend();
        if (value?.blocked === true) blockedUntil = Date.now() + 15_000;
        backendOutdated = value?.outdated === true;
      } catch (failure) {
        backendFailure = failure?.message || ui("后台服务没能重启，请退出 Formicand 后重新打开");
      } finally {
        backendRestarting = false;
        render();
      }
    },
    retry: () => (prepared() ? actions.restart() : target() ? download() : runCheck()),
    skip: () => setPreferences({ skipped: target() }),
    unskip: () => setPreferences({ skipped: null }),
    later: () => {
      dismissed.add(dismissKey);
      render();
    },
    dismiss: () => {
      dismissed.add(dismissKey);
      render();
    },
    notes: () => desktop.openUpdatePage?.("notes"),
    page: () => desktop.openUpdatePage?.(target() ? "notes" : "history"),
    open: () => {
      host?.open("about");
      about.scrollIntoView({ block: "nearest" });
    }
  };
  const onAction = (event) => {
    const control = event.target.closest("[data-update-do]");
    if (!control || control.disabled) return;
    void actions[control.dataset.updateDo]?.();
  };
  status.addEventListener("click", onAction);
  corner.addEventListener("click", onAction);
  autoCheck.addEventListener("click", () => setPreferences({ autoCheck: !preferences().autoCheck }));
  autoDownload.addEventListener("click", () => setPreferences({ autoDownload: !preferences().autoDownload }));
  history.addEventListener("click", () => desktop.openUpdatePage?.("history"));

  const preventClose = (event) => {
    if (locked && ((event.type === "click" && event.target === panel) || event.key === "Escape")) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  panel.addEventListener("click", preventClose, true);
  window.addEventListener("keydown", preventClose, true);
  const unsubscribe = desktop.onUpdateStatus?.(reflect);
  const showBackendVersion = (value) => {
    backendOutdated = value?.outdated === true;
    render();
  };
  const unsubscribeBackend = desktop.onBackendVersion?.(showBackendVersion);
  void desktop
    .backendVersion?.()
    .then(showBackendVersion)
    .catch((failure) => console.warn("无法读取后台服务版本", failure));
  // Task states live in the page, not in update status: recheck them while a restart is offered.
  const watchTasks = setInterval(() => {
    if (!prepared() && !backendOutdated) return;
    const running = runningTasks() > 0;
    const notice = Date.now() < blockedUntil;
    if (running !== tasksRunning || notice !== noticeShown) render();
  }, 1000);
  const initialRevision = revision;
  void desktop
    .updateStatus()
    .then(async (value) => {
      if (disposed) return;
      if (revision === initialRevision) reflect(value);
      if (!state.busy && !state.updated && !prepared() && preferences().autoCheck) await runCheck();
    })
    .catch((failure) => {
      reflect({ ...state, phase: "error", error: failure?.message || ui("无法读取更新状态") });
    });
  window.addEventListener(
    "pagehide",
    () => {
      disposed = true;
      clearInterval(watchTasks);
      unsubscribe?.();
      unsubscribeBackend?.();
      window.removeEventListener("keydown", preventClose, true);
      panel.removeEventListener("click", preventClose, true);
      lockEditors(false);
      cornerSize.disconnect();
      layout.style.removeProperty("--update-space");
      corner.remove();
    },
    { once: true }
  );
  render();
}
