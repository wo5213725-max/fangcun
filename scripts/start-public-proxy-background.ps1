$ErrorActionPreference = 'Stop'

function Get-CaddyPath {
  $command = Get-Command 'caddy.exe' -ErrorAction SilentlyContinue
  if ($null -ne $command) { return $command.Source }
  $packageRoot = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
  $candidate = Get-ChildItem -LiteralPath $packageRoot -Filter 'caddy.exe' -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -eq $candidate) { throw 'Caddy is not installed.' }
  return $candidate.FullName
}

$dataRoot = Join-Path $env:LOCALAPPDATA 'Fangcun'
$caddyfilePath = Join-Path $dataRoot 'Caddyfile'
$pidPath = Join-Path $dataRoot 'caddy.pid'
$stdoutPath = Join-Path $dataRoot 'caddy.log'
$stderrPath = Join-Path $dataRoot 'caddy.error.log'

if (-not (Test-Path -LiteralPath $caddyfilePath -PathType Leaf)) {
  throw "Caddy configuration is missing: $caddyfilePath"
}

if (Test-Path -LiteralPath $pidPath -PathType Leaf) {
  $existingPid = 0
  if ([int]::TryParse((Get-Content -LiteralPath $pidPath -Raw).Trim(), [ref]$existingPid)) {
    $existing = Get-Process -Id $existingPid -ErrorAction SilentlyContinue
    if ($null -ne $existing -and $existing.ProcessName -eq 'caddy') {
      Write-Output "HTTPS proxy is already running (PID $existingPid)."
      exit 0
    }
  }
}

$caddyPath = Get-CaddyPath
$arguments = @('run', '--config', $caddyfilePath, '--adapter', 'caddyfile')
$process = Start-Process -FilePath $caddyPath -ArgumentList $arguments -WindowStyle Hidden -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath -PassThru
[System.IO.File]::WriteAllText($pidPath, $process.Id.ToString(), [System.Text.UTF8Encoding]::new($false))
Write-Output "HTTPS proxy started in the background (PID $($process.Id))."
