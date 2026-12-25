const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { pathToFileURL } = require("node:url");

const healthy = "formicand-windows-release-healthy";
const baseRoot = path.resolve(__dirname, "..");
function codeRoot(base, id) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("Invalid Windows application release");
  return path.join(base, ".versions", id);
}
function profileKey(userData) {
  return createHash("sha256").update(path.resolve(userData).toLowerCase()).digest("hex").slice(0, 32);
}
function manifestFile(base, key) {
  return codeRoot(base, key) + ".json";
}
function readManifest(base, key) {
  const installed = JSON.parse(fs.readFileSync(path.join(base, "package.json"), "utf8"));
  try {
    const state = JSON.parse(fs.readFileSync(manifestFile(base, key), "utf8"));
    if (state.baseVersion === installed.version && state.formicandCode) return state;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return { version: installed.version, baseVersion: installed.version };
}
function publish(base, key, manifest) {
  const file = manifestFile(base, key);
  const temp = file + "." + randomUUID();
  try {
    fs.writeFileSync(temp, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", flush: true });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}
function activate(base, key, id, version, currentVersion) {
  const before = readManifest(base, key);
  if (before.version !== currentVersion) throw new Error("安装版本已变化，请重新检查更新。");
  const previous = { version: before.version, id: before.formicandCode?.id };
  publish(base, key, { ...before, version, formicandCode: { id, previous } });
  return () => restore(base, key, id);
}
function restore(base, key, id) {
  const manifest = readManifest(base, key);
  if (manifest.formicandCode?.id !== id) return;
  const { previous } = manifest.formicandCode;
  if (!previous) return;
  manifest.version = previous.version;
  if (previous.id) manifest.formicandCode = { id: previous.id };
  else delete manifest.formicandCode;
  publish(base, key, manifest);
  fs.writeFileSync(codeRoot(base, id) + ".failed", "1");
}

async function stopTrialBackend(profile, attempt) {
  if (!attempt) return;
  const { backendEnvironment } = require("./backend.cjs");
  const paths = require("../scripts/data-home.cjs").installedPaths(profile.appRoot, profile.userData);
  const entry = path.join(baseRoot, "dist/src/cli/backend.js");
  const { reclaimTrialStartup, stopBackend } = await import(pathToFileURL(entry).href);
  const env = await backendEnvironment(paths);
  const owned = await reclaimTrialStartup(env, attempt);
  if (!owned) return;
  if (owned.state === "running")
    await require("./update-lifecycle.cjs").idleCheck({ backend: owned.instance, action: "恢复旧版" })();
  const result = await stopBackend(env, owned.instance);
  if (result.state !== "stopped") throw new Error("新版后端未能正常停止");
}
function boot(app) {
  const base = baseRoot;
  const { desktopProfile, claimDesktop } = require("./profile.cjs");
  const profile = desktopProfile({ isPackaged: true, appRoot: base });
  // Its data is about to move or its disk is away: main.cjs shows that, and must find the data unopened.
  const held = require("./data-move.cjs").dataHeld(profile.userData);
  if (!held && !claimDesktop(app, profile)) return app.quit();
  const key = profileKey(profile.userData);
  const { version, formicandCode: release } = readManifest(base, key);
  if (!release) return require(path.join(base, "desktop/main.cjs"));
  const root = codeRoot(base, release.id);
  app.setVersion(version);
  // Neither success nor failure of a new version shows there.
  if (held) return require(path.join(root, "desktop/main.cjs"));
  const trial = root + ".trial";
  let rollingBack = false;
  const rollback = async () => {
    if (rollingBack) return;
    rollingBack = true;
    try {
      const identity = fs.existsSync(trial) && JSON.parse(fs.readFileSync(trial, "utf8"));
      await stopTrialBackend(profile, identity?.attempt);
      restore(base, key, release.id);
      app.relaunch();
      app.exit(1);
    } catch (error) {
      rollingBack = false;
      console.error("恢复旧版未完成", error.message);
      require("electron").dialog.showErrorBox("恢复旧版未完成", error.message);
      app.exit(1);
    }
  };
  if (release.previous) {
    try {
      // Only the owner of the real Chromium profile can consume this trial.
      fs.writeFileSync(trial, "{}", { flag: "wx", flush: true });
      const recordAttempt = (attempt) => {
        if (rollingBack) throw new Error("正在恢复旧版");
        if (!fs.existsSync(trial)) return;
        const temp = trial + "." + randomUUID();
        fs.writeFileSync(temp, JSON.stringify({ attempt }), { flag: "wx", flush: true });
        fs.renameSync(temp, trial);
      };
      process.on("formicand-windows-trial-backend", recordAttempt);
      const timer = setTimeout(() => {
        void rollback();
      }, 90_000);
      timer.unref();
      process.once("formicand-windows-trial-error", rollback);
      process.once(healthy, () => {
        clearTimeout(timer);
        if (rollingBack) return;
        process.off("formicand-windows-trial-backend", recordAttempt);
        process.off("formicand-windows-trial-error", rollback);
        const manifest = readManifest(base, key);
        if (manifest.formicandCode?.id !== release.id) return;
        manifest.formicandCode = { id: release.id };
        publish(base, key, manifest);
        fs.rmSync(trial, { force: true });
        // The base installation remains available for the full installer and its uninstaller.
        if (release.previous.id) {
          fs.promises
            .rm(codeRoot(base, release.previous.id), { recursive: true, force: true })
            .catch((error) => console.warn("清理旧应用版本失败", error.message));
        }
      });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      void rollback();
      return;
    }
  }
  try {
    return require(path.join(root, "desktop/main.cjs"));
  } catch (error) {
    if (!release.previous) throw error;
    console.error("新版桌面无法加载，正在恢复上一版", error.message);
    void rollback();
  }
}
module.exports = { activate, boot, codeRoot, healthy, profileKey, readManifest };
