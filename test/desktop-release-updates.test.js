import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { compareVersions, releaseInstallMethod } = require("../desktop/release-updates.cjs");
const { createApplicationUpdateHost } = require("../desktop/update-host.cjs");

const manifest = {
  version: "0.1.3",
  repository: { url: "git+https://github.com/fixture-owner/formicand.git" }
};
const page = (tag) => `https://github.com/fixture-owner/formicand/releases/tag/${tag}`;

async function installed(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "formicand-release-updates-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const appRoot = join(root, "app");
  const userData = join(root, "data");
  await mkdir(appRoot);
  await mkdir(userData);
  await writeFile(join(appRoot, "package.json"), JSON.stringify(options.manifest ?? manifest));
  await writeFile(join(userData, "model-config.json"), "retained settings");
  const calls = [];
  const snapshots = [];
  const host = await createApplicationUpdateHost({
    profile: { development: false, appRoot },
    userData,
    onStatus: (value) => snapshots.push(value),
    beforeApply: async () => {
      calls.push("prepare");
      if (options.refuse) throw new Error("仍有任务正在运行");
    },
    recover: async () => calls.push("recover"),
    quitForUpdate: () => calls.push("quit"),
    openExternal: async (url) => calls.push(["open", url]),
    relaunch: (value) => calls.push(["relaunch", value]),
    ...options.host
  });
  t.after(() => host.dispose());
  return { root, userData, host, calls, snapshots };
}

function fakeUpdater({ version = "0.1.4", available = true } = {}) {
  const updater = new EventEmitter();
  const calls = [];
  let finish;
  updater.checkForUpdates = async () => {
    calls.push("check");
    return { isUpdateAvailable: available, updateInfo: { version } };
  };
  updater.downloadUpdate = () => {
    calls.push("download");
    return new Promise((resolve, reject) => {
      finish = (files, error) => (error ? reject(error) : resolve(files));
    });
  };
  updater.install = (silent, run) => {
    calls.push(["install", silent, run]);
    return true;
  };
  return { updater, calls, finish: (files, error) => finish(files, error) };
}

test("release versions order prereleases before their release", () => {
  assert.equal(compareVersions("0.1.4", "0.1.3"), 1);
  assert.equal(compareVersions("v0.1.4-beta.2", "0.1.4-beta.10"), -1);
  assert.equal(compareVersions("0.1.4-beta.1", "0.1.4"), -1);
  assert.equal(compareVersions("0.1.4-alpha", "0.1.4-beta"), -1);
  assert.equal(compareVersions("0.1.4", "v0.1.4"), 0);
  assert.equal(compareVersions("latest", "0.1.4"), null);
  assert.equal(releaseInstallMethod("win32", {}), "installer");
  assert.equal(releaseInstallMethod("linux", { APPIMAGE: "/opt/Formicand.AppImage" }), "installer");
  assert.equal(releaseInstallMethod("linux", {}), "download");
  assert.equal(releaseInstallMethod("darwin", { APPIMAGE: "/opt/Formicand.AppImage" }), "download");
});

test("macOS finds the newest published release and opens its page without exposing the link", async (t) => {
  const requests = [];
  let releases = [
    { draft: true, tag_name: "v9.0.0", html_url: page("v9.0.0") },
    { draft: false, tag_name: "nightly", html_url: page("nightly") },
    { draft: false, tag_name: "v0.2.0", html_url: "https://example.invalid/v0.2.0" },
    { draft: false, tag_name: "v0.1.4", html_url: page("v0.1.4") },
    { draft: false, tag_name: "v0.1.5-beta.1", html_url: page("v0.1.5-beta.1") }
  ];
  const { host, calls, userData } = await installed(t, {
    host: {
      platform: "darwin",
      fetchImpl: async (url, init) => {
        requests.push([url, init.redirect]);
        return { ok: true, json: async () => releases };
      }
    }
  });
  assert.equal(host.status().installMethod, "download");
  const found = await host.check({});
  assert.deepEqual(requests, [
    ["https://api.github.com/repos/fixture-owner/formicand/releases?per_page=20", "error"]
  ]);
  assert.equal(found.phase, "available");
  assert.equal(found.version, "0.1.5-beta.1");
  assert.ok(!JSON.stringify(found).includes("https://"));
  await host.apply();
  assert.deepEqual(calls, [["open", page("v0.1.5-beta.1")]]);
  await assert.rejects(host.check({ url: "https://invalid.example" }), /不接受配置参数/);

  releases = [{ draft: false, tag_name: "v0.1.3", html_url: page("v0.1.3") }];
  assert.equal((await host.check({})).phase, "up-to-date");
  await host.apply();
  assert.equal(calls.length, 1);
  assert.equal(await readFile(join(userData, "model-config.json"), "utf8"), "retained settings");
});

test("a failed release lookup is reported and retryable", async (t) => {
  let fail = true;
  const { host } = await installed(t, {
    host: {
      platform: "darwin",
      fetchImpl: async () => {
        if (fail) throw new Error("socket hang up with private proxy details");
        return { ok: true, json: async () => [] };
      }
    }
  });
  await assert.rejects(host.check({}), /无法连接 GitHub 检查更新/);
  assert.equal(host.status().phase, "error");
  assert.doesNotMatch(host.status().error, /proxy/);
  fail = false;
  assert.equal((await host.check({})).phase, "up-to-date");
});

test("Windows downloads in the background and installs only after the host stops the backend", async (t) => {
  const fake = fakeUpdater();
  const { host, calls, snapshots } = await installed(t, {
    host: { platform: "win32", loadUpdater: () => fake.updater }
  });
  assert.equal(host.status().installMethod, "installer");
  const found = await host.check({});
  assert.equal(found.phase, "available");
  assert.equal(found.version, "0.1.4");
  assert.equal(fake.updater.autoDownload, false);
  assert.equal(fake.updater.autoInstallOnAppQuit, false);
  assert.equal(fake.updater.allowPrerelease, true);
  assert.deepEqual(fake.calls, ["check", "download"]);
  // A check while the download runs keeps that download instead of starting another.
  await host.check({});
  assert.deepEqual(fake.calls, ["check", "download"]);

  const applying = host.apply();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(host.status().phase, "updating");
  fake.updater.emit("download-progress", { transferred: 50, total: 200 });
  assert.equal(host.status().progress.percent, 25);
  assert.deepEqual(calls, []);
  fake.finish(["C:\\fixture\\Formicand-0.1.4-win-x64.exe"]);
  const done = await applying;
  assert.equal(done.phase, "ready");
  assert.equal(done.updated, true);
  assert.deepEqual(calls, ["prepare", "quit"]);
  assert.deepEqual(fake.calls.at(-1), ["install", true, true]);
  assert.ok(snapshots.some((value) => value.applying === true));
  // An updater error event without a listener would throw out of electron-updater.
  assert.doesNotThrow(() => fake.updater.emit("error", new Error("late failure")));
});

test("a refused installation keeps the downloaded update for a later retry", async (t) => {
  const fake = fakeUpdater();
  const refusal = { refuse: true };
  const { host, calls } = await installed(t, {
    get refuse() {
      return refusal.refuse;
    },
    host: { platform: "win32", loadUpdater: () => fake.updater }
  });
  await host.check({});
  fake.finish(["C:\\fixture\\installer.exe"]);
  await assert.rejects(host.apply(), /仍有任务正在运行/);
  assert.equal(host.status().phase, "error");
  assert.equal(host.status().available, true);
  assert.equal(fake.calls.filter((call) => call[0] === "install").length, 0);
  refusal.refuse = false;
  await host.apply();
  assert.deepEqual(calls, ["prepare", "prepare", "quit"]);
  assert.equal(fake.calls.filter((call) => call === "download").length, 1);
});

test("a failed download is retried by the next installation", async (t) => {
  const fake = fakeUpdater();
  const { host, calls } = await installed(t, {
    host: { platform: "win32", loadUpdater: () => fake.updater }
  });
  await host.check({});
  fake.finish(undefined, new Error("network dropped"));
  await new Promise((resolve) => setImmediate(resolve));
  const applying = host.apply();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fake.calls.filter((call) => call === "download").length, 2);
  fake.finish(["C:\\fixture\\installer.exe"]);
  await applying;
  assert.deepEqual(calls, ["prepare", "quit"]);
});

test("an installer that cannot start brings the backend back", async (t) => {
  const fake = fakeUpdater();
  fake.updater.install = () => false;
  const { host, calls } = await installed(t, {
    host: { platform: "win32", loadUpdater: () => fake.updater }
  });
  await host.check({});
  fake.finish(["C:\\fixture\\installer.exe"]);
  await assert.rejects(host.apply(), /无法启动更新安装程序/);
  assert.deepEqual(calls, ["prepare", "recover"]);
});

test("an AppImage is replaced in place and relaunched after this instance exits", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "formicand-appimage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const appImage = join(directory, "Formicand.AppImage");
  const downloaded = join(directory, "pending.AppImage");
  await writeFile(appImage, "old image");
  await writeFile(downloaded, "new image");
  await chmod(downloaded, 0o644);
  const fake = fakeUpdater();
  const { host, calls } = await installed(t, {
    host: { platform: "linux", env: { APPIMAGE: appImage }, loadUpdater: () => fake.updater }
  });
  assert.equal(host.status().installMethod, "installer");
  await host.check({});
  fake.finish([downloaded]);
  await host.apply();
  assert.equal(await readFile(appImage, "utf8"), "new image");
  assert.equal((await stat(appImage)).mode & 0o777, 0o755);
  assert.deepEqual(calls, ["prepare", ["relaunch", { execPath: appImage, args: [] }], "quit"]);
  assert.equal(fake.calls.filter((call) => call[0] === "install").length, 0);
});

test("an up-to-date installer reports no update and never downloads", async (t) => {
  const fake = fakeUpdater({ version: "0.1.3", available: false });
  const { host, calls } = await installed(t, {
    host: { platform: "win32", loadUpdater: () => fake.updater }
  });
  assert.equal((await host.check({})).phase, "up-to-date");
  await host.apply();
  assert.deepEqual(fake.calls, ["check", "check"]);
  assert.deepEqual(calls, []);
});
