const { randomUUID } = require("node:crypto");
const { appendFile } = require("node:fs/promises");
const { join } = require("node:path");
const { performance } = require("node:perf_hooks");

const copy = {
  en: {
    loading: "Connecting to the local service…",
    log: "Show startup log",
    failed: "Unable to connect to the local service",
    retry: "Retry",
    quit: "Quit"
  },
  "zh-CN": {
    loading: "正在连接本地服务…",
    log: "查看启动日志",
    failed: "无法连接本地服务",
    retry: "重试",
    quit: "退出"
  }
};
// Fixed diagnostic text only: a backend error can contain paths, session data or a log tail.
const reasons = {
  access_denied: [
    "检查当前用户对应用数据目录的读写权限。",
    "Check access to the application data directory."
  ],
  storage_full: ["释放数据目录所在磁盘的空间。", "Free space on the disk containing the application data."],
  missing_file: [
    "检查安装文件及数据目录是否完整。",
    "Check the installation files and application data directory."
  ],
  backend_conflict: [
    "检查同一数据目录是否已有服务正在启动或退出。",
    "Check for another service starting or stopping in this data directory."
  ],
  lock_timeout: [
    "数据目录的服务锁仍被占用。请检查正在启动或退出的实例。",
    "The lifecycle lock is busy. Check for another instance starting or stopping."
  ],
  server_edition: [
    "这台电脑装了服务器版 Formicand，两个不能同时用。在终端运行 formicand uninstall 卸载它（数据会保留），再重试。",
    "The server edition of Formicand is installed here, and the two cannot run together. Run formicand uninstall in a terminal (your data stays), then retry."
  ],
  startup_timeout: [
    "后端未及时就绪。查看同目录 backend.log 的末尾。",
    "The service timed out. Check the end of backend.log in the same directory."
  ],
  backend_exited: [
    "后端进程启动失败。查看同目录 backend.log 的末尾。",
    "The service exited during startup. Check the end of backend.log in the same directory."
  ],
  credential_store: [
    "检查系统密钥存储及其访问权限。",
    "Check the system credential store and its permissions."
  ],
  instance_record: [
    "检查数据目录中的后端实例记录与服务状态。",
    "Check the backend instance record and service status in the data directory."
  ],
  navigation: [
    "服务已就绪。检查随包页面资源并重试连接。",
    "The service is ready. Check the bundled web assets and retry."
  ],
  connecting: [
    "按启动日志中的最后阶段检查本地服务连接。",
    "Check the last connection stage in the startup log."
  ]
};
function startupFailureReason(error, stage) {
  switch (error?.code ?? error?.cause?.code) {
    case "EACCES":
    case "EPERM":
      return "access_denied";
    case "ENOSPC":
      return "storage_full";
    case "ERR_MODULE_NOT_FOUND":
    case "MODULE_NOT_FOUND":
    case "ENOENT":
      return "missing_file";
    case "EADDRINUSE":
      return "backend_conflict";
    case "client_credential_unreadable":
      return "credential_store";
    case "server_edition":
      return "server_edition";
  }
  if (error?.name === "BackendInstanceConflict") return "backend_conflict";
  const message = String(error?.message ?? "");
  if (message.startsWith("timed out acquiring file lock:")) return "lock_timeout";
  if (message.startsWith("后端启动超时")) return "startup_timeout";
  if (/^后端(?:启动失败|进程未能启动)/u.test(message)) return "backend_exited";
  if (/^(?:系统密钥存储|客户端凭据|保存的客户端凭据)/u.test(message)) return "credential_store";
  if (/^(?:本地服务的实例记录|后端身份|后端地址)/u.test(message)) return "instance_record";
  return stage === "renderer_connect" ? "navigation" : "connecting";
}

const actionLinks = {
  "https://startup.invalid/log": "log",
  "https://startup.invalid/retry": "retry",
  "https://startup.invalid/quit": "quit"
};
const fadeMs = 150;
// The ant mark from the app icon; its head, thorax and abdomen light up in turn.
const mark = `<svg class="mark" viewBox="18 18 92 92" aria-hidden="true"><g fill="currentColor" transform="translate(2.545 2.545)"><circle class="p" cx="36.315" cy="36.315" r="9.45"/><circle class="p" cx="54.829" cy="54.829" r="14.175"/><circle class="p" cx="80.946" cy="80.946" r="20.189"/><circle cx="76.737" cy="26.93" r="5.155"/><circle cx="26.93" cy="76.737" r="5.155"/><path transform="translate(48.45 28.776)" d="M-.389 3.049l20.337-4.723.777 3.348-20.336 4.722z"/><path transform="translate(65.44 33.349)" d="M7.607 1.061l-6.256 7.967-2.702-2.123 6.255-7.966z"/><path transform="translate(33.349 65.44)" d="M9.028 1.351l-7.967 6.256-2.122-2.703 7.966-6.255z"/><path transform="translate(35.066 77.37)" d="M.133-1.713l22.754 1.773-.267 3.426-22.753-1.773z"/></g></svg>`;
// Without scripts, every state is a whole page and timing lives in CSS: the log link appears after 10 seconds.
const style = `:root{color-scheme:light dark;--ink:#18181b;--ink2:#52525b;--ink3:#64646d;--line:#0000001f;--soft:#0000000a;--on:#fff}
@media(prefers-color-scheme:dark){:root{--ink:#ededef;--ink2:#a1a1a8;--ink3:#8a8a92;--line:#ffffff26;--soft:#ffffff0d;--on:#111113}}
html,body{height:100%;margin:0;background:transparent}
body{font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:var(--ink2);display:grid;place-content:center;justify-items:center;gap:14px;text-align:center;padding:0 16px 44px;box-sizing:border-box;transition:opacity ${fadeMs}ms ease-out;-webkit-user-select:none;user-select:none}
.drag{position:fixed;inset:0 0 auto;height:44px;-webkit-app-region:drag}
.mark{width:52px;height:52px;color:var(--ink)}
.p{opacity:.28;animation:crawl 1.4s ease-in-out infinite}
.p:nth-of-type(2){animation-delay:.18s}.p:nth-of-type(3){animation-delay:.36s}
@keyframes crawl{35%{opacity:1}}
@keyframes show{from{opacity:0;transform:translateY(4px)}}
p{margin:0}
.enter{animation:show .4s ease-out both}
.log{color:var(--ink3);font-size:13px;text-underline-offset:3px;animation:show .4s ease-out 10s both}
.failed .mark{opacity:.35}.failed .p{animation:none;opacity:1}
h1{margin:0;font-size:15px;font-weight:600;color:var(--ink)}
.detail{margin-top:-6px;font-size:13px;max-width:40ch}
.actions{display:flex;flex-wrap:wrap;justify-content:center;gap:8px}
.actions a{font-size:13px;padding:6px 14px;border-radius:8px;border:1px solid var(--line);background:var(--soft);color:var(--ink);text-decoration:none}
.actions a:first-child{background:var(--ink);color:var(--on);border-color:transparent}
.actions a:focus-visible,.log:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}.p{opacity:1}}`;
const escape = (text) =>
  text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function loadingPage(labels) {
  return `<div class="drag"></div><div class="enter">${mark}</div><p class="enter" role="status">${labels.loading}</p><a class="log" href="https://startup.invalid/log">${labels.log}</a>`;
}
function failurePage(labels, detail) {
  return `<div class="drag"></div>${mark}<h1 role="alert">${labels.failed}</h1><p class="detail">${escape(detail)}</p><div class="actions"><a href="https://startup.invalid/retry">${labels.retry}</a><a href="https://startup.invalid/log">${labels.log}</a><a href="https://startup.invalid/quit">${labels.quit}</a></div>`;
}

/**
 * A separate sandboxed view leaves dashboard navigation and its trusted preload untouched.
 * Its links are intercepted here, so the page needs no script.
 */
function showStartupView({ window, WebContentsView, labels, openLog }) {
  const view = new WebContentsView({
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false }
  });
  view.setBackgroundColor("#00000000");
  const contents = view.webContents;
  let answer;
  let removed = false;
  const resize = () => {
    const [width, height] = window.getContentSize();
    view.setBounds({ x: 0, y: 0, width, height });
  };
  const remove = () => {
    if (removed) return;
    removed = true;
    window.removeListener("resize", resize);
    window.removeListener("closed", remove);
    if (!window.isDestroyed()) {
      window.contentView.removeChildView(view);
      // The failure page may have held focus; hand it back to the dashboard.
      window.webContents.focus();
    }
    if (!contents.isDestroyed()) contents.close();
    answer?.(undefined);
  };
  const render = (body, failed = false) => {
    const html = `<!doctype html><html lang="${labels === copy.en ? "en" : "zh-CN"}"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'"><style>${style}</style><body${failed ? ' class="failed"' : ""}>${body}</body></html>`;
    void contents.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html)).catch((error) => {
      if (!contents.isDestroyed() && error.code !== "ERR_ABORTED")
        console.warn("Could not show startup status", error.code);
    });
  };
  const act = (url) => {
    const action = actionLinks[url];
    if (action === "log") openLog();
    else if (action) answer?.(action);
  };
  // A middle or modifier click asks for a new window; it still means the same button.
  contents.setWindowOpenHandler(({ url }) => {
    act(url);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event) => {
    event.preventDefault();
    act(event.url);
  });
  window.contentView.addChildView(view);
  resize();
  window.on("resize", resize);
  window.once("closed", remove);
  return {
    loading: () => render(loadingPage(labels)),
    /** Resolves with "retry" or "quit", or undefined when the view goes away first. */
    fail: (detail) => {
      render(failurePage(labels, detail), true);
      // Keyboard users reach the buttons without first clicking the page.
      contents.focus();
      return new Promise((resolve) => {
        answer = (choice) => {
          answer = undefined;
          resolve(choice);
        };
      });
    },
    /** Fades out over the dashboard, which has loaded underneath; removal never waits on the page. */
    close: () => {
      if (contents.isDestroyed()) return remove();
      contents.insertCSS("body{opacity:0}").catch((error) => {
        if (!contents.isDestroyed()) console.warn("Could not fade startup status", error.message);
      });
      setTimeout(remove, fadeMs);
    }
  };
}

/** One attempt, including a reuse of a running backend, has its own timeline. */
function createStartupTrace(file) {
  const id = randomUUID();
  const start = performance.now();
  let previous = start;
  let writes = Promise.resolve();
  let lastStage;
  function mark(stage, reason) {
    if (stage !== "slow_start") lastStage = stage;
    const now = performance.now();
    const record = {
      at: new Date().toISOString(),
      attempt: id,
      pid: process.pid,
      stage,
      ...(reason ? { reason } : {}),
      elapsedMs: Math.round(now - start),
      stageMs: Math.round(now - previous),
      ...(stage === "window_ready" ? { processUptimeMs: Math.round(process.uptime() * 1000) } : {})
    };
    previous = now;
    writes = writes
      .then(() => appendFile(file, JSON.stringify(record) + "\n", { mode: 0o600 }))
      .catch((error) => {
        console.warn("Could not write startup timing", error.code);
      });
  }
  return { id, mark, lastStage: () => lastStage, flush: () => writes };
}

/** Waits for the failure page's choice; quitting the app ends the wait without a choice. */
function failureChoice(view, detail, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(undefined);
    const abort = () => resolve(undefined);
    signal?.addEventListener("abort", abort, { once: true });
    void view.fail(detail).then((choice) => {
      signal?.removeEventListener("abort", abort);
      resolve(choice);
    });
  });
}

async function launchWithFeedback({
  launch,
  window,
  logs,
  language,
  openLog,
  showView,
  cancelled,
  signal,
  delayMs = 1500
}) {
  const file = join(logs, "desktop-startup.jsonl");
  const labels = copy[language] ?? copy["zh-CN"];
  let view;
  const open = () => (view ??= showView({ window, labels, openLog: () => openLog(file) }));
  try {
    while (!cancelled() && !window.isDestroyed()) {
      const trace = createStartupTrace(file);
      trace.mark("window_ready");
      let timer;
      // A retry from the failure page shows progress at once; a first attempt waits so a fast start shows nothing.
      if (view) view.loading();
      else
        timer = setTimeout(() => {
          if (window.isDestroyed() || cancelled()) return;
          trace.mark("slow_start");
          open().loading();
        }, delayMs);
      let failureReason;
      try {
        await launch(trace);
      } catch (error) {
        failureReason = startupFailureReason(error, trace.lastStage());
        trace.mark("startup_failed", failureReason);
        console.error("Local backend connection failed", failureReason);
      } finally {
        clearTimeout(timer);
        await trace.flush();
      }
      if (!failureReason || cancelled() || window.isDestroyed()) return;
      const choice = await failureChoice(
        open(),
        reasons[failureReason][labels === copy.en ? 1 : 0] + " (" + failureReason + ")",
        signal
      );
      if (choice === "quit") return "quit";
      if (choice !== "retry") return;
    }
  } finally {
    view?.close();
  }
}

module.exports = { createStartupTrace, launchWithFeedback, showStartupView };
