import { join } from "node:path";
import { homedir } from "node:os";
export function browserHandoffDirectory() {
  if (process.platform === "darwin")
    return join(homedir(), "Library", "Application Support", "Formicand", "BrowserHandoff", "receivers");
  return undefined;
}
