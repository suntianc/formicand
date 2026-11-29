import { join } from "node:path";

export const supportsWindowsBrowserHandoff = process.platform === "win32";

/** The per-user native messaging host is shared by the user's Edge and Chrome installations. */
export function windowsBrowserHandoffHome(): string | undefined {
  const root = process.env.LOCALAPPDATA;
  return supportsWindowsBrowserHandoff && root ? join(root, "Formicand", "BrowserHandoff") : undefined;
}
