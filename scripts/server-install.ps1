# Installs Formicand without a window, for a machine that Queen and your other
# computers work in, for the current user of Windows and without administrator
# rights. In PowerShell:
#
#   irm https://raw.githubusercontent.com/suntianc/formicand/main/scripts/server-install.ps1 | iex
#
# It downloads the newest release's package, checks it against the SHA-256
# published beside it, unpacks it under %LOCALAPPDATA%\formicand-server and
# hands over to `formicand setup`, which adds the command and starts the
# service at login and, the first time, asks for a pairing code from Queen.
# Running it again installs the newest version over the old one; the service
# then updates itself.
#
# $env:FORMICAND_VERSION = '<version>' beforehand installs that version instead.
#
# From Move-FormicandFolder on it is the same as agent-install.ps1.
$install = @{
  Product = 'formicand-server'
  Label = 'Formicand'
  Command = 'formicand'
  Entry = 'dist\src\cli\server.js'
  Installing = 'FORMICAND_INSTALLING'
  Version = $env:FORMICAND_VERSION
}

# Windows refuses while a program runs from the folder, and for a moment after
# writing, while a virus scanner reads what is new. It moves whole or not at all.
function Move-FormicandFolder($From, $To) {
  for ($tries = 0; ; $tries++) {
    try { return [IO.Directory]::Move($From, $To) } catch { if ($tries -ge 25) { throw } }
    Start-Sleep -Milliseconds 200
  }
}

function Install-FormicandPackage($Product, $Label, $Command, $Entry, $Installing, $Version) {
  $ErrorActionPreference = 'Stop'
  # The progress bar of Windows PowerShell slows a download down many times.
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $repository = 'suntianc/formicand'

  $processor = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  if ($processor -ne 'AMD64') { throw "Windows 上只支持 x64 处理器，这台是 $processor" }
  $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
  if (![IO.File]::Exists($tar)) { throw '需要 Windows 10 1803 或更新的系统' }

  if (!$Version) {
    # The newest release that has a package for Windows; prereleases count, as for the desktop App.
    $releases = Invoke-RestMethod "https://api.github.com/repos/$repository/releases?per_page=20"
    $pattern = '^' + [regex]::Escape($Product) + '-([0-9][0-9A-Za-z.-]*)-win-x64\.zip$'
    $Version = $releases | ForEach-Object { $_.assets } | ForEach-Object { if ($_.name -match $pattern) { $Matches[1] } } | Select-Object -First 1
    if (!$Version) { throw "发布页上还没有 Windows x64 的 $Label" }
  }
  if ($Version -notmatch '^[0-9A-Za-z.-]+$') { throw "版本号不对：$Version" }

  $name = "$Product-$Version-win-x64.zip"
  $base = "https://github.com/$repository/releases/download/v$Version"
  $root = Join-Path $env:LOCALAPPDATA $Product
  $target = "$root\versions\$Version"
  $partial = "$root\versions\.$Version.partial"
  $work = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($work)
  try {
    Write-Host "正在下载 $Label $Version（Windows x64）…"
    Invoke-WebRequest -UseBasicParsing "$base/$name" -OutFile "$work\$name"
    Invoke-WebRequest -UseBasicParsing "$base/$name.sha256" -OutFile "$work\$name.sha256"
    $expected = ([IO.File]::ReadAllText("$work\$name.sha256") -split '\s')[0]
    # Not with Get-FileHash, which Windows PowerShell does not find when started from PowerShell 7.
    $file = [IO.File]::OpenRead("$work\$name")
    try { $actual = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($file)) -replace '-' } finally { $file.Dispose() }
    if ($actual -ne $expected) {
      throw '下载的文件和发布页的 SHA-256 不一致，已停止安装'
    }
    if ([IO.Directory]::Exists($partial)) { [IO.Directory]::Delete($partial, $true) }
    [void][IO.Directory]::CreateDirectory($partial)
    # This tar opens no path with letters the system's code page lacks, as a user's name may have.
    [IO.File]::Move("$work\$name", "$partial\package.zip")
    Push-Location -LiteralPath $partial
    try { & $tar -xf package.zip } finally { Pop-Location }
    if ($LASTEXITCODE -ne 0) { throw "解包失败（$LASTEXITCODE）" }
    [IO.File]::Delete("$partial\package.zip")
  } finally {
    [IO.Directory]::Delete($work, $true)
  }
  if ([IO.Directory]::Exists($target)) {
    # The same version again: it stops, and is moved aside whole for setup to remove.
    $installed = [IO.File]::Exists("$root\bin\$Command.cmd")
    if ($installed) { & "$root\bin\$Command.cmd" stop }
    try { Move-FormicandFolder $target "$root\versions\.$Version.$([guid]::NewGuid().ToString('N'))" } catch {
      if ($installed) { & "$root\bin\$Command.cmd" start }
      throw "还有程序在用 $Label $Version，例如正在干活的 Agent 或开着的对话，没有重装；等它们结束后再运行一次"
    }
  }
  Move-FormicandFolder $partial $target

  # Setup adds the folder with the command for terminals opened later.
  if (($env:Path -split ';') -notcontains "$root\bin") { $env:Path = $env:Path.TrimEnd(';') + ";$root\bin" }
  [Environment]::SetEnvironmentVariable($Installing, '1')
  try {
    & "$target\node\node.exe" "$target\app\$Entry" setup
  } finally {
    [Environment]::SetEnvironmentVariable($Installing, $null)
  }
}

# Called on the last line, so a download cut short runs nothing. An error is
# shown and leaves the terminal open, as `exit` in what iex runs would close it.
try { Install-FormicandPackage @install } catch { Write-Host "$($install.Command): $_" -ForegroundColor Red }
