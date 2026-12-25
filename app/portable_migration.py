"""FCOS × QTS 统一内嵌数据中心与无凭据跨设备全量迁移引擎。

核心设计原则：
1. **数据与安装包物理隔离**：所有数据存放在 `%LOCALAPPDATA%\\FCOS-Data`（或 `FCOS_DATA_DIR`），
   下载覆盖安装新版本软件 100% 不影响用户数据。
2. **全类型数据内嵌收敛**：
   - FCOS 主业务库（33 张表，默认内嵌 SQLite，专业版可切 PostgreSQL）；
   - AI 终端全量会话库（`ai_terminal.sqlite`，彻底突破浏览器 localStorage 上限）；
   - QTS 交易/执行/自选/实验/告警内嵌 SQLite 与桥接 Outbox（可选携带行情数据湖）；
   - 桌面端非敏感工作区快照。
3. **零凭据泄漏红线**：迁移包严禁包含任何 API Key、Notion Token、DPAPI 密钥库、
   QTS `api.db` 令牌库或券商凭据；换设备导入后须重新配置敏感凭据。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import sqlite3
import tempfile
import zipfile
from collections.abc import Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

from app.bridge_exporter import get_default_bridge_dir
from app.settings import settings
from infra.backup import (
    export_logical_snapshot,
    restore_logical_snapshot,
    verify_restore_integrity,
)

MIGRATION_SCHEMA_VERSION = "2.0"

# 严禁进入迁移包的敏感文件名/路径关键字（含 QTS api.db 令牌表、DPAPI 密钥库、.env）
_FORBIDDEN_FILE_PATTERNS: tuple[str, ...] = (
    ".env",
    "secret",
    "dpapi",
    "vault.bin",
    "api.db",
    "token",
    "credential",
    ".key",
    ".pem",
    ".pfx",
    ".p12",
)

_SENSITIVE_KEY_TOKENS: tuple[str, ...] = (
    "_vault_",
    "_seal_",
    "api_key",
    "aes_key",
    "secret",
    "token",
    "password",
    "credential",
    "private_key",
)

_EXCLUDED_WORKSPACE_KEYS: frozenset[str] = frozenset(
    {
        "fcos_encrypted_api_keys_v1",
        "fcos_aes_key_v1",
        "fcos_aes_credential_vault_v1",
        "fcos_device_seal_k1",
        "fcos_data_sources_v1",
        "fcos_sub_api_url",
        "fcos_sub_api_model",
        "fcos_sub_cli_model",
        "fcos_active_sub_engine",
        "fcos_sub_custom_api_key_set",
        "fcos_multi_model_config_v1",
        "fcos_agent_playbook_v1",
        "fcos_custom_agents",
    }
)

# 容灾/归档前脱敏常见明文密钥模式
_SECRET_TEXT_RE = re.compile(
    r"(sk-ant-[A-Za-z0-9_\-]{12,}|sk-[A-Za-z0-9_\-]{20,}|"
    r"ntn_[A-Za-z0-9]{16,}|secret_[A-Za-z0-9]{16,}|"
    r"Bearer\s+[A-Za-z0-9._\-]{16,})",
    re.IGNORECASE,
)


class AiConversationTurn(BaseModel):
    """AI 终端单条持久化对话记录。"""

    model_config = ConfigDict(extra="forbid")

    turn_id: str = Field(min_length=1)
    session_id: str = Field(default="default", min_length=1)
    source: str = Field(default="cockpit", min_length=1)
    role: str = Field(min_length=1)
    engine: str = ""
    content: str = ""
    actions: list[str] = Field(default_factory=list)
    metadata: dict[str, Any] = Field(default_factory=dict)
    created_at_utc: str = ""


class MigrationManifest(BaseModel):
    """跨设备完整迁移包清单（含逐文件 SHA-256 与零凭据声明）。"""

    model_config = ConfigDict(extra="forbid")

    schema_version: str = MIGRATION_SCHEMA_VERSION
    app_version: str = "0.2.0"
    created_at_utc: str
    source_db_backend: str
    credentials_excluded: bool = True
    include_market_lake: bool = False
    fcos_table_rows: int = Field(ge=0)
    ai_turns_count: int = Field(ge=0)
    qts_files_count: int = Field(ge=0)
    bridge_files_count: int = Field(ge=0)
    workspace_keys_count: int = Field(ge=0)
    file_hashes: dict[str, str] = Field(default_factory=dict)
    new_device_notice: str = (
        "本迁移包严禁包含任何 API Key、Notion Token、DPAPI 密钥或券商凭据；"
        "换设备恢复后请在「治理与系统设置」重新录入所需密钥。"
    )


class MigrationExportReport(BaseModel):
    """导出跨设备迁移包的执行结果。"""

    model_config = ConfigDict(extra="forbid")

    bundle_path: str
    bundle_sha256: str
    bundle_bytes: int = Field(ge=0)
    manifest: MigrationManifest


class MigrationImportReport(BaseModel):
    """导入跨设备迁移包的验收报告。"""

    model_config = ConfigDict(extra="forbid")

    passed: bool
    bundle_path: str
    verified_files: int = Field(ge=0)
    fcos_rows_restored: int = Field(ge=0)
    ai_turns_restored: int = Field(ge=0)
    qts_files_restored: int = Field(ge=0)
    bridge_files_restored: int = Field(ge=0)
    workspace_restored: bool = False
    integrity_passed: bool = False
    credentials_excluded: bool = True
    warnings: list[str] = Field(default_factory=list)
    errors: list[str] = Field(default_factory=list)


def redact_secret_text(text: str) -> str:
    """脱敏意外混入文本的 API Key / Notion Token / Bearer 令牌。"""
    return _SECRET_TEXT_RE.sub("[REDACTED_SECRET]", text)


def is_forbidden_credential_path(rel_path: str) -> bool:
    """严格判定文件路径是否触及敏感凭据黑名单。"""
    norm = rel_path.replace("\\", "/").strip().lower()
    if not norm:
        return True
    parts = [p for p in norm.split("/") if p]
    for part in parts:
        if part in (".env", "secrets", "credentials"):
            return True
    return any(pat in norm for pat in _FORBIDDEN_FILE_PATTERNS)


def scrub_workspace_snapshot(raw: Mapping[str, Any]) -> dict[str, Any]:
    """清洗桌面端工作区快照，彻底剔除一切敏感密钥与高危覆写项。"""
    raw_keys = raw.get("keys")
    clean_keys: dict[str, str] = {}
    if isinstance(raw_keys, Mapping):
        for k, v in raw_keys.items():
            ks = str(k)
            kl = ks.lower()
            if ks in _EXCLUDED_WORKSPACE_KEYS:
                continue
            if any(tok in kl for tok in _SENSITIVE_KEY_TOKENS):
                continue
            if isinstance(v, str):
                clean_keys[ks] = redact_secret_text(v)
    return {
        "schema_version": str(raw.get("schema_version", "1.0")),
        "exported_at_utc": str(
            raw.get("exported_at_utc") or datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        ),
        "key_count": len(clean_keys),
        "keys": clean_keys,
    }


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _safe_sqlite_backup(src_db: Path, dst_db: Path) -> None:
    """使用 SQLite 在线备份 API 安全拷贝运行中数据库，避免 WAL 撕裂。"""
    dst_db.parent.mkdir(parents=True, exist_ok=True)
    src_conn = sqlite3.connect(f"file:{src_db.as_posix()}?mode=ro", uri=True)
    try:
        dst_conn = sqlite3.connect(str(dst_db))
        try:
            src_conn.backup(dst_conn)
        finally:
            dst_conn.close()
    finally:
        src_conn.close()


class AiTerminalStore:
    """内嵌 SQLite 的 AI 终端全量对话与执行审计存储。"""

    def __init__(self, db_path: Path | None = None) -> None:
        self._db_path = db_path if db_path is not None else settings.ai_terminal_db_path
        self._db_path.parent.mkdir(parents=True, exist_ok=True)
        self.init_schema()

    @property
    def db_path(self) -> Path:
        return self._db_path

    def init_schema(self) -> None:
        with sqlite3.connect(str(self._db_path)) as conn:
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS ai_conversations (
                    turn_id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL,
                    source TEXT NOT NULL,
                    role TEXT NOT NULL,
                    engine TEXT NOT NULL DEFAULT '',
                    content TEXT NOT NULL,
                    actions_json TEXT NOT NULL DEFAULT '[]',
                    metadata_json TEXT NOT NULL DEFAULT '{}',
                    created_at_utc TEXT NOT NULL
                );
                """
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_ai_conv_created "
                "ON ai_conversations(created_at_utc DESC);"
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_ai_conv_session "
                "ON ai_conversations(session_id, created_at_utc ASC);"
            )
            conn.commit()

    def append_turn(self, turn: AiConversationTurn) -> bool:
        """幂等写入单条 AI 对话（自动脱敏敏感令牌，重复 turn_id 忽略）。"""
        created = turn.created_at_utc.strip() or datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        safe_content = redact_secret_text(turn.content)
        safe_actions = [redact_secret_text(a) for a in turn.actions]
        with sqlite3.connect(str(self._db_path)) as conn:
            cur = conn.execute(
                """
                INSERT OR IGNORE INTO ai_conversations (
                    turn_id, session_id, source, role, engine,
                    content, actions_json, metadata_json, created_at_utc
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    turn.turn_id,
                    turn.session_id,
                    turn.source,
                    turn.role,
                    turn.engine,
                    safe_content,
                    json.dumps(safe_actions, ensure_ascii=False),
                    json.dumps(turn.metadata, ensure_ascii=False),
                    created,
                ),
            )
            conn.commit()
            return cur.rowcount > 0

    def list_turns(
        self,
        *,
        limit: int = 200,
        session_id: str | None = None,
        since_utc: str | None = None,
    ) -> list[AiConversationTurn]:
        clauses: list[str] = []
        params: list[Any] = []
        if session_id:
            clauses.append("session_id = ?")
            params.append(session_id)
        if since_utc:
            clauses.append("created_at_utc > ?")
            params.append(since_utc)
        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        sql = (
            "SELECT turn_id, session_id, source, role, engine, content, "
            f"actions_json, metadata_json, created_at_utc FROM ai_conversations {where_sql} "
            "ORDER BY created_at_utc ASC LIMIT ?"
        )
        params.append(max(1, limit))
        out: list[AiConversationTurn] = []
        with sqlite3.connect(str(self._db_path)) as conn:
            for row in conn.execute(sql, params).fetchall():
                actions = json.loads(row[6]) if row[6] else []
                meta = json.loads(row[7]) if row[7] else {}
                out.append(
                    AiConversationTurn(
                        turn_id=str(row[0]),
                        session_id=str(row[1]),
                        source=str(row[2]),
                        role=str(row[3]),
                        engine=str(row[4]),
                        content=str(row[5]),
                        actions=actions if isinstance(actions, list) else [],
                        metadata=meta if isinstance(meta, dict) else {},
                        created_at_utc=str(row[8]),
                    )
                )
        return out

    def count_turns(self) -> int:
        with sqlite3.connect(str(self._db_path)) as conn:
            row = conn.execute("SELECT COUNT(*) FROM ai_conversations").fetchone()
            return int(row[0]) if row else 0

    def export_jsonl(self, target: Path) -> int:
        turns = self.list_turns(limit=500_000)
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("w", encoding="utf-8") as fh:
            for t in turns:
                fh.write(t.model_dump_json() + "\n")
        return len(turns)

    def import_jsonl(self, source: Path) -> int:
        if not source.is_file():
            return 0
        inserted = 0
        for line in source.read_text(encoding="utf-8").splitlines():
            raw = line.strip()
            if not raw:
                continue
            turn = AiConversationTurn.model_validate_json(raw)
            if self.append_turn(turn):
                inserted += 1
        return inserted


def _discover_qts_embedded_dbs(qts_data_dir: Path | None) -> list[tuple[str, Path]]:
    """发现 QTS 全部内嵌业务 SQLite（严格排除含令牌哈希的 api.db 与凭据文件）。"""
    if qts_data_dir is None or not qts_data_dir.is_dir():
        return []
    found: list[tuple[str, Path]] = []
    allowed_names = {
        "ledger.db",
        "ledger.sqlite",
        "ledger.sqlite3",
        "meta.db",
        "alerts.db",
        "watchlist.db",
        "trading_list.db",
        "experiments.db",
        "strategies.db",
        "approvals.db",
        "factors.db",
        "quant_store.db",
    }
    for sub in sorted(qts_data_dir.rglob("*.db")) + sorted(qts_data_dir.rglob("*.sqlite*")):
        if not sub.is_file():
            continue
        rel = sub.relative_to(qts_data_dir).as_posix()
        if is_forbidden_credential_path(rel):
            continue
        if sub.name.lower() in allowed_names:
            found.append((rel, sub))
    return found


def _discover_qts_meta_extras(qts_data_dir: Path | None) -> list[tuple[str, Path]]:
    """发现 QTS 非 SQLite 业务元数据（market_sync.json 与 gates/ 验证闸门产物）。"""
    if qts_data_dir is None or not qts_data_dir.is_dir():
        return []
    extras: list[tuple[str, Path]] = []
    for sub in sorted(qts_data_dir.rglob("*")):
        if not sub.is_file():
            continue
        rel = sub.relative_to(qts_data_dir).as_posix()
        if is_forbidden_credential_path(rel):
            continue
        low = rel.lower()
        parts_low = [p.lower() for p in Path(rel).parts]
        if (
            sub.name.lower() == "market_sync.json" or "gates" in parts_low
        ) and not low.endswith((".db", ".sqlite", ".sqlite3")):
            extras.append((rel, sub))
    return extras


def export_portable_migration_bundle(
    session: Session,
    *,
    output_zip: Path,
    data_dir: Path | None = None,
    ai_store: AiTerminalStore | None = None,
    qts_data_dir: Path | None = None,
    bridge_dir: Path | None = None,
    workspace_snapshot_path: Path | None = None,
    include_market_lake: bool = False,
) -> MigrationExportReport:
    """导出零凭据跨设备完整迁移包（FCOS 33 表 + AI 对话库 + QTS 内嵌库 + 桥接 + 工作区）。"""
    root_dir = data_dir if data_dir is not None else settings.resolved_data_dir
    store = ai_store if ai_store is not None else AiTerminalStore(root_dir / "ai_terminal.sqlite")
    b_dir = bridge_dir if bridge_dir is not None else get_default_bridge_dir()
    ws_path = (
        workspace_snapshot_path
        if workspace_snapshot_path is not None
        else root_dir / "workspace_snapshot.json"
    )
    if not ws_path.is_file():
        local_app = os.environ.get("LOCALAPPDATA", "").strip()
        legacy_ws = (
            Path(local_app) / "FCOS" / "workspace" / "fcos_workspace_snapshot.json"
            if local_app
            else Path("__missing__")
        )
        if legacy_ws.is_file():
            ws_path = legacy_ws

    file_hashes: dict[str, str] = {}
    qts_count = 0
    bridge_count = 0
    ws_keys_count = 0

    output_zip.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp_raw:
        stage = Path(tmp_raw)

        # 1. FCOS 33 张表逻辑快照（跨 SQLite/PostgreSQL 通用）
        fcos_snap = stage / "fcos_core" / "logical_snapshot.json"
        snap_manifest = export_logical_snapshot(session, fcos_snap)

        # 2. AI 终端会话库（SQLite 在线备份 + 人类可读 JSONL）
        ai_sqlite_dst = stage / "ai_terminal" / "ai_terminal.sqlite"
        _safe_sqlite_backup(store.db_path, ai_sqlite_dst)
        ai_jsonl_dst = stage / "ai_terminal" / "conversations.jsonl"
        ai_count = store.export_jsonl(ai_jsonl_dst)

        # 3. QTS 全部内嵌 SQLite 业务库与元数据（保留相对目录结构，严格排除 api.db 与任何密钥）
        for rel, src_db in _discover_qts_embedded_dbs(qts_data_dir):
            dst = stage / "qts_embedded" / rel
            _safe_sqlite_backup(src_db, dst)
            qts_count += 1
        for rel, src_extra in _discover_qts_meta_extras(qts_data_dir):
            dst = stage / "qts_embedded" / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src_extra, dst)
            qts_count += 1

        if include_market_lake and qts_data_dir is not None:
            lake_dir = qts_data_dir / "lake"
            if lake_dir.is_dir():
                for item in sorted(lake_dir.rglob("*")):
                    if not item.is_file():
                        continue
                    rel = item.relative_to(lake_dir).as_posix()
                    if is_forbidden_credential_path(rel):
                        continue
                    dst = stage / "qts_lake" / rel
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(item, dst)
                    qts_count += 1

        # 4. FCOS-QTS 桥接 Outbox 历史信封
        outbox_dir = b_dir / "outbox"
        if outbox_dir.is_dir():
            for jf in sorted(outbox_dir.glob("*.jsonl")):
                dst = stage / "bridge_outbox" / jf.name
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(jf, dst)
                bridge_count += 1

        # 5. 桌面端工作区非敏感快照（强制脱敏清洗）
        if ws_path.is_file():
            try:
                raw_ws = json.loads(ws_path.read_text(encoding="utf-8"))
                if isinstance(raw_ws, Mapping):
                    clean_ws = scrub_workspace_snapshot(raw_ws)
                    ws_keys_count = int(clean_ws["key_count"])
                    ws_dst = stage / "desktop_workspace" / "workspace_snapshot.json"
                    ws_dst.parent.mkdir(parents=True, exist_ok=True)
                    ws_dst.write_text(
                        json.dumps(clean_ws, ensure_ascii=False, indent=2),
                        encoding="utf-8",
                    )
            except (OSError, ValueError):
                pass

        # 计算所有暂存文件的 SHA-256（再次执行敏感路径红线检查）
        staged_files: list[tuple[str, Path]] = []
        for fpath in sorted(stage.rglob("*")):
            if not fpath.is_file():
                continue
            arcname = fpath.relative_to(stage).as_posix()
            if is_forbidden_credential_path(arcname):
                continue
            file_hashes[arcname] = _sha256_file(fpath)
            staged_files.append((arcname, fpath))

        manifest = MigrationManifest(
            created_at_utc=datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            source_db_backend=snap_manifest.dialect,
            credentials_excluded=True,
            include_market_lake=include_market_lake,
            fcos_table_rows=snap_manifest.total_rows,
            ai_turns_count=ai_count,
            qts_files_count=qts_count,
            bridge_files_count=bridge_count,
            workspace_keys_count=ws_keys_count,
            file_hashes=file_hashes,
        )

        # 原子写入 zip 迁移包
        tmp_zip = output_zip.with_suffix(output_zip.suffix + ".tmp")
        with zipfile.ZipFile(tmp_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("manifest.json", manifest.model_dump_json(indent=2))
            for arcname, fpath in staged_files:
                zf.write(fpath, arcname=arcname)
        tmp_zip.replace(output_zip)

    return MigrationExportReport(
        bundle_path=str(output_zip),
        bundle_sha256=_sha256_file(output_zip),
        bundle_bytes=output_zip.stat().st_size,
        manifest=manifest,
    )


def import_portable_migration_bundle(
    session: Session,
    *,
    bundle_zip: Path,
    data_dir: Path | None = None,
    ai_store: AiTerminalStore | None = None,
    qts_restore_dir: Path | None = None,
    bridge_dir: Path | None = None,
    workspace_snapshot_path: Path | None = None,
) -> MigrationImportReport:
    """校验并恢复跨设备迁移包（先 SHA-256 与安全红线全检，再恢复并验证数据库完整性）。"""
    errors: list[str] = []
    warnings: list[str] = []
    if not bundle_zip.is_file():
        return MigrationImportReport(
            passed=False,
            bundle_path=str(bundle_zip),
            verified_files=0,
            fcos_rows_restored=0,
            ai_turns_restored=0,
            qts_files_restored=0,
            bridge_files_restored=0,
            errors=[f"迁移包不存在：{bundle_zip}"],
        )

    root_dir = data_dir if data_dir is not None else settings.resolved_data_dir
    store = ai_store if ai_store is not None else AiTerminalStore(root_dir / "ai_terminal.sqlite")
    b_dir = bridge_dir if bridge_dir is not None else get_default_bridge_dir()
    ws_target = (
        workspace_snapshot_path
        if workspace_snapshot_path is not None
        else root_dir / "workspace_snapshot.json"
    )

    with tempfile.TemporaryDirectory() as tmp_raw:
        extract_dir = Path(tmp_raw)
        try:
            with zipfile.ZipFile(bundle_zip, "r") as zf:
                names = zf.namelist()
                if "manifest.json" not in names:
                    errors.append("迁移包缺少 manifest.json")
                    return MigrationImportReport(
                        passed=False,
                        bundle_path=str(bundle_zip),
                        verified_files=0,
                        fcos_rows_restored=0,
                        ai_turns_restored=0,
                        qts_files_restored=0,
                        bridge_files_restored=0,
                        errors=errors,
                    )

                for member in names:
                    norm = member.replace("\\", "/")
                    if norm.startswith("/") or ".." in Path(norm).parts:
                        errors.append(f"检测到非法路径穿越条目：{member}")
                    if norm != "manifest.json" and is_forbidden_credential_path(norm):
                        errors.append(f"迁移包包含禁止携带的敏感凭据文件：{member}")
                if errors:
                    return MigrationImportReport(
                        passed=False,
                        bundle_path=str(bundle_zip),
                        verified_files=0,
                        fcos_rows_restored=0,
                        ai_turns_restored=0,
                        qts_files_restored=0,
                        bridge_files_restored=0,
                        errors=errors,
                    )

                manifest = MigrationManifest.model_validate_json(
                    zf.read("manifest.json").decode("utf-8")
                )
                verified = 0
                for arcname, expected_hash in manifest.file_hashes.items():
                    if arcname not in names:
                        errors.append(f"清单声明文件缺失：{arcname}")
                        continue
                    data = zf.read(arcname)
                    actual_hash = _sha256_bytes(data)
                    if actual_hash != expected_hash:
                        errors.append(f"SHA-256 校验失败：{arcname}")
                        continue
                    dst = extract_dir / arcname
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    dst.write_bytes(data)
                    verified += 1
        except (zipfile.BadZipFile, ValueError, OSError) as exc:
            errors.append(f"解析迁移包失败：{exc}")
            return MigrationImportReport(
                passed=False,
                bundle_path=str(bundle_zip),
                verified_files=0,
                fcos_rows_restored=0,
                ai_turns_restored=0,
                qts_files_restored=0,
                bridge_files_restored=0,
                errors=errors,
            )

        if errors:
            return MigrationImportReport(
                passed=False,
                bundle_path=str(bundle_zip),
                verified_files=verified,
                fcos_rows_restored=0,
                ai_turns_restored=0,
                qts_files_restored=0,
                bridge_files_restored=0,
                errors=errors,
            )

        # 1. 恢复 FCOS 33 表逻辑快照 + 完整性验收
        fcos_rows = 0
        integrity_ok = False
        fcos_snap = extract_dir / "fcos_core" / "logical_snapshot.json"
        if fcos_snap.is_file():
            restore_res = restore_logical_snapshot(session, fcos_snap, verify_checksum=True)
            fcos_rows = restore_res.total_rows
            integrity = verify_restore_integrity(session)
            integrity_ok = integrity.passed
            if not integrity_ok:
                errors.extend(integrity.errors)
        else:
            warnings.append("迁移包未包含 FCOS 主库逻辑快照")

        # 2. 恢复 AI 终端对话库
        ai_turns = 0
        ai_jsonl = extract_dir / "ai_terminal" / "conversations.jsonl"
        if ai_jsonl.is_file():
            ai_turns = store.import_jsonl(ai_jsonl)

        # 3. 恢复 QTS 内嵌 SQLite 与行情湖（若提供目标目录）
        qts_restored = 0
        qts_src = extract_dir / "qts_embedded"
        if qts_src.is_dir() and qts_restore_dir is not None:
            for item in sorted(qts_src.rglob("*")):
                if not item.is_file():
                    continue
                rel = item.relative_to(qts_src)
                dst = qts_restore_dir / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(item, dst)
                qts_restored += 1
        lake_src = extract_dir / "qts_lake"
        if lake_src.is_dir() and qts_restore_dir is not None:
            for item in sorted(lake_src.rglob("*")):
                if not item.is_file():
                    continue
                rel = item.relative_to(lake_src)
                dst = qts_restore_dir / "lake" / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(item, dst)
                qts_restored += 1

        # 4. 恢复桥接 Outbox
        bridge_restored = 0
        b_src = extract_dir / "bridge_outbox"
        if b_src.is_dir():
            outbox_dst = b_dir / "outbox"
            outbox_dst.mkdir(parents=True, exist_ok=True)
            for jf in sorted(b_src.glob("*.jsonl")):
                shutil.copy2(jf, outbox_dst / jf.name)
                bridge_restored += 1

        # 5. 恢复桌面端工作区（再次强制脱敏过滤）
        ws_restored = False
        ws_src = extract_dir / "desktop_workspace" / "workspace_snapshot.json"
        if ws_src.is_file():
            raw_ws = json.loads(ws_src.read_text(encoding="utf-8"))
            if isinstance(raw_ws, Mapping):
                clean_ws = scrub_workspace_snapshot(raw_ws)
                ws_target.parent.mkdir(parents=True, exist_ok=True)
                ws_target.write_text(
                    json.dumps(clean_ws, ensure_ascii=False, indent=2),
                    encoding="utf-8",
                )
                ws_restored = True

    warnings.append(
        "安全提醒：迁移包不含任何 API Key、Notion Token 或券商凭据，请在新设备重新配置。"
    )
    return MigrationImportReport(
        passed=(not errors) and integrity_ok,
        bundle_path=str(bundle_zip),
        verified_files=verified,
        fcos_rows_restored=fcos_rows,
        ai_turns_restored=ai_turns,
        qts_files_restored=qts_restored,
        bridge_files_restored=bridge_restored,
        workspace_restored=ws_restored,
        integrity_passed=integrity_ok,
        credentials_excluded=True,
        warnings=warnings,
        errors=errors,
    )
