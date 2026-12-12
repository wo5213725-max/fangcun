[CmdletBinding()]
param(
  [string]$DshAsarPath = 'C:\Program Files\DSH Desktop\resources\app.asar',
  [string]$CandidatePath,
  [switch]$LaunchDsh,
  [switch]$NoElevate
)

$ErrorActionPreference = 'Stop'
$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$patchScript = Join-Path $PSScriptRoot 'prepare-dsh-relay-connector.mjs'

if (-not (Test-Path -LiteralPath $DshAsarPath -PathType Leaf)) {
  throw "DSH Desktop app.asar not found: $DshAsarPath"
}

$checkCode = "import { readFile } from 'node:fs/promises'; import { readAsarMain } from './scripts/lib/asar-main.mjs'; const main = readAsarMain(await readFile(process.argv[1])).main.toString('utf8'); console.log(main.includes('// Fangcun connector v2:') && !main.includes('43127') ? 'ALREADY_PATCHED' : 'NEEDS_PATCH');"

Push-Location $repoRoot
try {
  $status = (& node --input-type=module -e $checkCode $DshAsarPath).Trim()
} finally {
  Pop-Location
}

$dshConnectorPath = Join-Path $env:LOCALAPPDATA 'Fangcun\dsh-connector.json'
$expectedTokenPath = Join-Path $env:APPDATA 'dsh-desktop\desktop-service\fangcun-token.txt'
$connectorJson = [ordered]@{
  tokenPath = $expectedTokenPath
  headerName = 'x-fangcun-token'
} | ConvertTo-Json
[System.IO.File]::WriteAllText($dshConnectorPath, $connectorJson, [System.Text.UTF8Encoding]::new($false))

if ($status -eq 'ALREADY_PATCHED') {
  Write-Host 'DSH Desktop is already patched to port 43130 with Fangcun connector v2.'
  exit 0
}

$workCandidate = $CandidatePath
$cleanupCandidate = $false
if ([string]::IsNullOrWhiteSpace($workCandidate) -or -not (Test-Path -LiteralPath $workCandidate -PathType Leaf)) {
  $workCandidate = Join-Path $env:TEMP ('dsh-fangcun-patched-' + [Guid]::NewGuid().ToString('N') + '.asar')
  $cleanupCandidate = $true
  Write-Host 'Building patched DSH app.asar candidate...'
  & node $patchScript $DshAsarPath $workCandidate
  if ($LASTEXITCODE -ne 0) { throw 'Failed to prepare patched DSH app.asar.' }
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if (-not $isAdmin) {
  if ($NoElevate) {
    throw "Administrator privileges are required to replace $DshAsarPath. Run scripts\apply-dsh-connector.ps1 in an elevated PowerShell window."
  }
  $argList = @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', "`"$PSCommandPath`"",
    '-DshAsarPath', "`"$DshAsarPath`"",
    '-CandidatePath', "`"$workCandidate`"",
    '-NoElevate'
  )
  if ($LaunchDsh) { $argList += '-LaunchDsh' }
  Write-Host 'Requesting UAC elevation to install patched DSH app.asar...'
  $proc = Start-Process -FilePath 'powershell.exe' -ArgumentList $argList -Verb RunAs -Wait -PassThru
  if ($cleanupCandidate -and (Test-Path -LiteralPath $workCandidate)) {
    Remove-Item -LiteralPath $workCandidate -Force -ErrorAction SilentlyContinue
  }
  if ($proc.ExitCode -ne 0) { throw "Elevated install failed with exit code $($proc.ExitCode)." }
  exit 0
}

Get-Process -Name 'DSH Desktop' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 800

$backupPath = "$DshAsarPath.bak-" + (Get-Date -Format 'yyyyMMdd-HHmmss')
Copy-Item -LiteralPath $DshAsarPath -Destination $backupPath -Force
Copy-Item -LiteralPath $workCandidate -Destination $DshAsarPath -Force
if ($cleanupCandidate -and (Test-Path -LiteralPath $workCandidate)) {
  Remove-Item -LiteralPath $workCandidate -Force -ErrorAction SilentlyContinue
}
Write-Host "Patched DSH app.asar installed. Backup: $backupPath"

if ($LaunchDsh) {
  $dshExe = Join-Path (Split-Path -Parent (Split-Path -Parent $DshAsarPath)) 'DSH Desktop.exe'
  if (Test-Path -LiteralPath $dshExe -PathType Leaf) {
    Start-Process -FilePath $dshExe
  }
}
