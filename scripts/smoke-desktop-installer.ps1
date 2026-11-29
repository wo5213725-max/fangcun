[CmdletBinding()]
param(
    [string]$InstallerPath = '',
    [string]$RunRoot = ''
)

$ErrorActionPreference = 'Stop'
$repositoryRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$smokeRoot = Join-Path $repositoryRoot '.install-smoke\runs'
if ([string]::IsNullOrWhiteSpace($InstallerPath)) {
    $tauriConfPath = Join-Path $repositoryRoot 'apps\desktop\src-tauri\tauri.conf.json'
    if (-not (Test-Path -LiteralPath $tauriConfPath -PathType Leaf)) {
        throw "Tauri config is missing: $tauriConfPath"
    }
    $tauriConf = Get-Content -LiteralPath $tauriConfPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $desktopVersion = [string]$tauriConf.version
    if ([string]::IsNullOrWhiteSpace($desktopVersion)) {
        throw "Desktop version is missing from $tauriConfPath"
    }
    $InstallerPath = Join-Path $repositoryRoot ("apps\desktop\src-tauri\target\release\bundle\nsis\Fangcun_{0}_x64-setup.exe" -f $desktopVersion)
}
$InstallerPath = [System.IO.Path]::GetFullPath($InstallerPath)
if ([string]::IsNullOrWhiteSpace($RunRoot)) {
    $RunRoot = Join-Path $smokeRoot ([DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
}
$RunRoot = [System.IO.Path]::GetFullPath($RunRoot)
$installRoot = Join-Path $RunRoot 'Fangcun Acceptance'
$localAppData = Join-Path $RunRoot 'Local App Data'
$roamingAppData = Join-Path $RunRoot 'Roaming App Data'
$desktopData = Join-Path $localAppData 'Fangcun'
$receiptPath = Join-Path $RunRoot 'result.json'
$runKeyPath = 'Software\Microsoft\Windows\CurrentVersion\Run'
$runValueName = 'Fangcun'
$uninstallKeyPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Fangcun'
$productKeyPath = 'HKCU:\Software\mioda\Fangcun'
$installerHooksPath = Join-Path $repositoryRoot 'apps\desktop\src-tauri\installer-hooks.nsh'

function Assert-SmokeChild([string]$Path) {
    $allowedRoot = [System.IO.Path]::GetFullPath($smokeRoot).TrimEnd('\', '/')
    $candidate = [System.IO.Path]::GetFullPath($Path)
    if (-not $candidate.StartsWith("$allowedRoot\", [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Installer smoke path is outside the generated smoke root: $candidate"
    }
}

function Assert-UpgradeCleanupHook {
    if (-not (Test-Path -LiteralPath $installerHooksPath -PathType Leaf)) {
        throw "NSIS installer hook is missing: $installerHooksPath"
    }
    $hooks = Get-Content -LiteralPath $installerHooksPath -Raw
    $expectedCleanup = @(
        'RMDir /r "$INSTDIR\web"',
        'RMDir /r "$INSTDIR\gateway"',
        'RMDir /r "$INSTDIR\node"',
        'Delete "$INSTDIR\build-manifest.json"'
    )
    $preInstall = [regex]::Match($hooks, '(?s)!macro\s+NSIS_HOOK_PREINSTALL\b.*?!macroend').Value
    if ([string]::IsNullOrWhiteSpace($preInstall)) {
        throw 'NSIS installer hook does not define NSIS_HOOK_PREINSTALL.'
    }
    $actualCleanup = @(
        [regex]::Matches($preInstall, '(?m)^\s*(?:RMDir /r|Delete)\s+"\$INSTDIR\\[^"\r\n]+"\s*$') |
            ForEach-Object { $_.Value.Trim() }
    )
    if (Compare-Object -ReferenceObject $expectedCleanup -DifferenceObject $actualCleanup) {
        throw 'NSIS upgrade cleanup commands differ from the approved four-target scope.'
    }
}

function Invoke-Native([string]$FilePath, [string[]]$Arguments) {
    $encodedArguments = $Arguments | ForEach-Object {
        # NSIS requires /D= to be the final argument and consumes the rest of
        # the command line, including spaces, so that switch must stay unquoted.
        if ($_.StartsWith('/D=', [System.StringComparison]::OrdinalIgnoreCase)) { $_ }
        elseif ($_ -match '[\s"]') { '"' + $_.Replace('"', '\"') + '"' }
        else { $_ }
    }
    $process = Start-Process -FilePath $FilePath -ArgumentList ([string]::Join(' ', $encodedArguments)) -Wait -PassThru -WindowStyle Hidden
    if ($process.ExitCode -ne 0) {
        throw "$FilePath exited with code $($process.ExitCode)"
    }
}

function Get-RunValue {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($runKeyPath)
    if ($null -eq $key) { return $null }
    try { return $key.GetValue($runValueName, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) }
    finally { $key.Dispose() }
}

function Set-RunValue([object]$Value) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($runKeyPath)
    try {
        if ($null -eq $Value) { $key.DeleteValue($runValueName, $false) }
        else { $key.SetValue($runValueName, [string]$Value, [Microsoft.Win32.RegistryValueKind]::String) }
    }
    finally { $key.Dispose() }
}

function Get-RegistrySnapshot([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) {
        return [pscustomobject]@{ Exists = $false; Values = @() }
    }
    $key = Get-Item -LiteralPath $Path
    try {
        $values = @($key.GetValueNames() | ForEach-Object {
            [pscustomobject]@{
                Name = $_
                Value = $key.GetValue($_, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
                Kind = [int]$key.GetValueKind($_)
            }
        })
        return [pscustomobject]@{ Exists = $true; Values = $values }
    }
    finally { $key.Dispose() }
}

function Restore-RegistrySnapshot([string]$Path, [object]$Snapshot) {
    if (Test-Path -LiteralPath $Path) {
        Remove-Item -LiteralPath $Path -Recurse -Force
    }
    if (-not $Snapshot.Exists) { return }
    $null = New-Item -Path $Path -Force
    $relativePath = $Path -replace '^HKCU:\\', ''
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($relativePath, $true)
    if ($null -eq $key) {
        throw "Unable to open registry key for restore: $Path"
    }
    try {
        foreach ($entry in $Snapshot.Values) {
            $key.SetValue([string]$entry.Name, $entry.Value, [Microsoft.Win32.RegistryValueKind]$entry.Kind)
        }
    }
    finally { $key.Dispose() }
}

function Start-SmokeDesktop {
    $exe = Join-Path $installRoot 'fangcun-desktop.exe'
    $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = $exe
    $startInfo.WorkingDirectory = $installRoot
    $startInfo.UseShellExecute = $false
    $startInfo.EnvironmentVariables['LOCALAPPDATA'] = $localAppData
    $startInfo.EnvironmentVariables['APPDATA'] = $roamingAppData
    $process = [System.Diagnostics.Process]::new()
    $process.StartInfo = $startInfo
    if (-not $process.Start()) { throw 'Installed desktop process did not start.' }
    return $process
}

function Get-LegacyTaskState {
    $service = New-Object -ComObject 'Schedule.Service'
    $service.Connect()
    $folder = $service.GetFolder('\')
    try { $task = $folder.GetTask('Codex Remote Personal Gateway') }
    catch {
        if ($_.Exception.HResult -eq -2147024894) { return 'absent' }
        throw
    }
    if ($task.Enabled) { return 'enabled' }
    return 'disabled'
}

function Wait-ForReady([System.Diagnostics.Process]$DesktopProcess) {
    $expectedRunValue = '"' + (Join-Path $installRoot 'fangcun-desktop.exe') + '"'
    $tokenPath = Join-Path $desktopData 'control-token.txt'
    for ($attempt = 0; $attempt -lt 120; $attempt++) {
        if ($DesktopProcess.HasExited) { throw "Installed desktop exited early with code $($DesktopProcess.ExitCode)" }
        $registered = Get-RunValue
        if ($registered -eq $expectedRunValue -and (Test-Path -LiteralPath $tokenPath -PathType Leaf)) {
            $token = (Get-Content -LiteralPath $tokenPath -Raw).Trim()
            try {
                $response = Invoke-RestMethod 'http://127.0.0.1:43127/api/v1/host-info' -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 2
                if ($response.data.protocol -eq 'gateway.v1') { return $expectedRunValue }
            }
            catch { }
        }
        Start-Sleep -Milliseconds 250
    }
    throw 'Installed desktop did not produce a quoted Run value and ready managed Gateway.'
}

function Wait-ForLegacyMigration([System.Diagnostics.Process]$DesktopProcess, [string]$Shortcut, [string]$DisabledShortcut) {
    $settingsPath = Join-Path $desktopData 'desktop.json'
    for ($attempt = 0; $attempt -lt 120; $attempt++) {
        if ($DesktopProcess.HasExited) { throw "Installed desktop exited before legacy migration completed with code $($DesktopProcess.ExitCode)" }
        if ((-not (Test-Path -LiteralPath $Shortcut)) -and
            (Test-Path -LiteralPath $DisabledShortcut -PathType Leaf) -and
            (Test-Path -LiteralPath $settingsPath -PathType Leaf)) {
            $stored = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json
            if ($stored.legacyAutostartMigrationCompleted -eq $true) { return $stored }
        }
        Start-Sleep -Milliseconds 250
    }
    throw 'Legacy startup migration did not complete within 30 seconds.'
}

function Stop-OwnedDesktop([System.Diagnostics.Process]$Process) {
    if ($null -eq $Process -or $Process.HasExited) { return }
    $expected = [System.IO.Path]::GetFullPath((Join-Path $installRoot 'fangcun-desktop.exe'))
    $actual = (Get-CimInstance Win32_Process -Filter "ProcessId=$($Process.Id)" -ErrorAction SilentlyContinue).ExecutablePath
    if ([string]::IsNullOrWhiteSpace($actual) -or [System.IO.Path]::GetFullPath($actual) -ne $expected) {
        throw "Refusing to stop a process not owned by this smoke run: $($Process.Id)"
    }
    Stop-Process -Id $Process.Id -Force
    Wait-Process -Id $Process.Id -Timeout 15 -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
}

Assert-SmokeChild $RunRoot
if (-not (Test-Path -LiteralPath $InstallerPath -PathType Leaf)) { throw "Installer is missing: $InstallerPath" }
Assert-UpgradeCleanupHook
New-Item -ItemType Directory -Path $RunRoot, $desktopData -Force | Out-Null
$priorRunValue = Get-RunValue
$priorUninstallKey = Get-RegistrySnapshot $uninstallKeyPath
$priorProductKey = Get-RegistrySnapshot $productKeyPath
$shortcutBackupRoot = Join-Path $RunRoot 'shell-shortcut-backup'
$shortcutPaths = @(
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'Fangcun.lnk'),
    (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Fangcun.lnk')
)
New-Item -ItemType Directory -Path $shortcutBackupRoot -Force | Out-Null
$shortcutSnapshots = @()
for ($index = 0; $index -lt $shortcutPaths.Count; $index++) {
    $shortcutPath = $shortcutPaths[$index]
    $backupPath = Join-Path $shortcutBackupRoot "$index.lnk"
    $hadFile = Test-Path -LiteralPath $shortcutPath -PathType Leaf
    if ($hadFile) { Copy-Item -LiteralPath $shortcutPath -Destination $backupPath -Force }
    $shortcutSnapshots += [pscustomobject]@{ Path = $shortcutPath; Backup = $backupPath; HadFile = $hadFile }
}
$desktopProcess = $null
$result = [ordered]@{
    status = 'failed'
    installer = $InstallerPath
    installRoot = $installRoot
    localAppData = $localAppData
    pathWithSpaces = $true
    firstStartReady = $false
    quotedAutostart = $false
    uninstallRemovedAutostart = $false
    uninstallPreservedData = $false
    upgradeCleanupRemovedStaleBundleFiles = $false
    upgradePreservedInstallRoot = $false
    upgradePreservedData = $false
    reinstallReady = $false
    finalUninstallPreservedData = $false
    legacyTaskBefore = $null
    legacyTaskAfter = $null
    legacyShortcutRenamed = $false
    legacyMigrationRecorded = $false
    completedAtUtc = $null
}

try {
    $legacyShortcut = Join-Path $roamingAppData 'Microsoft\Windows\Start Menu\Programs\Startup\Fangcun Gateway.lnk'
    $legacyShortcutDisabled = "$legacyShortcut.disabled"
    New-Item -ItemType Directory -Path (Split-Path -Parent $legacyShortcut) -Force | Out-Null
    [System.IO.File]::WriteAllBytes($legacyShortcut, [byte[]]@(0))
    $result.legacyTaskBefore = Get-LegacyTaskState
    $settings = [ordered]@{
        startupEnabled = $true
        notificationsEnabled = $false
        publicOrigin = $null
        workspaceRoot = $repositoryRoot
        codexPath = 'codex'
    }
    [System.IO.File]::WriteAllText(
        (Join-Path $desktopData 'desktop.json'),
        ($settings | ConvertTo-Json -Depth 3),
        [System.Text.UTF8Encoding]::new($false)
    )

    Invoke-Native $InstallerPath @('/S', "/D=$installRoot")
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'verify-desktop-resource-manifest.ps1') -ResourceRoot $installRoot
    if ($LASTEXITCODE -ne 0) { throw 'Installed resource verification failed.' }

    $desktopProcess = Start-SmokeDesktop
    $expectedRunValue = Wait-ForReady $desktopProcess
    $result.firstStartReady = $true
    $result.quotedAutostart = ((Get-RunValue) -eq $expectedRunValue)
    $storedSettings = Wait-ForLegacyMigration $desktopProcess $legacyShortcut $legacyShortcutDisabled
    $result.legacyTaskAfter = Get-LegacyTaskState
    $result.legacyShortcutRenamed =
        (-not (Test-Path -LiteralPath $legacyShortcut)) -and
        (Test-Path -LiteralPath $legacyShortcutDisabled -PathType Leaf)
    $result.legacyMigrationRecorded = ($storedSettings.legacyAutostartMigrationCompleted -eq $true)
    if ($result.legacyTaskAfter -eq 'enabled') { throw 'Legacy scheduled task remained enabled after migration.' }
    if (-not $result.legacyShortcutRenamed) { throw 'Legacy Startup shortcut was not retired reversibly.' }
    if (-not $result.legacyMigrationRecorded) { throw 'Legacy autostart migration completion was not persisted.' }
    Stop-OwnedDesktop $desktopProcess
    $desktopProcess = $null

    $sentinelPath = Join-Path $desktopData 'installer-smoke-data.txt'
    [System.IO.File]::WriteAllText($sentinelPath, 'preserve-me', [System.Text.UTF8Encoding]::new($false))
    $installRootSentinel = Join-Path $installRoot 'preserve-through-upgrade.txt'
    [System.IO.File]::WriteAllText($installRootSentinel, 'preserve-me', [System.Text.UTF8Encoding]::new($false))
    $staleBundleFiles = @(
        (Join-Path $installRoot 'web\stale-from-prior-build.txt'),
        (Join-Path $installRoot 'gateway\stale-from-prior-build.txt'),
        (Join-Path $installRoot 'node\stale-from-prior-build.txt')
    )
    foreach ($staleBundleFile in $staleBundleFiles) {
        New-Item -ItemType Directory -Path (Split-Path -Parent $staleBundleFile) -Force | Out-Null
        [System.IO.File]::WriteAllText($staleBundleFile, 'remove-me', [System.Text.UTF8Encoding]::new($false))
    }
    Invoke-Native $InstallerPath @('/S', "/D=$installRoot")
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'verify-desktop-resource-manifest.ps1') -ResourceRoot $installRoot
    if ($LASTEXITCODE -ne 0) { throw 'Upgraded resource verification failed.' }
    $result.upgradeCleanupRemovedStaleBundleFiles = -not ($staleBundleFiles | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })
    $result.upgradePreservedInstallRoot =
        (Test-Path -LiteralPath $installRootSentinel -PathType Leaf) -and
        (Test-Path -LiteralPath (Join-Path $installRoot 'fangcun-desktop.exe') -PathType Leaf)
    $result.upgradePreservedData = Test-Path -LiteralPath $sentinelPath -PathType Leaf
    if (-not $result.upgradeCleanupRemovedStaleBundleFiles) { throw 'NSIS upgrade left stale bundled resource files behind.' }
    if (-not $result.upgradePreservedInstallRoot) { throw 'NSIS upgrade removed an unrelated install-root file or the desktop executable.' }
    if (-not $result.upgradePreservedData) { throw 'NSIS upgrade removed isolated user data.' }
    $desktopProcess = Start-SmokeDesktop
    $null = Wait-ForReady $desktopProcess
    $result.reinstallReady = $true
    Stop-OwnedDesktop $desktopProcess
    $desktopProcess = $null

    Invoke-Native (Join-Path $installRoot 'uninstall.exe') @('/S')
    $result.uninstallRemovedAutostart = ($null -eq (Get-RunValue))
    $result.uninstallPreservedData = (Test-Path -LiteralPath $sentinelPath -PathType Leaf)
    if (-not $result.uninstallRemovedAutostart) { throw 'NSIS uninstall left the Fangcun Run value behind.' }
    if (-not $result.uninstallPreservedData) { throw 'NSIS uninstall removed isolated user data.' }
    $result.finalUninstallPreservedData = (Test-Path -LiteralPath $sentinelPath -PathType Leaf)
    if ($null -ne (Get-RunValue)) { throw 'Final NSIS uninstall left the Fangcun Run value behind.' }
    if (-not $result.finalUninstallPreservedData) { throw 'Final NSIS uninstall removed isolated user data.' }
    $result.status = 'passed'
}
finally {
    if ($null -ne $desktopProcess) {
        try { Stop-OwnedDesktop $desktopProcess } catch { }
    }
    $smokeUninstaller = Join-Path $installRoot 'uninstall.exe'
    if (Test-Path -LiteralPath $smokeUninstaller -PathType Leaf) {
        try { Invoke-Native $smokeUninstaller @('/S') } catch { }
    }
    Restore-RegistrySnapshot $uninstallKeyPath $priorUninstallKey
    Restore-RegistrySnapshot $productKeyPath $priorProductKey
    foreach ($shortcut in $shortcutSnapshots) {
        if (Test-Path -LiteralPath $shortcut.Path -PathType Leaf) {
            Remove-Item -LiteralPath $shortcut.Path -Force
        }
        if ($shortcut.HadFile) {
            New-Item -ItemType Directory -Path (Split-Path -Parent $shortcut.Path) -Force | Out-Null
            Copy-Item -LiteralPath $shortcut.Backup -Destination $shortcut.Path -Force
        }
    }
    Set-RunValue $priorRunValue
    $result.completedAtUtc = [DateTime]::UtcNow.ToString('o')
    $result | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $receiptPath -Encoding UTF8
}

Write-Host "Desktop installer smoke passed. Receipt: $receiptPath"
