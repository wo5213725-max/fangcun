[CmdletBinding()]
param([string]$LanIp)

$ErrorActionPreference = 'Stop'
$settingsPath = Join-Path (Join-Path $env:LOCALAPPDATA 'Fangcun') 'desktop.json'
if ([string]::IsNullOrWhiteSpace($LanIp) -and (Test-Path -LiteralPath $settingsPath -PathType Leaf)) {
    $settings = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json
    if ($settings.lanOrigin -match '^http://([0-9.]+):43127$') { $LanIp = $Matches[1] }
}
if ([string]::IsNullOrWhiteSpace($LanIp)) { throw 'Pass the LAN IPv4 address to remove.' }

$command = "netsh interface portproxy delete v4tov4 listenaddress=$LanIp listenport=43127 | Out-Null; Get-NetFirewallRule -DisplayName 'Fangcun LAN' -ErrorAction SilentlyContinue | Remove-NetFirewallRule"
$process = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', $command)
if ($process.ExitCode -ne 0) { throw "Administrator cleanup failed with exit code $($process.ExitCode)." }

if (Test-Path -LiteralPath $settingsPath -PathType Leaf) {
    $settings = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json
    $settings.lanOrigin = $null
    [IO.File]::WriteAllText($settingsPath, (($settings | ConvertTo-Json -Depth 8) + [Environment]::NewLine), [Text.UTF8Encoding]::new($false))
}
Write-Output 'LAN access disabled. Restart Fangcun.'
