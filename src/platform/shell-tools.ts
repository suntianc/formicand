/**
 * The shell tools an Agent is given on this platform.
 *
 * Pi ships `bash` and, on Windows, a separate `powershell` tool, but only
 * activates `bash` by default. A Windows machine without Git Bash then has no
 * working shell, and the Agent asks the user to install Git to create a
 * folder. On Windows the PowerShell tool joins wherever `bash` is granted, and
 * `bash` stays only when a bash executable was found.
 */
export function platformShellTools(
  tools: readonly string[],
  bashFound: () => boolean,
  platform: NodeJS.Platform = process.platform
): string[] {
  if (platform !== "win32" || !tools.includes("bash")) return [...tools];
  const bashAvailable = bashFound();
  const result: string[] = [];
  for (const tool of tools) {
    if (tool === "powershell") continue;
    if (tool !== "bash") result.push(tool);
    else {
      if (bashAvailable) result.push("bash");
      result.push("powershell");
    }
  }
  return result;
}
