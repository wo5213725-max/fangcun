param([string]$BackupDirectory)

$ErrorActionPreference = 'Stop'
$executable = Get-Item -LiteralPath 'C:\Program Files\DSH Desktop\DSH Desktop.exe' -ErrorAction Stop
$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$name = 'DSH Desktop'
$expected = '"' + $executable.FullName + '"'
$properties = Get-ItemProperty -LiteralPath $key
$property = $properties.PSObject.Properties[$name]
if ($property -and $property.Value -eq $expected) { Write-Output 'DSH startup already configured.'; exit 0 }
if ([string]::IsNullOrWhiteSpace($BackupDirectory)) {
    $repositoryRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
    $BackupDirectory = Join-Path $repositoryRoot ('.runtime\dsh-startup-backup-' + [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss'))
}
New-Item -ItemType Directory -Path $BackupDirectory -Force | Out-Null
$backup = Join-Path $BackupDirectory 'dsh-startup-before.json'
if (Test-Path -LiteralPath $backup) { throw 'Startup backup already exists; inspect the previous attempt first.' }
$state = @{ exists = ($null -ne $property); value = $(if ($property) { $property.Value } else { $null }); key = $key; name = $name }
[IO.File]::WriteAllText($backup, ($state | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
New-ItemProperty -LiteralPath $key -Name $name -Value $expected -PropertyType String -Force | Out-Null
if ((Get-ItemPropertyValue -LiteralPath $key -Name $name) -ne $expected) { throw 'Startup entry verification failed.' }
Write-Output 'DSH will start when this Windows user signs in.'
