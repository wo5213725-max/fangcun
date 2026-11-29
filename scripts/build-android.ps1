param(
  [ValidateSet('Debug', 'Release')][string]$Configuration = 'Debug',
  [string]$ToolsRoot
)

$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if ([string]::IsNullOrWhiteSpace($ToolsRoot)) {
  $ToolsRoot = Join-Path $projectRoot '.tools\android-toolchain'
}
$toolchainFile = Join-Path ([System.IO.Path]::GetFullPath($ToolsRoot)) 'toolchain.json'
if (-not (Test-Path -LiteralPath $toolchainFile -PathType Leaf)) {
  throw 'Android toolchain is missing. Run scripts\setup-android-toolchain.ps1 first.'
}
$toolchain = Get-Content -LiteralPath $toolchainFile -Raw | ConvertFrom-Json
$env:JAVA_HOME = $toolchain.javaHome
$env:ANDROID_SDK_ROOT = $toolchain.sdkRoot
$env:ANDROID_HOME = $toolchain.sdkRoot
$env:GRADLE_USER_HOME = $toolchain.gradleUserHome

$androidRoot = Join-Path $projectRoot 'apps\android'
$androidWebIndex = Join-Path $androidRoot 'app\src\main\assets\web\index.html'
$androidWebRoot = [System.IO.Path]::GetFullPath((Split-Path -Parent $androidWebIndex))
$androidDownloads = [System.IO.Path]::GetFullPath((Join-Path $androidWebRoot 'downloads'))
$pnpmCmd = Get-Command pnpm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $pnpmCmd) { $pnpmCmd = Get-Command pnpm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 }
if ($null -ne $pnpmCmd) {
  & $pnpmCmd.Source --filter '@fangcun/web' build:android-assets
} else {
  $corepackCmd = Get-Command corepack.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -eq $corepackCmd) { $corepackCmd = Get-Command corepack -CommandType Application -ErrorAction Stop | Select-Object -First 1 }
  & $corepackCmd.Source pnpm --filter '@fangcun/web' build:android-assets
}
if ($LASTEXITCODE -ne 0) { throw 'Android demo asset build failed' }
if (-not (Test-Path -LiteralPath $androidWebIndex -PathType Leaf)) { throw "Android demo index not found: $androidWebIndex" }
if (Test-Path -LiteralPath $androidDownloads) {
  if (-not $androidDownloads.StartsWith($androidWebRoot + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Android download cleanup escaped generated web assets: $androidDownloads"
  }
  Remove-Item -LiteralPath $androidDownloads -Recurse -Force
}

$task = if ($Configuration -eq 'Release') { 'assembleRelease' } else { 'assembleDebug' }
& $toolchain.gradle --no-daemon -p $androidRoot testDebugUnitTest lintDebug $task
if ($LASTEXITCODE -ne 0) { throw 'Android build failed' }

$variant = $Configuration.ToLowerInvariant()
$apk = Join-Path $androidRoot "app\build\outputs\apk\$variant\app-$variant.apk"
if (-not (Test-Path -LiteralPath $apk -PathType Leaf)) { throw "APK not found: $apk" }

$metadataPath = Join-Path $androidRoot "app\build\outputs\apk\$variant\output-metadata.json"
if (-not (Test-Path -LiteralPath $metadataPath -PathType Leaf)) { throw "APK metadata not found: $metadataPath" }
$metadata = Get-Content -LiteralPath $metadataPath -Raw | ConvertFrom-Json
$element = $metadata.elements | Select-Object -First 1
if ($null -eq $element -or [string]::IsNullOrWhiteSpace($element.versionName) -or $null -eq $element.versionCode) {
  throw "APK version metadata is incomplete: $metadataPath"
}

$apksigner = Get-ChildItem -LiteralPath (Join-Path $env:ANDROID_SDK_ROOT 'build-tools') -Filter 'apksigner.bat' -Recurse -File -ErrorAction SilentlyContinue |
  Sort-Object FullName -Descending |
  Select-Object -First 1
if ($null -ne $apksigner) {
  & $apksigner.FullName verify --verbose --print-certs $apk
  if ($LASTEXITCODE -ne 0) { throw 'APK signature verification failed' }
} else {
  Write-Warning 'apksigner was not found; skipped optional APK signature verification.'
}

[pscustomobject]@{
  Apk = $apk
  VersionName = [string]$element.versionName
  VersionCode = [int]$element.versionCode
  SignatureVerified = $null -ne $apksigner
}
