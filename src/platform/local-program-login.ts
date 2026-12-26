import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { promisify } from "node:util";
import { findExecutable } from "../kit/executable.js";
import { shellQuote } from "../kit/install/versions.js";
import { RequestInputError } from "../kit/request-input-error.js";
import { PROGRAM_LABELS, type LocalProgram } from "../local-agents/selection.js";

const run = promisify(execFile);
const LOGIN_ARGUMENTS: Record<LocalProgram, string[]> = {
  claude: ["auth", "login"],
  codex: ["login"],
  antigravity: ["acp", "--login"]
};

/** Never parse a user-supplied command line. The path stays quoted data in the shell script and PowerShell. */
export async function loginTerminal(
  program: LocalProgram,
  path: string,
  env: NodeJS.ProcessEnv,
  platform = process.platform
) {
  const login = LOGIN_ARGUMENTS[program];
  if (platform === "darwin") {
    // Controlling Terminal through AppleScript needs an Automation grant that the packaged app
    // cannot request, so macOS refuses it. Opening a document in Terminal needs no permission.
    const directory = await mkdtemp(join(tmpdir(), "formicand-login-"));
    const script = join(directory, PROGRAM_LABELS[program] + ".command");
    const lines = [
      "#!/bin/sh",
      "rm -f " + shellQuote(script),
      "rmdir " + shellQuote(directory),
      "exec " + shellQuote(path) + " " + login.join(" ")
    ];
    await writeFile(script, lines.join("\n") + "\n", { mode: 0o700 });
    return { file: "/usr/bin/open", args: ["-a", "Terminal", script], env, directory };
  }
  if (platform === "win32") {
    const file = win32.join(
      env.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe"
    );
    const command =
      "Start-Process -ErrorAction Stop -FilePath $env:LOCAL_PROGRAM_PATH -ArgumentList '" +
      login.join(" ") +
      "'";
    return {
      file,
      args: ["-NoProfile", "-NonInteractive", "-Command", command],
      env: { ...env, LOCAL_PROGRAM_PATH: path }
    };
  }
  if (platform === "linux") {
    for (const [name, option] of [
      ["x-terminal-emulator", "-e"],
      ["gnome-terminal", "--"],
      ["konsole", "-e"],
      ["xfce4-terminal", "-x"],
      ["xterm", "-e"]
    ]) {
      const file = await findExecutable(name, env);
      if (file) return { file, args: [option, path, ...login], env };
    }
  }
  throw new RequestInputError("未找到可用终端，请在本机终端登录 " + PROGRAM_LABELS[program]);
}

export async function openLoginTerminal(program: LocalProgram, path: string, env: NodeJS.ProcessEnv) {
  const terminal = await loginTerminal(program, path, env);
  const options = { env: terminal.env, cwd: tmpdir(), windowsHide: true };
  try {
    if (process.platform === "linux") {
      // On Linux the launcher may itself be the interactive terminal; the backend never waits for login.
      const child = spawn(terminal.file, terminal.args, { ...options, stdio: "ignore", detached: true });
      await once(child, "spawn");
      child.unref();
    } else {
      await run(terminal.file, terminal.args, { ...options, timeout: 8000, maxBuffer: 64 * 1024 });
    }
  } catch (error) {
    // An opened script removes itself. One that Terminal never received stays behind.
    if (terminal.directory) await rm(terminal.directory, { recursive: true, force: true });
    if (error instanceof Error)
      throw new RequestInputError("无法打开终端，请在本机终端登录 " + PROGRAM_LABELS[program]);
    throw error;
  }
}
