import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const {
  compareVersions,
  releaseHighlights,
  releaseInstallMethod
} = require("../desktop/release-updates.cjs");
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
      if (options.fail) throw new Error("本地服务正在关闭或重启，请稍后更新");
      if (options.refuse) throw Object.assign(new Error("仍有任务正在运行"), { code: "tasks_running" });
    },
    recover: async () => calls.push("recover"),
    quitForUpdate: () => calls.push("quit"),
    openExternal: async (url) => calls.push(["open", url]),
    launch: async (command, args, env) => {
      if (options.launchError) throw options.launchError;
      calls.push(["launch", command, args, env]);
    },
    pid: 4242,
    // Release notes are read from GitHub; tests never reach the network.
    fetchImpl: async () => Response.json([]),
    ...options.host
  });
  t.after(() => host.dispose());
  return { root, userData, host, calls, snapshots };
}

/** Wait until a background download or verification has finished. */
async function settled(host) {
  for (let turn = 0; turn < 200 && ["updating", "checking"].includes(host.status().phase); turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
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
  // Downloading keeps the page and quitting free; only stopping the backend locks them.
  assert.equal(host.status().applying, false);
  assert.deepEqual(calls, []);
  fake.finish(["C:\\fixture\\Formicand-0.1.4-win-x64.exe"]);
  const done = await applying;
  assert.equal(done.phase, "ready");
  assert.equal(done.updated, true);
  assert.deepEqual(
    calls.map((call) => (Array.isArray(call) ? call.slice(0, 3) : call)),
    [
      "prepare",
      ["launch", "C:\\fixture\\Formicand-0.1.4-win-x64.exe", ["--updated", "/S", "--force-run"]],
      "quit"
    ]
  );
  assert.ok(snapshots.some((value) => value.applying === true));
  await assert.rejects(host.apply(), /正在重新打开/);
  await assert.rejects(host.check({}), /正在重新打开/);
  // An updater error event without a listener would throw out of electron-updater.
  assert.doesNotThrow(() => fake.updater.emit("error", new Error("late failure")));
});

test("a refused installation keeps the downloaded update for a later retry", async (t) => {
  const fake = fakeUpdater();
  const refusal = { refuse: true, fail: true };
  const { host, calls } = await installed(t, {
    get refuse() {
      return refusal.refuse;
    },
    get fail() {
      return refusal.fail;
    },
    host: { platform: "win32", loadUpdater: () => fake.updater }
  });
  await host.check({});
  fake.finish(["C:\\fixture\\installer.exe"]);
  await assert.rejects(host.apply(), /本地服务正在关闭/);
  assert.equal(host.status().phase, "error");
  refusal.fail = false;
  // A running task is a reason to wait: no failure, and the update stays offered.
  assert.equal((await host.apply()).blocked, true);
  assert.equal(host.status().blocked, undefined, "the refusal is told once, not kept");
  assert.equal(host.status().phase, "ready", "the earlier failure gives way to the waiting update");
  assert.equal(host.status().error, undefined);
  assert.equal(host.status().available, true);
  refusal.refuse = false;
  await host.apply();
  assert.deepEqual(
    calls.map((call) => (Array.isArray(call) ? call[0] : call)),
    ["prepare", "recover", "prepare", "recover", "prepare", "launch", "quit"]
  );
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
  assert.deepEqual(
    calls.map((call) => (Array.isArray(call) ? call[0] : call)),
    ["prepare", "launch", "quit"]
  );
});

test("updater failures reach the page as fixed messages without URLs or paths", async (t) => {
  const fake = fakeUpdater();
  const { host } = await installed(t, { host: { platform: "win32", loadUpdater: () => fake.updater } });
  fake.updater.checkForUpdates = async () => {
    throw Object.assign(
      new Error("HttpError 500 https://github.com/x/latest.yml C:\\Users\\person\\AppData"),
      {
        code: "ERR_UPDATER_LATEST_VERSION_NOT_FOUND"
      }
    );
  };
  await assert.rejects(host.check({}), /^Error: 无法检查更新，请稍后重试。$/);
  assert.doesNotMatch(JSON.stringify(host.status()), /https:|AppData/);
  // A release without this platform's update file, such as a macOS-only release, is no update.
  fake.updater.checkForUpdates = async () => {
    throw Object.assign(new Error("Cannot find latest.yml"), { code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" });
  };
  assert.equal((await host.check({})).phase, "up-to-date");
  fake.updater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: { version: "0.1.4" } });
  await host.check({});
  const applying = host.apply();
  await new Promise((resolve) => setImmediate(resolve));
  fake.finish(undefined, new Error("ENOSPC C:\\Users\\person\\AppData\\Local\\formicand-updater"));
  await assert.rejects(applying, /^Error: 更新下载失败，请稍后重试。$/);
  assert.doesNotMatch(JSON.stringify(host.status()), /AppData/);
});

test("an installer that cannot start brings the backend back", async (t) => {
  const fake = fakeUpdater();
  const { host, calls } = await installed(t, {
    launchError: Object.assign(new Error("spawn EACCES C:\\Users\\person"), { code: "EACCES" }),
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
    host: {
      platform: "linux",
      env: {
        APPIMAGE: appImage,
        APPDIR: "/tmp/.mount_old",
        LD_LIBRARY_PATH: "/tmp/.mount_old/usr/lib:/opt/lib",
        HOME: "/home/fixture"
      },
      loadUpdater: () => fake.updater
    }
  });
  assert.equal(host.status().installMethod, "installer");
  await host.check({});
  fake.finish([downloaded]);
  await host.apply();
  assert.equal(await readFile(appImage, "utf8"), "new image");
  assert.equal((await stat(appImage)).mode & 0o777, 0o755);
  const [, launched, quit] = calls;
  assert.equal(calls[0], "prepare");
  assert.equal(quit, "quit");
  assert.equal(launched[1], "/bin/sh");
  assert.deepEqual(launched[2].slice(2), ["formicand-update", "4242", appImage]);
  assert.deepEqual(launched[3], { LD_LIBRARY_PATH: "/opt/lib", HOME: "/home/fixture" });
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

const signedBy = 'identifier "io.github.suntianc.formicand" and certificate leaf = H"' + "a".repeat(40) + '"';
const download = (tag, name) => `https://github.com/fixture-owner/formicand/releases/download/${tag}/${name}`;

/** A Mac App in a writable Applications folder, with a release that publishes its update archive. */
async function macInstall(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "formicand-mac-update-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bundle = join(directory, "Applications", "Formicand.app");
  await mkdir(join(bundle, "Contents/MacOS"), { recursive: true });
  const archive = Buffer.from("fixture update archive");
  const name = "Formicand-0.1.4-mac-arm64.zip";
  const digest = createHash("sha256").update(archive).digest("hex");
  const assets = [
    { name, size: archive.length, browser_download_url: download("v0.1.4", name) },
    { name: name + ".sha256", browser_download_url: download("v0.1.4", name + ".sha256") }
  ];
  const commands = [];
  const fetched = [];
  if (options.before) await options.before({ directory, bundle });
  const run = async (command, args) => {
    commands.push([command, ...args]);
    if (command === "/usr/bin/codesign" && args[0] === "--display")
      return {
        stdout: "",
        stderr: `Executable=${bundle}\n${options.requirement ?? `designated => ${signedBy}`}\n`
      };
    if (command === "/usr/bin/ditto") {
      await mkdir(join(args.at(-1), "Formicand.app/Contents"), { recursive: true });
      return { stdout: "" };
    }
    if (command === "/usr/bin/codesign" && options.foreign) throw new Error("failed to satisfy requirement");
    if (command === "/usr/bin/plutil") return { stdout: (options.bundleVersion ?? "0.1.4") + "\n" };
    if (options.warmFails && command.endsWith("/Contents/MacOS/Formicand")) throw new Error("timed out");
    return { stdout: "" };
  };
  const installation = await installed(t, {
    refuse: options.refuse,
    host: {
      platform: "darwin",
      execPath: join(bundle, "Contents/MacOS/Formicand"),
      run,
      fetchImpl: async (url) => {
        fetched.push(url);
        if (url.startsWith("https://api.github.com/"))
          return Response.json([
            {
              draft: false,
              tag_name: "v0.1.4",
              html_url: page("v0.1.4"),
              assets: options.assets ?? assets,
              body: options.body,
              published_at: "2026-12-08T00:00:00Z"
            }
          ]);
        if (url === download("v0.1.4", name + ".sha256"))
          return new Response(`${options.digest ?? digest}  ${name}\n`);
        if (url === download("v0.1.4", name)) return new Response(archive);
        return new Response("", { status: 404 });
      }
    }
  });
  return { ...installation, bundle, commands, fetched, applications: join(directory, "Applications") };
}

test("a certificate-signed Mac App downloads, checks the new App's signature and swaps after it quits", async (t) => {
  const { host, calls, commands, bundle, userData, applications } = await macInstall(t, {
    body: [
      "## 本版变化 / Changes",
      "",
      "这一版的说明。",
      "- 第一条 [详情](https://example.invalid/1)",
      "- 待填写：还没写的条目",
      "- **第二条**",
      "- 第三条",
      "- 第四条",
      "## 下载 / Downloads",
      "- 不算本版变化"
    ].join("\n")
  });
  assert.equal(host.status().installMethod, "download");
  const found = await host.check({});
  assert.equal(found.installMethod, "installer");
  assert.equal(found.version, "0.1.4");
  assert.deepEqual(found.highlights, ["第一条 详情", "第二条", "第三条"]);
  assert.equal(found.publishedAt, "2026-12-08T00:00:00Z");
  assert.ok(!JSON.stringify(found).includes("https://"));
  await host.apply();
  const [prepare, launched, quit] = calls;
  assert.equal(prepare, "prepare");
  assert.equal(quit, "quit");
  assert.equal(launched[1], "/bin/sh");
  const [, , stage, archive] = launched[2].slice(3);
  assert.deepEqual(launched[2].slice(2, 5), ["formicand-update", "4242", bundle]);
  assert.equal(archive, join(userData, "updates", "Formicand-0.1.4-mac-arm64.zip"));
  assert.deepEqual(launched[2].slice(7), [join(userData, "updates", "mac-update-failed"), "0.1.4", "1"]);
  assert.equal(await readFile(archive, "utf8"), "fixture update archive");
  assert.equal(join(stage, ".."), applications);
  await stat(join(stage, "Formicand.app/Contents"));
  assert.ok(
    commands.some(
      (command) =>
        command[0] === "/usr/bin/codesign" &&
        command.includes(`-R=${signedBy}`) &&
        command.at(-1) === join(stage, "Formicand.app")
    )
  );
  const warmed = commands.findIndex(
    (command) => command[0] === join(stage, "Formicand.app/Contents/MacOS/Formicand")
  );
  assert.deepEqual(commands[warmed]?.slice(1), ["-e", ""], "the new App runs once before the restart");
  assert.ok(warmed > commands.findIndex((command) => command[0] === "/usr/bin/plutil"));
  assert.equal(host.status().updated, true);
});

test("a new Mac App that cannot run ahead of the restart still installs", async (t) => {
  const { host, calls, userData } = await macInstall(t, { warmFails: true });
  await host.check({});
  await host.apply();
  assert.equal(calls.at(-1), "quit");
  assert.equal(host.status().updated, true);
  await assert.rejects(stat(join(userData, "updates", "mac-update-failed")), { code: "ENOENT" });
});

test("a Mac App signed ad hoc, or a release without its archive, opens the release page", async (t) => {
  const adhoc = await macInstall(t, { requirement: '# designated => cdhash H"' + "b".repeat(40) + '"' });
  assert.equal((await adhoc.host.check({})).installMethod, "download");
  await adhoc.host.apply();
  assert.deepEqual(adhoc.calls, [["open", page("v0.1.4")]]);
  await adhoc.host.openPage("notes");
  await adhoc.host.openPage("history");
  await assert.rejects(adhoc.host.openPage("https://example.invalid"), /没有可以打开/);
  assert.deepEqual(adhoc.calls.slice(1), [
    ["open", page("v0.1.4")],
    ["open", "https://github.com/fixture-owner/formicand/releases"]
  ]);

  const missing = await macInstall(t, { assets: [] });
  assert.equal((await missing.host.check({})).installMethod, "download");
});

test("a Mac update signed by another certificate or with the wrong checksum is refused before stopping anything", async (t) => {
  // A failed signature check runs before the backend stops, so there is nothing to recover.
  const failing = await macInstall(t, { foreign: true });
  await failing.host.check({});
  await settled(failing.host);
  assert.equal(failing.host.status().phase, "error");
  assert.match(failing.host.status().error, /没有通过签名校验/);
  assert.deepEqual(failing.calls, []);
  // That version is offered as a download from now on, so it cannot fail in a loop.
  assert.equal(failing.host.status().installMethod, "download");
  assert.equal(await readFile(join(failing.userData, "updates", "mac-update-failed"), "utf8"), "0.1.4\n");
  assert.equal((await failing.host.check({})).installMethod, "download");
  await failing.host.apply();
  assert.deepEqual(failing.calls, [["open", page("v0.1.4")]]);
  assert.deepEqual(
    (await readdir(failing.applications)).filter((name) => name.startsWith(".formicand-update-")),
    []
  );

  const corrupt = await macInstall(t, { digest: "c".repeat(64) });
  await corrupt.host.check({});
  await settled(corrupt.host);
  assert.match(corrupt.host.status().error, /更新下载失败/);
  await assert.rejects(corrupt.host.apply(), /更新下载失败/);
  assert.deepEqual(corrupt.calls, []);

  // A running task refuses the restart; the verified App stays staged for the next restart or quit.
  const refused = await macInstall(t, { refuse: true });
  await refused.host.check({});
  assert.equal((await refused.host.apply()).blocked, true);
  assert.deepEqual(refused.calls, ["prepare", "recover"]);
  assert.equal(refused.host.status().prepared, true);
  assert.equal(
    (await readdir(refused.applications)).filter((name) => name.startsWith(".formicand-update-")).length,
    1
  );
});

test("a Mac App reuses this version's archive, drops older ones and clears interrupted installs", async (t) => {
  const archive = Buffer.from("fixture update archive");
  const { host, fetched, applications, userData } = await macInstall(t, {
    before: async ({ directory }) => {
      await mkdir(join(directory, "Applications", ".formicand-update-old", "Formicand.app"), {
        recursive: true
      });
    }
  });
  const updates = join(userData, "updates");
  await mkdir(updates);
  await writeFile(join(updates, "Formicand-0.1.4-mac-arm64.zip"), archive);
  await writeFile(join(updates, "Formicand-0.1.2-mac-arm64.zip"), "older archive");
  await host.check({});
  await host.apply();
  assert.deepEqual(await readdir(updates), ["Formicand-0.1.4-mac-arm64.zip"]);
  assert.equal(fetched.filter((url) => url.endsWith(".zip")).length, 0);
  assert.deepEqual(
    (await readdir(applications)).filter((name) => name.startsWith(".formicand-update-")).length,
    1,
    "only the new staging folder remains"
  );
});

test("a Mac swap that cannot move the new App in restores the old one and records the version", async (t) => {
  const { macSwapScript } = require("../desktop/mac-release-update.cjs");
  const directory = await mkdtemp(join(tmpdir(), "formicand-mac-swap-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bundle = join(directory, "Formicand.app");
  const stage = join(directory, ".formicand-update-x");
  const archive = join(directory, "update.zip");
  const failure = join(directory, "mac-update-failed");
  await mkdir(bundle);
  await writeFile(join(bundle, "old"), "old");
  await mkdir(stage);
  await writeFile(archive, "zip");
  const script = macSwapScript.replaceAll("/usr/bin/open", "/bin/echo");
  const swap = (relaunch) =>
    spawnSync(
      "/bin/sh",
      ["-c", script, "formicand-update", "999999", bundle, stage, archive, failure, "0.1.4", relaunch],
      { encoding: "utf8" }
    );
  assert.equal(swap("1").stdout.trim(), bundle);
  assert.equal(await readFile(join(bundle, "old"), "utf8"), "old");
  assert.equal(await readFile(failure, "utf8"), "0.1.4\n");
  assert.deepEqual((await readdir(directory)).sort(), ["Formicand.app", "mac-update-failed"]);

  // Installed while quitting, the new App replaces the old one and is not opened.
  await mkdir(join(stage, "Formicand.app"), { recursive: true });
  await writeFile(join(stage, "Formicand.app", "new"), "new");
  await writeFile(archive, "zip");
  const quiet = swap("0");
  assert.equal(quiet.status, 0);
  assert.equal(quiet.stdout, "");
  assert.equal(await readFile(join(bundle, "new"), "utf8"), "new");
  assert.deepEqual((await readdir(directory)).sort(), ["Formicand.app", "mac-update-failed"]);

  // Restarting now opens the new App, then removes the old one.
  await mkdir(join(stage, "Formicand.app"), { recursive: true });
  await writeFile(join(stage, "Formicand.app", "newer"), "newer");
  await writeFile(archive, "zip");
  const restart = swap("1");
  assert.equal(restart.status, 0);
  assert.equal(restart.stdout.trim(), bundle);
  assert.equal(await readFile(join(bundle, "newer"), "utf8"), "newer");
  assert.deepEqual((await readdir(directory)).sort(), ["Formicand.app", "mac-update-failed"]);
});

test("with automatic downloads off, an update waits for the person and installs when Formicand quits", async (t) => {
  const fake = fakeUpdater();
  const { host, calls, userData } = await installed(t, {
    host: { platform: "win32", loadUpdater: () => fake.updater }
  });
  assert.deepEqual(host.status().preferences, { autoCheck: true, autoDownload: true, skipped: undefined });
  await host.setPreferences({ autoDownload: false });
  const found = await host.check({});
  assert.equal(found.phase, "available");
  assert.equal(found.preferences.autoDownload, false);
  assert.deepEqual(fake.calls, ["check"]);
  assert.equal(await host.installOnQuit(), false, "nothing prepared, nothing installs");

  const downloading = host.download();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(host.status().step, "download");
  fake.finish(["C:\\fixture\\installer.exe"]);
  const ready = await downloading;
  assert.equal(ready.phase, "ready");
  assert.equal(ready.prepared, true);
  assert.equal(ready.updated, false);
  assert.deepEqual(calls, [], "preparing stops nothing");

  assert.equal(await host.installOnQuit(), true);
  assert.deepEqual(
    calls.map((call) => (Array.isArray(call) ? call.slice(0, 3) : call)),
    ["prepare", ["launch", "C:\\fixture\\installer.exe", ["--updated", "/S"]]]
  );
  assert.equal(host.status().needsRelaunch, false);
  assert.equal(await host.installOnQuit(), false);
  assert.deepEqual(JSON.parse(await readFile(join(userData, "updates", "preferences.json"), "utf8")), {
    autoCheck: true,
    autoDownload: false
  });
});

test("a refused install while quitting keeps the prepared update and brings nothing down", async (t) => {
  const fake = fakeUpdater();
  const { host, calls } = await installed(t, {
    refuse: true,
    host: { platform: "win32", loadUpdater: () => fake.updater }
  });
  await host.check({});
  fake.finish(["C:\\fixture\\installer.exe"]);
  await settled(host);
  assert.equal(host.status().prepared, true);
  assert.equal(await host.installOnQuit(), false);
  assert.deepEqual(calls, ["prepare", "recover"]);
  assert.equal(host.status().prepared, true);
});

test("a skipped release is not downloaded until the reminder is restored", async (t) => {
  const fake = fakeUpdater();
  const { host } = await installed(t, { host: { platform: "win32", loadUpdater: () => fake.updater } });
  await host.setPreferences({ skipped: "0.1.4" });
  assert.equal((await host.check({})).phase, "available");
  assert.deepEqual(fake.calls, ["check"]);
  const restored = await host.setPreferences({ skipped: null });
  assert.equal(restored.preferences.skipped, undefined);
  assert.deepEqual(fake.calls, ["check", "download"]);
  await assert.rejects(host.setPreferences({ skipped: "../0.1.4" }), /版本格式不正确/);
  await assert.rejects(host.setPreferences({ autoCheck: "yes" }), /格式不正确/);
  await assert.rejects(host.setPreferences({ channel: "beta" }), /不接受这个字段/);
});

test("release notes keep up to three plain changes", () => {
  assert.deepEqual(releaseHighlights(undefined), []);
  assert.deepEqual(releaseHighlights("## 下载\n- 不是变化"), []);
  assert.deepEqual(releaseHighlights(`## 本版变化\n- ${"长".repeat(130)}`), [`${"长".repeat(119)}…`]);
});

test("unreadable update preferences fall back to the defaults and are rewritten on the next change", async (t) => {
  const { loadUpdatePreferences } = require("../desktop/update-preferences.cjs");
  const userData = await mkdtemp(join(tmpdir(), "formicand-update-preferences-"));
  t.after(() => rm(userData, { recursive: true, force: true }));
  await mkdir(join(userData, "updates"));
  const file = join(userData, "updates", "preferences.json");
  await writeFile(file, "{not json");
  const preferences = await loadUpdatePreferences(userData);
  assert.deepEqual(preferences.view(), { autoCheck: true, autoDownload: true, skipped: undefined });
  await preferences.save({ autoCheck: false, skipped: "0.1.4" });
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
    autoCheck: false,
    autoDownload: true,
    skipped: "0.1.4"
  });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual((await loadUpdatePreferences(userData)).view(), {
    autoCheck: false,
    autoDownload: true,
    skipped: "0.1.4"
  });
});

test("a version skipped after it downloaded is not installed on quit, and manual checks respect automatic checks off", async (t) => {
  const fake = fakeUpdater();
  const { host, calls } = await installed(t, {
    host: { platform: "win32", loadUpdater: () => fake.updater }
  });
  await host.check({});
  fake.finish(["C:\\fixture\\installer.exe"]);
  await settled(host);
  assert.equal(host.status().prepared, true);
  await host.setPreferences({ skipped: "0.1.4" });
  assert.equal(await host.installOnQuit(), false);
  assert.deepEqual(calls, []);

  const quiet = fakeUpdater();
  const off = await installed(t, { host: { platform: "win32", loadUpdater: () => quiet.updater } });
  await off.host.setPreferences({ autoCheck: false });
  assert.equal((await off.host.check({})).phase, "available");
  assert.deepEqual(quiet.calls, ["check"]);
});

/** An installed Windows build whose runtime matches the release, with that release's code already unpacked. */
async function windowsCodeRelease(t, { failed = false } = {}) {
  const { profileKey } = require("../desktop/windows-release-state.cjs");
  const runtime = "a".repeat(64);
  const digest = createHash("sha512").update("code").digest("base64");
  const formicandCode = { format: 1, name: "Formicand-0.1.4-win-x64-code.cab", digest, size: 10, runtime };
  const updater = new EventEmitter();
  const updaterCalls = [];
  updater.checkForUpdates = async () => {
    updaterCalls.push("check");
    return { isUpdateAvailable: true, updateInfo: { version: "0.1.4", formicandCode } };
  };
  updater.downloadUpdate = async () => {
    updaterCalls.push("download");
    return ["C:\\fixture\\installer.exe"];
  };
  const relaunches = [];
  const bin = await mkdtemp(join(tmpdir(), "formicand-windows-code-"));
  t.after(() => rm(bin, { recursive: true, force: true }));
  const base = join(bin, "resources", "app");
  const installation = await installed(t, {
    host: {
      platform: "win32",
      loadUpdater: () => updater,
      execPath: join(bin, "Formicand.exe"),
      relaunch: () => relaunches.push("relaunch")
    }
  });
  const key = profileKey(installation.userData);
  const id = createHash("sha256")
    .update(key + digest)
    .digest("hex")
    .slice(0, 32);
  await mkdir(join(base, ".versions", id), { recursive: true });
  await writeFile(join(base, "package.json"), JSON.stringify({ version: "0.1.3" }));
  await writeFile(join(base, "windows-runtime.json"), JSON.stringify({ format: 1, runtime, native: [] }));
  await writeFile(join(base, ".versions", id, "staged.json"), JSON.stringify({ digest, version: "0.1.4" }));
  if (failed) await writeFile(join(base, ".versions", `${id}.failed`), "1");
  const pointer = async () => JSON.parse(await readFile(join(base, ".versions", `${key}.json`), "utf8"));
  return { ...installation, id, updaterCalls, relaunches, pointer };
}

test("a compatible Windows release switches only the application code and restarts into it", async (t) => {
  const { host, calls, id, updaterCalls, relaunches, pointer } = await windowsCodeRelease(t);
  const found = await host.check({});
  assert.equal(found.installMethod, "installer");
  await settled(host);
  assert.equal(host.status().prepared, true);
  assert.deepEqual(updaterCalls, ["check"], "the full installer is not downloaded");

  await host.apply();
  assert.deepEqual(calls, ["prepare", "quit"]);
  assert.deepEqual(relaunches, ["relaunch"]);
  const activated = await pointer();
  assert.equal(activated.version, "0.1.4");
  assert.deepEqual(activated.formicandCode, { id, previous: { version: "0.1.3" } });
});

test("a Windows code update chosen for later switches at quit without restarting", async (t) => {
  const { host, calls, relaunches, pointer } = await windowsCodeRelease(t);
  await host.check({});
  await settled(host);
  assert.equal(await host.installOnQuit(), true);
  assert.deepEqual(calls, ["prepare"]);
  assert.deepEqual(relaunches, []);
  assert.equal((await pointer()).version, "0.1.4");
  assert.equal(host.status().needsRelaunch, false);
});

test("Windows application code that rolled back is offered as a download", async (t) => {
  const { host, calls, updaterCalls, relaunches } = await windowsCodeRelease(t, { failed: true });
  const found = await host.check({});
  assert.equal(found.installMethod, "download");
  await host.apply();
  assert.deepEqual(calls, [["open", page("v0.1.4")]]);
  assert.deepEqual(updaterCalls, ["check"]);
  assert.deepEqual(relaunches, []);
});
