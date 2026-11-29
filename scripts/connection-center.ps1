param([switch]$SelfTest)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$script:projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$script:dataRoot = Join-Path $env:LOCALAPPDATA 'Fangcun'
$script:tokenPath = Join-Path $script:dataRoot 'control-token.txt'
$script:publicAccessPath = Join-Path $script:dataRoot 'public-access.json'
$script:gatewayOrigin = 'http://127.0.0.1:43127'
$script:qrPath = Join-Path $env:TEMP 'fangcun-pairing.png'
$script:startupShortcut = Join-Path ([Environment]::GetFolderPath('Startup')) 'Fangcun Gateway.lnk'
$script:lastPairingCode = ''

function New-Font([float]$size, [System.Drawing.FontStyle]$style = [System.Drawing.FontStyle]::Regular) {
  return New-Object System.Drawing.Font('Segoe UI', $size, $style)
}

function Invoke-ProjectScript([string]$name) {
  $path = Join-Path $PSScriptRoot $name
  $process = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $path) `
    -WorkingDirectory $script:projectRoot -WindowStyle Hidden -Wait -PassThru
  if ($process.ExitCode -ne 0) { throw "$name failed with exit code $($process.ExitCode)." }
}

function Get-ControlToken {
  if (-not (Test-Path -LiteralPath $script:tokenPath -PathType Leaf)) { return $null }
  return (Get-Content -LiteralPath $script:tokenPath -Raw).Trim()
}

function Get-PublicOrigin {
  if (-not (Test-Path -LiteralPath $script:publicAccessPath -PathType Leaf)) { return $null }
  try {
    $config = Get-Content -LiteralPath $script:publicAccessPath -Raw | ConvertFrom-Json
    $origin = [string]$config.origin
    $uri = [Uri]$origin
    if ($uri.IsAbsoluteUri -and $uri.Scheme -eq 'https') { return $origin.TrimEnd([char]'/') }
  } catch { }
  return $null
}

function Get-GatewayState {
  $token = Get-ControlToken
  if ([string]::IsNullOrWhiteSpace($token)) { return $null }
  try {
    return Invoke-RestMethod "$($script:gatewayOrigin)/api/v1/health" -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 3
  } catch { return $null }
}

function Set-ClipboardText([string]$value) {
  if (-not [string]::IsNullOrWhiteSpace($value)) {
    [System.Windows.Forms.Clipboard]::SetText($value)
    $statusText.Text = '已复制到剪贴板'
  }
}

$form = New-Object System.Windows.Forms.Form
$form.Text = 'Fangcun 控制中心'
$form.StartPosition = 'CenterScreen'
$form.ClientSize = New-Object System.Drawing.Size(760, 690)
$form.MinimumSize = New-Object System.Drawing.Size(776, 729)
$form.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#F5F4F0')
$form.Font = New-Font 10
$form.AutoScaleMode = [System.Windows.Forms.AutoScaleMode]::Dpi

$title = New-Object System.Windows.Forms.Label
$title.Text = 'Fangcun'
$title.Font = New-Font 24 ([System.Drawing.FontStyle]::Bold)
$title.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#17181C')
$title.Location = New-Object System.Drawing.Point(34, 26)
$title.AutoSize = $true
$form.Controls.Add($title)

$subtitle = New-Object System.Windows.Forms.Label
$subtitle.Text = '电脑连接中心'
$subtitle.Font = New-Font 11
$subtitle.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#6D7078')
$subtitle.Location = New-Object System.Drawing.Point(38, 68)
$subtitle.AutoSize = $true
$form.Controls.Add($subtitle)

$refreshButton = New-Object System.Windows.Forms.Button
$refreshButton.Text = '刷新状态'
$refreshButton.Size = New-Object System.Drawing.Size(108, 38)
$refreshButton.Location = New-Object System.Drawing.Point(616, 34)
$refreshButton.FlatStyle = 'Flat'
$form.Controls.Add($refreshButton)

$statusPanel = New-Object System.Windows.Forms.Panel
$statusPanel.Location = New-Object System.Drawing.Point(34, 106)
$statusPanel.Size = New-Object System.Drawing.Size(690, 128)
$statusPanel.BackColor = [System.Drawing.Color]::White
$form.Controls.Add($statusPanel)

$statusDot = New-Object System.Windows.Forms.Panel
$statusDot.Location = New-Object System.Drawing.Point(24, 24)
$statusDot.Size = New-Object System.Drawing.Size(14, 14)
$statusPanel.Controls.Add($statusDot)

$statusTitle = New-Object System.Windows.Forms.Label
$statusTitle.Location = New-Object System.Drawing.Point(50, 18)
$statusTitle.Font = New-Font 15 ([System.Drawing.FontStyle]::Bold)
$statusTitle.AutoSize = $true
$statusPanel.Controls.Add($statusTitle)

$statusDetail = New-Object System.Windows.Forms.Label
$statusDetail.Location = New-Object System.Drawing.Point(52, 50)
$statusDetail.Size = New-Object System.Drawing.Size(600, 26)
$statusDetail.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#6D7078')
$statusPanel.Controls.Add($statusDetail)

$startupLabel = New-Object System.Windows.Forms.Label
$startupLabel.Location = New-Object System.Drawing.Point(52, 86)
$startupLabel.Size = New-Object System.Drawing.Size(330, 24)
$startupLabel.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#4C4F57')
$statusPanel.Controls.Add($startupLabel)

$startButton = New-Object System.Windows.Forms.Button
$startButton.Location = New-Object System.Drawing.Point(430, 78)
$startButton.Size = New-Object System.Drawing.Size(102, 34)
$startButton.FlatStyle = 'Flat'
$statusPanel.Controls.Add($startButton)

$startupButton = New-Object System.Windows.Forms.Button
$startupButton.Location = New-Object System.Drawing.Point(542, 78)
$startupButton.Size = New-Object System.Drawing.Size(124, 34)
$startupButton.FlatStyle = 'Flat'
$statusPanel.Controls.Add($startupButton)

$addressPanel = New-Object System.Windows.Forms.Panel
$addressPanel.Location = New-Object System.Drawing.Point(34, 250)
$addressPanel.Size = New-Object System.Drawing.Size(690, 142)
$addressPanel.BackColor = [System.Drawing.Color]::White
$form.Controls.Add($addressPanel)

$addressTitle = New-Object System.Windows.Forms.Label
$addressTitle.Text = '访问地址'
$addressTitle.Location = New-Object System.Drawing.Point(22, 18)
$addressTitle.Font = New-Font 13 ([System.Drawing.FontStyle]::Bold)
$addressTitle.AutoSize = $true
$addressPanel.Controls.Add($addressTitle)

$localLabel = New-Object System.Windows.Forms.Label
$localLabel.Text = '本机'
$localLabel.Location = New-Object System.Drawing.Point(24, 54)
$localLabel.Size = New-Object System.Drawing.Size(55, 26)
$addressPanel.Controls.Add($localLabel)

$localAddress = New-Object System.Windows.Forms.TextBox
$localAddress.Text = $script:gatewayOrigin
$localAddress.ReadOnly = $true
$localAddress.Location = New-Object System.Drawing.Point(82, 51)
$localAddress.Size = New-Object System.Drawing.Size(430, 27)
$addressPanel.Controls.Add($localAddress)

$openLocalButton = New-Object System.Windows.Forms.Button
$openLocalButton.Text = '打开'
$openLocalButton.Location = New-Object System.Drawing.Point(526, 49)
$openLocalButton.Size = New-Object System.Drawing.Size(66, 30)
$addressPanel.Controls.Add($openLocalButton)

$copyLocalButton = New-Object System.Windows.Forms.Button
$copyLocalButton.Text = '复制'
$copyLocalButton.Location = New-Object System.Drawing.Point(600, 49)
$copyLocalButton.Size = New-Object System.Drawing.Size(66, 30)
$addressPanel.Controls.Add($copyLocalButton)

$publicLabel = New-Object System.Windows.Forms.Label
$publicLabel.Text = '手机'
$publicLabel.Location = New-Object System.Drawing.Point(24, 96)
$publicLabel.Size = New-Object System.Drawing.Size(55, 26)
$addressPanel.Controls.Add($publicLabel)

$publicAddress = New-Object System.Windows.Forms.TextBox
$publicAddress.ReadOnly = $true
$publicAddress.Location = New-Object System.Drawing.Point(82, 93)
$publicAddress.Size = New-Object System.Drawing.Size(510, 27)
$addressPanel.Controls.Add($publicAddress)

$copyPublicButton = New-Object System.Windows.Forms.Button
$copyPublicButton.Text = '复制'
$copyPublicButton.Location = New-Object System.Drawing.Point(600, 91)
$copyPublicButton.Size = New-Object System.Drawing.Size(66, 30)
$addressPanel.Controls.Add($copyPublicButton)

$pairPanel = New-Object System.Windows.Forms.Panel
$pairPanel.Location = New-Object System.Drawing.Point(34, 408)
$pairPanel.Size = New-Object System.Drawing.Size(690, 214)
$pairPanel.BackColor = [System.Drawing.Color]::White
$form.Controls.Add($pairPanel)

$pairTitle = New-Object System.Windows.Forms.Label
$pairTitle.Text = '手机配对'
$pairTitle.Location = New-Object System.Drawing.Point(22, 18)
$pairTitle.Font = New-Font 13 ([System.Drawing.FontStyle]::Bold)
$pairTitle.AutoSize = $true
$pairPanel.Controls.Add($pairTitle)

$pairHint = New-Object System.Windows.Forms.Label
$pairHint.Text = '生成后 5 分钟内有效，只能使用一次。'
$pairHint.Location = New-Object System.Drawing.Point(24, 50)
$pairHint.Size = New-Object System.Drawing.Size(395, 24)
$pairHint.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#6D7078')
$pairPanel.Controls.Add($pairHint)

$pairCode = New-Object System.Windows.Forms.Label
$pairCode.Text = '尚未生成'
$pairCode.Location = New-Object System.Drawing.Point(24, 80)
$pairCode.Size = New-Object System.Drawing.Size(390, 50)
$pairCode.Font = New-Font 24 ([System.Drawing.FontStyle]::Bold)
$pairCode.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#596EE8')
$pairPanel.Controls.Add($pairCode)

$pairExpiry = New-Object System.Windows.Forms.Label
$pairExpiry.Text = '点击下方按钮生成新的配对码'
$pairExpiry.Location = New-Object System.Drawing.Point(26, 130)
$pairExpiry.Size = New-Object System.Drawing.Size(390, 24)
$pairExpiry.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#6D7078')
$pairPanel.Controls.Add($pairExpiry)

$generateButton = New-Object System.Windows.Forms.Button
$generateButton.Text = '生成配对码'
$generateButton.Location = New-Object System.Drawing.Point(24, 165)
$generateButton.Size = New-Object System.Drawing.Size(132, 34)
$generateButton.FlatStyle = 'Flat'
$pairPanel.Controls.Add($generateButton)

$copyCodeButton = New-Object System.Windows.Forms.Button
$copyCodeButton.Text = '复制配对码'
$copyCodeButton.Enabled = $false
$copyCodeButton.Location = New-Object System.Drawing.Point(166, 165)
$copyCodeButton.Size = New-Object System.Drawing.Size(132, 34)
$copyCodeButton.FlatStyle = 'Flat'
$pairPanel.Controls.Add($copyCodeButton)

$qrPicture = New-Object System.Windows.Forms.PictureBox
$qrPicture.Location = New-Object System.Drawing.Point(478, 18)
$qrPicture.Size = New-Object System.Drawing.Size(172, 172)
$qrPicture.SizeMode = 'Zoom'
$qrPicture.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#F2F1ED')
$pairPanel.Controls.Add($qrPicture)

$statusText = New-Object System.Windows.Forms.Label
$statusText.Text = '准备就绪'
$statusText.Location = New-Object System.Drawing.Point(38, 642)
$statusText.Size = New-Object System.Drawing.Size(680, 24)
$statusText.ForeColor = [System.Drawing.ColorTranslator]::FromHtml('#6D7078')
$form.Controls.Add($statusText)

function Update-ControlCenter {
  $state = Get-GatewayState
  $startup = Test-Path -LiteralPath $script:startupShortcut -PathType Leaf
  $publicOrigin = Get-PublicOrigin
  if ($null -ne $state -and $state.data.writeEnabled) {
    $statusDot.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#29966F')
    $statusTitle.Text = '电脑在线，可以继续任务'
    $statusDetail.Text = "$($state.meta.codexVersion) · 完全访问已启用"
    $startButton.Text = '重新启动'
  } elseif ($null -ne $state) {
    $statusDot.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#C77A28')
    $statusTitle.Text = '网关在线，Codex 暂时只读'
    $statusDetail.Text = '请检查 Codex 版本或登录状态。'
    $startButton.Text = '重新启动'
  } else {
    $statusDot.BackColor = [System.Drawing.ColorTranslator]::FromHtml('#B94855')
    $statusTitle.Text = '电脑端服务未运行'
    $statusDetail.Text = '点击启动后，手机才能连接这台电脑。'
    $startButton.Text = '启动服务'
  }
  $startupLabel.Text = if ($startup) { '开机自启：已开启' } else { '开机自启：未开启' }
  $startupButton.Text = if ($startup) { '关闭开机自启' } else { '开启开机自启' }
  $publicAddress.Text = if ($null -ne $publicOrigin) { $publicOrigin } else { '公网地址尚未配置' }
  $copyPublicButton.Enabled = $null -ne $publicOrigin
  $statusText.Text = "最后刷新：$(Get-Date -Format 'HH:mm:ss')"
}

function New-PairingCode {
  if ($null -eq (Get-GatewayState)) { Invoke-ProjectScript 'start-remote-background.ps1' }
  $token = Get-ControlToken
  $pairing = Invoke-RestMethod "$($script:gatewayOrigin)/api/v1/admin/pairing" -Method Post `
    -Headers @{ Authorization = "Bearer $token" } -ContentType 'application/json' -Body '{}'
  $script:lastPairingCode = [string]$pairing.data.code
  $pairCode.Text = $script:lastPairingCode
  $expires = [DateTime]::Parse([string]$pairing.data.expiresAt).ToLocalTime()
  $pairExpiry.Text = "有效期至 $($expires.ToString('HH:mm:ss'))"
  $copyCodeButton.Enabled = $true
  $publicOrigin = Get-PublicOrigin
  $qrContent = if ($null -ne $publicOrigin) {
    "$publicOrigin/#pair=$([Uri]::EscapeDataString($script:lastPairingCode))"
  } else {
    $script:lastPairingCode
  }
  & node (Join-Path $PSScriptRoot 'generate-pairing-qr.mjs') $qrContent $script:qrPath
  if ($LASTEXITCODE -ne 0) { throw '二维码生成失败。' }
  if ($null -ne $qrPicture.Image) { $qrPicture.Image.Dispose() }
  $sourceImage = [System.Drawing.Image]::FromFile($script:qrPath)
  $qrPicture.Image = New-Object System.Drawing.Bitmap -ArgumentList $sourceImage
  $sourceImage.Dispose()
  $pairHint.Text = if ($null -ne $publicOrigin) { '手机扫码会打开配对页面，5 分钟内有效。' } else { '未配置公网地址；二维码当前只包含配对码。' }
}

$refreshButton.Add_Click({ Update-ControlCenter })
$openLocalButton.Add_Click({ Start-Process $script:gatewayOrigin })
$copyLocalButton.Add_Click({ Set-ClipboardText $script:gatewayOrigin })
$copyPublicButton.Add_Click({ Set-ClipboardText (Get-PublicOrigin) })
$copyCodeButton.Add_Click({ Set-ClipboardText $script:lastPairingCode })
$startButton.Add_Click({
  try {
    $startButton.Enabled = $false
    if ($null -ne (Get-GatewayState)) { Invoke-ProjectScript 'stop-remote.ps1' }
    Invoke-ProjectScript 'start-remote-background.ps1'
    Update-ControlCenter
  } catch { [System.Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Fangcun') | Out-Null }
  finally { $startButton.Enabled = $true }
})
$startupButton.Add_Click({
  try {
    $enabled = Test-Path -LiteralPath $script:startupShortcut -PathType Leaf
    Invoke-ProjectScript $(if ($enabled) { 'disable-startup.ps1' } else { 'enable-startup.ps1' })
    Update-ControlCenter
  } catch { [System.Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Fangcun') | Out-Null }
})
$generateButton.Add_Click({
  try {
    $generateButton.Enabled = $false
    New-PairingCode
  } catch { [System.Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Fangcun') | Out-Null }
  finally { $generateButton.Enabled = $true }
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000
$timer.Add_Tick({ Update-ControlCenter })
$form.Add_Shown({ Update-ControlCenter; $timer.Start() })
$form.Add_FormClosed({
  $timer.Stop()
  if ($null -ne $qrPicture.Image) { $qrPicture.Image.Dispose() }
  Remove-Item -LiteralPath $script:qrPath -Force -ErrorAction SilentlyContinue
})

if ($SelfTest) {
  Update-ControlCenter
  New-PairingCode
  [pscustomobject]@{
    title = $form.Text
    gatewayStatus = $statusTitle.Text
    startup = $startupLabel.Text
    localAddress = $localAddress.Text
    publicAddress = $publicAddress.Text
    pairingCodeLength = $script:lastPairingCode.Length
    pairingQrLoaded = $null -ne $qrPicture.Image
    controlCount = $form.Controls.Count
  } | ConvertTo-Json
  if ($null -ne $qrPicture.Image) { $qrPicture.Image.Dispose() }
  Remove-Item -LiteralPath $script:qrPath -Force -ErrorAction SilentlyContinue
  $form.Dispose()
  exit 0
}

[void]$form.ShowDialog()
