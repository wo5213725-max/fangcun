[CmdletBinding()]
param([string]$LanIp)

$ErrorActionPreference = 'Stop'
$port = 43127

function Test-PrivateIpv4([string]$Address) {
    $parsed = $null
    if (-not [Net.IPAddress]::TryParse($Address, [ref]$parsed) -or $parsed.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork) { return $false }
    $bytes = $parsed.GetAddressBytes()
    return $bytes[0] -eq 10 -or ($bytes[0] -eq 172 -and $bytes[1] -ge 16 -and $bytes[1] -le 31) -or ($bytes[0] -eq 192 -and $bytes[1] -eq 168)
}

if ([string]::IsNullOrWhiteSpace($LanIp)) {
    $LanIp = Get-NetIPConfiguration | Where-Object { $null -ne $_.IPv4DefaultGateway } | ForEach-Object { $_.IPv4Address.IPAddress } | Where-Object { Test-PrivateIpv4 $_ } | Select-Object -First 1
}
if (-not (Test-PrivateIpv4 $LanIp)) { throw 'No active private IPv4 address was found. Pass -LanIp explicitly.' }

$adminScript = Join-Path $PSScriptRoot 'configure-lan-network-admin.ps1'
$arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"{0}"' -f $adminScript), '-LanIp', $LanIp, '-Port', $port)
$process = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList $arguments
if ($process.ExitCode -ne 0) { throw "Administrator setup failed with exit code $($process.ExitCode)." }

$dataDirectory = Join-Path $env:LOCALAPPDATA 'Fangcun'
$settingsPath = Join-Path $dataDirectory 'desktop.json'
if (-not (Test-Path -LiteralPath $settingsPath -PathType Leaf)) { throw "Desktop settings do not exist: $settingsPath" }
$settings = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json
$settings | Add-Member -NotePropertyName lanOrigin -NotePropertyValue "http://${LanIp}:${port}" -Force
$json = $settings | ConvertTo-Json -Depth 8
[IO.File]::WriteAllText($settingsPath, $json + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))

Write-Output "LAN_ORIGIN=http://${LanIp}:${port}"
Write-Output 'Restart Fangcun so the Gateway listens on the configured LAN address.'
