$ErrorActionPreference = 'Stop'

$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location -LiteralPath $projectRoot

$dataRoot = Join-Path $env:LOCALAPPDATA 'Fangcun'
$publicAccessPath = Join-Path $dataRoot 'public-access.json'
if (Test-Path -LiteralPath $publicAccessPath -PathType Leaf) {
  try {
    $publicAccess = Get-Content -LiteralPath $publicAccessPath -Raw | ConvertFrom-Json
    $publicOrigin = [string]$publicAccess.origin
    $uri = [Uri]$publicOrigin
    $normalizedOrigin = $uri.GetLeftPart([UriPartial]::Authority).TrimEnd([char]'/')
    if (-not $uri.IsAbsoluteUri -or $uri.Scheme -ne 'https' -or $normalizedOrigin -ne $publicOrigin.TrimEnd([char]'/')) {
      throw 'origin must be an HTTPS root origin'
    }
    $configuredOrigins = @($env:FANGCUN_ALLOWED_ORIGINS -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    if ($normalizedOrigin -notin $configuredOrigins) {
      $env:FANGCUN_ALLOWED_ORIGINS = (@($configuredOrigins) + $normalizedOrigin) -join ','
    }
    Write-Host "Allowing configured HTTPS origin: $normalizedOrigin"
  } catch {
    throw "Invalid public access configuration at $publicAccessPath`: $($_.Exception.Message)"
  }
}

& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'preflight-windows.ps1')
if ($LASTEXITCODE -ne 0) { throw 'Preflight failed.' }

& node (Join-Path $projectRoot 'apps\gateway\dist\index.js')
exit $LASTEXITCODE
