[CmdletBinding()]
param([switch]$InstalledApp)
$ErrorActionPreference = 'Stop'
$destination = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Formicand\BrowserHandoff'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$source = Join-Path $PSScriptRoot 'NativeHost.cs'
$binary = Join-Path $destination ('FormicandBrowserHost-' + (Get-FileHash -Algorithm SHA256 -LiteralPath $source).Hash.Substring(0,16) + '.exe')
$extension = Join-Path $destination 'extension'
[IO.Directory]::CreateDirectory($extension) | Out-Null
if (!(Test-Path -LiteralPath $binary -PathType Leaf)) {
  $staged = $binary + '.' + [guid]::NewGuid() + '.exe'
  try {
    & $compiler /nologo /target:winexe /optimize+ "/out:$staged" /reference:System.Web.Extensions.dll $source
    if ($LASTEXITCODE -ne 0) { throw 'Could not build the Windows native messaging host.' }
    [IO.File]::Move($staged, $binary)
  } finally { if ([IO.File]::Exists($staged)) { [IO.File]::Delete($staged) } }
}
Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'extension') | ForEach-Object {
  Copy-Item -LiteralPath $_.FullName -Destination $extension -Recurse -Force
}
$key = (Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $extension 'manifest.json') | ConvertFrom-Json).key
$sha = [Security.Cryptography.SHA256]::Create()
try { $digest = $sha.ComputeHash([Convert]::FromBase64String($key)) } finally { $sha.Dispose() }
$hex = ([BitConverter]::ToString($digest,0,16)).Replace('-','').ToLowerInvariant()
$id = -join ($hex.ToCharArray() | ForEach-Object { [char](97+[Convert]::ToInt32($_.ToString(),16)) })
# A packaged installation owns its manifest. A source checkout can still
# register its own host even while a packaged version is installed.
$manifest = if ($InstalledApp) { Join-Path $PSScriptRoot 'native-host.json' } else { Join-Path $destination 'native-host.json' }
$settings = @{
  name = 'com.formicand.browser_handoff'
  description = 'Formicand browser tab handoff'
  path = $binary
  type = 'stdio'
  allowed_origins = @("chrome-extension://$id/", 'chrome-extension://ehfbjpbijognohneppdfbplkcmceimif/')
}
[IO.File]::WriteAllText($manifest,($settings | ConvertTo-Json),[Text.UTF8Encoding]::new($false))
# NSIS and an interactive shell can launch different PowerShell architectures.
# Use the x64 installer's registry view in either case.
$currentUser = [Microsoft.Win32.RegistryKey]::OpenBaseKey('CurrentUser', 'Registry64')
try {
  foreach ($vendor in 'Google\Chrome','Microsoft\Edge') {
    $reg = $currentUser.CreateSubKey("Software\$vendor\NativeMessagingHosts\com.formicand.browser_handoff")
    try { $reg.SetValue('',$manifest) } finally { $reg.Dispose() }
  }
} finally { $currentUser.Dispose() }
Write-Output "Load this unpacked extension in Chrome or Edge: $extension"
