param([Parameter(Mandatory)][string]$Stage)
$ErrorActionPreference = 'Stop'
$system = if ([Environment]::Is64BitProcess) { 'System32' } else { 'Sysnative' }
$tar = "$env:WINDIR\$system\tar.exe"

# The two archives have disjoint top-level entries. Wait for both even if the
# second launch fails, so NSIS can safely remove the stage on any failure.
$workers = @()
try {
  foreach ($name in 'resources', 'runtime') {
    $start = [Diagnostics.ProcessStartInfo]::new($tar, "-xf ""$PSScriptRoot\$name.7z""")
    $start.WorkingDirectory = $Stage
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $workers += [Diagnostics.Process]::Start($start)
  }
} finally {
  foreach ($worker in $workers) { $worker.WaitForExit() }
}
foreach ($worker in $workers) {
  if ($worker.ExitCode -ne 0) {
    throw "tar failed ($($worker.ExitCode)) for $($worker.StartInfo.Arguments)"
  }
}
