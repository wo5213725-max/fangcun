$ErrorActionPreference = 'Stop'

$dataRoot = Join-Path $env:LOCALAPPDATA 'Fangcun'
$tokenPath = Join-Path $dataRoot 'control-token.txt'
if (-not (Test-Path -LiteralPath $tokenPath -PathType Leaf)) {
  throw 'Gateway control token is missing. Start the Gateway first.'
}

try {
  Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:43127/' -TimeoutSec 2 | Out-Null
} catch {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'start-remote-background.ps1')
  if ($LASTEXITCODE -ne 0) { throw 'Gateway startup failed.' }
}

$token = (Get-Content -LiteralPath $tokenPath -Raw).Trim()
$headers = @{ Authorization = "Bearer $token" }
$pairing = Invoke-RestMethod 'http://127.0.0.1:43127/api/v1/admin/pairing' -Method Post -Headers $headers -ContentType 'application/json' -Body '{}'
Write-Output "Pairing code: $($pairing.data.code)"
Write-Output "Expires at: $($pairing.data.expiresAt)"
