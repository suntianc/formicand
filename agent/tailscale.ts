import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tailscaleCommand } from "../src/kit/tailscale-command.js";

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
  const command = await tailscaleCommand(env, platform);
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
