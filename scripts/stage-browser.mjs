import { execFileSync } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { access, cp, readFile, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";

// A package carries only the headless engine matching its locked Playwright.
// The build machine may share an explicit Playwright cache with its test job.
export async function stageBrowser(destination, root = process.cwd(), { server = false } = {}) {
  const require = createRequire(join(root, "package.json"));
  const core = dirname(require.resolve("playwright-core/package.json"));
  const { browsers } = JSON.parse(await readFile(join(core, "browsers.json"), "utf8"));
  const shell = browsers.find((b) => b.name === "chromium-headless-shell");
  if (!shell?.revision || !shell.browserVersion) throw new Error("缺少 Playwright 无头浏览器版本");
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH;
  const store = cache && isAbsolute(cache) ? cache : join(root, ".tmp", "playwright");
  const directory = join(store, "chromium_headless_shell-" + shell.revision);
  if (!existsSync(join(directory, "INSTALLATION_COMPLETE"))) {
    execFileSync(process.execPath, [join(core, "cli.js"), "install", "chromium-headless-shell"], {
      stdio: "inherit",
      env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: store }
    });
  }
  const folder = (await readdir(directory)).find((name) => name.startsWith("chrome-headless-shell-"));
  if (!folder) throw new Error("缺少无头浏览器目录");
  const source = join(directory, folder);
  const binary = process.platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell";
  await access(join(source, binary), constants.X_OK);
  await access(join(source, "LICENSE.headless_shell"));
  await rm(destination, { recursive: true, force: true });
  if (server && process.platform === "linux") {
    const { stageServerBrowser } = await import("./linux-browser/stage.mjs");
    return stageServerBrowser(
      destination,
      root,
      shell.browserVersion,
      join(source, "LICENSE.headless_shell")
    );
  }
  await cp(source, destination, { recursive: true, verbatimSymlinks: true });
}

// electron-builder copies this directory before signing the application.
export default async function prepareBrowser({ packager }) {
  const root = resolve(packager.projectDir);
  await stageBrowser(join(root, ".tmp", "bundled-browser"), root);
}
