#!/usr/bin/env bash
# macOS 本地原生环境初始化脚本（不使用 Docker 或云端）
set -euo pipefail

echo "==> 1. 检查 Python 与 uv..."
python3 --version
uv --version

echo "==> 2. 创建本地虚拟环境并安装依赖..."
uv venv .venv --python 3.12
uv pip install -e ".[dev]"

if [ ! -f ".env" ]; then
    cp .env.example .env
    echo "==> 已生成 .env，请填入本地 PostgreSQL 连接串与 API 密钥。"
fi

echo "==> 3. 检查本地 PostgreSQL (psql)..."
if ! command -v psql >/dev/null 2>&1; then
    echo "[WARN] 未检测到 psql。在 macOS 上可通过 Homebrew 安装: brew install postgresql@16 pgvector"
else
    echo "已检测到 psql: $(command -v psql)"
fi

echo "==> 4. 运行基础校验 (ruff / mypy / pytest)..."
.venv/bin/python -m ruff check .
.venv/bin/python -m mypy app domain connectors pipeline forecast importers
.venv/bin/python -m pytest
