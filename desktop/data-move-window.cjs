const { appendFile, mkdir } = require("node:fs/promises");
const { existsSync, mkdirSync } = require("node:fs");
const path = require("node:path");
const { createAppearanceHost } = require("./appearance.cjs");
const {
  backgroundMode,
  prepareBackgroundApp,
  enterBackground,
  revealWindow
} = require("./background-mode.cjs");
const { connectBackend } = require("./backend.cjs");
const { MoveStopped, dataHeld, moveData, readJournal, sideOf } = require("./data-move.cjs");
const { createLanguageHost } = require("./language.cjs");
const { PRODUCT_NAME, APPLICATION_ID } = require("./product-name.cjs");
const { appImageEnvironment } = require("./release-updates.cjs");
const { escape, startupPage } = require("./startup-feedback.cjs");
const { relay } = require("./startup-relay.cjs");
const { windowOptions, windowPolicy } = require("./window-policy.cjs");
const { installedPaths } = require("../scripts/data-home.cjs");

const copy = {
  "zh-CN": {
    copying: "正在移动数据，请不要关机",
    opening: "正在重新打开…",
    stopping: "正在停止…",
    failed: "没能移动数据",
    kept: "数据仍在原来的位置。",
    open: "打开 Formicand",
    missing: "找不到数据所在的磁盘",
    missingDetail: (place) => `数据放在 ${place}`,
    missingAdvice: "接上磁盘后重试",
    retry: "重试",
    quit: "退出",
    ask: "停止移动数据？",
    askDetail: "停止后，数据仍在原来的位置。",
    goOn: "继续移动",
    stop: "停止移动",
    stuck: "移动没有完成，请重试。",
    damaged: "数据移动记录损坏",
    damagedAdvice: "数据没有删除。请不要改动下面的文件夹，并联系支持。",
    reasons: {
      interrupted: "上次移动中途断开了。",
      running: "Formicand 的后台还在运行，请稍后再试。",
      held: "有别的程序正在使用数据文件夹，关掉它再试。",
      taken: "选的位置里已经有别的文件了。",
      space: "新位置的磁盘空间不够。",
      access: (place) => (place ? `没有权限读写 ${place}。` : "没有权限读写新位置。"),
      gone: "数据所在的磁盘断开了，接上后再试。",
      names: "有文件名只差大小写的文件，新位置的磁盘放不下。",
      differs: "移动时数据有变化，核对没有通过。",
      unopened: "数据在新位置打不开。",
      other: "移动时出错了。"
    }
  },
  en: {
    copying: "Moving your data. Keep the computer on.",
    opening: "Reopening…",
    stopping: "Stopping…",
    failed: "Your data was not moved",
    kept: "It is still in its previous location.",
    open: "Open Formicand",
    missing: "The disk with your data is not connected",
    missingDetail: (place) => `Your data is in ${place}`,
    missingAdvice: "Connect the disk, then retry",
    retry: "Retry",
    quit: "Quit",
    ask: "Stop moving your data?",
    askDetail: "Your data stays in its previous location.",
    goOn: "Keep moving",
    stop: "Stop moving",
    stuck: "The move has not finished. Please retry.",
    damaged: "The record of moving your data is damaged",
    damagedAdvice: "Your data was not deleted. Leave this folder as it is and contact support.",
    reasons: {
      interrupted: "The last move was cut short.",
      running: "Formicand is still running in the background. Try again shortly.",
      held: "Another program is using the data folder. Close it and try again.",
      taken: "The chosen location already has other files in it.",
      space: "The disk at the new location is full.",
      access: (place) =>
        place ? `No permission to read or write ${place}.` : "No permission to use the new location.",
      gone: "A disk with your data was disconnected. Connect it and try again.",
      names: "Some file names differ only in capitals, which the disk at the new location cannot hold.",
      differs: "The data changed during the move, so the check did not pass.",
      unopened: "Formicand could not open the data in its new location.",
      other: "Something went wrong during the move."
    }
  }
};
const css = `.connecting progress{appearance:none;width:240px;height:5px;margin-top:18px;border:0;border-radius:99px;overflow:hidden;background:var(--line)}
.connecting progress::-webkit-progress-bar{background:transparent}
.connecting progress::-webkit-progress-value{background:var(--ink);border-radius:99px}
.connecting .amount{min-height:1.5em;font-size:13px;color:var(--ink3);font-variant-numeric:tabular-nums}
.failed .detail{max-width:min(60ch,86vw);overflow-wrap:anywhere}`;
const REPORT_MS = 250;

function reasonOf(error, reasons) {
  if (error instanceof MoveStopped) return reasons[error.reason];
  // Something else is starting or stopping the backend on this data.
  if (error.message.startsWith("timed out acquiring file lock:")) return reasons.running;
  switch (error.code) {
    case "ENOSPC":
    case "EDQUOT":
      return reasons.space;
    case "EACCES":
    case "EPERM":
    case "EROFS":
      return reasons.access(error.path);
    case "EIO":
    case "ENXIO":
    case "ENODEV":
      return reasons.gone;
    case "SAME_NAMES":
      return reasons.names;
    case "COPY_DIFFERS":
      return reasons.differs;
    default:
      return reasons.other;
  }
}

/** Binary units with one decimal below ten, as the storage page writes them. */
function sizeText(bytes) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  const unit = bytes < 1024 ? 0 : Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const amount = bytes / 1024 ** unit;
  return `${amount.toFixed(unit && amount < 10 ? 1 : 0).replace(/\.0$/, "")} ${units[unit]}`;
}

/** Start the app again, this time on its data. */
function restart(app) {
  const appImage = process.env.APPIMAGE;
  if (process.platform === "linux" && appImage) {
    // The mounted image this runs from goes away with this process.
    const kept = appImageEnvironment(process.env);
    for (const name of Object.keys(process.env)) if (!(name in kept)) delete process.env[name];
    Object.assign(process.env, kept);
    app.relaunch({ execPath: appImage, args: process.argv.slice(1) });
  } else app.relaunch();
  app.exit(0);
}

/**
 * What the app shows instead of itself while its data is being moved or is on
 * a disk that is not connected (`dataHeld`). It keeps to a browser profile of
 * its own beside the data, whose single-instance lock also makes a second
 * start wait for the move instead of opening half of the data.
 */
function openDataWindow(electron, profile) {
  const { app, BrowserWindow, dialog, nativeTheme, powerSaveBlocker } = electron;
  const home = profile.userData;
  const background = backgroundMode();
  if (background) prepareBackgroundApp(app);
  const own = path.join(sideOf(home), "profile");
  mkdirSync(own, { recursive: true, mode: 0o700 });
  app.setName(PRODUCT_NAME);
  app.setPath("userData", own);
  if (process.platform === "win32")
    app.setAppUserModelId(profile.development ? `${APPLICATION_ID}.dev` : APPLICATION_ID);
  if (!app.requestSingleInstanceLock()) return app.quit();

  let window, labels, english, appearance;
  /** Ends the copy; only while copying can the move be given up. */
  let stopping;
  let choose, offered;
  let asking = false;
  /** The app leaves by itself; until then neither closing the window nor quitting ends it halfway. */
  let leaving = false;

  function show(body, failed) {
    const page = startupPage({ body, failed, english, css, preference: appearance.snapshot().preference });
    return window.loadURL(page).catch((error) => {
      if (error.code !== "ERR_ABORTED") throw error;
    });
  }
  const progressPage = (text) =>
    show(`<div class="drag"></div><main class="connecting">${relay}<h1>Formicand</h1>
      <p role="status" data-text>${text}</p><progress hidden aria-label="${text}"></progress><p class="amount" data-amount></p></main>`);
  /** Change the page in place, which leaves its animation running. The page itself has no script. */
  const update = (text, moved, total) =>
    window.webContents.executeJavaScript(`{
      const [text, moved, total, amount] = ${JSON.stringify([text, moved, total, total ? `${sizeText(moved)} / ${sizeText(total)}` : ""])};
      document.querySelector("[data-text]").textContent = text;
      document.querySelector("[data-amount]").textContent = amount;
      const bar = document.querySelector("progress");
      bar.hidden = !total;
      if (total) Object.assign(bar, { max: total, value: moved });
    }`);
  /** A page that ends in a choice; resolves with the one that was made. */
  function ask(title, details, actions) {
    const buttons = actions.map(([name, text]) => `<a href="https://startup.invalid/${name}">${text}</a>`);
    void show(
      `<div class="drag"></div>${relay}<h1 role="alert">${title}</h1><p class="detail">${details.map(escape).join("<br>")}</p><div class="actions">${buttons.join("")}</div>`,
      true
    );
    offered = actions.map(([name]) => name);
    return new Promise((resolve) => {
      choose = resolve;
    });
  }
  function answer(choice) {
    const chosen = choose;
    choose = undefined;
    chosen?.(choice);
  }

  /** Only what the page offers is an answer, not a file dropped on the window. */
  function follow(url) {
    const { origin, pathname } = new URL(url);
    if (origin === "https://startup.invalid" && offered?.includes(pathname.slice(1)))
      answer(pathname.slice(1));
  }

  /** Beside the data while it is in neither place for certain: a folder made there would pass for it. */
  async function log(entry) {
    try {
      const logs = dataHeld(home) ? sideOf(home) : path.join(home, "logs");
      await mkdir(logs, { recursive: true });
      const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
      await appendFile(path.join(logs, "data-move.jsonl"), `${line}\n`, { mode: 0o600 });
    } catch (error) {
      console.warn("没能写数据移动日志", error.message);
    }
  }

  async function move() {
    const { target, bytes = 0, copy: copied } = readJournal(home);
    await progressPage(copied ? labels.copying : labels.opening);
    const awake = powerSaveBlocker.start("prevent-app-suspension");
    const texts = { copying: labels.copying, stopping: labels.stopping };
    let text = copied ? labels.copying : labels.opening;
    let moved = 0;
    const paint = () => {
      const shown = text === labels.copying && bytes ? Math.min(moved, bytes) : 0;
      window.setProgressBar(shown ? shown / bytes : -1);
      update(text, shown, shown ? bytes : 0).catch((error) =>
        console.warn("没能更新移动进度", error.message)
      );
    };
    const painting = setInterval(paint, REPORT_MS);
    const appRoot = profile.appRoot;
    try {
      const abort = new AbortController();
      await moveData({
        home,
        appRoot,
        signal: abort.signal,
        open: () => connectBackend(installedPaths(appRoot, home)),
        onStage(stage) {
          stopping = stage === "copying" ? abort : undefined;
          text = texts[stage] ?? labels.opening;
          paint();
        },
        onBytes(total) {
          moved = total;
        }
      });
      await log({ moved: target });
    } finally {
      stopping = undefined;
      clearInterval(painting);
      window.setProgressBar(-1);
      powerSaveBlocker.stop(awake);
    }
  }

  /** @returns {Promise<"open" | "quit">} */
  async function settle() {
    for (;;) {
      const held = dataHeld(home);
      if (!held) return "open";
      if (held.kind === "missing") {
        const choice = await ask(
          labels.missing,
          [labels.missingDetail(held.place), labels.missingAdvice],
          [
            ["retry", labels.retry],
            ["quit", labels.quit]
          ]
        );
        if (choice === "quit") return "quit";
        continue;
      }
      if (held.kind === "damaged") {
        console.error("数据移动记录读不出来", held.message);
        await ask(labels.damaged, [labels.damagedAdvice, path.dirname(held.place)], [["quit", labels.quit]]);
        return "quit";
      }
      try {
        await move();
      } catch (error) {
        console.error("移动数据失败", error);
        if (error instanceof MoveStopped && error.reason === "stopped") continue;
        const reason = reasonOf(error, labels.reasons);
        await log({
          failed: error.reason ?? error.code ?? "error",
          message: error.message,
          ...(error.cause ? { cause: error.cause.message ?? String(error.cause) } : {})
        });
        const left = dataHeld(home)?.kind;
        // Back where it was, on a disk that has gone away meanwhile.
        if (left === "missing") continue;
        // Neither moved nor back: everything is still there, and trying again takes up from this point.
        if (left) {
          const again = [
            ["retry", labels.retry],
            ["quit", labels.quit]
          ];
          if ((await ask(labels.failed, [reason, labels.stuck], again)) === "quit") return "quit";
          continue;
        }
        const choice = await ask(labels.failed, [reason, labels.kept], [["open", labels.open]]);
        if (choice === "quit") return "quit";
      }
    }
  }

  /** The person wants the window gone: end what can be ended, and otherwise let it finish. */
  function leave() {
    if (choose) return answer("quit");
    const abort = stopping;
    if (!abort || asking) return;
    asking = true;
    void dialog
      .showMessageBox(window, {
        type: "question",
        message: labels.ask,
        detail: labels.askDetail,
        buttons: [labels.goOn, labels.stop],
        defaultId: 0,
        cancelId: 0
      })
      .then(({ response }) => {
        if (response === 1) abort.abort();
      })
      .finally(() => {
        asking = false;
      });
  }
  app.on("second-instance", () => {
    if (window) revealWindow(window, background);
  });
  app.on("before-quit", (event) => {
    if (leaving) return;
    event.preventDefault();
    leave();
  });

  void app
    .whenReady()
    .then(async () => {
      if (background) enterBackground(app);
      const unused = { ipcMain: undefined, getWindow: () => window, getDashboardUrl: () => undefined };
      appearance = createAppearanceHost({ userData: home, nativeTheme, ...unused });
      const language = createLanguageHost({ userData: home, ...unused });
      english = !app.getLocale().startsWith("zh");
      // Only to look like the app; the data is not to be written to, and its disk may be failing.
      try {
        if (existsSync(home)) {
          await appearance.load({ save: false });
          await language.load();
          english = language.get() === "en";
        }
      } catch (error) {
        console.warn("外观偏好无法读取", error.message);
      }
      labels = copy[english ? "en" : "zh-CN"];
      const policy = windowPolicy();
      window = new BrowserWindow({
        width: 1560,
        height: 980,
        minWidth: 752,
        minHeight: 700,
        show: false,
        title: PRODUCT_NAME,
        ...windowOptions(policy, appearance.snapshot()),
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
      });
      if (policy.hideMenuBar) window.setMenuBarVisibility(false);
      window.on("close", (event) => {
        if (leaving) return;
        event.preventDefault();
        leave();
      });
      window.webContents.setWindowOpenHandler(({ url }) => {
        follow(url);
        return { action: "deny" };
      });
      window.webContents.on("will-navigate", (event) => {
        event.preventDefault();
        follow(event.url);
      });
      window.webContents.once("did-finish-load", () => revealWindow(window, background));
      const next = await settle();
      leaving = true;
      if (next === "quit") app.exit(0);
      else restart(app);
    })
    .catch((error) => {
      dialog.showErrorBox("Formicand 无法启动", error.message);
      app.exit(1);
    });
}

module.exports = { openDataWindow, restart };
