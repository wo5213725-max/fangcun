[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$LanIp,
    [int]$Port = 43127
)

$ErrorActionPreference = 'Stop'

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'This helper must run as administrator.'
}

$parsed = $null
if (-not [Net.IPAddress]::TryParse($LanIp, [ref]$parsed) -or $parsed.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork) {
    throw 'LanIp must be an IPv4 address.'
}
$bytes = $parsed.GetAddressBytes()
$private = $bytes[0] -eq 10 -or ($bytes[0] -eq 172 -and $bytes[1] -ge 16 -and $bytes[1] -le 31) -or ($bytes[0] -eq 192 -and $bytes[1] -eq 168)
if (-not $private -or $Port -ne 43127) {
    throw 'Only a private IPv4 address on port 43127 is allowed.'
}

$ruleName = 'Fangcun LAN'
# Remove only the legacy Relay forwarding rule. A different target is an
# operator-owned conflict and must not be silently removed.
$proxyLines = & netsh.exe interface portproxy show v4tov4
if ($LASTEXITCODE -ne 0) { throw 'Could not inspect LAN port proxy rules.' }
foreach ($line in $proxyLines) {
    if ($line -match '^\s*(\S+)\s+(\d+)\s+(\S+)\s+(\d+)\s*$' -and $Matches[1] -eq $LanIp -and [int]$Matches[2] -eq $Port) {
        if ($Matches[3] -ne '127.0.0.1' -or [int]$Matches[4] -ne $Port) {
            throw "A port proxy for ${LanIp}:${Port} targets another service; resolve the conflict manually."
        }
        & netsh.exe interface portproxy delete v4tov4 listenaddress=$LanIp listenport=$Port | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not remove the legacy Relay port proxy.' }
    }
}

Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP -LocalAddress $LanIp -LocalPort $Port -RemoteAddress LocalSubnet -Profile Private | Out-Null

Write-Output "LAN network access configured for http://${LanIp}:${Port}"
