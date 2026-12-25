# Windows 一键启动 FCOS 本地后端与桌面端 HUD
$ErrorActionPreference = "Stop"
$RootDir = Split-Path -Parent $PSScriptRoot
Set-Location $RootDir

Write-Host "==> 启动 FCOS 本地 FastAPI 服务 (http://127.0.0.1:8000)..."
$apiProc = Start-Process -FilePath ".\.venv\Scripts\python.exe" -ArgumentList "-m uvicorn app.api.main:app --host 127.0.0.1 --port 8000" -PassThru -NoNewWindow

try {
    Write-Host "==> 启动 FCOS Desktop..."
    $exePath = Join-Path $RootDir "desktop\src-tauri\target\release\FCOS.exe"
    if (Test-Path $exePath) {
        Start-Process -FilePath $exePath -Wait
    } else {
        Set-Location (Join-Path $RootDir "desktop")
        npm run tauri dev
    }
} finally {
    if ($apiProc -and -not $apiProc.HasExited) {
        Stop-Process -Id $apiProc.Id -Force
    }
}
