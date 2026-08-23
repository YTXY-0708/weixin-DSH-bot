# 停止 WeixinDshBridge 服务
[CmdletBinding()]
param(
    [string]$ServiceName = "WeixinDshBridge"
)
$ErrorActionPreference = "Stop"
if ($env:WEIXIN_DSH_BRIDGE_SERVICE_NAME) { $ServiceName = $env:WEIXIN_DSH_BRIDGE_SERVICE_NAME }

if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Start-Process powershell -Verb RunAs -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$($MyInvocation.MyCommand.Path)`"", "-ServiceName", "`"$ServiceName`""
    exit 0
}

$svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if (-not $svc) {
    Write-Host "服务 $ServiceName 不存在。"
    exit 0
}
if ($svc.Status -ne "Stopped") {
    Stop-Service -Name $ServiceName -Force
    Write-Host "已停止服务 $ServiceName。"
} else {
    Write-Host "服务 $ServiceName 本来就未运行。"
}
