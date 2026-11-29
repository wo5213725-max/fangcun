$ErrorActionPreference = 'Stop'

$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$dataRoot = Join-Path $env:LOCALAPPDATA 'Fangcun'
$pidPath = Join-Path $dataRoot 'gateway.pid'
$stdoutPath = Join-Path $dataRoot 'gateway.log'
$stderrPath = Join-Path $dataRoot 'gateway.error.log'
New-Item -ItemType Directory -Force -Path $dataRoot | Out-Null

if (Test-Path -LiteralPath $pidPath -PathType Leaf) {
  $existingPid = 0
  if ([int]::TryParse((Get-Content -LiteralPath $pidPath -Raw).Trim(), [ref]$existingPid)) {
    $existing = Get-Process -Id $existingPid -ErrorAction SilentlyContinue
    if ($null -ne $existing) {
      Write-Output "Gateway is already running (PID $existingPid)."
      exit 0
    }
  }
}

$launcher = Join-Path $PSScriptRoot 'start-backend.ps1'
$arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $launcher)
$process = Start-Process -FilePath 'powershell.exe' -ArgumentList $arguments -WorkingDirectory $projectRoot -WindowStyle Hidden -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath -PassThru
[System.IO.File]::WriteAllText($pidPath, $process.Id.ToString(), [System.Text.UTF8Encoding]::new($false))

$deadline = [DateTime]::UtcNow.AddSeconds(45)
do {
  Start-Sleep -Milliseconds 500
  try {
    $response = Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:43127/' -TimeoutSec 2
    if ($response.StatusCode -eq 200) {
      Write-Output "Gateway started in the background (PID $($process.Id))."
      exit 0
    }
  } catch {
    if ($process.HasExited) {
      throw "Gateway exited during startup. See $stderrPath"
    }
  }
} while ([DateTime]::UtcNow -lt $deadline)

throw "Gateway did not become ready within 45 seconds. See $stderrPath"
