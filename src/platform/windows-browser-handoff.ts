import { join } from "node:path";

/** The per-user native messaging host is shared by the user's Edge and Chrome installations. */
export function windowsBrowserHandoffHome(): string | undefined {
  const root = process.env.LOCALAPPDATA;
  return process.platform === "win32" && root ? join(root, "Formicand", "BrowserHandoff") : undefined;
}
