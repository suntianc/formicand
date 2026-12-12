# Run on the Windows CI runner's clean user profile.
param([Parameter(Mandatory)][string]$Installer, [Parameter(Mandatory)][string]$Destination)
$ErrorActionPreference = 'Stop'
$manifest = Join-Path $Destination 'resources\browser-handoff\native-host.json'
$extension = Join-Path $env:LOCALAPPDATA 'Formicand\BrowserHandoff\extension'
$keys = 'Google\Chrome','Microsoft\Edge' | ForEach-Object {
  "HKCU:\Software\$_\NativeMessagingHosts\com.formicand.browser_handoff"
}
if ((Test-Path -LiteralPath $Destination) -or (Test-Path -LiteralPath $extension) -or
    ($keys | Where-Object { Test-Path -LiteralPath $_ })) {
  throw 'Installed package smoke needs a clean installation directory and browser host profile'
}

$hookLog = Join-Path $env:TEMP 'Formicand-browser-host-error.log'
$nativeTar = Join-Path $env:WINDIR 'System32\tar.exe'
$canStage = (Test-Path -LiteralPath $nativeTar) -and ((& $nativeTar --version) -match 'liblzma/')
$round = 0
function Invoke-Installer {
  $script:round++
  Write-Host "NSIS install #$script:round"
  Remove-Item -LiteralPath $hookLog -ErrorAction SilentlyContinue
  $timer = [Diagnostics.Stopwatch]::StartNew()
  $process = Start-Process -FilePath $Installer -ArgumentList "/S /D=$Destination" -PassThru
  $stage = Join-Path $Destination '.formicand-installing'
  $sawStage = $false
  while (!$process.WaitForExit(100)) {
    if (!$sawStage) { $sawStage = [IO.Directory]::Exists($stage) }
  }
  $code = $process.ExitCode
  Write-Host ("NSIS install #{0} exited {1} after {2:N1}s" -f $script:round,$code,$timer.Elapsed.TotalSeconds)
  if ($code -eq 0 -and $sawStage -ne $canStage) {
    throw "Unexpected extraction path for install #$script:round"
  }
  return $code
}

function Install-AndCheckHost {
  $code = Invoke-Installer
  if ($code -ne 0) {
    if (Test-Path -LiteralPath $hookLog) { Write-Output "Hook failure: $(Get-Content -Raw -LiteralPath $hookLog)" }
    else { Write-Output 'The browser host hook left no failure log' }
    throw "NSIS exited with $code"
  }
  foreach ($key in $keys) {
    if ((Get-Item -LiteralPath $key).GetValue('') -ne $manifest) { throw "Missing host registration at $key" }
  }
  $hostManifest = Get-Content -Raw -LiteralPath $manifest | ConvertFrom-Json
  if (!(Test-Path -LiteralPath $hostManifest.path -PathType Leaf)) { throw 'Registered host executable missing' }
  $bundledExtension = Join-Path $Destination 'resources\browser-handoff\extension'
  foreach ($file in 'manifest.json','_locales\en\messages.json','_locales\zh_CN\messages.json') {
    $installedHash = (Get-FileHash -LiteralPath (Join-Path $extension $file)).Hash
    $bundledHash = (Get-FileHash -LiteralPath (Join-Path $bundledExtension $file)).Hash
    if ($installedHash -ne $bundledHash) { throw "Installed extension file differs from the bundle: $file" }
  }
  foreach ($origin in 'chrome-extension://ndppdndiijfedmcdgcbdaolcbbdooanj/', 'chrome-extension://ehfbjpbijognohneppdfbplkcmceimif/') {
    if ($hostManifest.allowed_origins -cnotcontains $origin) {
      throw "Extension origin is missing from the registered host: $origin"
    }
  }
}

function Assert-InstalledPayload {
  if (Test-Path -LiteralPath (Join-Path $Destination '.formicand-installing')) {
    throw 'Installation left its staging directory behind'
  }
  $payload = (Get-Item -LiteralPath (Join-Path (Split-Path -Parent $Installer) 'win-unpacked')).FullName
  foreach ($file in Get-ChildItem -LiteralPath $payload -Recurse -File -Force) {
    $relative = $file.FullName.Substring($payload.Length + 1)
    $installed = Get-FileHash -LiteralPath (Join-Path $Destination $relative)
    if ($installed.Hash -ne (Get-FileHash -LiteralPath $file.FullName).Hash) {
      throw "Installed payload differs from the directory package: $relative"
    }
  }
}

# Check before first launch. A locked extension file must fail a silent upgrade;
# retrying after release must restore the extension and the missing registration.
Install-AndCheckHost
Assert-InstalledPayload
Remove-Item -LiteralPath $keys[0]
Set-Content -LiteralPath (Join-Path $extension '_locales\en\messages.json') -Value '{}'
$installedManifest = Join-Path $extension 'manifest.json'
Set-Content -LiteralPath $installedManifest -Value '{}'
$lock = [IO.File]::Open($installedManifest, 'Open', 'ReadWrite', 'None')
try {
  if ((Invoke-Installer) -eq 0) { throw 'NSIS reported success after host registration failed' }
} finally { $lock.Dispose() }
Install-AndCheckHost
Assert-InstalledPayload
$env:FORMICAND_DESKTOP_APP = $Destination
node scripts/desktop-smoke.mjs --basic
if ($LASTEXITCODE -ne 0) { throw "Installed app smoke failed ($LASTEXITCODE)" }

# Quitting the window leaves the backend running; uninstall must stop it and remove every file.
$residentRecord = Join-Path $env:RUNNER_TEMP 'formicand-resident-backend.json'
node scripts/desktop-smoke.mjs --resident-backend $residentRecord
if ($LASTEXITCODE -ne 0) { throw "Resident backend setup failed ($LASTEXITCODE)" }
$resident = Get-Content -Raw -LiteralPath $residentRecord | ConvertFrom-Json
$prefix = $Destination.TrimEnd('\') + '\'
$installedProcesses = {
  Get-CimInstance Win32_Process | Where-Object {
    $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
  }
}
$running = @(& $installedProcesses)
if ($running.ProcessId -notcontains $resident.pid) { throw 'The installed backend stopped when the window quit' }
Write-Host "Installed processes before uninstall: $($running.Count)"
$uninstallKeys = {
  Get-ChildItem -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' |
    Where-Object { ([string]$_.GetValue('UninstallString')).Contains($Destination) }
}
if (!@(& $uninstallKeys).Count) { throw 'The installation has no uninstall entry' }

# Another install can take over one browser's registration before uninstall.
$otherManifest = Join-Path $env:RUNNER_TEMP 'other-native-host.json'
Set-Item -LiteralPath $keys[1] -Value $otherManifest
$uninstaller = Join-Path $Destination 'Uninstall Formicand.exe'
$uninstall = Start-Process -FilePath $uninstaller -ArgumentList "/S _?=$Destination" -PassThru
$null = $uninstall.Handle # keep the handle so ExitCode stays readable after a timed wait
if (!$uninstall.WaitForExit(180000)) { throw 'NSIS uninstall did not finish within 3 minutes' }
if ($uninstall.ExitCode -ne 0) { throw "NSIS uninstall exited with $($uninstall.ExitCode)" }
$left = @(& $installedProcesses)
if ($left.Count) { throw "Uninstall left installed processes running: $($left.ProcessId -join ', ')" }
# Run in place, the uninstaller cannot delete itself.
$files = @(Get-ChildItem -LiteralPath $Destination -Force | Where-Object Name -ne 'Uninstall Formicand.exe')
if ($files.Count) { throw "Uninstall left files behind: $($files.Name -join ', ')" }
if (@(& $uninstallKeys).Count) { throw 'Uninstall left its uninstall entry behind' }
Remove-Item -LiteralPath $resident.root -Recurse -Force
if (Test-Path -LiteralPath $keys[0]) { throw 'Uninstall left its Chrome registration behind' }
if ((Get-Item -LiteralPath $keys[1]).GetValue('') -ne $otherManifest) { throw 'Uninstall removed the replacement Edge registration' }
Remove-Item -LiteralPath $keys[1]
