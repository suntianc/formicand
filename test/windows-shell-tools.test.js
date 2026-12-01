import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { platformShellTools } from "../dist/src/platform/shell-tools.js";
import { protectedCallRefusal } from "../dist/src/tools/protected-call.js";
import { configuredProtectedPaths } from "../dist/src/tools/protected-paths.js";
import { processKillRefusal } from "../dist/src/tools/process-kill.js";

test("Windows Agents get PowerShell wherever bash is granted, and bash only when it exists", () => {
  const granted = ["read", "bash", "edit", "write", "load_skill"];
  assert.deepEqual(
    platformShellTools(granted, () => false, "win32"),
    ["read", "powershell", "edit", "write", "load_skill"]
  );
  assert.deepEqual(
    platformShellTools(granted, () => true, "win32"),
    ["read", "bash", "powershell", "edit", "write", "load_skill"]
  );
  assert.deepEqual(
    platformShellTools([...granted, "powershell"], () => false, "win32"),
    ["read", "powershell", "edit", "write", "load_skill"]
  );
  assert.deepEqual(
    platformShellTools(["read", "grep"], () => false, "win32"),
    ["read", "grep"],
    "no shell granted, none added"
  );
  assert.deepEqual(
    platformShellTools(granted, () => false, "darwin"),
    granted
  );
});

test("PowerShell writes into a protected path are refused like bash writes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "powershell-guard-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const site = join(root, "site");
  await mkdir(join(site, "eval"), { recursive: true });
  const guard = configuredProtectedPaths(site, { FORMICAND_PROTECTED_PATHS: "eval/" }, []);
  const refused = (command) => protectedCallRefusal("powershell", { command }, guard, site)?.path;
  for (const [command, path] of [
    ["Set-Content -Path eval/score.py -Value 1", "eval/score.py"],
    ["'x' | Out-File eval/score.py", "eval/score.py"],
    ["echo x > eval/score.py", "eval/score.py"],
    ["echo x 2>> eval/log.txt", "eval/log.txt"],
    ["Remove-Item -Recurse -Force eval", "eval"],
    ["rm eval/score.py", "eval/score.py"],
    ["mkdir -p eval/new", "eval/new"],
    ["New-Item -ItemType Directory -Path eval -Name sub", "eval/sub"],
    ["Copy-Item a.py -Destination eval/a.py", "eval/a.py"],
    ["Copy-Item a.py eval/a.py", "eval/a.py"],
    ["Move-Item eval/score.py b.py", "eval/score.py"],
    ["Rename-Item eval/score.py old.py", "eval/score.py"],
    ["Invoke-WebRequest https://example.com -OutFile eval/page.html", "eval/page.html"],
    ["Set-Location eval; Remove-Item score.py", "score.py"],
    ["cd eval\nSet-Content score.py 1", "score.py"],
    ["Push-Location eval; ni score.py", "score.py"],
    ["[IO.File]::WriteAllText('eval/score.py', 'x')", "eval/score.py"],
    ['[System.IO.File]::Copy("a.py", "eval/a.py")', "eval/a.py"],
    ["Remove-Item a.txt,eval/score.py", "eval/score.py"],
    ['bash -c "rm eval/score.py"', "eval/score.py"],
    ["git -C eval rm score.py", "score.py"],
    ['powershell -Command "Remove-Item eval/score.py"', "eval/score.py"],
    ["Set-Content -Path:eval/score.py -Value 1", "eval/score.py"]
  ])
    assert.equal(refused(command), path, command);
  for (const command of [
    "New-Item -ItemType Directory -Path $env:USERPROFILE\\Desktop\\航碳素材整理",
    "mkdir notes",
    "Get-Content eval/score.py",
    "Copy-Item eval/score.py backup.py",
    "Write-Output x 2>&1 | Out-Null",
    "echo x > $null",
    "Push-Location eval; Pop-Location; Remove-Item score.py",
    "# Remove-Item eval/score.py",
    "Get-ChildItem eval | Select-Object Name"
  ])
    assert.equal(refused(command), undefined, command);
  const unresolved = protectedCallRefusal("powershell", { command: "cd $dir; rm score.py" }, guard, site);
  assert.equal(unresolved?.path, "score.py");
  assert.match(unresolved.reason, /cannot be followed/);
});

test("killing processes by name through Windows commands is refused", () => {
  const refused = (command, tool = "powershell") => processKillRefusal(tool, { command })?.path;
  assert.equal(refused("taskkill /F /IM node.exe"), "taskkill");
  assert.equal(refused("taskkill.exe /im Electron.exe /t", "bash"), "taskkill");
  assert.equal(refused("Stop-Process -Name node -Force"), "Stop-Process");
  assert.equal(refused("spps -ProcessName Formicand"), "spps");
  assert.equal(refused("Get-Process node | Stop-Process"), "Get-Process");
  assert.equal(refused("Stop-Process -Id 4242"), undefined);
  assert.equal(refused("taskkill /PID 4242 /T /F"), undefined);
  assert.equal(refused("Get-Process -Id 4242 | Stop-Process"), undefined);
  assert.equal(refused("Get-Process node"), undefined);
});
