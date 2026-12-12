# Windows PowerShell 5.1, invoked by both the setup program and its uninstaller.
param(
  [Parameter(Mandatory)][string]$Destination,
  [Parameter(Mandatory, ParameterSetName='Install')][string]$Archive,
  [Parameter(Mandatory, ParameterSetName='Uninstall')][switch]$StopOnly
)

$ErrorActionPreference = 'Stop'

function Stop-AgentPrograms {
  $prefix = $Destination.TrimEnd('\') + '\'
  for ($attempt = 0; $attempt -lt 40; $attempt++) {
    $running = @(Get-CimInstance Win32_Process | Where-Object {
      $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
    })
    if (!$running.Count) { return }
    foreach ($program in $running) {
      # A process may have exited already. The next scan checks for survivors.
      Stop-Process -Id $program.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Milliseconds 250
  }
  exit 11
}

if ($StopOnly) {
  Stop-AgentPrograms
  exit 0
}

# Extract on the destination volume before stopping a working installation.
$stage = Join-Path $Destination ('.install-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($stage)
$keepBackup = $false
try {
  $system = if ([Environment]::Is64BitProcess) { 'System32' } else { 'Sysnative' }
  $tar = Join-Path $env:WINDIR "$system\tar.exe"
  if ([IO.File]::Exists($tar)) {
    & $tar -xf $Archive -C $stage
    if ($LASTEXITCODE -ne 0) { throw "tar failed ($LASTEXITCODE)" }
  } else {
    # Windows 10 before 1803 does not ship tar.
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($Archive, $stage)
  }
  foreach ($file in 'node\node.exe', 'app\dist\agent\cli.js', 'app\dist\agent\native\formicand-agent-menu.exe') {
    if (![IO.File]::Exists((Join-Path $stage $file))) { throw "Missing Agent file: $file" }
  }

  $folders = 'app', 'node'
  if ([IO.Directory]::Exists("$Destination\app") -or [IO.Directory]::Exists("$Destination\node")) {
    Stop-AgentPrograms
  }
  try {
    foreach ($name in $folders) {
      if ([IO.Directory]::Exists("$Destination\$name")) {
        [IO.Directory]::Move("$Destination\$name", "$stage\old-$name")
      }
      [IO.Directory]::Move("$stage\$name", "$Destination\$name")
    }
  } catch {
    # Keep the backup on disk if even restoring it fails.
    $keepBackup = $true
    foreach ($name in $folders) {
      if (![IO.Directory]::Exists("$stage\$name")) {
        [IO.Directory]::Move("$Destination\$name", "$stage\$name")
      }
      if ([IO.Directory]::Exists("$stage\old-$name")) {
        [IO.Directory]::Move("$stage\old-$name", "$Destination\$name")
      }
    }
    $keepBackup = $false
    throw
  }
} finally {
  if (!$keepBackup) { [IO.Directory]::Delete($stage, $true) }
}
