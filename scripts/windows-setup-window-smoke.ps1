# Installs from a setup program's window as its owner would: starts it without
# arguments, picks folders in Windows' own dialog and clicks its buttons. Installs
# in one folder, moves to another, and updates there. Run on the Windows CI
# runner's clean profile, with PowerShell 7. Screenshots of every step go to -Shots.
#
# -Previous names the setup program of an earlier release for the same products. It
# is installed first, where it puts itself, and moved from there.
param(
  [Parameter(Mandatory)][string]$Installer,
  [Parameter(Mandatory)][ValidateSet('formicand', 'queen', 'both')][string]$Products,
  [Parameter(Mandatory)][string]$Shots,
  [string]$Previous
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing, System.Windows.Forms
Add-Type -Namespace SetupSmoke -Name Native -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode)]
public static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr wide, string text);
[DllImport("user32.dll", CharSet = CharSet.Unicode)]
public static extern bool PostMessage(IntPtr window, uint message, IntPtr wide, IntPtr extra);
'@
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

# Picks a folder in the dialog that the window's Change button opens.
function Select-Place($Window, [string]$Place) {
  if (!(Test-Path -LiteralPath $Place)) { [void](New-Item -ItemType Directory -Path $Place) }
  Click $Window @('Change where to install', '更改安装位置')
  $ours = [Windows.Automation.AndCondition]::new(
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, $Window.process.Id),
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ClassNameProperty, '#32770'))
  $named = { param($id) [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::AutomationIdProperty, $id) }
  for ($i = 0; $i -lt 100; $i++) {
    $dialog = [Windows.Automation.AutomationElement]::RootElement.FindFirst('Descendants', $ours)
    $field = if ($dialog) { $dialog.FindFirst('Descendants', (& $named '1152')) }
    if ($field) { break }
    Start-Sleep -Milliseconds 200
  }
  if (!$field) { Save-Screen 'no-dialog'; throw 'The folder dialog did not open' }
  # PowerShell 7's automation reads the dialog's own controls but cannot operate them.
  [void][SetupSmoke.Native]::SendMessage($field.Current.NativeWindowHandle, 0x000C, 0, $Place) # WM_SETTEXT
  Start-Sleep -Milliseconds 400
  Save-Screen 'dialog'
  $select = $dialog.FindFirst('Children', (& $named '1'))
  [void][SetupSmoke.Native]::PostMessage($select.Current.NativeWindowHandle, 0x00F5, 0, 0) # BM_CLICK
  for ($i = 0; $i -lt 50; $i++) {
    if (![Windows.Automation.AutomationElement]::RootElement.FindFirst('Descendants', $ours)) { break }
    Start-Sleep -Milliseconds 200
  }
  if ($i -eq 50) { Save-Screen 'dialog-stays'; throw "The folder dialog did not take $Place" }
  Start-Sleep -Milliseconds 700
}

$own = @{ formicand = 'Formicand'; queen = 'Formicand Agent' }
$chosen = @(if ($Products -eq 'both') { 'formicand', 'queen' } else { $Products })
$main = @{ formicand = 'Formicand.exe'; queen = 'app\dist\agent\cli.js' }
function Get-Registered([string]$Product) {
  $key = if ($Product -eq 'queen') { "$uninstall\FormicandAgent" } else { "HKCU:\Software\$guid" }
  return (Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue).InstallLocation
}

# WScript.Shell, the usual way, gives letters beyond the system's language back as question marks.
function Get-LinkTarget([string]$Link) {
  $item = (New-Object -ComObject Shell.Application).NameSpace((Split-Path $Link)).ParseName((Split-Path $Link -Leaf))
  if (!$item) { throw "There is no $Link" }
  return $item.GetLink.Path
}

# Everything that names the folder has to name this one, and nothing may be left in the old one.
function Assert-Place([string]$Place, [string[]]$Left = @()) {
  foreach ($product in $chosen) {
    $folder = Join-Path $Place $own[$product]
    if (!(Test-Path -LiteralPath (Join-Path $folder $main[$product]))) { throw "$product is not in $folder" }
    if ((Get-Registered $product) -ne $folder) { throw "$product is registered in $(Get-Registered $product), not $folder" }
    $name = if ($product -eq 'queen') { 'Formicand Agent' } else { 'Formicand' }
    $target = Get-LinkTarget (Join-Path ([Environment]::GetFolderPath('Programs')) "$name.lnk")
    if (!$target.StartsWith("$folder\", [StringComparison]::OrdinalIgnoreCase)) { throw "The Start menu opens $target" }
  }
  if ('queen' -in $chosen) {
    $folder = Join-Path $Place $own.queen
    $login = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run').'Formicand Agent'
    if (!$login.StartsWith("`"$folder\")) { throw "Queen opens at login from $login" }
    # The service adds its command once it runs.
    for ($i = 0; $i -lt 120 -and !(Test-Path -LiteralPath "$folder\bin\queen.cmd"); $i++) { Start-Sleep -Milliseconds 500 }
    $path = [Environment]::GetEnvironmentVariable('Path', 'User') -split ';'
    if ("$folder\bin" -notin $path) { throw "PATH misses $folder\bin: $path" }
    if ($stale = $path | Where-Object { $_.TrimEnd('\') -like '*\Formicand Agent\bin' -and $_ -ne "$folder\bin" }) { throw "PATH still has $stale" }
  }
  foreach ($vendor in 'Google\Chrome', 'Microsoft\Edge') {
    $manifest = (Get-Item "HKCU:\Software\$vendor\NativeMessagingHosts\com.formicand.browser_handoff").GetValue('')
    if (!(Test-Path -LiteralPath $manifest) -or !$manifest.StartsWith("$Place\", [StringComparison]::OrdinalIgnoreCase)) {
      throw "The browser's host is registered at $manifest"
    }
    if (!(Test-Path -LiteralPath (Get-Content -Raw -LiteralPath $manifest | ConvertFrom-Json).path)) { throw 'The registered browser host is missing' }
  }
  foreach ($folder in $Left) {
    if (Test-Path -LiteralPath $folder) { throw "Left in ${folder}: $((Get-ChildItem -LiteralPath $folder -Recurse -Force | Select-Object -First 5).FullName)" }
  }
}

# Runs the setup program without its window, as an update or a script does.
function Invoke-Setup([string]$Arguments) {
  $run = Start-Process -FilePath $Installer -ArgumentList ("/S $Arguments".Trim()) -PassThru
  $null = $run.Handle
  if (!$run.WaitForExit(300000)) { Save-Screen 'silent-timeout'; throw "The setup program did not finish: $Arguments" }
  return $run.ExitCode
}

$done = if ($Products -eq 'queen') { @('Pair a device', '开始配对') } else { @('Open Formicand', '打开 Formicand') }
# Another drive when there is one. First a name that needs care, with a space, letters beyond the
# system's language and the most characters the window takes, then the drive itself.
$drive = Get-CimInstance Win32_LogicalDisk -Filter 'DriveType = 3' |
  Where-Object { $_.DeviceID -ne $env:SystemDrive -and $_.FreeSpace -gt 4GB } | Select-Object -First 1
$second = if ($drive) { $drive.DeviceID } else { $env:SystemDrive }
$first = "$second\我的 Apps".PadRight(95 - ($chosen | ForEach-Object { $own[$_].Length } | Measure-Object -Maximum).Maximum, 'x')
Write-Host "Places: $first, $second\"

if ($Previous) {
  $install = Start-Process -FilePath $Previous -ArgumentList '/S' -PassThru
  $null = $install.Handle
  if (!$install.WaitForExit(300000) -or $install.ExitCode -ne 0) { throw "The previous release did not install ($($install.ExitCode))" }
  $before = @($chosen | ForEach-Object { Get-Registered $_ })
  Write-Host "Previous release in: $($before -join ', ')"
  $link = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Formicand.lnk'
  $taskbar = Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar'
  if ('formicand' -in $chosen) {
    # As pinned to the taskbar; the one on the desktop was deleted by its owner.
    [void](New-Item -ItemType Directory -Force -Path $taskbar)
    Move-Item -LiteralPath $link -Destination $taskbar
  }
  if ('queen' -in $chosen) { Start-Sleep -Seconds 8 }
} else {
  $window = Open-Window
  Save-Screen 'choose'
  # A place that needs an administrator cannot be used.
  Select-Place $window $env:ProgramFiles
  Save-Screen 'refused'
  if (Find-Button $window @('Install', '安装')) { throw 'The window would install in Program Files' }
  Select-Place $window $first
  Save-Screen 'place'
  Click $window @('Install', '安装')
  $seen = @(Wait-Installed $window $done)
  # The ring must move with the work, not jump from empty to full.
  if (@($seen | Where-Object { $_ -gt 5 -and $_ -lt 95 }).Count -lt 3) { throw "The progress did not move: $($seen -join ' ')" }
  if ($Products -eq 'queen') { Click $window $done } else { Click $window @('Close', '关闭') }
  Wait-Exit $window
  if ('queen' -in $chosen) {
    Start-Sleep -Seconds 3
    Save-Screen 'queen-opening'
    # The first start of WebView2 on a machine takes up to ten seconds.
    Start-Sleep -Seconds 12
    Save-Screen 'queen'
    $trays = @(Get-Process formicand-agent-menu -ErrorAction SilentlyContinue)
    if ($trays.Count -ne 1) { throw "Expected one Queen tray program, found $($trays.Count)" }
  }
  Assert-Place $first
  $before = @($chosen | ForEach-Object { Join-Path $first $own[$_] })
}

# A file in use keeps Formicand where it is, whole, and leaves nothing in the other folder.
if (!$Previous -and $Products -eq 'formicand') {
  $files = { @(Get-ChildItem -LiteralPath $before[0] -Recurse -File -Force).Count }
  $whole = & $files
  $lock = [IO.File]::Open("$($before[0])\resources\app\package.json", 'Open', 'Read', 'None')
  try {
    $code = Invoke-Setup "/D=$second\Formicand"
  } finally { $lock.Dispose() }
  if ($code -eq 0) { throw 'The move succeeded with a file in use' }
  Assert-Place $first "$second\Formicand"
  if ((& $files) -ne $whole) { throw "The move that gave up left $(& $files) of $whole files" }
  Write-Host "A file in use: exit $code, all $whole files are still there"

  # The browser's host is registered last, when the old folder is gone. If that fails the shortcuts
  # open the new one all the same, and installing again completes it.
  $lock = [IO.File]::Open("$env:LOCALAPPDATA\Formicand\BrowserHandoff\extension\manifest.json", 'Open', 'ReadWrite', 'None')
  try {
    if ((Invoke-Setup "/D=$second\Formicand") -eq 0) { throw 'The setup program hid that the browser host was not registered' }
  } finally { $lock.Dispose() }
  $target = Get-LinkTarget (Join-Path ([Environment]::GetFolderPath('Programs')) 'Formicand.lnk')
  if ($target -ne "$second\Formicand\Formicand.exe") { throw "After the failure the Start menu opens $target" }
  if ($code = Invoke-Setup) { throw "Installing again exited $code" }
  Assert-Place $second $before
  if ($code = Invoke-Setup "/D=$($before[0])") { throw "Moving back exited $code" }
  Assert-Place $first "$second\Formicand"
}

# Move it. Queen runs now, so the window says that it closes it.
$window = Open-Window
Save-Screen 'installed-here'
Select-Place $window "$second\"
Save-Screen 'move'
# An earlier release may not have started Queen after installing in the background.
$move = if ('queen' -in $chosen) { @('Close and move', '关闭并移动') } else { @('Move', '移动') }
if ($Previous) { $move += 'Move', '移动' }
Click $window $move
[void](Wait-Installed $window $done)
Click $window @('Close', '关闭')
Wait-Exit $window
Assert-Place $second $before
if ($Previous -and 'formicand' -in $chosen) {
  $target = Get-LinkTarget (Join-Path $taskbar 'Formicand.lnk')
  if ($target -ne "$second\Formicand\Formicand.exe") { throw "The taskbar still opens $target" }
  if (Test-Path -LiteralPath $link) { throw 'The deleted desktop shortcut came back' }
}

# An update in the background names no folder and stays in this one.
$stale = "$second\Formicand\before-update.txt"
if ('formicand' -in $chosen) { Set-Content -LiteralPath $stale -Value 'x' }
$timer = [Diagnostics.Stopwatch]::StartNew()
if ($code = Invoke-Setup) { throw "The update exited $code" }
Write-Host ('{0}: updated in place in {1:N1}s' -f $Products, $timer.Elapsed.TotalSeconds)
Assert-Place $second $before
if (Test-Path -LiteralPath $stale) { throw 'The update did not replace the files' }
if (Get-ChildItem -LiteralPath "$second\" -Filter '*.removing') { throw 'The update left the renamed old folder' }

$last = $second
if ($Products -eq 'queen') {
  $folder = "$second\$($own.queen)"
  # The old files go after a move, and a folder among them would go too.
  if ((Invoke-Setup "/D=$folder\app\inside") -eq 0) { throw 'Queen went into the folder that she moves out of' }
  Assert-Place $second
  # Deleted by hand and installed elsewhere: nothing may still name the old folder.
  $path = [Environment]::GetEnvironmentVariable('Path', 'User')
  [Environment]::SetEnvironmentVariable('Path', "$path;$folder\bin\", 'User')
  for ($i = 0; $i -lt 40 -and (Test-Path -LiteralPath $folder); $i++) {
    Get-Process | Where-Object { $_.Path -like "$folder\*" } | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
    Remove-Item -LiteralPath $folder -Recurse -Force -ErrorAction SilentlyContinue
  }
  if ($code = Invoke-Setup "/D=$first\$($own.queen)") { throw "Installing after the folder was deleted exited $code" }
  Assert-Place $first $folder
  $last = $first
}

foreach ($key in $keys) {
  $command = (Get-Item -LiteralPath $key).GetValue('QuietUninstallString')
  Write-Host "Uninstalling: $command"
  $removal = Start-Process -FilePath $env:ComSpec -ArgumentList "/d /s /c `"$command`"" -PassThru -Wait -WindowStyle Hidden
  if ($removal.ExitCode -ne 0) { throw "Uninstall exited $($removal.ExitCode)" }
  # NSIS copies its uninstaller to the temporary folder and goes on from there.
  for ($i = 0; $i -lt 120 -and (Test-Path -LiteralPath $key); $i++) { Start-Sleep -Milliseconds 500 }
  if (Test-Path -LiteralPath $key) { throw "Uninstall left $key" }
}
foreach ($product in $chosen) {
  $folder = Join-Path $last $own[$product]
  for ($i = 0; $i -lt 60 -and (Test-Path -LiteralPath $folder); $i++) { Start-Sleep -Milliseconds 500 }
  if (Test-Path -LiteralPath $folder) { throw "Uninstall left $folder" }
}
