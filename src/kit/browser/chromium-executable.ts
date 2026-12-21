import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

// Resolve beside the actual installed dependencies. The active Windows code
// may be in an update archive while the signed runtime stays in the install.
export function bundledChromium() {
  const core = dirname(fileURLToPath(import.meta.resolve("playwright-core/package.json")));
  const binary = process.platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell";
  return join(core, "..", "..", "chromium", binary);
}

// Only the Linux server build carries private libraries and its own font
// configuration. Never change the Agent's environment or a supplied browser.
export function chromiumEnvironment(executablePath: string) {
  if (process.platform !== "linux" || executablePath !== bundledChromium()) return undefined;
  const directory = dirname(executablePath);
  const fonts = join(directory, "fonts.conf");
  if (!existsSync(fonts)) return undefined;
  return { ...process.env, LD_LIBRARY_PATH: join(directory, "lib"), FONTCONFIG_FILE: fonts };
}

export function installedChromium(cached: string, headless = true) {
  if (headless) {
    const bundled = bundledChromium();
    if (existsSync(bundled)) return bundled;
  }
  if (existsSync(cached)) return cached;
  if (process.platform === "win32") {
    const roots = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA];
    for (const relative of [
      "Microsoft/Edge/Application/msedge.exe",
      "Google/Chrome/Application/chrome.exe"
    ]) {
      for (const root of roots) {
        if (!root || !isAbsolute(root)) continue;
        const path = join(root, relative);
        if (existsSync(path)) return path;
      }
    }
  }
  if (process.platform === "darwin") {
    for (const name of ["Google Chrome", "Microsoft Edge", "Chromium"]) {
      for (const base of ["/Applications", join(homedir(), "Applications")]) {
        const path = join(base, name + ".app/Contents/MacOS", name);
        if (existsSync(path)) return path;
      }
    }
  }
  if (process.platform === "linux") {
    for (const path of [
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
      "/snap/bin/chromium"
    ]) {
      if (existsSync(path)) return path;
    }
  }
  return cached;
}
