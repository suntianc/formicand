import assert from "node:assert/strict";
import { dashboardWindow, quitDesktop } from "../e2e/desktop-runtime-helper.js";
import { execFile } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { _electron as electron, expect } from "@playwright/test";
import { desktopSmokeEnvironment } from "./desktop-smoke-env.mjs";
import { stopNativeBackend } from "../test/native-backend-fixture.mjs";

const layouts = {
  darwin: ["mac-arm64/Formicand.app", "Contents/MacOS/Formicand", "Contents/Resources/app"],
  win32: ["win-unpacked", "Formicand.exe", "resources/app"],
  linux: ["linux-unpacked", "formicand", "resources/app"]
};

export async function runPackagedSmoke() {
  const layout = layouts[process.platform];
  if (!layout) throw new Error(`Unsupported desktop smoke platform: ${process.platform}`);
  const [directory, executable, application] = layout;
  const candidate = resolve(process.env.FORMICAND_DESKTOP_APP || join(".tmp/release", directory));
  const executablePath = join(candidate, executable);
  const appRoot = await realpath(join(candidate, application));
  const manifest = JSON.parse(await readFile(join(appRoot, "package.json"), "utf8"));
  assert.deepEqual(manifest.formicandDesktopTarget, { platform: process.platform, arch: process.arch });
  const helpers = (await readdir(join(appRoot, "dist/src/gui"))).filter((name) =>
    name.startsWith("formicand-computer-use")
  );
  const expectedHelpers = {
    darwin: ["formicand-computer-use", "formicand-computer-use-cua"],
    win32: ["formicand-computer-use.exe", "formicand-computer-use-cua"],
    linux: []
  };
  assert.deepEqual(helpers.sort(), expectedHelpers[process.platform].sort());
  if (process.platform === "darwin") {
    const cuaRoot = join(appRoot, "dist/src/gui/formicand-computer-use-cua");
    assert.deepEqual(await readdir(cuaRoot), ["cua-driver"]);
    assert.match(
      (await promisify(execFile)(join(cuaRoot, "cua-driver"), ["--version"], { timeout: 5000 })).stdout,
      /0\.69\.0/
    );
    for (const notice of ["LICENSE.md", "THIRD_PARTY_NOTICES.md"])
      assert.match(await readFile(join(appRoot, "../licenses/cua-driver", notice), "utf8"), /MIT License/);
  }
  if (process.platform === "win32") {
    await access(join(appRoot, "dist/desktop/motion.node"));
    const cuaRoot = join(appRoot, "dist/src/gui/formicand-computer-use-cua");
    assert.deepEqual((await readdir(cuaRoot)).sort(), ["cua-driver-uia.exe", "cua-driver.exe"]);
    assert.match(
      (await promisify(execFile)(join(cuaRoot, "cua-driver.exe"), ["--version"], { windowsHide: true }))
        .stdout,
      /0\.69\.0/
    );
    for (const notice of ["LICENSE.md", "THIRD_PARTY_NOTICES.md"])
      assert.match(await readFile(join(appRoot, "../licenses/cua-driver", notice), "utf8"), /MIT License/);
    const { stdout } = await promisify(execFile)(
      join(appRoot, "dist/src/gui/formicand-computer-use.exe"),
      ["--probe"],
      {
        timeout: 5000,
        windowsHide: true
      }
    );
    assert.match(stdout.trim(), /^(?:true|false|unavailable|desktop_unavailable)$/);
  }
  const { version } = JSON.parse(await readFile("package.json", "utf8"));
  const root = await mkdtemp(join(tmpdir(), "formicand-dir-smoke-"));
  const data = join(root, "data");
  const project = join(root, "project");
  const env = desktopSmokeEnvironment({ data });
  let native;
  try {
    await mkdir(project);
    await writeFile(join(project, "package-probe.txt"), "formicand native search marker");
    // Use the packaged Electron ABI and resolve FFF relative to the packaged application.
    await promisify(execFile)(
      executablePath,
      [join(import.meta.dirname, "smoke-packaged-search.mjs"), appRoot, project],
      {
        cwd: project,
        env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
        timeout: 45000
      }
    );
    let firstBackend;
    for (const attempt of [1, 2]) {
      const start = performance.now();
      native = await electron.launch({
        executablePath,
        env,
        args: process.platform === "darwin" ? ["--use-mock-keychain"] : [],
        timeout: 90000
      });
      const identity = await native.evaluate(({ app }) => ({
        packaged: app.isPackaged,
        version: app.getVersion(),
        path: app.getAppPath()
      }));
      assert.equal(identity.packaged, true);
      assert.equal(identity.version, version);
      assert.equal(await realpath(identity.path), appRoot);
      const page = await dashboardWindow(native);
      await expect(page.locator("#composer-input")).toBeAttached({ timeout: 90000 });
      let backend;
      await expect
        .poll(
          async () => {
            const result = await page.evaluate(async () => {
              const response = await fetch("/api/backend", {
                headers: { "x-formicand-desktop-nonce": window.formicandDesktop.transportNonce }
              });
              if (!response.ok) return { status: response.status };
              const { backendId, pid } = await response.json();
              return {
                status: response.status,
                backend: { backendId, pid, displayedVersion: window.formicandDesktop.version }
              };
            });
            backend = result.backend;
            return result.status;
          },
          { timeout: 90000 }
        )
        .toBe(200);
      assert.ok(backend.backendId && Number.isInteger(backend.pid));
      assert.equal(backend.displayedVersion, version);
      if (process.platform === "win32") {
        await expect
          .poll(() =>
            page.evaluate(async () => {
              const response = await fetch("/api/computer/access", {
                headers: { "x-formicand-desktop-nonce": window.formicandDesktop.transportNonce }
              });
              const access = await response.json();
              return access.connected === true;
            })
          )
          .toBe(true);
        await expect(page.locator(".computer-setting")).toBeHidden();
        await expect(page.locator(".computer-window-bar")).toBeHidden();
      }
      if (process.platform === "win32" && attempt === 1) {
        const computer = await page.evaluate(async () => {
          const response = await fetch("/api/computer/status", {
            headers: { "x-formicand-desktop-nonce": window.formicandDesktop.transportNonce }
          });
          if (!response.ok) throw new Error("Packaged computer status failed");
          return response.json();
        });
        assert.deepEqual(computer.windows, []);
        assert.ok(
          computer.available ||
            ["无法确认执行主机处于已解锁的交互桌面", "执行主机不支持 Windows 图形捕获"].includes(
              computer.reason
            ),
          computer.reason
        );
        assert.equal(await page.evaluate(() => window.formicandDesktop.capabilities.tray), true);
        assert.ok(
          await native.evaluate(async ({ app }) => !(await app.getFileIcon(process.execPath)).isEmpty())
        );
        const window = await native.browserWindow(page);
        await window.evaluate((win) => {
          win.show();
          win.close();
        });
        await expect.poll(() => window.evaluate((win) => win.isVisible())).toBe(false);
        console.log("Windows packaged icon loaded and closing the window kept the tray client alive.");
      }
      if (attempt === 1) firstBackend = backend;
      else assert.deepEqual(backend, firstBackend);
      console.log(
        JSON.stringify({
          platform: process.platform,
          arch: process.arch,
          attempt,
          version,
          backendReadyMs: Math.round(performance.now() - start)
        })
      );
      await quitDesktop(native);
      native = undefined;
    }
    assert.equal(firstBackend.displayedVersion, version, "Version exposed by the installed app");
    console.log(
      "Packaged desktop smoke passed: FFF filename/content search, version, backend connection and reconnect."
    );
  } finally {
    try {
      await quitDesktop(native);
    } finally {
      await stopNativeBackend(data);
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}
