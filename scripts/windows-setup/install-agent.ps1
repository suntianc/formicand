# Windows PowerShell 5.1, invoked by both the setup program and its uninstaller.
param(
  [Parameter(Mandatory)][string]$Destination,
  [Parameter(Mandatory, ParameterSetName='Install')][string]$Archive,
  # The folder the Agent moves out of. Its programs keep running until the new files are checked.
  [Parameter(ParameterSetName='Install')][string]$Previous,
  [Parameter(Mandatory, ParameterSetName='Uninstall')][switch]$StopOnly
)

$ErrorActionPreference = 'Stop'

function Stop-AgentPrograms([string]$Folder = $Destination) {
  $prefix = $Folder.TrimEnd('\') + '\'
  for ($remaining = 40; ; $remaining--) {
    $running = @(Get-CimInstance Win32_Process | Where-Object {
      $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
    })
    if (!$running.Count) { return }
    # Reserve 11 for processes still present after the last stop attempt.
    if ($remaining -eq 0) { exit 11 }
    foreach ($program in $running) {
      # A process may have exited already. The next scan checks for survivors.
      Stop-Process -Id $program.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Milliseconds 250
  }
}

if ($StopOnly) {
  Stop-AgentPrograms
  # The folder with the queen command, which the service added to PATH (src/kit/install/setup.ts).
  $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
  $old = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
  $bin = $Destination.TrimEnd('\') + '\bin'
  $kept = @($old -split ';' | Where-Object { $_.TrimEnd('\') -ne $bin })
  if ($kept.Count -ne ($old -split ';').Count) {
    $key.SetValue('Path', (@($kept | Where-Object { $_ }) -join ';'), 'ExpandString')
    # The registry class tells no one; this method does, and new terminals read PATH again.
    [Environment]::SetEnvironmentVariable('FORMICAND_PATH_CHANGED', $null, 'User')
  }
  exit 0
}

# Use these fixed paths for all filesystem operations. The business code is the
# rest of app/ after its three independently replaceable subtrees are removed.
$nested = @('app/node_modules', 'app/dist/agent/native', 'app/dist/src/gui')
$components = @('app', 'node') + $nested
$record = 'app/.windows-components.json'

# Detect local changes without reopening thousands of JS files. Record a digest
# of the actual directory entries after extraction, including mtimes and sizes.
function Get-Inventory([string]$Root, [string]$Component) {
  $start = [IO.DirectoryInfo]::new((Join-Path $Root $Component))
  if (!$start.Exists) { return $null }
  $pending = [Collections.Generic.Stack[IO.DirectoryInfo]]::new()
  $pending.Push($start)
  $items = [Collections.Generic.List[string]]::new()
  while ($pending.Count) {
    $dir = $pending.Pop()
    if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $null }
    foreach ($entry in $dir.GetFileSystemInfos()) {
      $path = $entry.FullName.Substring($Root.Length + 1).Replace('\', '/')
      if ($path -eq $record -or $path -in $nested) { continue }
      if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $null }
      if ($entry -is [IO.DirectoryInfo]) {
        $pending.Push($entry)
      } else {
        $items.Add("$path|$($entry.Length)|$($entry.LastWriteTimeUtc.Ticks)")
      }
    }
  }
  $items.Sort([StringComparer]::Ordinal)
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    return [Convert]::ToBase64String($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes(($items -join "|"))))
  } finally {
    $sha.Dispose()
  }
}

function Read-InstalledState {
  $path = Join-Path $Destination $record
  if (![IO.File]::Exists($path)) { return }
  try {
    $state = [IO.File]::ReadAllText($path) | ConvertFrom-Json
    if ($state.format -eq 1) { return $state.components }
  } catch [ArgumentException] {
    # An unreadable JSON record can be rebuilt from the full package.
    return
  }
}

$manifest = [IO.File]::ReadAllText("$Archive.json") | ConvertFrom-Json
if ($manifest.format -ne 1 -or $manifest.sha256 -ne (Get-FileHash -LiteralPath $Archive).Hash) {
  throw 'Invalid Agent archive or manifest'
}
$system = if ([Environment]::Is64BitProcess) { 'System32' } else { 'Sysnative' }
$tar = Join-Path $env:WINDIR "$system\tar.exe"
$hasTar = [IO.File]::Exists($tar)
$installed = Read-InstalledState
$next = @{}
$changed = @()
foreach ($name in $components) {
  $hash = $manifest.components.$name
  if ($hash -notmatch '^[a-f0-9]{64}$') { throw "Invalid Agent component: $name" }
  $previous = $installed.$name
  if ($hasTar -and $previous.hash -eq $hash -and $previous.inventory -and
      $previous.inventory -ceq (Get-Inventory $Destination $name)) {
    $next[$name] = $previous
  } else {
    $changed += $name
  }
}

# Record inverse moves so reused folders also go back if a later swap fails.
$moves = [Collections.Generic.Stack[object]]::new()
function Move-Component([string]$Source, [string]$Target) {
  [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Target))
  [IO.Directory]::Move($Source, $Target)
  $moves.Push(@{ source = $Source; target = $Target })
}

if (!$changed.Count) {
  # Setup starts the tray again after refreshing its shortcuts and registration.
  Stop-AgentPrograms
  if ($Previous) { Stop-AgentPrograms $Previous }
  exit 0
}

# Extract on the destination volume before stopping a working installation. The
# name is short: it adds to paths that Windows PowerShell reads up to 260 characters.
$stage = Join-Path $Destination ('.install-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
[void][IO.Directory]::CreateDirectory($stage)
$keepBackup = $false
try {
  $folders = $changed
  $reuse = @()
  $exclude = @()
  if ('app' -in $changed) {
    # Swap app/ whole, carrying forward any unchanged subtrees by rename.
    $folders = @($changed | Where-Object { $_ -notin $nested })
    $reuse = @($nested | Where-Object { $_ -notin $changed })
    foreach ($name in $reuse) { $exclude += "--exclude=$name" }
  }
  if ($hasTar) {
    # System tar loses arguments that the system's language cannot write, such as
    # the user's name in a path. Give it only names inside its working directory then.
    $local = $Archive
    if ($Archive -match '[^\x00-\x7F]') {
      $local = 'agent.zip'
      [IO.File]::Copy($Archive, "$stage\$local")
    }
    Push-Location -LiteralPath $stage
    try { & $tar -xf $local @exclude @folders } finally { Pop-Location }
    if ($LASTEXITCODE -ne 0) { throw "tar failed ($LASTEXITCODE)" }
    if ($local -ne $Archive) { [IO.File]::Delete("$stage\$local") }
  } else {
    # Windows 10 before 1803 does not ship tar.
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($Archive, $stage)
  }
  $required = @{
    'node' = 'node/node.exe'
    'app' = 'app/dist/agent/cli.js'
    'app/dist/agent/native' = 'app/dist/agent/native/formicand-agent-menu.exe'
  }
  foreach ($name in $changed) {
    if ($required[$name] -and ![IO.File]::Exists((Join-Path $stage $required[$name]))) {
      throw "Missing Agent file: $($required[$name])"
    }
    $inventory = Get-Inventory $stage $name
    if (!$inventory) { throw "Missing Agent component: $name" }
    $next[$name] = @{ hash = $manifest.components.$name; inventory = $inventory }
  }
  $newRecord = Join-Path $stage 'components.json'
  $json = @{ format = 1; components = $next } | ConvertTo-Json -Depth 4
  [IO.File]::WriteAllText($newRecord, $json)

  if ([IO.Directory]::Exists("$Destination\app") -or [IO.Directory]::Exists("$Destination\node")) {
    Stop-AgentPrograms
  }
  if ($Previous) { Stop-AgentPrograms $Previous }
  try {
    foreach ($name in $reuse) {
      Move-Component "$Destination\$name" "$stage\$name"
    }
    foreach ($name in $folders) {
      if ([IO.Directory]::Exists("$Destination\$name")) {
        Move-Component "$Destination\$name" "$stage\old\$name"
      }
      Move-Component "$stage\$name" "$Destination\$name"
    }
    $target = Join-Path $Destination $record
    if ([IO.File]::Exists($target)) {
      [IO.File]::Replace($newRecord, $target, "$stage\previous.json")
    } else {
      [IO.File]::Move($newRecord, $target)
    }
  } catch {
    $keepBackup = $true
    while ($moves.Count) {
      $move = $moves.Pop()
      [IO.Directory]::Move($move.target, $move.source)
    }
    $keepBackup = $false
    throw
  }
} finally {
  if (!$keepBackup) { [IO.Directory]::Delete($stage, $true) }
}
