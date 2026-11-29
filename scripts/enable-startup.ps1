$ErrorActionPreference = 'Stop'

$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$launcher = Join-Path $PSScriptRoot 'start-remote-background.ps1'
$startupFolder = [Environment]::GetFolderPath('Startup')
$shortcutPath = Join-Path $startupFolder 'Fangcun Gateway.lnk'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = 'powershell.exe'
$shortcut.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$launcher`""
$shortcut.WorkingDirectory = $projectRoot
$shortcut.IconLocation = "$env:SystemRoot\System32\shell32.dll,220"
$shortcut.Description = 'Starts the personal Fangcun gateway at Windows sign-in.'
$shortcut.Save()

& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $launcher
if ($LASTEXITCODE -ne 0) { throw 'Gateway startup failed.' }
Write-Output 'Fangcun will start automatically when this Windows user signs in.'
