import { access } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable } from "./executable.js";

/** Where Tailscale's installers put its command when it is not on PATH. */
function installedCommand(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | undefined {
  if (platform === "darwin") return "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
  if (platform === "win32")
    return join(env.ProgramFiles ?? "C:\\Program Files", "Tailscale", "tailscale.exe");
  return undefined;
}

/** The command of the Tailscale installed here, or undefined. */
export async function tailscaleCommand(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): Promise<string | undefined> {
  const onPath = await findExecutable(platform === "win32" ? "tailscale.exe" : "tailscale", env);
  if (onPath) return onPath;
  const installed = installedCommand(platform, env);
  if (!installed) return undefined;
  try {
    await access(installed);
    return installed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
