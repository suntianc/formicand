param([Parameter(Mandatory)][string]$Stage)
$ErrorActionPreference = 'Stop'
$system = if ([Environment]::Is64BitProcess) { 'System32' } else { 'Sysnative' }
$tar = "$env:WINDIR\$system\tar.exe"

# The two archives have disjoint top-level entries. Wait for both even if the
# second launch fails, so NSIS can safely remove the stage on any failure.
$workers = @()
$copies = @()
try {
  foreach ($name in 'resources', 'runtime') {
    $archive = "$PSScriptRoot\$name.7z"
    # System tar loses non-ASCII arguments. Keep its working directory on the
    # target volume and preserve both original archives for the NSIS retry.
    if ($PSScriptRoot -match '[^\x00-\x7F]') {
      $local = ".formicand-$name.7z"
      $copy = [IO.Path]::Combine($Stage, $local)
      [IO.File]::Copy($archive, $copy)
      $copies += $copy
      $archive = $local
    }
    $start = [Diagnostics.ProcessStartInfo]::new($tar, "-xf ""$archive""")
    $start.WorkingDirectory = $Stage
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $workers += [Diagnostics.Process]::Start($start)
  }
} finally {
  foreach ($worker in $workers) { $worker.WaitForExit() }
  foreach ($copy in $copies) { [IO.File]::Delete($copy) }
}
foreach ($worker in $workers) {
  if ($worker.ExitCode -ne 0) {
    throw "tar failed ($($worker.ExitCode)) for $($worker.StartInfo.Arguments)"
  }
}
