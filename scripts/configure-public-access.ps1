param(
  [Parameter(Mandatory = $true)][string]$PublicUrl
)

$ErrorActionPreference = 'Stop'

function Get-CaddyPath {
  $command = Get-Command 'caddy.exe' -ErrorAction SilentlyContinue
  if ($null -ne $command) { return $command.Source }
  $packageRoot = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
  $candidate = Get-ChildItem -LiteralPath $packageRoot -Filter 'caddy.exe' -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -eq $candidate) { throw 'Caddy is not installed.' }
  return $candidate.FullName
}

$uri = [Uri]$PublicUrl
$origin = $uri.GetLeftPart([UriPartial]::Authority).TrimEnd([char]'/')
if (-not $uri.IsAbsoluteUri -or $uri.Scheme -ne 'https' -or $origin -ne $PublicUrl.TrimEnd([char]'/')) {
  throw 'PublicUrl must be an HTTPS root URL, for example https://codex.example.net/'
}
if (-not [string]::IsNullOrWhiteSpace($uri.UserInfo)) {
  throw 'PublicUrl must not contain user information.'
}
if ($uri.HostNameType -ne [UriHostNameType]::Dns -or $uri.Port -lt 1 -or $uri.Port -gt 65535) {
  throw 'PublicUrl must use a public DNS name and valid HTTPS port.'
}

$caddyPath = Get-CaddyPath
$dataRoot = Join-Path $env:LOCALAPPDATA 'Fangcun'
New-Item -ItemType Directory -Force -Path $dataRoot | Out-Null

$publicAccessPath = Join-Path $dataRoot 'public-access.json'
$publicAccess = [ordered]@{
  origin = $origin
  updatedAt = [DateTime]::UtcNow.ToString('o')
}
$json = $publicAccess | ConvertTo-Json
[System.IO.File]::WriteAllText($publicAccessPath, $json + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))

$desktopSettingsPath = Join-Path $dataRoot 'desktop.json'
if (-not (Test-Path -LiteralPath $desktopSettingsPath -PathType Leaf)) {
  throw 'Fangcun desktop settings are missing. Start the Windows desktop app once, then retry.'
}
$desktopSettings = Get-Content -LiteralPath $desktopSettingsPath -Raw -Encoding UTF8 | ConvertFrom-Json
$desktopSettings | Add-Member -NotePropertyName 'publicOrigin' -NotePropertyValue $origin -Force
$desktopJson = $desktopSettings | ConvertTo-Json -Depth 8
$desktopTempPath = "$desktopSettingsPath.tmp"
[System.IO.File]::WriteAllText($desktopTempPath, $desktopJson + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
Move-Item -LiteralPath $desktopTempPath -Destination $desktopSettingsPath -Force

$siteAddress = if ($uri.IsDefaultPort) { $uri.DnsSafeHost } else { '{0}:{1}' -f $uri.DnsSafeHost, $uri.Port }
$caddyfilePath = Join-Path $dataRoot 'Caddyfile'
$caddyfile = @"
$siteAddress {
	@blocked path /api/v1/admin/* /api/v1/desktop/bootstrap/complete
	respond @blocked 403
	reverse_proxy 127.0.0.1:43127
}
"@
[System.IO.File]::WriteAllText($caddyfilePath, $caddyfile, [System.Text.UTF8Encoding]::new($false))

& $caddyPath fmt --overwrite $caddyfilePath
if ($LASTEXITCODE -ne 0) { throw 'Caddy configuration formatting failed.' }
& $caddyPath validate --config $caddyfilePath --adapter caddyfile
if ($LASTEXITCODE -ne 0) { throw 'Caddy configuration validation failed.' }

Write-Output "Public origin saved: $origin"
Write-Output "Fangcun desktop settings updated: $desktopSettingsPath"
Write-Output "Caddy configuration saved: $caddyfilePath"
Write-Output 'Restart Fangcun, then run scripts\enable-public-access.ps1 after DDNS and router forwarding are ready.'
