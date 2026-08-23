# 为服务模式扫码登录：停服务 → 前台扫码 → 起服务
#
# 用法：
#   .\login-service.ps1
#   .\login-service.ps1 -Config .\config.json -ServiceName MyBridge
[CmdletBinding()]
param(
    [string]$Config,
    [string]$ServiceName = "WeixinDshBridge",
    [string]$Instance
)
$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
if ($env:WEIXIN_DSH_BRIDGE_SERVICE_NAME) { $ServiceName = $env:WEIXIN_DSH_BRIDGE_SERVICE_NAME }
if (-not $Config -and $env:WEIXIN_DSH_BRIDGE_CONFIG) { $Config = $env:WEIXIN_DSH_BRIDGE_CONFIG }
if (-not $Instance -and $env:WEIXIN_DSH_BRIDGE_INSTANCE) { $Instance = $env:WEIXIN_DSH_BRIDGE_INSTANCE }

# 1. 停止服务（需要管理员）
& (Join-Path $projectRoot "stop-service.ps1") -ServiceName $ServiceName

# 2. 前台扫码
$loginArgs = @("-File", "`"$(Join-Path $projectRoot 'login.ps1')`"")
if ($Config) { $loginArgs += "-Config"; $loginArgs += "`"$Config`"" }
if ($Instance) { $loginArgs += "-Instance"; $loginArgs += "`"$Instance`"" }
& powershell -NoProfile -ExecutionPolicy Bypass @loginArgs

# 3. 重新启动服务（需要管理员）
$svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($svc) {
    Start-Service -Name $ServiceName
    Start-Sleep -Seconds 2
    Write-Host "服务状态：$((Get-Service -Name $ServiceName).Status)" -ForegroundColor Green
} else {
    Write-Warning "服务 $ServiceName 不存在。如需注册，请先运行 .\install-service.ps1。"
}
