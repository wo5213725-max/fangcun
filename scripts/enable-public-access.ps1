$ErrorActionPreference = 'Stop'

$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$proxyLauncher = Join-Path $PSScriptRoot 'start-public-proxy-background.ps1'
$dataRoot = Join-Path $env:LOCALAPPDATA 'Fangcun'
$publicAccessPath = Join-Path $dataRoot 'public-access.json'
$caddyfilePath = Join-Path $dataRoot 'Caddyfile'
$tokenPath = Join-Path $dataRoot 'control-token.txt'

if (-not (Test-Path -LiteralPath $publicAccessPath -PathType Leaf) -or -not (Test-Path -LiteralPath $caddyfilePath -PathType Leaf)) {
  throw 'Run scripts\configure-public-access.ps1 -PublicUrl https://your-ddns-name/ first.'
}
if (-not (Test-Path -LiteralPath $tokenPath -PathType Leaf)) {
  throw 'Fangcun control token is missing. Start the Windows desktop app first.'
}

$token = (Get-Content -LiteralPath $tokenPath -Raw).Trim()
$health = Invoke-RestMethod 'http://127.0.0.1:43127/api/v1/health' -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 5
if ($health.data.state -ne 'ready') {
  throw 'Fangcun desktop Gateway is not ready. Restart the desktop app, then retry.'
}

$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$proxyLauncher`"" -WorkingDirectory $projectRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
Register-ScheduledTask -TaskName 'Fangcun HTTPS Proxy' -Action $action -Trigger $trigger -Settings $settings -Description 'Starts the personal Fangcun HTTPS reverse proxy at Windows logon.' -Force | Out-Null

& $proxyLauncher
Write-Output 'Public access startup is ready. Fangcun desktop remains the only Gateway owner.'
Write-Output 'Allow inbound TCP 443 for Caddy, then forward only external TCP 443 to this computer.'
