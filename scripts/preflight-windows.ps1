$ErrorActionPreference = 'Stop'

$nodeVersion = (& node --version).Trim()
$codexVersion = (& codex --version).Trim()
$nodeMajor = [int](($nodeVersion -replace '^v', '').Split('.')[0])
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$webIndex = Join-Path $projectRoot 'apps\web\dist\index.html'

if ($nodeMajor -lt 24) { throw 'Node.js 24 or newer is required.' }
if (-not (Test-Path -LiteralPath $webIndex -PathType Leaf)) { throw 'Frontend build is missing. Run pnpm build first.' }
$testedCodexVersions = @('codex-cli 0.150.0-alpha.12.2', 'codex-cli 0.151.0-alpha.7.2')
if ($codexVersion -notin $testedCodexVersions) {
  Write-Warning 'Codex version is outside the tested backend version. The gateway will remain read-only.'
}

Write-Output "Node: $nodeVersion"
Write-Output "Codex: $codexVersion"
Write-Output 'Preflight complete.'
