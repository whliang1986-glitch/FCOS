<#
.SYNOPSIS
    Build QTS Web SPA (production + demo) and sync static assets into FCOS Desktop public/qts & public/qts-demo.
#>
$ErrorActionPreference = "Stop"

$FcosRoot = Split-Path -Parent $PSScriptRoot
$QtsRoot = Join-Path (Split-Path -Parent $FcosRoot) "量化自动交易系统"
$QtsWeb = Join-Path $QtsRoot "web"
$FcosPublic = Join-Path $FcosRoot "desktop\public"

if (-not (Test-Path $QtsWeb)) {
    throw "QTS web directory not found at: $QtsWeb"
}

Write-Host "[1/3] Building QTS Web SPA (dist + optional demo)..." -ForegroundColor Cyan
Push-Location $QtsWeb
try {
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "QTS npm run build failed" }
    if (Test-Path (Join-Path $QtsWeb "vite.demo.config.ts")) {
        npx vite build --config vite.demo.config.ts
        if ($LASTEXITCODE -ne 0) { throw "QTS demo build failed" }
    }
} finally {
    Pop-Location
}

Write-Host "[2/3] Syncing dist -> desktop/public/qts ..." -ForegroundColor Cyan
$TargetQts = Join-Path $FcosPublic "qts"
if (Test-Path $TargetQts) { Remove-Item -Recurse -Force $TargetQts }
Copy-Item -Recurse -Force (Join-Path $QtsWeb "dist") $TargetQts

$DemoSrc = Join-Path $QtsWeb "dist-demo"
if (Test-Path $DemoSrc) {
    Write-Host "[3/3] Syncing dist-demo -> desktop/public/qts-demo ..." -ForegroundColor Cyan
    $TargetDemo = Join-Path $FcosPublic "qts-demo"
    if (Test-Path $TargetDemo) { Remove-Item -Recurse -Force $TargetDemo }
    Copy-Item -Recurse -Force $DemoSrc $TargetDemo
} else {
    Write-Host "[3/3] Keeping existing desktop/public/qts-demo (no dist-demo build output)." -ForegroundColor Yellow
}

Write-Host "Sync complete! Verify chunks:" -ForegroundColor Green
Get-ChildItem (Join-Path $TargetQts "assets") | Select-Object Name, Length | Format-Table -AutoSize
