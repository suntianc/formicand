import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export function installedChromium(bundled: string) {
  if (process.platform !== "win32" || existsSync(bundled)) return bundled;
  const roots = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA];
  for (const relativePath of [
    "Microsoft/Edge/Application/msedge.exe",
    "Google/Chrome/Application/chrome.exe"
  ]) {
    for (const root of roots) {
      if (!root || !isAbsolute(root)) continue;
      const path = join(root, relativePath);
      if (existsSync(path)) return path;
    }
  }
  return bundled;
}
