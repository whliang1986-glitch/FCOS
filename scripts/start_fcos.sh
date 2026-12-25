#!/usr/bin/env bash
# macOS 一键启动 FCOS 本地后端与桌面端 HUD
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "==> 启动 FCOS 本地 FastAPI 服务 (http://127.0.0.1:8000)..."
.venv/bin/python -m uvicorn app.api.main:app --host 127.0.0.1 --port 8000 &
API_PID=$!
trap 'kill $API_PID 2>/dev/null || true' EXIT

echo "==> 启动 FCOS Desktop HUD..."
cd "$ROOT_DIR/desktop"
npm run tauri dev
