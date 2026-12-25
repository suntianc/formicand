# Installs from a setup program's window as its owner would: starts it without
# arguments and clicks its buttons. Run on the Windows CI runner's clean profile,
# with PowerShell 7. Screenshots of every step go to -Shots.
param(
  [Parameter(Mandatory)][string]$Installer,
  [Parameter(Mandatory)][ValidateSet('formicand', 'queen', 'both')][string]$Products,
  [Parameter(Mandatory)][string]$Shots
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing, System.Windows.Forms
$uninstall = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$guid = 'e88ba375-94c2-5647-b445-ab06e801cd19'
$keys = @(
  if ($Products -ne 'queen') { "$uninstall\$guid" }
  if ($Products -ne 'formicand') { "$uninstall\FormicandAgent" }
)
if ($keys | Where-Object { Test-Path -LiteralPath $_ }) { throw 'The setup window smoke needs a clean profile' }
$log = Join-Path $env:TEMP 'Formicand-setup.log'
[void](New-Item -ItemType Directory -Force -Path $Shots)
$Shots = (Resolve-Path -LiteralPath $Shots).Path
$shot = 0

function Save-Screen([string]$Name) {
  $script:shot++
  $bounds = [Windows.Forms.Screen]::PrimaryScreen.Bounds
  $picture = [Drawing.Bitmap]::new($bounds.Width, $bounds.Height)
  $graphics = [Drawing.Graphics]::FromImage($picture)
  $graphics.CopyFromScreen($bounds.Location, [Drawing.Point]::Empty, $bounds.Size)
  $picture.Save((Join-Path $Shots ('{0}-{1:00}-{2}.png' -f $Products, $script:shot, $Name)))
  $graphics.Dispose()
  $picture.Dispose()
}

function Open-Window {
  $setup = Start-Process -FilePath $Installer -PassThru
  $null = $setup.Handle # keep the handle so ExitCode stays readable
  for ($i = 0; $i -lt 300; $i++) {
    if ($setup.HasExited) { throw "The setup program exited $($setup.ExitCode) before its window opened" }
    $window = Get-Process formicand-setup-window -ErrorAction SilentlyContinue |
      Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if ($window) {
      Start-Sleep -Milliseconds 700
      return @{ setup = $setup; process = $window; root = [Windows.Automation.AutomationElement]::FromHandle($window.MainWindowHandle) }
    }
    Start-Sleep -Milliseconds 200
  }
  Save-Screen 'no-window'
  throw 'The setup window did not open within a minute'
}

function Find-Button($Window, [string[]]$Names) {
  $buttons = [Windows.Automation.PropertyCondition]::new(
    [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Button)
  foreach ($button in $Window.root.FindAll('Descendants', $buttons)) {
    if ($button.Current.Name -in $Names -and $button.Current.IsEnabled) { return $button }
  }
}

function Click($Window, [string[]]$Names) {
  $button = Find-Button $Window $Names
  if (!$button) { Save-Screen 'missing-button'; throw "The setup window has no button $($Names -join ' / ')" }
  $button.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
}

function Wait-Installed($Window, [string[]]$Done) {
  $timer = [Diagnostics.Stopwatch]::StartNew()
  $seen = [Collections.Generic.List[int]]::new()
  $next = 0
  while ($timer.Elapsed.TotalMinutes -lt 6) {
    $title = $Window.root.Current.Name
    if ($title -match '^(\d+)%' -and (!$seen.Count -or $seen[-1] -ne [int]$Matches[1])) { $seen.Add([int]$Matches[1]) }
    if ($timer.Elapsed.TotalSeconds -ge $next) { Save-Screen 'installing'; $next += 6 }
    if (Find-Button $Window @('Try again', '重试')) {
      Save-Screen 'failed'
      throw "The setup window reports a failure: $(Get-Content -Raw -LiteralPath $log)"
    }
    if (Find-Button $Window $Done) {
      Start-Sleep -Milliseconds 600
      Save-Screen 'installed'
      Write-Host ('{0}: installed in {1:N1}s, progress {2}' -f $Products, $timer.Elapsed.TotalSeconds, ($seen -join ' '))
      return $seen
    }
    Start-Sleep -Milliseconds 200
  }
  Save-Screen 'timeout'
  throw "The setup window did not finish within 6 minutes: $(Get-Content -Raw -LiteralPath $log)"
}

function Wait-Exit($Window) {
  if (!$Window.setup.WaitForExit(30000)) { throw 'The setup program stayed after its window closed' }
  if ($Window.setup.ExitCode -ne 0) { throw "The setup program exited $($Window.setup.ExitCode)" }
}

$done = if ($Products -eq 'queen') { @('Pair a device', '开始配对') } else { @('Open Formicand', '打开 Formicand') }
$window = Open-Window
if ($Products -eq 'both') {
  Save-Screen 'choose'
  Click $window @('Install', '安装')
}
$seen = @(Wait-Installed $window $done)
# The ring must move with the work, not jump from empty to full.
if (@($seen | Where-Object { $_ -gt 5 -and $_ -lt 95 }).Count -lt 3) { throw "The progress did not move: $($seen -join ' ')" }
foreach ($key in $keys) {
  if (!(Test-Path -LiteralPath $key)) { throw "Missing uninstall entry $key" }
}

if ($Products -ne 'formicand') {
  if ($Products -eq 'queen') { Click $window $done } else { Click $window @('Close', '关闭') }
  Wait-Exit $window
  Start-Sleep -Seconds 3
  Save-Screen 'queen-opening'
  # The first start of WebView2 on a machine takes up to ten seconds.
  Start-Sleep -Seconds 12
  Save-Screen 'queen'
  $trays = @(Get-Process formicand-agent-menu -ErrorAction SilentlyContinue)
  if ($trays.Count -ne 1) { throw "Expected one Queen tray program, found $($trays.Count)" }
  # Queen runs now, so the window asks before it closes it.
  $window = Open-Window
  Save-Screen 'running'
  if (!(Find-Button $window @('Cancel', '取消'))) { throw 'The setup window did not ask before closing Queen' }
  Click $window @('Close and reinstall', '关闭并重新安装')
  [void](Wait-Installed $window $done)
}
Click $window @('Close', '关闭')
Wait-Exit $window

foreach ($key in $keys) {
  $command = (Get-Item -LiteralPath $key).GetValue('QuietUninstallString')
  Write-Host "Uninstalling: $command"
  $removal = Start-Process -FilePath $env:ComSpec -ArgumentList "/d /s /c `"$command`"" -PassThru -Wait -WindowStyle Hidden
  if ($removal.ExitCode -ne 0) { throw "Uninstall exited $($removal.ExitCode)" }
  # NSIS copies its uninstaller to the temporary folder and goes on from there.
  for ($i = 0; $i -lt 120 -and (Test-Path -LiteralPath $key); $i++) { Start-Sleep -Milliseconds 500 }
  if (Test-Path -LiteralPath $key) { throw "Uninstall left $key" }
}
