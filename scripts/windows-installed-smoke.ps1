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
$round = 0
function Invoke-Installer {
  $script:round++
  Write-Host "NSIS install #$script:round"
  Remove-Item -LiteralPath $hookLog -ErrorAction SilentlyContinue
  (Start-Process -FilePath $Installer -ArgumentList "/S /D=$Destination" -Wait -PassThru).ExitCode
}

function Install-AndCheckHost {
  $code = Invoke-Installer
  if ($code -ne 0) {
    if (Test-Path -LiteralPath $hookLog) { Write-Output "Hook failure: $(Get-Content -Raw -LiteralPath $hookLog)" }
    else { Write-Output 'The browser host hook left no failure log' }
    # NSIS keeps the hook's output to itself; rerun the hook the way the installer does.
    $hook = Join-Path $Destination 'resources\browser-handoff\install.ps1'
    if (Test-Path -LiteralPath $hook) {
      & "$env:SystemRoot\SysWOW64\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive `
        -ExecutionPolicy Bypass -File $hook -InstalledApp 2>&1 | Write-Output
      Write-Output "install.ps1 exited with $LASTEXITCODE"
    } else { Write-Output "Installer left no $hook" }
    throw "NSIS exited with $code"
  }
  foreach ($key in $keys) {
    if ((Get-Item -LiteralPath $key).GetValue('') -ne $manifest) { throw "Missing host registration at $key" }
  }
  $hostManifest = Get-Content -Raw -LiteralPath $manifest | ConvertFrom-Json
  if (!(Test-Path -LiteralPath $hostManifest.path -PathType Leaf)) { throw 'Registered host executable missing' }
  $bundledExtension = Join-Path $Destination 'resources\browser-handoff\extension\manifest.json'
  $installedExtension = Join-Path $extension 'manifest.json'
  if ((Get-FileHash -LiteralPath $installedExtension).Hash -ne (Get-FileHash -LiteralPath $bundledExtension).Hash) {
    throw 'Installed extension manifest differs from the bundled extension'
  }
  if ($hostManifest.allowed_origins -notcontains 'chrome-extension://ndppdndiijfedmcdgcbdaolcbbdooanj/') {
    throw 'Packaged extension cannot connect to the registered host'
  }
}

# Check before first launch. A locked extension file must fail a silent upgrade;
# retrying after release must restore the extension and the missing registration.
Install-AndCheckHost
Remove-Item -LiteralPath $keys[0]
$installedManifest = Join-Path $extension 'manifest.json'
Set-Content -LiteralPath $installedManifest -Value '{}'
$lock = [IO.File]::Open($installedManifest, 'Open', 'ReadWrite', 'None')
try {
  if ((Invoke-Installer) -eq 0) { throw 'NSIS reported success after host registration failed' }
} finally { $lock.Dispose() }
Install-AndCheckHost
$env:FORMICAND_DESKTOP_APP = $Destination
node scripts/desktop-smoke.mjs --basic
if ($LASTEXITCODE -ne 0) { throw "Installed app smoke failed ($LASTEXITCODE)" }

# Another install can take over one browser's registration before uninstall.
$otherManifest = Join-Path $env:RUNNER_TEMP 'other-native-host.json'
Set-Item -LiteralPath $keys[1] -Value $otherManifest
$uninstaller = Join-Path $Destination 'Uninstall Formicand.exe'
$uninstall = Start-Process -FilePath $uninstaller -ArgumentList "/S _?=$Destination" -Wait -PassThru
if ($uninstall.ExitCode -ne 0) { throw "NSIS uninstall exited with $($uninstall.ExitCode)" }
if (Test-Path -LiteralPath $keys[0]) { throw 'Uninstall left its Chrome registration behind' }
if ((Get-Item -LiteralPath $keys[1]).GetValue('') -ne $otherManifest) { throw 'Uninstall removed the replacement Edge registration' }
Remove-Item -LiteralPath $keys[1]
