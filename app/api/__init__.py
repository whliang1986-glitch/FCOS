"""FCOS FastAPI 后端服务包。"""

from app.api.main import app, create_app, get_db

__all__ = ["app", "create_app", "get_db"]
