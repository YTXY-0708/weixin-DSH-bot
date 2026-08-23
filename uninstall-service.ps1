# 卸载 WeixinDshBridge 服务（不删除源码与存储目录）
[CmdletBinding()]
param(
    [string]$ServiceName = "WeixinDshBridge",
    [string]$NssmPath
)
$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
if ($env:WEIXIN_DSH_BRIDGE_SERVICE_NAME) { $ServiceName = $env:WEIXIN_DSH_BRIDGE_SERVICE_NAME }
if (-not $NssmPath -and $env:NSSM_PATH) { $NssmPath = $env:NSSM_PATH }

if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Start-Process powershell -Verb RunAs -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$($MyInvocation.MyCommand.Path)`"", "-ServiceName", "`"$ServiceName`""
    exit 0
}

function Resolve-Nssm {
    param([string]$Explicit)
    if ($Explicit) {
        if (-not (Test-Path $Explicit)) { throw "NSSM 不存在：$Explicit" }
        return (Resolve-Path $Explicit).Path
    }
    $onPath = Get-Command nssm.exe -ErrorAction SilentlyContinue
    if ($onPath) { return $onPath.Source }
    $local = Join-Path $projectRoot "tools\nssm.exe"
    if (Test-Path $local) { return $local }
    throw "未找到 NSSM。请用 -NssmPath 指定 nssm.exe。"
}

$svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if (-not $svc) {
    Write-Host "服务 $ServiceName 不存在，无需卸载。"
    exit 0
}

$nssm = Resolve-Nssm -Explicit $NssmPath
if ($svc.Status -ne "Stopped") {
    Stop-Service -Name $ServiceName -Force
}
& $nssm remove $ServiceName confirm
if ($LASTEXITCODE -ne 0) { throw "nssm remove 失败（exit $LASTEXITCODE）" }
Write-Host "已卸载服务 $ServiceName。存储目录（~/.wechat-acp-dsh）保留，重新安装后会话映射与 token 仍可用。"
