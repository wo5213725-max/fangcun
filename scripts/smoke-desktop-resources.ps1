[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repositoryRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$resourcesRoot = Join-Path $repositoryRoot 'apps\desktop\src-tauri\resources\staged'
$nodePath = Join-Path $resourcesRoot 'node\node.exe'
$gatewayEntry = Join-Path $resourcesRoot 'gateway\dist\index.js'
$webRoot = Join-Path $resourcesRoot 'web'
$manifestPath = Join-Path $resourcesRoot 'build-manifest.json'
foreach ($required in @($nodePath, $gatewayEntry, $webRoot, $manifestPath)) {
    if (-not (Test-Path -LiteralPath $required)) { throw "Staged desktop resource is missing: $required" }
}

& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'verify-desktop-resource-manifest.ps1') -ResourceRoot $resourcesRoot
if ($LASTEXITCODE -ne 0) { throw "Desktop resource manifest verification failed with exit code $LASTEXITCODE" }

$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
$listener.Start()
$port = ($listener.LocalEndpoint).Port
$listener.Stop()
$dataDir = Join-Path ([System.IO.Path]::GetTempPath()) ("fangcun-stage-smoke-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
$stdoutPath = Join-Path $dataDir 'gateway.stdout.log'
$stderrPath = Join-Path $dataDir 'gateway.stderr.log'
$previous = @{}
foreach ($name in @('FANGCUN_DATA_DIR', 'FANGCUN_WORKSPACE_ROOT', 'FANGCUN_WEB_ROOT', 'FANGCUN_PORT', 'FANGCUN_ALLOWED_ORIGINS', 'FANGCUN_BUILD_ID')) {
    $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}

$process = $null
function Assert-TemporaryChildPath([string]$Path) {
    $tempRoot = (Resolve-Path -LiteralPath ([System.IO.Path]::GetTempPath())).ProviderPath.TrimEnd('\', '/')
    $pathFull = if (Test-Path -LiteralPath $Path) { (Resolve-Path -LiteralPath $Path).ProviderPath } else { [System.IO.Path]::GetFullPath($Path) }
    if (-not $pathFull.StartsWith("$tempRoot\", [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to remove a path outside the temporary smoke-test directory: $pathFull"
    }
}

try {
    $env:FANGCUN_DATA_DIR = $dataDir
    $env:FANGCUN_WORKSPACE_ROOT = $repositoryRoot
    $env:FANGCUN_WEB_ROOT = $webRoot
    $env:FANGCUN_PORT = [string]$port
    $env:FANGCUN_ALLOWED_ORIGINS = "http://127.0.0.1:$port"
    $env:FANGCUN_BUILD_ID = 'desktop-resource-smoke'
    $process = Start-Process -FilePath $nodePath -ArgumentList @($gatewayEntry) -WorkingDirectory (Join-Path $resourcesRoot 'gateway') -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath -PassThru -WindowStyle Hidden
    $tokenPath = Join-Path $dataDir 'control-token.txt'
    $ready = $false
    for ($attempt = 0; $attempt -lt 80; $attempt++) {
        if ($process.HasExited) {
            $detail = if (Test-Path -LiteralPath $stderrPath) { (Get-Content -LiteralPath $stderrPath -Raw).Trim() } else { '' }
            throw "Bundled Gateway exited early with code $($process.ExitCode). $detail"
        }
        if (Test-Path -LiteralPath $tokenPath) {
            $token = (Get-Content -LiteralPath $tokenPath -Raw).Trim()
            try {
                $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/api/v1/host-info" -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 2
                $hostInfo = $response.Content | ConvertFrom-Json
                if ($response.StatusCode -eq 200 -and $hostInfo.data.protocol -eq 'gateway.v1' -and $hostInfo.data.buildId -eq 'desktop-resource-smoke') {
                    $ready = $true
                    break
                }
            } catch { }
        }
        Start-Sleep -Milliseconds 250
    }
    if (-not $ready) { throw 'Bundled Node and staged production Gateway did not become ready.' }
    Write-Host "Desktop staged-resource smoke passed on port $port (PID $($process.Id))."
}
finally {
    if ($null -ne $process -and -not $process.HasExited) {
        Stop-Process -Id $process.Id -ErrorAction SilentlyContinue
        Wait-Process -Id $process.Id -Timeout 10 -ErrorAction SilentlyContinue
    }
    foreach ($name in $previous.Keys) { [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process') }
    if (Test-Path -LiteralPath $dataDir) {
        Assert-TemporaryChildPath $dataDir
        Remove-Item -LiteralPath $dataDir -Recurse -Force
    }
}
