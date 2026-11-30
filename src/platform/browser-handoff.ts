import { MacCursorProcess } from "../gui/macos-cursor-process.js";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { homedir } from "node:os";
export function browserHandoffDirectory() {
  if (process.platform === "darwin")
    return join(homedir(), "Library", "Application Support", "Formicand", "BrowserHandoff", "receivers");
  return undefined;
}

export function createBrowserCursor() {
  if (process.platform === "darwin")
    return new MacCursorProcess(fileURLToPath(new URL("../gui/formicand-computer-use", import.meta.url)));
}
