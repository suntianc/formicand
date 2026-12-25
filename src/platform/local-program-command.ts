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
    // agy needs absolute scratch paths. Keep everything else to fixed switches,
    // and reject percent expansion even inside quotes.
    if (/["%\r\n]/.test(file)) throw new Error("Invalid Windows command argument");
    const quoted = args.map((arg, index) => {
      if (/^[a-zA-Z0-9_./=-]+(?:\[\])?$/.test(arg)) return arg;
      if (
        ((args[0] === "acp" && ["--gemini-dir", "--log-file"].includes(args[index - 1])) ||
          (index === 1 && args[0] === "--log-file" && ["usage", "-p"].includes(args[2]))) &&
        win32.isAbsolute(arg) &&
        !/["%\r\n\0]/.test(arg)
      )
        return '"' + arg + '"';
      throw new Error("Invalid Windows command argument");
    });
    args = ["/d", "/s", "/v:off", "/c", '""' + file + '" ' + quoted.join(" ") + '"'];
    file = win32.join(env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
  }
  return { file, args, batch };
}
