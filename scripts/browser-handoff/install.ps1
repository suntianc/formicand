[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$destination = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Formicand\BrowserHandoff'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$binary = Join-Path $destination 'FormicandBrowserHost.exe'
$extension = Join-Path $destination 'extension'
[IO.Directory]::CreateDirectory($extension) | Out-Null
& $compiler /nologo /target:winexe /optimize+ "/out:$binary" /reference:System.Web.Extensions.dll (Join-Path $PSScriptRoot 'NativeHost.cs')
if ($LASTEXITCODE -ne 0) { throw 'Could not build the Windows native messaging host.' }
Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'extension') -File | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $extension -Force }
$key = (Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $extension 'manifest.json') | ConvertFrom-Json).key
$sha = [Security.Cryptography.SHA256]::Create()
try { $digest = $sha.ComputeHash([Convert]::FromBase64String($key)) } finally { $sha.Dispose() }
$hex = ([BitConverter]::ToString($digest,0,16)).Replace('-','').ToLowerInvariant()
$id = -join ($hex.ToCharArray() | ForEach-Object { [char](97+[Convert]::ToInt32($_.ToString(),16)) })
$manifest = Join-Path $destination 'native-host.json'
$settings = @{name='com.formicand.browser_handoff';description='Formicand browser tab handoff';path=$binary;type='stdio';allowed_origins=@("chrome-extension://$id/")}
[IO.File]::WriteAllText($manifest,($settings | ConvertTo-Json),[Text.UTF8Encoding]::new($false))
foreach ($vendor in 'Google\Chrome','Microsoft\Edge') {
  $reg = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Software\$vendor\NativeMessagingHosts\com.formicand.browser_handoff")
  try { $reg.SetValue('',$manifest) } finally { $reg.Dispose() }
}
Write-Output "Load this unpacked extension in Chrome or Edge: $extension"
