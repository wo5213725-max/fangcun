[CmdletBinding()]
param(
    [string]$ResourceRoot = ''
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($ResourceRoot)) {
    $repositoryRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
    $ResourceRoot = Join-Path $repositoryRoot 'apps\desktop\src-tauri\resources\staged'
}
$ResourceRoot = [System.IO.Path]::GetFullPath($ResourceRoot)
$manifestPath = Join-Path $ResourceRoot 'build-manifest.json'

function Get-FileSha256([string]$Path) {
    $sha256 = [System.Security.Cryptography.SHA256]::Create()
    $stream = [System.IO.File]::OpenRead($Path)
    try {
        return ([BitConverter]::ToString($sha256.ComputeHash($stream)).Replace('-', '')).ToLowerInvariant()
    }
    finally {
        $stream.Dispose()
        $sha256.Dispose()
    }
}

function Get-TreeDigest([string]$Path) {
    $root = [System.IO.Path]::GetFullPath($Path)
    [string[]]$records = Get-ChildItem -LiteralPath $root -Recurse -File | ForEach-Object {
        $relative = $_.FullName.Substring($root.Length).TrimStart('\', '/') -replace '\\', '/'
        "$relative $(Get-FileSha256 $_.FullName)"
    }
    [Array]::Sort($records, [StringComparer]::Ordinal)
    $joined = [string]::Join("`n", [string[]]$records)
    $sha256 = [System.Security.Cryptography.SHA256]::Create()
    try {
        return ([BitConverter]::ToString($sha256.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($joined))).Replace('-', '')).ToLowerInvariant()
    }
    finally {
        $sha256.Dispose()
    }
}

if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    throw "Desktop resource manifest is missing: $manifestPath"
}
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$checks = @(
    @{ Name = 'web'; Expected = [string]$manifest.web.digestSha256; Actual = Get-TreeDigest (Join-Path $ResourceRoot 'web') },
    @{ Name = 'gateway'; Expected = [string]$manifest.gateway.digestSha256; Actual = Get-TreeDigest (Join-Path $ResourceRoot 'gateway') }
)
foreach ($check in $checks) {
    if ($check.Expected -ne $check.Actual) {
        throw "Desktop $($check.Name) resource digest mismatch: manifest=$($check.Expected), actual=$($check.Actual)"
    }
}
$nodePath = Join-Path $ResourceRoot 'node\node.exe'
$nodeDigest = Get-FileSha256 $nodePath
if ([string]$manifest.node.sourceSha256 -ne $nodeDigest) {
    throw "Desktop Node resource digest mismatch: manifest=$($manifest.node.sourceSha256), actual=$nodeDigest"
}

Write-Host "Desktop resource manifest matches $ResourceRoot."
