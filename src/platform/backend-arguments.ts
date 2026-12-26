/** How a backend process is started, for Node or for Electron running as Node. */
export function backendArguments(
  entry: string,
  claimToken: string,
  platform: NodeJS.Platform = process.platform
): string[] {
  const args = [entry, "serve", "--claim", claimToken];
  // The Windows helper controls windows only for a backend started with exactly these arguments
  // (src/gui/windows-helper/src/host.rs).
  if (platform === "win32") return args;
  // Reading a long conversation makes mostly short-lived objects. The default young generation grows
  // to hold them and is not returned afterwards.
  return ["--max-semi-space-size=2", ...args];
}
