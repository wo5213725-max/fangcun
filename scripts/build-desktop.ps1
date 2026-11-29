[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repositoryRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$stageScript = Join-Path $PSScriptRoot 'stage-desktop-resources.ps1'
$verifyScript = Join-Path $PSScriptRoot 'verify-desktop-resource-manifest.ps1'
$tauriCommand = Join-Path $repositoryRoot 'apps\desktop\node_modules\.bin\tauri.cmd'

if (-not (Test-Path -LiteralPath $tauriCommand -PathType Leaf)) {
    throw "Tauri CLI is missing: $tauriCommand"
}

& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stageScript
if ($LASTEXITCODE -ne 0) { throw "Desktop resource staging failed with exit code $LASTEXITCODE" }
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $verifyScript
if ($LASTEXITCODE -ne 0) { throw "Desktop resource verification failed with exit code $LASTEXITCODE" }

Push-Location (Join-Path $repositoryRoot 'apps\desktop')
try {
    & $tauriCommand build
    if ($LASTEXITCODE -ne 0) { throw "Tauri build failed with exit code $LASTEXITCODE" }
}
finally { Pop-Location }

# A package-manager invocation after staging must never silently rewrite the
# resource tree while leaving the embedded manifest stale.
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $verifyScript
if ($LASTEXITCODE -ne 0) { throw "Post-build desktop resource verification failed with exit code $LASTEXITCODE" }
