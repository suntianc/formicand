import { join } from "node:path";
import { homedir } from "node:os";

/** macOS: the native messaging host lists the receivers that Tasks and the personal Agent publish here. */
export function browserHandoffDirectory() {
  if (process.platform === "darwin")
    return join(homedir(), "Library", "Application Support", "Formicand", "BrowserHandoff", "receivers");
  return undefined;
}

export const supportsWindowsBrowserHandoff = process.platform === "win32";

/** The per-user native messaging host is shared by the user's Edge and Chrome installations. */
export function windowsBrowserHandoffHome(): string | undefined {
  const root = process.env.LOCALAPPDATA;
  return supportsWindowsBrowserHandoff && root ? join(root, "Formicand", "BrowserHandoff") : undefined;
}
