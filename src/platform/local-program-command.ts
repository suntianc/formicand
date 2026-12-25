import { basename, win32 } from "node:path";

export function executableName(path: string) {
  const file = basename(path);
  return process.platform === "win32" ? file.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, "") : file;
}

export function localProgramCommand(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  platform = process.platform
) {
  const batch = platform === "win32" && /\.(?:cmd|bat)$/i.test(file);
  if (batch) {
    // Only fixed CLI switches pass through cmd. Claude SDK arguments use its native launcher instead.
    if (/["%\r\n]/.test(file) || args.some((arg) => !/^[a-zA-Z0-9_./=-]+(?:\[\])?$/.test(arg)))
      throw new Error("Invalid Windows command argument");
    args = ["/d", "/s", "/v:off", "/c", '""' + file + '" ' + args.join(" ") + '"'];
    file = win32.join(env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
  }
  return { file, args, batch };
}
