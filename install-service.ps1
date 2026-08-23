# 用 NSSM 把 weixin-dsh-bridge 注册为 Windows 服务（开机自启 + 崩溃自动重启 + 日志重定向）
#
# 用法：
#   .\install-service.ps1                         使用默认 config.json（若存在）
#   .\install-service.ps1 -Config .\config.json
#   .\install-service.ps1 -NssmPath D:\tools\nssm.exe
#   .\install-service.ps1 -ServiceName MyBridge    自定义服务名
#
# NSSM 获取方式：
#   - 已提供 -NssmPath 时直接使用；
#   - 否则尝试 PATH 中的 nssm.exe 与本仓库 tools\nssm.exe；
#   - 都没有时自动下载 nssm-2.24.zip（官方地址，失败回退 ghproxy 镜像）到 tools\。
[CmdletBinding()]
param(
    [string]$Config = "config.json",
    [string]$NssmPath,
    [string]$ServiceName = "WeixinDshBridge",
    [string]$Instance,
    [string]$Workspace
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path

if ($env:WEIXIN_DSH_BRIDGE_SERVICE_NAME) { $ServiceName = $env:WEIXIN_DSH_BRIDGE_SERVICE_NAME }
if (-not $NssmPath -and $env:NSSM_PATH) { $NssmPath = $env:NSSM_PATH }
if (-not $Instance -and $env:WEIXIN_DSH_BRIDGE_INSTANCE) { $Instance = $env:WEIXIN_DSH_BRIDGE_INSTANCE }
if (-not $Workspace -and $env:WEIXIN_DSH_BRIDGE_WORKSPACE) { $Workspace = $env:WEIXIN_DSH_BRIDGE_WORKSPACE }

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

    Write-Host "未找到 NSSM，开始自动下载 nssm-2.24.zip ..." -ForegroundColor Yellow
    $toolsDir = Join-Path $projectRoot "tools"
    New-Item -ItemType Directory -Force -Path $toolsDir | Out-Null
    $zip = Join-Path $toolsDir "nssm-2.24.zip"
    $urls = @(
        "https://nssm.cc/release/nssm-2.24.zip",
        "https://ghproxy.net/https://github.com/kiraio-moe/nssm/releases/download/2.24/nssm-2.24.zip",
        "https://ghproxy.net/https://nssm.cc/release/nssm-2.24.zip"
    )
    $downloaded = $false
    foreach ($url in $urls) {
        try {
            Write-Host "  下载 $url"
            Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing -TimeoutSec 120
            $downloaded = $true
            break
        } catch {
            Write-Host "  失败：$($_.Exception.Message)" -ForegroundColor DarkGray
        }
    }
    if (-not $downloaded) {
        throw "NSSM 自动下载失败。请手动下载 https://nssm.cc/release/nssm-2.24.zip 解压后通过 -NssmPath 指定 nssm.exe。"
    }
    Expand-Archive -Path $zip -DestinationPath $toolsDir -Force
    $candidate = Join-Path $toolsDir "nssm-2.24\win64\nssm.exe"
    if (-not (Test-Path $candidate)) { throw "解压后未找到 win64\nssm.exe" }
    Copy-Item $candidate (Join-Path $toolsDir "nssm.exe") -Force
    return (Join-Path $toolsDir "nssm.exe")
}

# ── 前置检查 ──────────────────────────────────────────────────────
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Warning "安装服务需要管理员权限，正在尝试以管理员身份重新启动..."
    Start-Process powershell -Verb RunAs -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$($MyInvocation.MyCommand.Path)`"", "-Config", "`"$Config`"", "-ServiceName", "`"$ServiceName`""
    exit 0
}

$entry = Join-Path $projectRoot "dist\bin\wechat-acp-dsh.js"
if (-not (Test-Path $entry)) {
    Write-Error "找不到 $entry —— 请先在项目目录运行 npm install && npm run build"
    exit 1
}
$node = (Get-Command node -ErrorAction Stop).Source
$nssm = Resolve-Nssm -Explicit $NssmPath

$appArgs = @($entry)
if ($Config -and (Test-Path (Join-Path $projectRoot $Config))) {
    $appArgs += "--config"
    $appArgs += (Join-Path $projectRoot $Config)
} elseif ($Config) {
    Write-Warning "配置 $(Join-Path $projectRoot $Config) 不存在，将以默认配置运行"
}
if ($Instance) { $appArgs += "--instance"; $appArgs += $Instance }
if ($Workspace) { $appArgs += "--workspace"; $appArgs += $Workspace }
$appParams = ($appArgs | ForEach-Object { "`"$_`"" }) -join " "

# ── 注册/更新服务 ──────────────────────────────────────────────────
$existing = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "服务 $ServiceName 已存在，更新配置..." -ForegroundColor Yellow
} else {
    Write-Host "注册服务 $ServiceName ..." -ForegroundColor Cyan
    & $nssm install $ServiceName $node $appParams | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "nssm install 失败（exit $LASTEXITCODE）" }
}

& $nssm set $ServiceName AppDirectory $projectRoot | Out-Null
& $nssm set $ServiceName AppParameters $appParams | Out-Null
& $nssm set $ServiceName DisplayName "Weixin Dsh Bridge" | Out-Null
& $nssm set $ServiceName Description "用微信远程操控 dsh (DeepSeek Harness) 的常驻桥接服务" | Out-Null
& $nssm set $ServiceName Start SERVICE_AUTO_START | Out-Null
# 崩溃自动重启：NSSM 默认 AppExit 行为即 Restart（实测验证），AppRestartDelay 为重启间隔。
& $nssm set $ServiceName AppRestartDelay 5000 | Out-Null
# 服务默认以 LocalSystem 运行，Node 的 os.homedir() 会指向 systemprofile 而找不到用户 token。
# 注入用户环境变量，让存储目录解析到真实用户目录（~/.wechat-acp-dsh）。
& $nssm set $ServiceName AppEnvironmentExtra "USERPROFILE=$env:USERPROFILE" "HOMEDRIVE=$env:HOMEDRIVE" "HOMEPATH=$env:HOMEPATH" | Out-Null

# 日志重定向（含存储目录的实例路径）
$storageDir = if ($Instance) {
    Join-Path $env:USERPROFILE ".wechat-acp-dsh\instances\$Instance"
} else {
    Join-Path $env:USERPROFILE ".wechat-acp-dsh"
}
New-Item -ItemType Directory -Force -Path $storageDir | Out-Null
$stdout = Join-Path $storageDir "service-out.log"
$stderr = Join-Path $storageDir "service-err.log"
& $nssm set $ServiceName AppStdout $stdout | Out-Null
& $nssm set $ServiceName AppStderr $stderr | Out-Null
& $nssm set $ServiceName AppRotateFiles 1 | Out-Null
& $nssm set $ServiceName AppRotateBytes 10485760 | Out-Null

Write-Host "启动服务..." -ForegroundColor Cyan
Start-Service -Name $ServiceName
Start-Sleep -Seconds 2
$svc = Get-Service -Name $ServiceName
Write-Host "服务状态：$($svc.Status)" -ForegroundColor Green
Write-Host "stdout 日志：$stdout"
Write-Host "stderr 日志：$stderr"
Write-Host "首次运行如需扫码：先停止服务，运行 .\login.ps1 扫码，再启动服务（或运行 .\login-service.ps1）。"
