import { isAbsolute, resolve } from "node:path";
import { containsFilePath } from "../kit/file-path.js";
import { resolveFileTarget } from "../tools/file-path.js";
import { writeTargets } from "../tools/protected-call.js";
import type { LocalControls } from "./controls.js";

export function shell(command: string) {
  const wrapper =
    /^(?:\S*[/\\])?(?:zsh|bash|sh|dash|fish|pwsh|powershell)(?:\.exe)?\s+-(?:[il]*c|Command)\s+(['"])([\s\S]*)\1$/i.exec(
      command.trim()
    );
  return wrapper ? wrapper[2].replaceAll("'\\''", "'") : command;
}

/** Check every destination against the same checkout and protected-path
 * policy for command and patch approvals from Codex and agy. */
export function writeApproval(
  controls: LocalControls,
  cwd: string,
  config: { full: boolean; edit: boolean; roots: string[] }
) {
  return async function allowed(
    name: string,
    input: { command: string } | { path: string },
    id: string,
    base = cwd
  ) {
    if (name !== "bash" && name !== "powershell" && !config.edit) {
      await controls.denyFileTool(name, input, id);
      return false;
    }
    if (config.full) return true;
    if (await controls.deny(name, input, id, base)) return false;
    for (const target of writeTargets(name, input)) {
      if (target.unresolved && !isAbsolute(target.path)) {
        await controls.refuse(name, id, {
          path: target.path,
          pattern: "unresolved target",
          reason: "Cannot verify the write location after a directory change."
        });
        return false;
      }
      const place = await resolveFileTarget(resolve(base, target.directory ?? "", target.path));
      if (!config.roots.some((root) => containsFilePath(root, place))) {
        await controls.refuse(name, id, {
          path: target.path,
          pattern: "workspace",
          reason: "Write outside the work area."
        });
        return false;
      }
    }
    return true;
  };
}
