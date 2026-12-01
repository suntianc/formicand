import { getShellConfig } from "@earendil-works/pi-coding-agent";
import { platformShellTools } from "../../dist/src/platform/shell-tools.js";

/** The tool list with this machine's shell tools; see platformShellTools. */
export function shellTools(tools: readonly string[]): string[] {
  return platformShellTools(tools, bashFound);
}

function bashFound(): boolean {
  try {
    getShellConfig();
    return true;
    // eslint-disable-next-line no-restricted-syntax -- Windows 上找不到 bash 时 Pi 抛错，结论就是只给 PowerShell 工具
  } catch {
    return false;
  }
}
