# 扫码登录（终端显示二维码，用手机微信扫码并确认）
#
# 用法：
#   .\login.ps1
#   .\login.ps1 -Config .\config.json
#   .\login.ps1 -Instance dev
[CmdletBinding()]
param(
    [string]$Config,
    [string]$Instance
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not $Config -and $env:WEIXIN_DSH_BRIDGE_CONFIG) { $Config = $env:WEIXIN_DSH_BRIDGE_CONFIG }
if (-not $Instance -and $env:WEIXIN_DSH_BRIDGE_INSTANCE) { $Instance = $env:WEIXIN_DSH_BRIDGE_INSTANCE }

$entry = Join-Path $projectRoot "dist\bin\wechat-acp-dsh.js"
if (-not (Test-Path $entry)) {
    Write-Error "找不到 $entry —— 请先在项目目录运行 npm install && npm run build"
    exit 1
}

$node = (Get-Command node -ErrorAction Stop).Source
$args = @($entry, "--login-only")
if ($Config) { $args += "--config"; $args += (Join-Path $projectRoot $Config) }
if ($Instance) { $args += "--instance"; $args += $Instance }

Write-Host "请用【备用微信号】扫码并确认登录（二维码 5 分钟内有效）..." -ForegroundColor Yellow
& $node @args
