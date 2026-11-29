param(
  [string]$ToolsRoot
)

$ErrorActionPreference = 'Stop'

$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if ([string]::IsNullOrWhiteSpace($ToolsRoot)) {
  $ToolsRoot = Join-Path $projectRoot '.tools\android-toolchain'
}
$ToolsRoot = [System.IO.Path]::GetFullPath($ToolsRoot)
$downloads = Join-Path $ToolsRoot 'downloads'
$jdkRoot = Join-Path $ToolsRoot 'jdk'
$sdkRoot = Join-Path $ToolsRoot 'sdk'
$gradleRoot = Join-Path $ToolsRoot 'gradle'
$gradleHome = Join-Path $ToolsRoot 'gradle-home'

New-Item -ItemType Directory -Force -Path $downloads, $jdkRoot, $sdkRoot, $gradleRoot, $gradleHome | Out-Null

function Get-VerifiedFile {
  param(
    [Parameter(Mandatory = $true)][string]$Uri,
    [Parameter(Mandatory = $true)][string]$Destination,
    [Parameter(Mandatory = $true)][string]$Sha256
  )
  if (Test-Path -LiteralPath $Destination -PathType Leaf) {
    $existingHash = (Get-FileHash -LiteralPath $Destination -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($existingHash -ne $Sha256.ToLowerInvariant()) {
      Remove-Item -LiteralPath $Destination -Force
    }
  }
  if (-not (Test-Path -LiteralPath $Destination -PathType Leaf)) {
    & curl.exe -L --fail --retry 3 --ssl-no-revoke --output $Destination $Uri
    if ($LASTEXITCODE -ne 0) { throw "Download failed: $Uri" }
  }
  $actual = (Get-FileHash -LiteralPath $Destination -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $Sha256.ToLowerInvariant()) {
    throw "Checksum mismatch: $Destination"
  }
}

$jdkAsset = Invoke-RestMethod 'https://api.adoptium.net/v3/assets/latest/17/hotspot?architecture=x64&heap_size=normal&image_type=jdk&jvm_impl=hotspot&os=windows&project=jdk&vendor=eclipse'
$jdkPackage = $jdkAsset[0].binary.package
$jdkArchive = Join-Path $downloads 'temurin-jdk17.zip'
Get-VerifiedFile -Uri $jdkPackage.link -Destination $jdkArchive -Sha256 $jdkPackage.checksum

$java = Get-ChildItem -LiteralPath $jdkRoot -Filter java.exe -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $java) {
  Expand-Archive -LiteralPath $jdkArchive -DestinationPath $jdkRoot -Force
  $java = Get-ChildItem -LiteralPath $jdkRoot -Filter java.exe -Recurse | Where-Object { $_.FullName -match '\\bin\\java\.exe$' } | Select-Object -First 1
}
if ($null -eq $java) { throw 'JDK extraction did not produce java.exe' }
$javaHome = Split-Path (Split-Path $java.FullName -Parent) -Parent

$androidArchive = Join-Path $downloads 'commandlinetools-win-15859902_latest.zip'
Get-VerifiedFile -Uri 'https://dl.google.com/android/repository/commandlinetools-win-15859902_latest.zip' -Destination $androidArchive -Sha256 '90ae805d20434428bffcb699c290860f19bb5f66a67e6b330067e3de801fb04a'
$sdkManager = Join-Path $sdkRoot 'cmdline-tools\latest\bin\sdkmanager.bat'
if (-not (Test-Path -LiteralPath $sdkManager -PathType Leaf)) {
  $unpacked = Join-Path $ToolsRoot 'android-command-tools-unpacked'
  Expand-Archive -LiteralPath $androidArchive -DestinationPath $unpacked -Force
  $latest = Join-Path $sdkRoot 'cmdline-tools\latest'
  New-Item -ItemType Directory -Force -Path $latest | Out-Null
    Copy-Item -Path (Join-Path $unpacked 'cmdline-tools\*') -Destination $latest -Recurse -Force
}
if (-not (Test-Path -LiteralPath $sdkManager -PathType Leaf)) { throw 'Android command line tools are incomplete' }

$env:JAVA_HOME = $javaHome
$env:ANDROID_SDK_ROOT = $sdkRoot
& $sdkManager --sdk_root=$sdkRoot --licenses
if ($LASTEXITCODE -ne 0) { throw 'Android SDK license acceptance failed' }
& $sdkManager --sdk_root=$sdkRoot 'platform-tools' 'platforms;android-36' 'build-tools;36.0.0'
if ($LASTEXITCODE -ne 0) { throw 'Android SDK package installation failed' }
if (-not (Test-Path -LiteralPath (Join-Path $sdkRoot 'platforms\android-36\android.jar'))) { throw 'Android SDK Platform 36 was not installed' }
if (-not (Test-Path -LiteralPath (Join-Path $sdkRoot 'build-tools\36.0.0\aapt2.exe'))) { throw 'Android Build Tools 36.0.0 were not installed' }

$gradleVersion = '9.4.1'
$gradleArchive = Join-Path $downloads "gradle-$gradleVersion-bin.zip"
$gradleUri = "https://services.gradle.org/distributions/gradle-$gradleVersion-bin.zip"
$gradleChecksumPath = Join-Path $downloads "gradle-$gradleVersion-bin.zip.sha256"
& curl.exe -L --fail --retry 3 --ssl-no-revoke --output $gradleChecksumPath "$gradleUri.sha256"
if ($LASTEXITCODE -ne 0) { throw "Download failed: $gradleUri.sha256" }
$gradleChecksum = (Get-Content -LiteralPath $gradleChecksumPath -Raw).Trim()
Get-VerifiedFile -Uri $gradleUri -Destination $gradleArchive -Sha256 $gradleChecksum
$gradleExe = Join-Path $gradleRoot "gradle-$gradleVersion\bin\gradle.bat"
if (-not (Test-Path -LiteralPath $gradleExe -PathType Leaf)) {
  Expand-Archive -LiteralPath $gradleArchive -DestinationPath $gradleRoot -Force
}
if (-not (Test-Path -LiteralPath $gradleExe -PathType Leaf)) { throw 'Gradle extraction is incomplete' }

$result = [ordered]@{
  toolsRoot = $ToolsRoot
  javaHome = $javaHome
  sdkRoot = $sdkRoot
  gradle = $gradleExe
  gradleUserHome = $gradleHome
}
$result | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $ToolsRoot 'toolchain.json') -Encoding UTF8
$result | ConvertTo-Json
