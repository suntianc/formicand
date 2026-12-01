import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readProcessIdentity } from "../../dist/src/runtime/process-identity.js";
import { stopRecordedWindowsTree } from "../../dist/src/platform/windows-job-tree.js";

const run = promisify(execFile);

/** Observe real processes whose command line identifies this disposable workspace. */
export async function fixtureMainProcesses(root, marker = "", groupsOnly = false) {
  if (process.platform === "win32") {
    const query = `
      $ErrorActionPreference = 'Stop'
      $rows = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
        $_.CommandLine -and $_.CommandLine.Contains($env:TEST_MAIN_ROOT) -and
          (!$env:TEST_MAIN_MARKER -or $_.CommandLine.Contains($env:TEST_MAIN_MARKER))
      })
      $matched = @($rows | ForEach-Object { $_.ProcessId })
      foreach ($row in $rows) {
        if ($env:TEST_MAIN_GROUPS -eq '1' -and $matched -contains $row.ParentProcessId) { continue }
        $process = Get-Process -Id $row.ProcessId -ErrorAction SilentlyContinue
        $startTime = $process.StartTime
        if ($startTime) {
          "$($row.ProcessId) $($startTime.ToUniversalTime().ToString('o'))"
        }
      }`;
    const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", query], {
      windowsHide: true,
      env: {
        ...process.env,
        TEST_MAIN_ROOT: root,
        TEST_MAIN_MARKER: marker,
        TEST_MAIN_GROUPS: groupsOnly ? "1" : "0"
      }
    });
    return stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [pid, startedAt] = line.split(" ");
        return { pid: Number(pid), startedAt };
      });
  }
  const { stdout } = await run("ps", ["-ax", "-o", "pid=,pgid=,command="], { maxBuffer: 8 * 1024 * 1024 });
  return stdout
    .split("\n")
    .filter((line) => line.includes(root) && line.includes(marker))
    .map((line) => line.trim().split(/\s+/))
    .filter(([pid, pgid]) => /^\d+$/.test(pid) && Number(pid) > 0 && (!groupsOnly || pid === pgid))
    .map(([pid]) => ({ pid: Number(pid) }));
}

/**
 * Processes a delegated Pi launcher started for one session, excluding the launcher.
 * Pi renames its process (`process.title`), which replaces the argv that ps shows on
 * macOS and Linux, so there the children are found by the launcher's process group.
 * Windows reports the original command line.
 */
export async function fixtureSessionChildren(sessionDirectory, launcherPid) {
  if (process.platform === "win32")
    return (await fixtureMainProcesses(sessionDirectory, "--session-dir")).filter(
      (child) => child.pid !== launcherPid
    );
  const { stdout } = await run("ps", ["-ax", "-o", "pid=,pgid="]);
  return stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, pgid]) => pgid === launcherPid && pid !== launcherPid)
    .map(([pid]) => ({ pid }));
}

export async function killFixtureMain({ pid, startedAt }) {
  if (process.platform === "win32") await stopRecordedWindowsTree(pid, startedAt);
  else process.kill(-pid, "SIGKILL");
}

/** A child spawned by this test holds its PID until Node observes its exit. */
export async function killFixtureChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    const identity = await readProcessIdentity(child.pid);
    if (identity && child.exitCode === null && child.signalCode === null) await killFixtureMain(identity);
  } else await killFixtureMain({ pid: child.pid });
}
