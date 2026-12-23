import { mkdir, cp } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import installer from "../../desktop/browser-handoff.cjs";

export async function launchHandoffBrowser(home, data, options = {}) {
  const support = join(home, "Library", "Application Support");
  await installer.installBrowserHandoff({
    home,
    appRoot: resolve("."),
    executable: process.execPath,
    brands: ["Chromium", "Google/Chrome", "Google/Chrome for Testing"]
  });
  await mkdir(join(data, "NativeMessagingHosts"), { recursive: true });
  await cp(join(support, "Chromium/NativeMessagingHosts"), join(data, "NativeMessagingHosts"), {
    recursive: true
  });
  const ext = resolve("browser-extension");
  return chromium.launchPersistentContext(data, {
    headless: true,
    ...options,
    executablePath: chromium.executablePath(),
    env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home },
    args: ["--disable-extensions-except=" + ext, "--load-extension=" + ext]
  });
}
