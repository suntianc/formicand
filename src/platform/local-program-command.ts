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

/** agy runs hooks via sh -c or cmd /c. Use the same interpreter as the
 * runner (including packaged Electron), never a node from the project PATH. */
export function antigravityHookCommand(
  executable: string,
  client: string,
  connection: string,
  platform = process.platform
) {
  const paths = [executable, client, connection];
  if (platform === "win32") {
    if (paths.some((path) => !win32.isAbsolute(path) || /["%\r\n\0]/.test(path)))
      throw new Error("Invalid Windows hook path");
    // Start with SET so cmd /c doesn't strip the quotes around the executable.
    return 'set "ELECTRON_RUN_AS_NODE=1"&&' + paths.map((path) => '"' + path + '"').join(" ");
  }
  return (
    "ELECTRON_RUN_AS_NODE=1 exec " + paths.map((path) => "'" + path.replaceAll("'", "'\\''") + "'").join(" ")
  );
}

/** Bare commands in Windows ACP subjects use PowerShell, too. */
export function antigravityShell(command: string, platform = process.platform) {
  if (/^(?:\S*[/\\])?(?:bash|sh|zsh)(?:\.exe)?\s/i.test(command.trim())) return "bash";
  return platform === "win32" ||
    /\b(?:pwsh|powershell)(?:\.exe)?\s|(?:^|[;|&]\s*)(?:Set|Add|Clear|Remove|New|Move|Copy|Rename|Out)-(?:Content|Item|File)\b/i.test(
      command.trim()
    )
    ? "powershell"
    : "bash";
}
