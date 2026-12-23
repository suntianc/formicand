import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { findExecutable } from "../src/kit/executable.js";

/** Where Tailscale's installers put its command when it is not on PATH. */
function installedCommand(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | undefined {
  if (platform === "darwin") return "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
  if (platform === "win32")
    return join(env.ProgramFiles ?? "C:\\Program Files", "Tailscale", "tailscale.exe");
  return undefined;
}

async function tailscaleCommand(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv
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

/**
 * The name and this machine's tailnet addresses, or why there are none;
 * `installed` tells a missing Tailscale from one that is not connected.
 */
export type TailscaleName = { name: string; addresses: string[] } | { missing: string; installed: boolean };

/** This machine's name on the owner's tailnet, which paired devices use to reach it. */
export async function tailscaleName(
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {}
): Promise<TailscaleName> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const command = await tailscaleCommand(platform, env);
  if (!command) return { missing: "没有找到 Tailscale", installed: false };
  let stdout: string;
  try {
    ({ stdout } = await promisify(execFile)(command, ["status", "--json"], {
      // The Mac App's command acts as the CLI only when it sees a terminal or this;
      // started from the menu bar App it would try to open its window instead.
      env: { ...env, TAILSCALE_BE_CLI: "1" },
      timeout: 5000,
      windowsHide: true
    }));
  } catch (error) {
    const reason = (error as { stderr?: string }).stderr?.trim() || (error as Error).message;
    return { missing: `Tailscale 没有回应：${reason}`, installed: true };
  }
  let status: { BackendState?: unknown; Self?: { DNSName?: unknown; TailscaleIPs?: unknown } };
  try {
    status = JSON.parse(stdout) as typeof status;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // It answered with a sentence instead of its status; say what it said.
    const said = stdout.trim().split("\n")[0]?.slice(0, 200) || "空输出";
    return { missing: `Tailscale 没有回应：${said}`, installed: true };
  }
  if (status.BackendState !== "Running")
    return { missing: `Tailscale 没有连上（${String(status.BackendState)}）`, installed: true };
  const name = status.Self?.DNSName;
  if (typeof name !== "string" || !name) return { missing: "Tailscale 没有给出本机名字", installed: true };
  const ips = status.Self?.TailscaleIPs;
  const addresses = Array.isArray(ips) ? ips.filter((ip): ip is string => typeof ip === "string") : [];
  return { name: name.replace(/\.$/, ""), addresses };
}
