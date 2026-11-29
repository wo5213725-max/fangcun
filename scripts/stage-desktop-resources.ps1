[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

$repositoryRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$desktopTauriRoot = Join-Path $repositoryRoot 'apps\desktop\src-tauri'
$resourcesRoot = Join-Path $desktopTauriRoot 'resources'
$stageRoot = Join-Path $resourcesRoot 'staged'
$webDist = Join-Path $repositoryRoot 'apps\web\dist'
$gatewayDist = Join-Path $repositoryRoot 'apps\gateway\dist'
$gatewayStage = Join-Path $stageRoot 'gateway'
$nodeStage = Join-Path $stageRoot 'node'
$webStage = Join-Path $stageRoot 'web'
$pnpm = Get-Command pnpm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $pnpm) {
    $pnpm = Get-Command pnpm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
}
$corepack = $null
if ($null -eq $pnpm) {
    $corepack = Get-Command corepack.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $corepack) {
        $corepack = Get-Command corepack -CommandType Application -ErrorAction Stop | Select-Object -First 1
    }
}
$node = Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1
$nodePath = [System.IO.Path]::GetFullPath($node.Source)
if (-not (Test-Path -LiteralPath $nodePath -PathType Leaf)) {
    throw "Resolved Node executable does not exist: $nodePath"
}
$nodeVersion = (& $nodePath --version).Trim()
if ([string]::IsNullOrWhiteSpace($nodeVersion)) {
    throw 'The resolved Node executable did not report a version.'
}

function Assert-GeneratedChildPath([string]$Path, [string]$Parent) {
    $parentFull = if (Test-Path -LiteralPath $Parent) { (Resolve-Path -LiteralPath $Parent).ProviderPath } else { [System.IO.Path]::GetFullPath($Parent) }
    $parentFull = $parentFull.TrimEnd('\', '/')
    $pathFull = [System.IO.Path]::GetFullPath($Path)
    if (Test-Path -LiteralPath $Path) {
        $pathFull = (Resolve-Path -LiteralPath $Path).ProviderPath
    }
    $prefix = "$parentFull\"
    if (-not $pathFull.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to remove a path outside the generated desktop resources directory: $pathFull"
    }
}

# P5 originally staged these generated artifacts directly under resources.
# Remove only those obsolete generated paths before pnpm runs so their nested
# production package cannot be mistaken for a workspace package.
foreach ($obsolete in @('.staged', 'node', 'gateway', 'web', 'build-manifest.json')) {
    $obsoletePath = Join-Path $resourcesRoot $obsolete
    if (Test-Path -LiteralPath $obsoletePath) {
        Assert-GeneratedChildPath $obsoletePath $resourcesRoot
        Remove-Item -LiteralPath $obsoletePath -Recurse -Force
    }
}
if (Test-Path -LiteralPath $stageRoot) {
    Assert-GeneratedChildPath $stageRoot $resourcesRoot
    Remove-Item -LiteralPath $stageRoot -Recurse -Force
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

function Invoke-Pnpm([string[]]$Arguments) {
    if ($null -ne $pnpm) {
        & $pnpm.Source @Arguments
    }
    else {
        & $corepack.Source pnpm @Arguments
    }
    if ($LASTEXITCODE -ne 0) {
        throw "pnpm $($Arguments -join ' ') failed with exit code $LASTEXITCODE"
    }
}

Invoke-Pnpm @('--filter', '@fangcun/web', 'build')
Invoke-Pnpm @('--filter', '@fangcun/gateway', 'build')
if (-not (Test-Path -LiteralPath (Join-Path $webDist 'index.html') -PathType Leaf)) {
    throw "Web build did not produce index.html at $webDist"
}
if (-not (Test-Path -LiteralPath (Join-Path $gatewayDist 'index.js') -PathType Leaf)) {
    throw "Gateway build did not produce index.js at $gatewayDist"
}

New-Item -ItemType Directory -Path $stageRoot, $gatewayStage, $nodeStage, $webStage -Force | Out-Null

try {
    Copy-Item -LiteralPath $nodePath -Destination (Join-Path $nodeStage 'node.exe') -Force
    Copy-Item -Path (Join-Path $webDist '*') -Destination $webStage -Recurse -Force

    # Prune historical APKs only inside the staged web downloads folder so the installer
    # retains only the active release APK referenced by android-update.json.
    $stagedDownloadsDir = Join-Path $webStage 'downloads'
    $updateManifestPath = Join-Path $stagedDownloadsDir 'android-update.json'
    if (Test-Path -LiteralPath $updateManifestPath -PathType Leaf) {
        $updateManifest = Get-Content -LiteralPath $updateManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $expectedApkUrl = [string]$updateManifest.apkUrl
        $expectedSha256 = ([string]$updateManifest.sha256).ToLowerInvariant()
        $expectedApkFileName = [System.IO.Path]::GetFileName(($expectedApkUrl -split '\?')[0])
        if ([string]::IsNullOrWhiteSpace($expectedApkFileName) -or [string]::IsNullOrWhiteSpace($expectedSha256)) {
            throw "Invalid staged android-update.json: apkUrl or sha256 is empty."
        }
        $expectedApkPath = Join-Path $stagedDownloadsDir $expectedApkFileName
        if (-not (Test-Path -LiteralPath $expectedApkPath -PathType Leaf)) {
            throw "Referenced Android APK is missing in staged downloads: $expectedApkPath"
        }
        $actualApkSha256 = Get-FileSha256 $expectedApkPath
        if ($actualApkSha256 -ne $expectedSha256) {
            throw "Staged APK SHA-256 mismatch: manifest=$expectedSha256, actual=$actualApkSha256"
        }
        Get-ChildItem -LiteralPath $stagedDownloadsDir -Filter '*.apk' -File | Where-Object {
            $_.Name -ne $expectedApkFileName
        } | ForEach-Object {
            Assert-GeneratedChildPath $_.FullName $stagedDownloadsDir
            Remove-Item -LiteralPath $_.FullName -Force
        }
    }

    # Inject a unique build stamp into the staged service worker cache name before hashing webStage.
    $stagedSwPath = Join-Path $webStage 'sw.js'
    if (Test-Path -LiteralPath $stagedSwPath -PathType Leaf) {
        $swContent = [System.IO.File]::ReadAllText($stagedSwPath, [System.Text.UTF8Encoding]::new($false))
        $buildStamp = [DateTime]::UtcNow.ToString('yyyyMMddHHmmss')
        $updatedSwContent = [regex]::Replace(
            $swContent,
            '(const CACHE_NAME = "fangcun-shell-v4)(?:-[0-9]+)?(")',
            "`${1}-$buildStamp`$2",
            1
        )
        [System.IO.File]::WriteAllText($stagedSwPath, $updatedSwContent, [System.Text.UTF8Encoding]::new($false))
    }
    # This workspace intentionally uses symlinked local packages during
    # development; pnpm 11 requires --legacy for a portable deploy copy.
    # NSIS copies ordinary files and directories but does not materialize pnpm
    # junctions. Hoisting keeps the locked production dependency graph while
    # making every installed package a real directory.
    # pnpm 11 deploy also rewrites the source workspace's install-state metadata
    # using its production/hoisted settings. Preserve the development state so
    # the next normal build does not try to purge and reinstall node_modules.
    $workspaceStatePath = Join-Path $repositoryRoot 'node_modules\.pnpm-workspace-state-v1.json'
    $workspaceState = if (Test-Path -LiteralPath $workspaceStatePath) { [System.IO.File]::ReadAllBytes($workspaceStatePath) } else { $null }
    try {
        Invoke-Pnpm @('--config.node-linker=hoisted', '--filter', '@fangcun/gateway', 'deploy', '--prod', '--legacy', $gatewayStage)
    }
    finally {
        if ($null -ne $workspaceState) { [System.IO.File]::WriteAllBytes($workspaceStatePath, $workspaceState) }
    }
    # This metadata is for pnpm's workspace installer, not Node at runtime.
    # Removing it prevents later workspace commands from treating the staged
    # production deployment as an install target; the production dependency
    # tree and its Node resolution links remain unchanged.
    Remove-Item -LiteralPath (Join-Path $gatewayStage 'node_modules\.modules.yaml') -Force -ErrorAction SilentlyContinue

    # pnpm deploy normally carries built output. Keep this explicit assertion
    # so changes to package publish files cannot produce an unusable installer.
    if (-not (Test-Path -LiteralPath (Join-Path $gatewayStage 'dist\index.js') -PathType Leaf)) {
        New-Item -ItemType Directory -Path (Join-Path $gatewayStage 'dist') -Force | Out-Null
        Copy-Item -Path (Join-Path $gatewayDist '*') -Destination (Join-Path $gatewayStage 'dist') -Recurse -Force
    }
    foreach ($required in @(
        (Join-Path $gatewayStage 'package.json'),
        (Join-Path $gatewayStage 'dist\index.js'),
        (Join-Path $gatewayStage 'node_modules')
    )) {
        if (-not (Test-Path -LiteralPath $required)) {
            throw "Gateway production deployment is incomplete: $required"
        }
    }

    $cargoToml = Get-Content -LiteralPath (Join-Path $desktopTauriRoot 'Cargo.toml') -Raw
    $desktopVersion = [regex]::Match($cargoToml, '(?m)^version\s*=\s*"([^"]+)"').Groups[1].Value
    if ([string]::IsNullOrWhiteSpace($desktopVersion)) { throw 'Cannot read the desktop version from Cargo.toml.' }
    $manifest = [ordered]@{
        schemaVersion = 1
        desktopVersion = $desktopVersion
        node = [ordered]@{ version = $nodeVersion; sourceSha256 = (Get-FileSha256 $nodePath) }
        web = [ordered]@{ digestSha256 = (Get-TreeDigest $webStage) }
        gateway = [ordered]@{ digestSha256 = (Get-TreeDigest $gatewayStage); entry = 'gateway/dist/index.js' }
        productionDependencyLockSha256 = (Get-FileSha256 (Join-Path $repositoryRoot 'pnpm-lock.yaml'))
        stagedAtUtc = [DateTime]::UtcNow.ToString('o')
    }
    $manifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $stageRoot 'build-manifest.json') -Encoding utf8
    Write-Host "Staged desktop resources at $stageRoot using Node $nodeVersion"
}
catch {
    if (Test-Path -LiteralPath $stageRoot) {
        Assert-GeneratedChildPath $stageRoot $resourcesRoot
        Remove-Item -LiteralPath $stageRoot -Recurse -Force
    }
    throw
}
