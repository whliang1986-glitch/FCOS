"""FCOS 本地运行环境配置（桌面端默认内嵌 SQLite 主库，同时保留 PostgreSQL 专业版可选后端）。"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Literal

from pydantic_settings import BaseSettings, SettingsConfigDict

DEFAULT_POSTGRES_PRO_URL = "postgresql+psycopg://postgres:postgres@localhost:5432/fcos"


def get_fcos_data_dir(override: str = "") -> Path:
    """定位 FCOS 统一数据根目录（与程序安装包物理隔离，软件升级不影响用户数据）。"""
    raw = override.strip() or os.environ.get("FCOS_DATA_DIR", "").strip()
    if raw:
        return Path(raw).expanduser()
    local_app = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app:
        return Path(local_app) / "FCOS-Data"
    return Path.home() / ".fcos-data"


class Settings(BaseSettings):
    """全局应用配置：默认开箱即用内嵌 SQLite，可通过环境变量无痛切至 PostgreSQL 专业版。"""

    model_config = SettingsConfigDict(
        env_prefix="FCOS_",
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # 统一数据根目录（默认 %LOCALAPPDATA%\FCOS-Data，升级安装包不受影响）
    data_dir: str = ""
    # 默认内嵌 SQLite 主库；设置为 "postgresql" 或覆盖 database_url 可启用 PostgreSQL 专业版后端
    db_backend: Literal["sqlite", "postgresql"] = "sqlite"
    database_url: str = DEFAULT_POSTGRES_PRO_URL
    env: str = "development"
    timezone: str = "America/New_York"

    # 外部 API 密钥（由对应 Provider 读取；严禁进入跨设备迁移包与第三方容灾同步）
    anthropic_api_key: str = ""
    openai_api_key: str = ""
    tavily_api_key: str = ""
    exa_api_key: str = ""
    brave_api_key: str = ""
    polygon_api_key: str = ""
    fmp_api_key: str = ""
    fred_api_key: str = ""
    sec_edgar_user_agent: str = "FCOS-Research/1.0 (contact@localhost)"

    @property
    def resolved_data_dir(self) -> Path:
        """解析并确保统一数据根目录存在。"""
        root = get_fcos_data_dir(self.data_dir)
        root.mkdir(parents=True, exist_ok=True)
        return root

    @property
    def embedded_sqlite_path(self) -> Path:
        """FCOS 内嵌 SQLite 主库文件路径（承载全部 33 张业务与治理表）。"""
        return self.resolved_data_dir / "fcos_core.sqlite"

    @property
    def embedded_database_url(self) -> str:
        """FCOS 内嵌 SQLite SQLAlchemy 连接串。"""
        return f"sqlite:///{self.embedded_sqlite_path.as_posix()}"

    @property
    def ai_terminal_db_path(self) -> Path:
        """AI 终端全量会话与指令审计内嵌 SQLite 文件路径。"""
        return self.resolved_data_dir / "ai_terminal.sqlite"

    @property
    def effective_database_url(self) -> str:
        """实际生效的数据库连接串：默认桌面端内嵌 SQLite；显式指定 PostgreSQL/自定义串时生效。"""
        if self.db_backend == "postgresql" or self.database_url != DEFAULT_POSTGRES_PRO_URL:
            return self.database_url
        return self.embedded_database_url


settings = Settings()
