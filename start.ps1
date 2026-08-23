# 前台启动 weixin-dsh-bridge（终端里显示日志；扫码登录用本脚本或 login.ps1）
#
# 用法：
#   .\start.ps1                         使用默认 config.json（若存在）
#   .\start.ps1 -Config .\config.json   指定配置
#   .\start.ps1 -Login                  强制重新扫码登录
#   .\start.ps1 -Instance dev           独立实例（存储隔离到 ~/.wechat-acp-dsh/instances/dev）
#   .\start.ps1 -Workspace "E:\xxx"     临时指定默认工作区
[CmdletBinding()]
param(
    [string]$Config,
    [switch]$Login,
    [string]$Instance,
    [string]$Workspace,
    [string]$BaseUrl,
    [string]$AgentPreset
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path

# 环境变量可覆盖默认值（.env.example 说明）
if (-not $Config -and $env:WEIXIN_DSH_BRIDGE_CONFIG) { $Config = $env:WEIXIN_DSH_BRIDGE_CONFIG }
if (-not $Instance -and $env:WEIXIN_DSH_BRIDGE_INSTANCE) { $Instance = $env:WEIXIN_DSH_BRIDGE_INSTANCE }
if (-not $Workspace -and $env:WEIXIN_DSH_BRIDGE_WORKSPACE) { $Workspace = $env:WEIXIN_DSH_BRIDGE_WORKSPACE }
if (-not $BaseUrl -and $env:WEIXIN_DSH_BRIDGE_BASE_URL) { $BaseUrl = $env:WEIXIN_DSH_BRIDGE_BASE_URL }

$entry = Join-Path $projectRoot "dist\bin\wechat-acp-dsh.js"
if (-not (Test-Path $entry)) {
    Write-Error "找不到 $entry —— 请先在项目目录运行 npm install && npm run build"
    exit 1
}

$node = (Get-Command node -ErrorAction Stop).Source
$args = @($entry)
if ($Config) { $args += "--config"; $args += (Join-Path $projectRoot $Config) }
if ($Login) { $args += "--login" }
if ($Instance) { $args += "--instance"; $args += $Instance }
if ($Workspace) { $args += "--workspace"; $args += $Workspace }
if ($BaseUrl) { $args += "--dsh-base-url"; $args += $BaseUrl }
if ($AgentPreset) { $args += "--agent-preset"; $args += $AgentPreset }

Write-Host "启动 weixin-dsh-bridge..." -ForegroundColor Cyan
Write-Host "命令行：$node $($args -join ' ')" -ForegroundColor DarkGray
& $node @args
