$ErrorActionPreference = 'Stop'

$proj = 'C:\Users\27122\Documents\Trae-CN\default\volunteer-hub'
$keyDir = Join-Path $env:TEMP 'lhr'
$log = Join-Path $env:TEMP 'serveo_tunnel.log'
$errLog = "$log.err"

# 1. 准备 SSH 密钥（用同一密钥可让地址尽量稳定）
New-Item -ItemType Directory -Force -Path $keyDir | Out-Null
$key = Join-Path $keyDir 'lhr_key'
if (-not (Test-Path $key)) {
  ssh-keygen -t ed25519 -f $key -N '""' -q | Out-Null
}

# 2. 启动本地服务（关闭人工审核：MANUAL_AUDIT=0，AI 未驳回即自动公开）
$env:MANUAL_AUDIT = '0'
Write-Host '启动本地服务 (node server.js, MANUAL_AUDIT=0)...' -ForegroundColor Cyan
Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory $proj -WindowStyle Minimized

# 3. 等端口 3000 起来
for ($i = 0; $i -lt 25; $i++) {
  Start-Sleep -Seconds 1
  try {
    $r = Invoke-WebRequest 'http://localhost:3000/' -UseBasicParsing -TimeoutSec 2
    if ($r.StatusCode -eq 200) { break }
  } catch {}
}

# 4. 建立 serveo 公网隧道
Write-Host '建立公网隧道 (serveo.net)...' -ForegroundColor Cyan
Remove-Item $log, $errLog -Force -ErrorAction SilentlyContinue
Start-Process -FilePath 'ssh' -ArgumentList @(
  '-i', $key,
  '-o', 'StrictHostKeyChecking=no',
  "-o", "UserKnownHostsFile=$keyDir\kh_serveo",
  '-o', 'ServerAliveInterval=30',
  '-R', '80:localhost:3000', 'serveo.net'
) -WindowStyle Minimized -RedirectStandardOutput $log -RedirectStandardError $errLog

# 5. 从日志提取公网地址
$url = $null
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Seconds 2
  if (Test-Path $log) {
    $raw = (Get-Content $log -Raw -ErrorAction SilentlyContinue) + (Get-Content $errLog -Raw -ErrorAction SilentlyContinue)
    $m = [regex]::Match($raw, 'https://[a-zA-Z0-9-]+\.serveousercontent\.com')
    if ($m.Success) { $url = $m.Value; break }
  }
}

Write-Host ''
if ($url) {
  Write-Host '========================================' -ForegroundColor Green
  Write-Host '  公网地址: ' -NoNewline -ForegroundColor Green
  Write-Host $url -ForegroundColor White
  Write-Host '  首次打开请点 "Continue to Site"' -ForegroundColor Yellow
  Write-Host '========================================' -ForegroundColor Green
  Write-Host ''
  Write-Host '此窗口可以关闭，服务和隧道在后台继续运行。' -ForegroundColor Gray
  Write-Host '电脑重启后，再次双击 start-tunnel.bat 即可恢复。' -ForegroundColor Gray
} else {
  Write-Host '未能获取公网地址，请检查网络连接后重试。' -ForegroundColor Red
  Write-Host "日志: $log" -ForegroundColor Gray
}
Read-Host '按回车键关闭此窗口'
