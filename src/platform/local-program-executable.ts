// Adapted from T3 Code 450315e7 (shared/shell.ts, ClaudeHome.ts, ClaudeExecutable.ts, MIT)
// and Paseo 41b6cfdc (desktop/login-shell-env.ts, Apache-2.0). See THIRD_PARTY_NOTICES.md.
// Capture PATH only. Importing a login shell's environment would bring back keys and session state.
import { randomUUID } from "node:crypto";
import { tmpdir, homedir, userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, win32 } from "node:path";
import { access, constants, open, stat } from "node:fs/promises";
import { readCommand, untilAborted } from "../local-agents/probe.js";
import { PROGRAM_COMMANDS, type LocalProgram } from "../local-agents/selection.js";
import { findExecutable } from "../kit/executable.js";
import { localProgramEnvironment } from "../local-agents/environment.js";

export function commonCliDirectories(env: NodeJS.ProcessEnv, platform = process.platform): string[] {
  if (platform === "win32") {
    const home = env.USERPROFILE;
    const local = env.LOCALAPPDATA;
    return [
      ...(env.APPDATA ? [win32.join(env.APPDATA, "npm")] : []),
      ...(local
        ? [
            "Programs\\nodejs",
            "Volta\\bin",
            "pnpm",
            "Microsoft\\WinGet\\Links",
            "Microsoft\\WindowsApps"
          ].map((dir) => win32.join(local, dir))
        : []),
      ...(home ? [".local\\bin", ".bun\\bin", "scoop\\shims"].map((dir) => win32.join(home, dir)) : [])
    ];
  }
  const home = env.HOME ?? homedir();
  return [
    join(home, ".local/bin"),
    join(home, ".npm-global/bin"),
    join(home, ".bun/bin"),
    join(home, ".volta/bin"),
    join(home, ".local/share/pnpm"),
    platform === "darwin" ? "/opt/homebrew/bin" : join("/home", "linuxbrew", ".linuxbrew", "bin"),
    "/usr/local/bin",
    "/usr/bin",
    "/bin"
  ];
}

async function loginPath(env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string> {
  const windows = process.platform === "win32";
  const shell = windows
    ? join(env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : env.SHELL || userInfo().shell || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  if (!isAbsolute(shell)) return "";
  const marker = randomUUID();
  // Ignore shell startup banners. printenv also joins fish's list-valued PATH correctly.
  const command = "echo " + marker + "; /usr/bin/printenv PATH; echo " + marker;
  const attempts = windows
    ? [["-NoLogo", "-NonInteractive", "-Command", "'" + marker + "'; $env:Path; '" + marker + "'"]]
    : [
        ["-i", "-l", "-c", command],
        ["-l", "-c", command]
      ];
  for (const args of attempts) {
    try {
      const output = await readCommand(
        {
          executablePath: shell,
          cwd: tmpdir(),
          env,
          signal: AbortSignal.any([signal, AbortSignal.timeout(1500)])
        },
        args
      );
      const path = output.split(marker)[1]?.trim();
      if (path && !/[\r\n\0]/.test(path)) return path;
    } catch (error) {
      if (signal.aborted) return "";
      if (!(error instanceof Error)) throw error;
      // A shell may reject interactive startup without a TTY; try the login-only form.
    }
  }
  return "";
}

async function executableFile(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? ""))
      return false;
    throw error;
  }
}

/** Dock can find a wrapper by absolute path while /usr/bin/env still cannot find its interpreter. */
async function missingInterpreter(file: string, inherited: string[]) {
  if (process.platform === "win32") return false;
  let interpreter: string | undefined;
  try {
    const handle = await open(file, "r");
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(256), 0, 256, 0);
      interpreter = /^#![ \t]*\/(?:usr\/)?bin\/env[ \t]+(?:-S[ \t]+)?([\w.+-]+)(?:\s|$)/.exec(
        buffer.toString("utf8", 0, bytesRead)
      )?.[1];
    } finally {
      await handle.close();
    }
  } catch (error) {
    // An execute-only installation may still be a working native binary.
    if (["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
  if (!interpreter) return false;
  return !(await findExecutable(interpreter, { PATH: [dirname(file), ...inherited].join(delimiter) }));
}

/** Claude's SDK must receive a real program on Windows, even with an npm or WinGet launcher. */
export async function claudeSdkExecutable(path: string) {
  if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(path)) return path;
  const directory = dirname(path);
  for (const relative of [
    "node_modules/@anthropic-ai/claude-code/bin/claude.exe",
    "node_modules/@anthropic-ai/claude-code/cli.js",
    "../Packages/Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe/claude.exe"
  ]) {
    const candidate = join(directory, relative);
    if (await executableFile(candidate)) return candidate;
  }
  return path;
}

/** Share one login shell among concurrent requests. An explicit path is authoritative, even when stale. */
export function createProgramLocator(source: NodeJS.ProcessEnv, shutdown: AbortSignal) {
  const env = localProgramEnvironment(source);
  const inherited = (env.PATH ?? env.Path ?? "").split(delimiter).filter(isAbsolute);
  let pending: Promise<string> | undefined;
  async function locate(program: LocalProgram, explicit: string | undefined, signal: AbortSignal) {
    signal.throwIfAborted();
    const command = PROGRAM_COMMANDS[program];
    if (explicit && (!isAbsolute(explicit) || !(await executableFile(explicit)))) return undefined;
    const found = explicit ?? (await findExecutable(command, { PATH: inherited.join(delimiter) }));
    let login = "";
    if (!found || (await missingInterpreter(found, inherited))) {
      shutdown.throwIfAborted();
      signal.throwIfAborted();
      pending ??= loginPath(env, shutdown).finally(() => {
        pending = undefined;
      });
      login = await untilAborted(pending, signal);
    }
    const paths = [
      ...new Set([...inherited, ...login.split(delimiter).filter(isAbsolute), ...commonCliDirectories(env)])
    ];
    const executablePath = found ?? (await findExecutable(command, { PATH: paths.join(delimiter) }));
    if (!executablePath || !isAbsolute(executablePath)) return undefined;
    const path = [...new Set([dirname(executablePath), ...paths])].join(delimiter);
    const environment: NodeJS.ProcessEnv = { ...env, PATH: path };
    delete environment.Path;
    signal.throwIfAborted();
    return { executablePath, env: environment };
  }
  // An individual lookup can stop waiting before the shared shell finishes shutting down.
  return {
    locate,
    async idle() {
      await pending;
    }
  };
}
