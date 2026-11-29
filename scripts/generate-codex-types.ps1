$ErrorActionPreference = 'Stop'

$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$generatedRoot = [System.IO.Path]::GetFullPath((Join-Path $projectRoot 'packages\codex-generated'))
$schemaRoot = [System.IO.Path]::GetFullPath((Join-Path $generatedRoot 'schema'))
$typesRoot = [System.IO.Path]::GetFullPath((Join-Path $generatedRoot 'types'))

if (-not $schemaRoot.StartsWith($generatedRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw 'Schema output escaped the generated package.'
}
if (-not $typesRoot.StartsWith($generatedRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw 'Type output escaped the generated package.'
}

foreach ($target in @($schemaRoot, $typesRoot)) {
  if (Test-Path -LiteralPath $target) {
    Remove-Item -LiteralPath $target -Recurse -Force
  }
  New-Item -ItemType Directory -Path $target | Out-Null
}

& codex app-server generate-json-schema --experimental --out $schemaRoot
if ($LASTEXITCODE -ne 0) { throw 'Codex JSON Schema generation failed.' }

& codex app-server generate-ts --experimental --out $typesRoot
if ($LASTEXITCODE -ne 0) { throw 'Codex TypeScript generation failed.' }

& codex --version
if ($LASTEXITCODE -ne 0) { throw 'Unable to read the Codex version.' }

