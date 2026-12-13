# Astra Score Studio — Windows 一键启动脚本
# 自动在 http://127.0.0.1:4173 启动全栈服务并优先使用 Microsoft Edge Beta 全屏/最大化打开

$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ProjectRoot

$HostAddr = if ($env:HOST) { $env:HOST } else { '127.0.0.1' }
$Port = if ($env:PORT) { $env:PORT } else { '4173' }
$Url = "http://${HostAddr}:${Port}"

Write-Host "正在启动 Astra Score Studio ($Url) ..." -ForegroundColor Cyan

# 检查端口是否已被占用
$existing = Get-NetTCPConnection -LocalPort ([int]$Port) -State Listen -ErrorAction SilentlyContinue
$serverProc = $null
if ($existing) {
    Write-Host "检测到端口 $Port 已在监听，直接打开浏览器窗口。" -ForegroundColor Yellow
} else {
    $serverProc = Start-Process -FilePath 'node' -ArgumentList 'server/index.mjs' -WorkingDirectory $ProjectRoot -PassThru -NoNewWindow
    $ready = $false
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 300
        try {
            $resp = Invoke-RestMethod -Uri "$Url/api/health?probe=0" -TimeoutSec 2
            if ($resp.ok) {
                $ready = $true
                break
            }
        } catch {
            # 继续等待服务就绪
        }
    }
    if (-not $ready) {
        Write-Warning "后端服务未能及时就绪，请检查控制台日志。"
    } else {
        Write-Host "后端服务已就绪：$Url" -ForegroundColor Green
    }
}

# 优先使用 Microsoft Edge Beta 打开（支持最大化启动）
$edgeBetaCandidates = @(
    "$env:ProgramFiles(x86)\Microsoft\Edge Beta\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge Beta\Application\msedge.exe",
    "$env:LocalAppData\Microsoft\Edge Beta\Application\msedge.exe"
)
$edgeBeta = $edgeBetaCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($edgeBeta) {
    Write-Host "使用 Microsoft Edge Beta 打开：$Url" -ForegroundColor Green
    Start-Process -FilePath $edgeBeta -ArgumentList '--start-maximized', $Url
} else {
    Write-Host "未检测到 Edge Beta，使用系统默认浏览器打开：$Url" -ForegroundColor Yellow
    Start-Process $Url
}

if ($serverProc) {
    Write-Host "服务正在当前终端运行（按 Ctrl+C 停止）..." -ForegroundColor DarkGray
    Wait-Process -Id $serverProc.Id
}
