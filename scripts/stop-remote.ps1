$ErrorActionPreference = 'Stop'

$dataRoot = Join-Path $env:LOCALAPPDATA 'Fangcun'
$pidPath = Join-Path $dataRoot 'gateway.pid'
if (-not (Test-Path -LiteralPath $pidPath -PathType Leaf)) {
  Write-Output 'Gateway is already stopped.'
  exit 0
}

$gatewayPid = 0
if (-not [int]::TryParse((Get-Content -LiteralPath $pidPath -Raw).Trim(), [ref]$gatewayPid)) {
  throw 'The gateway PID file is invalid.'
}
$rootProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $gatewayPid" -ErrorAction SilentlyContinue
if ($null -eq $rootProcess) {
  Remove-Item -LiteralPath $pidPath -Force
  Write-Output 'Gateway is already stopped.'
  exit 0
}
$commandLine = [string]$rootProcess.CommandLine
if ($rootProcess.Name -notin @('powershell.exe', 'pwsh.exe') -or $commandLine -notlike '*start-backend.ps1*') {
  throw "Refusing to stop PID $gatewayPid because it is not the recorded Fangcun launcher."
}

$all = @(Get-CimInstance Win32_Process)
$targets = New-Object 'System.Collections.Generic.HashSet[int]'
[void]$targets.Add($gatewayPid)
do {
  $added = $false
  foreach ($process in $all) {
    if ($targets.Contains([int]$process.ParentProcessId) -and -not $targets.Contains([int]$process.ProcessId)) {
      [void]$targets.Add([int]$process.ProcessId)
      $added = $true
    }
  }
} while ($added)

foreach ($processId in (@($targets) | Sort-Object -Descending)) {
  Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue
}
Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
Write-Output 'Gateway stopped.'
