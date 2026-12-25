import { copyFile, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { uptime } from "node:os";
import { join, win32 } from "node:path";
import { endProcess, type Supervisor, type SupervisorOptions } from "./supervisor.js";
import { endTrialRun } from "./trial.js";
import { type Exec, type InstallPaths, launchDetached, replaceFile } from "./versions.js";
import { pathExists } from "../path-exists.js";

/**
 * On Windows a small program without a window keeps the service running
 * (native/windows-keeper.cs): the user's Run entry starts it at login, and it
 * goes back from a version that keeps failing. It is copied out of the version
 * that brings it, as Windows lets nobody replace or remove a running program.
 * What it is told goes through files beside it: keeper.pid is there while it
 * runs, and `stop` asks it to end.
 */

/** The keeper inside a version's app folder; scripts/package-server.mjs builds it. */
export const KEEPER = "formicand-keeper.exe";
const RUN = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const ALWAYS_ON = "always-on.ps1";
/** Longer than the keeper itself waits for the service. */
const STOP_MS = 90_000;

/** PowerShell ends a single-quoted text at any of these quotes, so each is doubled. */
const literal = (value: string) => `'${value.replace(/['\u2018-\u201b]/g, "$&$&")}'`;

/**
 * Runs a script in Windows PowerShell; it must do without double quotes, which
 * reach it as something else. A terminal with PowerShell 7 passes on where that
 * keeps its modules, which would hide the ones of Windows PowerShell.
 */
export const powershell = (exec: Exec, script: string) =>
  exec("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    `$env:PSModulePath = [Environment]::GetEnvironmentVariable('PSModulePath', 'Machine')\n${script}`
  ]);

/**
 * Adds a folder to the user's PATH, or takes it off, for terminals opened from
 * then on. The value is read unexpanded, so entries such as %USERPROFILE%\bin
 * stay as they are, and clearing a variable that is not there announces the
 * change.
 */
export const pathScript = (folder: string, present: boolean) =>
  [
    "$ErrorActionPreference = 'Stop'",
    "$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
    "$old = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')",
    `$folder = ${literal(folder)}`,
    "$others = @($old -split ';' | Where-Object { $_ -and $_.TrimEnd('\\') -ne $folder })",
    `$new = ($others ${present ? "+ $folder " : ""}) -join ';'`,
    "if ($new -ne $old) {",
    "  $key.SetValue('Path', $new, 'ExpandString')",
    "  [Environment]::SetEnvironmentVariable('FORMICAND_PATH_CHANGED', $null, 'User')",
    "}"
  ].join("\n");

/**
 * The folder a setup program noted in the user's registry, or undefined. The path comes
 * back as Base64, as what PowerShell prints is in the code page of the system's language.
 */
export async function registeredFolder(exec: Exec, key: string): Promise<string | undefined> {
  const { stdout } = await powershell(
    exec,
    [
      `$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(${literal(key)})`,
      "if ($key) {",
      "  $bytes = [Text.Encoding]::UTF8.GetBytes([string]$key.GetValue('InstallLocation'))",
      "  [Convert]::ToBase64String($bytes)",
      "}"
    ].join("\n")
  );
  return Buffer.from(stdout.trim(), "base64").toString("utf8") || undefined;
}

/** Ends what runs from an install, but for this command itself; `only` narrows it down by a further condition. */
export const endAllScript = (root: string, only = "$true") =>
  [
    `$inside = ${literal(`${root}\\`)}`,
    "$found = @(Get-CimInstance Win32_Process | Where-Object {",
    `  $_.ProcessId -ne ${String(process.pid)} -and $_.ExecutablePath -and`,
    `  $_.ExecutablePath.StartsWith($inside, [StringComparison]::OrdinalIgnoreCase) -and ${only}`,
    "} | ForEach-Object { $_.ProcessId })",
    "$found | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }",
    "$found | ForEach-Object { Wait-Process -Id $_ -Timeout 10 -ErrorAction SilentlyContinue }"
  ].join("\n");

/** Ends the services that run from an install, whoever started them, and leaves its other programs at work. */
const endServicesScript = ({ root, product }: InstallPaths) =>
  endAllScript(
    root,
    `$_.CommandLine -match ([regex]::Escape(${literal(win32.normalize(product.entry))}) + '.?\\s+serve(\\s|$)')`
  );

/** Starts the keeper with Windows, before anyone logs in; only an administrator may add that. */
export function alwaysOnScript(paths: InstallPaths, env: NodeJS.ProcessEnv): string {
  const { id, entry } = paths.product;
  const user = `${env.USERDOMAIN ?? "."}\\${env.USERNAME ?? ""}`;
  // PowerShell 5 reads a script as UTF-8 only when it starts with this mark.
  return `\uFEFF$ErrorActionPreference = 'Stop'
$action = New-ScheduledTaskAction -Execute ${literal(win32.join(paths.root, `${id}.exe`))} -Argument ${literal(win32.normalize(entry))}
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId ${literal(user)} -LogonType S4U -RunLevel Limited
Register-ScheduledTask -Force -TaskName ${literal(id)} -Action $action -Settings $settings -Principal $principal -Trigger (New-ScheduledTaskTrigger -AtStartup) | Out-Null
`.replaceAll("\n", "\r\n");
}

/**
 * Removes an install's folder once this command, which runs from it, has ended.
 * PowerShell does nothing when started without a console, as launchDetached
 * does, so another one starts it, with a hidden one.
 */
export async function removeAfterExit(root: string, exec: Exec): Promise<void> {
  const script = [
    `Wait-Process -Id ${String(process.pid)} -Timeout 60 -ErrorAction SilentlyContinue`,
    `$root = ${literal(root)}`,
    "for ($tries = 0; $tries -lt 50 -and [IO.Directory]::Exists($root); $tries++) {",
    "  try { [IO.Directory]::Delete($root, $true) } catch { Start-Sleep -Milliseconds 200 }",
    "}"
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  await powershell(
    exec,
    `Start-Process powershell.exe -WindowStyle Hidden -ArgumentList '-NoProfile -NonInteractive -EncodedCommand ${encoded}'`
  );
}

export function keeper({
  paths,
  env,
  exec,
  launch = launchDetached,
  end = endProcess
}: SupervisorOptions): Supervisor {
  const { id, entry } = paths.product;
  const program = join(paths.root, `${id}.exe`);
  const stopFile = join(paths.root, "stop");

  /** Whether keeper.pid is there, which goes with the keeper however that ends, unless the machine lost power. */
  async function running(): Promise<boolean> {
    try {
      const { mtimeMs } = await stat(join(paths.root, "keeper.pid"));
      // With room for a clock set after the start.
      return mtimeMs > Date.now() - uptime() * 1000 - 60_000;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  /** Puts the current version's keeper in place. A running program can be moved aside, but neither replaced nor removed. */
  async function replaceKeeper(source: string) {
    const aside = `${id}.exe.old-`;
    for (const name of await readdir(paths.root)) {
      if (!name.startsWith(aside)) continue;
      try {
        await rm(join(paths.root, name));
      } catch (error) {
        // It runs until the next login.
        if (!["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }
    if (await pathExists(program)) await rename(program, join(paths.root, aside + String(Date.now())));
    await copyFile(source, program);
  }

  /** Whether a system command finds what it is asked for; it fails when it does not. */
  async function finds(command: string, ...args: string[]): Promise<boolean> {
    try {
      await exec(command, args);
      return true;
    } catch (error) {
      if (typeof (error as { code?: unknown }).code !== "number") throw error;
      return false;
    }
  }
  const atLogin = () => finds("reg.exe", "query", RUN, "/v", id);
  const atStartup = () => finds("schtasks.exe", "/query", "/tn", id);

  async function start() {
    await rm(stopFile, { force: true });
    if (!(await running())) await launch(program, [win32.normalize(entry)]);
  }

  /** Ends the keeper, the service it keeps, and one started by hand. */
  async function stop(pid: number | undefined) {
    // Windows ends it without asking, so it cannot say so itself.
    endTrialRun(paths.root);
    const kept = await running();
    // Before the service ends, so that it is not started again.
    if (kept) await writeFile(stopFile, pid === undefined ? "now" : "wait");
    if (pid !== undefined) await end(pid);
    const deadline = Date.now() + STOP_MS;
    while (await running()) {
      if (Date.now() >= deadline) throw new Error(`${id}.exe 没能停下`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    // One started by hand that says nothing, as one from before `ControlAddress.key`, holds the data home still.
    if (pid === undefined) await powershell(exec, endServicesScript(paths));
  }

  return {
    available: () => pathExists(join(paths.root, "current/app", KEEPER)),
    installed: atLogin,
    async write() {
      const source = join(paths.root, "current/app", KEEPER);
      if (!(await pathExists(program)) || !(await readFile(program)).equals(await readFile(source)))
        await replaceKeeper(source);
      await replaceFile(join(paths.root, ALWAYS_ON), alwaysOnScript(paths, env), 0o644);
      if (!(await atLogin()))
        await exec("reg.exe", [
          "add",
          RUN,
          "/v",
          id,
          "/t",
          "REG_SZ",
          "/d",
          `"${program}" ${win32.normalize(entry)}`,
          "/f"
        ]);
    },
    startedThis: () => Promise.resolve(env.SERVICE_KEEPER === id),
    async enable(pid) {
      await stop(pid);
      await start();
    },
    start,
    stop,
    async restart(pid) {
      if (pid !== undefined) {
        endTrialRun(paths.root);
        await end(pid);
      }
      // One that does not answer is ended by the keeper, which would go on with it.
      else await stop(undefined);
      await start();
    },
    async remove() {
      await stop(undefined);
      if (await atLogin()) await exec("reg.exe", ["delete", RUN, "/v", id, "/f"]);
      if ((await atStartup()) && !(await finds("schtasks.exe", "/delete", "/tn", id, "/f")))
        return `开机启动的计划任务要用管理员身份删除：schtasks /delete /tn ${id} /f`;
      return undefined;
    },
    logs: () => ({ file: join(paths.root, "service.log") }),
    unattended: atStartup,
    allowUnattended: `以管理员身份打开 PowerShell，执行 powershell -ExecutionPolicy Bypass -File "${win32.join(paths.root, ALWAYS_ON)}"`
  };
}
