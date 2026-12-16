// Run against two native Windows distribution builds with different application versions.
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import state from "../desktop/windows-release-state.cjs";
import { createReadStream } from "node:fs";
import { cp, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { chromium, expect } from "@playwright/test";
import { load } from "js-yaml";
import { desktopSmokeEnvironment } from "./desktop-smoke-env.mjs";
import { checkPackagedAgent } from "./packaged-smoke.mjs";
import { stopNativeBackend } from "../test/native-backend-fixture.mjs";

const [baseDir, nextDir, mode] = process.argv.slice(2);
if (process.platform !== "win32" || !baseDir || !nextDir || (mode && mode !== "--rollback"))
  throw new Error(
    "Usage on Windows: node scripts/windows-code-update-smoke.mjs <base dist> <new dist> [--rollback]"
  );
const root = await mkdtemp(join(tmpdir(), "fc-code-"));
const data = join(root, "data"),
  // Keep a non-ASCII install path: expand.exe can lose characters in absolute arguments.
  install = join(root, "Formicand 更新"),
  exe = join(install, "Formicand.exe");
const env = desktopSmokeEnvironment({ data });
const otherData = join(root, "second-profile");
const feed = await readFile(join(nextDir, "latest.yml"));
const { formicandCode: code, version } = load(feed.toString());
const gets = [],
  clients = [];
let bytes = 0,
  firstCheck;
const server = createServer((request, response) => {
  const pathname = new URL(request.url, "http://localhost").pathname;
  gets.push(pathname);
  firstCheck ??= performance.now();
  if (pathname === "/latest.yml" || pathname === "/beta.yml") return response.end(feed);
  if (pathname !== "/" + code.name) return response.writeHead(404).end();
  response.setHeader("Content-Length", code.size);
  const stream = createReadStream(join(nextDir, code.name));
  stream.on("data", (chunk) => {
    bytes += chunk.length;
  });
  stream.pipe(response);
});
async function listen(server) {
  await new Promise((done, fail) => server.once("error", fail).listen(0, "127.0.0.1", done));
  return server.address().port;
}
async function checkUpdates(page) {
  await expect
    .poll(async () => !(await page.evaluate(() => window.formicandDesktop.updateStatus())).busy, {
      timeout: 180_000
    })
    .toBe(true);
  return page.evaluate(() => window.formicandDesktop.checkUpdates());
}
async function connect(port, expected) {
  const address = "http://127.0.0.1:" + port;
  let browser, page;
  await expect
    .poll(
      async () => {
        try {
          if (!browser?.isConnected()) {
            browser = await chromium.connectOverCDP(address, { timeout: 1500 });
            clients.push(browser);
          }
          for (const candidate of browser.contexts()[0].pages()) {
            if (!candidate.url().startsWith("http://127.0.0.1:")) continue;
            const usable = await candidate.evaluate(async (version) => {
              const host = window.formicandDesktop;
              const input = document.querySelector("#composer-input");
              if (host?.version !== version || !input || input.readOnly) return false;
              return (
                await fetch("/api/backend", { headers: { "x-formicand-desktop-nonce": host.transportNonce } })
              ).ok;
            }, expected);
            if (usable) {
              page = candidate;
              return true;
            }
          }
        } catch (error) {
          // The CDP port is briefly absent during relaunch and old execution contexts disappear.
          if (!/connect|closed|destroyed|detached|fetch|context|target|navigation/i.test(error.message))
            throw error;
        }
        return false;
      },
      { timeout: mode ? 180_000 : 90_000, intervals: [100, 200] }
    )
    .toBe(true);
  return page;
}
const app = join(install, "resources/app");
const key = state.profileKey(data);
const manifest = () => state.readManifest(app, key);
let diagnostics = "";
async function launchProfile(home) {
  const portProbe = createServer();
  const port = await listen(portProbe);
  await new Promise((done) => portProbe.close(done));
  await mkdir(home);
  const child = spawn(exe, ["--remote-debugging-port=" + port], {
    env: desktopSmokeEnvironment({ data: home }),
    cwd: root,
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"]
  });
  child.stderr.on("data", (chunk) => {
    diagnostics = (diagnostics + chunk).slice(-8000);
  });
  await new Promise((done, fail) => child.once("error", fail).once("spawn", done));
  return port;
}
try {
  const feedPort = await listen(server);
  assert.notEqual(resolve(baseDir), resolve(nextDir));
  await cp(join(baseDir, "win-unpacked"), install, { recursive: true });
  const old = (await manifest()).version;
  assert.notEqual(old, version);
  const runtime = JSON.parse(await readFile(join(app, "windows-runtime.json"), "utf8"));
  assert.equal(code.runtime, runtime.runtime, "Builds require different runtimes");
  await writeFile(
    join(install, "resources/app-update.yml"),
    `provider: generic\nurl: http://127.0.0.1:${feedPort}/\nupdaterCacheDirName: ${root.split(/[\\/]/).pop()}\n`
  );
  const port = await launchProfile(data);
  const page = await connect(port, old);
  const result = await checkUpdates(page);
  assert.equal(result.available, true, JSON.stringify(result));
  // A check only finds the release; this waits for the download, shared with a background one already running.
  const ready = await page.evaluate(() => window.formicandDesktop.downloadUpdate());
  assert.equal(ready.prepared, true, JSON.stringify(ready));
  assert.deepEqual(
    gets.filter((p) => !p.endsWith(".yml")),
    ["/" + code.name],
    diagnostics
  );
  assert.equal(bytes, code.size);
  const id = createHash("sha256")
    .update(key + code.digest)
    .digest("hex")
    .slice(0, 32);
  const staged = join(app, ".versions", id);
  assert.equal(JSON.parse(await readFile(join(staged, "package.json"))).version, version);
  assert.deepEqual(
    (await readdir(join(app, ".versions"))).filter((name) => name.startsWith(".stage-")),
    [],
    "Update left temporary files in the installation"
  );
  console.log(
    "Background preparation",
    Math.round(performance.now() - firstCheck),
    "ms;",
    bytes,
    "bytes;",
    old,
    "->",
    version
  );
  if (mode)
    await writeFile(
      join(staged, "web/index.html"),
      "<!doctype html><title>Unusable candidate fixture</title>"
    );
  const start = performance.now();
  await page.evaluate(() => window.formicandDesktop.applyUpdate());
  const switched = performance.now();
  await expect.poll(async () => (await manifest()).version).toBe(version);
  if (mode) {
    const other = await launchProfile(otherData);
    await connect(other, old);
    assert.equal(manifest().version, version, "Another data directory interrupted the trial");
    console.log("Second profile remained usable on", old, "during the first profile's trial");
    await expect.poll(async () => (await manifest()).version, { timeout: 140000 }).toBe(old);
  }
  const active = await connect(port, mode ? old : version);
  if (!mode)
    await expect
      .poll(async () => (await manifest()).formicandCode?.previous, { timeout: 30_000 })
      .toBeUndefined();
  const elapsed = performance.now() - start;
  if (!mode) {
    const status = await active.evaluate(async () =>
      (
        await fetch("/api/computer/status", {
          headers: { "x-formicand-desktop-nonce": window.formicandDesktop.transportNonce }
        })
      ).json()
    );
    assert.ok(
      status.available ||
        ["无法确认执行主机处于已解锁的交互桌面", "执行主机不支持 Windows 图形捕获"].includes(status.reason),
      status.reason
    );
  } else {
    const rejected = await checkUpdates(active);
    assert.equal(rejected.installMethod, "download");
    assert.ok((await readdir(join(app, ".versions"))).includes(id + ".failed"));
  }
  console.log(
    mode ? "Rollback to usable previous desktop" : "Apply to usable new desktop",
    Math.round(elapsed),
    "ms; saved, stopped and switched in",
    Math.round(switched - start),
    "ms"
  );
  if (!mode) {
    const project = join(root, "project");
    await mkdir(project);
    await checkPackagedAgent(active, project);
  }
} catch (error) {
  console.error("Update fixture requests", gets, "bytes", bytes);
  const fallback = diagnostics.split("\n").findLast((line) => line.includes("改用完整安装包"));
  if (fallback) console.error(fallback);
  throw error;
} finally {
  for (const client of clients) await client.close();
  await new Promise((done) => server.close(done));
  try {
    await stopNativeBackend(data);
    if (mode) await stopNativeBackend(otherData);
    await promisify(execFile)(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process -Filter \"Name='Formicand.exe'\" | Where-Object { $_.ExecutablePath -eq $env:FORMICAND_FIXTURE_EXE } | ForEach-Object { Stop-Process -Id $_.ProcessId -ErrorAction SilentlyContinue }"
      ],
      { windowsHide: true, env: { ...env, FORMICAND_FIXTURE_EXE: exe } }
    );
  } finally {
    await delay(300);
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 });
    await rm(join(process.env.LOCALAPPDATA, basename(root)), { recursive: true, force: true, maxRetries: 5 });
  }
}
