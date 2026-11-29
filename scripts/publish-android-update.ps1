param(
  [ValidateSet('Debug')][string]$Configuration = 'Debug'
)

$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$buildScript = Join-Path $PSScriptRoot 'build-android.ps1'
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $buildScript -Configuration $Configuration
if ($LASTEXITCODE -ne 0) { throw 'Android build failed.' }

$variant = $Configuration.ToLowerInvariant()
$outputRoot = Join-Path $projectRoot "apps\android\app\build\outputs\apk\$variant"
$metadata = Get-Content -LiteralPath (Join-Path $outputRoot 'output-metadata.json') -Raw | ConvertFrom-Json
$element = $metadata.elements | Select-Object -First 1
if ($null -eq $element) { throw 'Android version metadata is missing.' }

$versionName = [string]$element.versionName
$versionCode = [int]$element.versionCode
$sourceApk = Join-Path $outputRoot "app-$variant.apk"
$apkName = "Fangcun-Android-v$versionName-$variant.apk"
$downloadsRoot = Join-Path $projectRoot 'apps\web\public\downloads'
$publicApk = Join-Path $downloadsRoot $apkName
$distApk = Join-Path (Join-Path $projectRoot 'dist') $apkName
Copy-Item -LiteralPath $sourceApk -Destination $publicApk -Force
Copy-Item -LiteralPath $sourceApk -Destination $distApk -Force

$sha256 = (Get-FileHash -LiteralPath $sourceApk -Algorithm SHA256).Hash.ToLowerInvariant()
$manifest = [ordered]@{
  versionName = $versionName
  versionCode = $versionCode
  apkUrl = "/downloads/$apkName"
  sha256 = $sha256
} | ConvertTo-Json
$manifestPath = Join-Path $downloadsRoot 'android-update.json'
$temporaryManifest = "$manifestPath.tmp"
[System.IO.File]::WriteAllText($temporaryManifest, $manifest, [System.Text.UTF8Encoding]::new($false))
Move-Item -LiteralPath $temporaryManifest -Destination $manifestPath -Force

& pnpm --filter '@fangcun/web' build
if ($LASTEXITCODE -ne 0) { throw 'Web build failed.' }

[pscustomobject]@{
  Apk = $publicApk
  Manifest = $manifestPath
  VersionName = $versionName
  VersionCode = $versionCode
  Sha256 = $sha256
}
