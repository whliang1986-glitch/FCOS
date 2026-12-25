# Windows 本地原生环境初始化脚本（不使用 Docker 或云端）
$ErrorActionPreference = "Stop"

Write-Host "==> 1. 检查 Python 与 uv..."
python --version
uv --version

Write-Host "==> 2. 创建本地虚拟环境并安装依赖..."
uv venv .venv --python 3.12
uv pip install -e ".[dev]"

if (-not (Test-Path ".env")) {
    Copy-Item ".env.example" ".env"
    Write-Host "==> 已生成 .env，请填入本地 PostgreSQL 连接串与 API 密钥。"
}

Write-Host "==> 3. 检查本地 PostgreSQL (psql)..."
$psql = Get-Command psql -ErrorAction SilentlyContinue
if (-not $psql) {
    Write-Warning "未在 PATH 中检测到 psql。请确保本地已安装 PostgreSQL 16+ 及 pgvector 扩展，并创建数据库 fcos。"
} else {
    Write-Host "已检测到 psql: $($psql.Source)"
}

Write-Host "==> 4. 运行基础校验 (ruff / mypy / pytest)..."
.\.venv\Scripts\python.exe -m ruff check .
.\.venv\Scripts\python.exe -m mypy app domain connectors pipeline forecast importers
.\.venv\Scripts\python.exe -m pytest
