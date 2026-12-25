"""FCOS × QTS 可选第三方容灾备份引擎（Obsidian 标准 Markdown Vault & Notion 结构化数据库）。

核心设计原则：
1. **完全可选**：默认关闭，不配置零开销；不影响 FCOS/QTS 本地内嵌主库与交易执行。
2. **统一 4 大标准容灾数据格式**：
   - `trades_executions`（交易与执行台账）
   - `intel_sciie`（核验情报与 SCIIE 产业链传导）
   - `predictions_reviews`（预测记录与结算复盘）
   - `ai_terminal_logs`（AI 终端完整沟通与行动归档）
3. **零凭据外泄红线**：所有写入 Obsidian Markdown 或 Notion 云端数据库的文本，
   均强制经过 `redact_secret_text` 脱敏；Notion Token 仅由调用方在内存传入，绝不落盘。
"""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.portable_migration import AiTerminalStore, redact_secret_text
from app.settings import settings
from domain.models.market_forecast import Outcome, Prediction
from domain.models.universe import Security

NOTION_API_BASE = "https://api.notion.com/v1"
NOTION_API_VERSION = "2022-06-28"

OBSIDIAN_DR_FOLDERS: dict[str, str] = {
    "trades_executions": "01_Trades_Executions",
    "intel_sciie": "02_Market_Intel_SCIIE",
    "predictions_reviews": "03_Predictions_Reviews",
    "ai_terminal_logs": "04_AI_Terminal_Logs",
    "manifest": "05_Disaster_Manifest",
}

_UUID_HEX_RE = re.compile(r"([0-9a-fA-F]{32})")
_UUID_DASHED_RE = re.compile(
    r"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})"
)


class DrCollectionSchema(BaseModel):
    """单张容灾集合的标准格式说明（供桌面端四步向导与建库共用）。"""

    model_config = ConfigDict(extra="forbid")

    key: str
    display_name: str
    obsidian_folder: str
    notion_db_title: str
    fields: list[str]


class ObsidianDrResult(BaseModel):
    """Obsidian 容灾库初始化/同步结果。"""

    model_config = ConfigDict(extra="forbid")

    ok: bool
    vault_dir: str
    files_written: int = Field(ge=0)
    files_skipped: int = Field(ge=0)
    total_md_files: int = Field(ge=0)
    error: str = ""


class NotionProvisionResult(BaseModel):
    """Notion 四张标准容灾库自动建库结果。"""

    model_config = ConfigDict(extra="forbid")

    ok: bool
    parent_page_id: str
    database_ids: dict[str, str] = Field(default_factory=dict)
    error: str = ""


class NotionSyncResult(BaseModel):
    """Notion 增量幂等容灾同步结果。"""

    model_config = ConfigDict(extra="forbid")

    ok: bool
    pages_created: int = Field(ge=0)
    pages_skipped_dedup: int = Field(ge=0)
    errors: list[str] = Field(default_factory=list)


class DrSelftestResult(BaseModel):
    """第三方容灾连通性与格式验真结果。"""

    model_config = ConfigDict(extra="forbid")

    ok: bool
    provider: str
    checked_target: str
    detail: str
    error: str = ""


def get_dr_schema_blueprint() -> list[DrCollectionSchema]:
    """返回 FCOS × QTS 第三方容灾标准四表 Schema 蓝图。"""
    return [
        DrCollectionSchema(
            key="trades_executions",
            display_name="交易与执行台账",
            obsidian_folder=OBSIDIAN_DR_FOLDERS["trades_executions"],
            notion_db_title="FCOS_Trades_And_Executions",
            fields=[
                "RecordID",
                "Symbol",
                "Side",
                "Quantity",
                "Price",
                "Status",
                "AccountMode",
                "Strategy",
                "ExecutedAt",
                "Notes",
            ],
        ),
        DrCollectionSchema(
            key="intel_sciie",
            display_name="核验情报与 SCIIE 传导库",
            obsidian_folder=OBSIDIAN_DR_FOLDERS["intel_sciie"],
            notion_db_title="FCOS_Intel_And_SCIIE",
            fields=[
                "EventID",
                "Title",
                "Tier",
                "Category",
                "Tickers",
                "Direction",
                "Verified",
                "ObservedAt",
                "Summary",
            ],
        ),
        DrCollectionSchema(
            key="predictions_reviews",
            display_name="预测记录与结算复盘",
            obsidian_folder=OBSIDIAN_DR_FOLDERS["predictions_reviews"],
            notion_db_title="FCOS_Predictions_And_Reviews",
            fields=[
                "PredictionKey",
                "Symbol",
                "Direction",
                "Probability",
                "HorizonDays",
                "Status",
                "HitStatus",
                "ObservedAt",
                "Thesis",
                "ReviewNote",
            ],
        ),
        DrCollectionSchema(
            key="ai_terminal_logs",
            display_name="AI 终端沟通与决策归档",
            obsidian_folder=OBSIDIAN_DR_FOLDERS["ai_terminal_logs"],
            notion_db_title="FCOS_AI_Terminal_Logs",
            fields=[
                "TurnID",
                "SessionID",
                "Source",
                "Role",
                "Engine",
                "CreatedAt",
                "Actions",
                "Content",
            ],
        ),
    ]


def _safe_slug(raw: str, fallback: str = "item") -> str:
    cleaned = "".join(ch if (ch.isascii() and (ch.isalnum() or ch in "-_")) else "_" for ch in raw)
    while "__" in cleaned:
        cleaned = cleaned.replace("__", "_")
    cleaned = cleaned.strip("_-")[:64]
    return cleaned or fallback


def _yaml_escape(val: str) -> str:
    safe = redact_secret_text(val).replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ")
    return f'"{safe.strip()}"'


def _write_if_changed(path: Path, content: str) -> bool:
    """原子写入 Markdown；若内容 SHA-256 未变化则跳过，实现增量幂等。"""
    encoded = content.encode("utf-8")
    new_hash = hashlib.sha256(encoded).hexdigest()
    if path.is_file():
        try:
            old_hash = hashlib.sha256(path.read_bytes()).hexdigest()
            if old_hash == new_hash:
                return False
        except OSError:
            pass
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_bytes(encoded)
    tmp.replace(path)
    return True


def _render_schema_guide_markdown() -> str:
    lines = [
        "---",
        'title: "FCOS × QTS 第三方容灾库标准数据结构说明"',
        'schema_version: "2.0"',
        "credentials_included: false",
        "---",
        "",
        "# FCOS × QTS 容灾库目录与格式规范",
        "",
        "本目录由 FCOS 容灾同步引擎自动维护，与本机内嵌 SQLite 主库及 DPAPI 密钥库物理隔离。",
        "**严禁将任何 API Key、Notion Token 或券商凭据手动保存在本目录。**",
        "",
    ]
    for col in get_dr_schema_blueprint():
        lines.append(f"## `{col.obsidian_folder}/` — {col.display_name}")
        lines.append(f"- 对应 Notion 表名：`{col.notion_db_title}`")
        lines.append(f"- 标准字段：`{', '.join(col.fields)}`")
        lines.append("")
    return "\n".join(lines)


def init_obsidian_dr_vault(vault_dir: Path) -> ObsidianDrResult:
    """初始化 Obsidian 标准 5 目录结构与 Schema 指南文件。"""
    try:
        vault_dir.mkdir(parents=True, exist_ok=True)
        for folder in OBSIDIAN_DR_FOLDERS.values():
            (vault_dir / folder).mkdir(parents=True, exist_ok=True)
        written = 0
        skipped = 0
        guide_path = vault_dir / OBSIDIAN_DR_FOLDERS["manifest"] / "_SCHEMA_GUIDE.md"
        if _write_if_changed(guide_path, _render_schema_guide_markdown()):
            written += 1
        else:
            skipped += 1
        manifest_path = vault_dir / OBSIDIAN_DR_FOLDERS["manifest"] / "dr_manifest.json"
        manifest_body = json.dumps(
            {
                "schema_version": "2.0",
                "provider": "obsidian",
                "updated_at_utc": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "credentials_excluded": True,
                "collections": [c.model_dump() for c in get_dr_schema_blueprint()],
            },
            ensure_ascii=False,
            indent=2,
        )
        _write_if_changed(manifest_path, manifest_body)
        total_md = sum(1 for _ in vault_dir.rglob("*.md"))
        return ObsidianDrResult(
            ok=True,
            vault_dir=str(vault_dir),
            files_written=written,
            files_skipped=skipped,
            total_md_files=total_md,
        )
    except OSError as exc:
        return ObsidianDrResult(
            ok=False,
            vault_dir=str(vault_dir),
            files_written=0,
            files_skipped=0,
            total_md_files=0,
            error=str(exc),
        )


def run_obsidian_dr_selftest(vault_dir: Path) -> DrSelftestResult:
    """初始化并试写/回读一条测试容灾记录，验证 Obsidian 目录权限与格式正确。"""
    init_res = init_obsidian_dr_vault(vault_dir)
    if not init_res.ok:
        return DrSelftestResult(
            ok=False,
            provider="obsidian",
            checked_target=str(vault_dir),
            detail="",
            error=init_res.error,
        )
    probe = vault_dir / OBSIDIAN_DR_FOLDERS["manifest"] / "_dr_connectivity_test.md"
    stamp = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    body = (
        f"---\ntype: dr_selftest\nchecked_at_utc: \"{stamp}\"\nstatus: ok\n---\n\n"
        f"# FCOS Obsidian 容灾连通性测试通过\n\n- 校验时间（UTC）：`{stamp}`\n"
    )
    try:
        _write_if_changed(probe, body)
        read_back = probe.read_text(encoding="utf-8")
        if "type: dr_selftest" not in read_back:
            return DrSelftestResult(
                ok=False,
                provider="obsidian",
                checked_target=str(probe),
                detail="",
                error="回读校验内容不匹配",
            )
        return DrSelftestResult(
            ok=True,
            provider="obsidian",
            checked_target=str(vault_dir),
            detail=(
                f"标准 5 目录已就绪并完成读写回检"
                f"（当前共 {init_res.total_md_files + 1} 篇 Markdown）"
            ),
        )
    except OSError as exc:
        return DrSelftestResult(
            ok=False,
            provider="obsidian",
            checked_target=str(vault_dir),
            detail="",
            error=str(exc),
        )


def sync_obsidian_dr_vault(
    session: Session,
    *,
    vault_dir: Path,
    ai_store: AiTerminalStore | None = None,
    trades_records: Sequence[Mapping[str, Any]] = (),
    intel_records: Sequence[Mapping[str, Any]] = (),
) -> ObsidianDrResult:
    """将 FCOS 预测/复盘、AI 终端对话及传入的交易与情报增量同步至 Obsidian 容灾库。"""
    init_res = init_obsidian_dr_vault(vault_dir)
    if not init_res.ok:
        return init_res
    written = init_res.files_written
    skipped = init_res.files_skipped

    # 1. 交易与执行台账
    trades_dir = vault_dir / OBSIDIAN_DR_FOLDERS["trades_executions"]
    for idx, tr in enumerate(trades_records):
        rid = _safe_slug(str(tr.get("record_id") or tr.get("order_id") or f"trade_{idx}"))
        sym = str(tr.get("symbol", "UNKNOWN")).upper()
        exec_at = str(tr.get("executed_at") or datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"))
        md = (
            "---\n"
            f"type: trade_execution\nrecord_id: {_yaml_escape(rid)}\n"
            f"symbol: {_yaml_escape(sym)}\nside: {_yaml_escape(str(tr.get('side', '')))}\n"
            f"quantity: {_yaml_escape(str(tr.get('quantity', '0')))}\n"
            f"price: {_yaml_escape(str(tr.get('price', '0')))}\n"
            f"status: {_yaml_escape(str(tr.get('status', 'FILLED')))}\n"
            f"account_mode: {_yaml_escape(str(tr.get('account_mode', 'PAPER')))}\n"
            f"executed_at: {_yaml_escape(exec_at)}\n"
            "---\n\n"
            f"# 交易执行：[[{sym}]] ({tr.get('side', '')})\n\n"
            f"- 策略：`{redact_secret_text(str(tr.get('strategy', 'manual')))}`\n"
            f"- 备注：{redact_secret_text(str(tr.get('notes', '—')))}\n"
        )
        if _write_if_changed(trades_dir / f"{exec_at[:10]}_{rid}.md", md):
            written += 1
        else:
            skipped += 1

    # 2. 核验情报与 SCIIE 传导
    intel_dir = vault_dir / OBSIDIAN_DR_FOLDERS["intel_sciie"]
    for idx, ev in enumerate(intel_records):
        eid = _safe_slug(str(ev.get("event_id") or ev.get("id") or f"intel_{idx}"))
        obs_at = str(ev.get("observed_at") or datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"))
        tickers_raw = ev.get("tickers") or []
        tickers = [str(t).upper() for t in tickers_raw] if isinstance(tickers_raw, list) else []
        links = " ".join(f"[[{t}]]" for t in tickers) or "—"
        md = (
            "---\n"
            f"type: intel_sciie\nevent_id: {_yaml_escape(eid)}\n"
            f"tier: {_yaml_escape(str(ev.get('tier', 'S2')))}\n"
            f"category: {_yaml_escape(str(ev.get('category', '产业链')))}\n"
            f"verified: {'true' if ev.get('verified', False) else 'false'}\n"
            f"observed_at: {_yaml_escape(obs_at)}\n"
            "---\n\n"
            f"# {redact_secret_text(str(ev.get('title', 'FCOS 情报')))}\n\n"
            f"- 关联标的：{links}\n"
            f"- 摘要：{redact_secret_text(str(ev.get('summary', '')))}\n"
        )
        if _write_if_changed(intel_dir / f"{obs_at[:10]}_{eid}.md", md):
            written += 1
        else:
            skipped += 1

    # 3. 预测记录与结算复盘（来自 FCOS 主库）
    pred_dir = vault_dir / OBSIDIAN_DR_FOLDERS["predictions_reviews"]
    pred_rows = session.execute(
        select(Prediction, Security)
        .join(Security, Security.id == Prediction.security_id)
        .order_by(Prediction.observed_at.desc())
        .limit(500)
    ).all()
    outcome_by_pred: dict[int, Outcome] = {
        int(o.prediction_id): o for o in session.scalars(select(Outcome)).all()
    }
    for pred, sec in pred_rows:
        pid = _safe_slug(pred.prediction_key, f"pred_{pred.id}")
        out = outcome_by_pred.get(int(pred.id))
        hit_label = out.realized_direction if out is not None else "pending"
        obs_iso = pred.observed_at.strftime("%Y-%m-%dT%H:%M:%SZ")
        md = (
            "---\n"
            f"type: prediction_review\nprediction_key: {_yaml_escape(pred.prediction_key)}\n"
            f"symbol: {_yaml_escape(sec.ticker)}\ndirection: {_yaml_escape(pred.direction)}\n"
            f"probability: {pred.probability:.4f}\nhorizon_days: {pred.horizon_days}\n"
            f"status: {_yaml_escape(pred.status)}\nhit_status: {_yaml_escape(hit_label)}\n"
            f"observed_at: {_yaml_escape(obs_iso)}\n"
            "---\n\n"
            f"# 预测归档：[[{sec.ticker}]] ({pred.direction.upper()} p={pred.probability:.2f})\n\n"
            f"## 推演逻辑\n{redact_secret_text(pred.thesis)}\n"
        )
        if _write_if_changed(pred_dir / f"{obs_iso[:10]}_{pid}.md", md):
            written += 1
        else:
            skipped += 1

    # 4. AI 终端全量沟通归档（按日期聚合 + 保留每轮元数据，避免小文件爆炸）
    ai_dir = vault_dir / OBSIDIAN_DR_FOLDERS["ai_terminal_logs"]
    store = ai_store if ai_store is not None else AiTerminalStore(settings.ai_terminal_db_path)
    turns = store.list_turns(limit=5000)
    by_day: dict[str, list[Any]] = {}
    for t in turns:
        day_key = t.created_at_utc[:10] if len(t.created_at_utc) >= 10 else "undated"
        by_day.setdefault(day_key, []).append(t)
    for day_key, day_turns in sorted(by_day.items()):
        blocks = [
            "---",
            "type: ai_terminal_log",
            f"date: {_yaml_escape(day_key)}",
            f"turns_count: {len(day_turns)}",
            "---",
            "",
            f"# AI 终端沟通归档（{day_key}）",
            "",
        ]
        for t in day_turns:
            role_lbl = "用户" if t.role == "user" else f"AI ({t.engine or t.source})"
            blocks.append(f"## [{t.created_at_utc}] {role_lbl} (`{t.turn_id}`)")
            blocks.append(redact_secret_text(t.content))
            if t.actions:
                act_str = ", ".join(redact_secret_text(a) for a in t.actions)
                blocks.append(f"\n- 执行动作：{act_str}")
            blocks.append("")
        if _write_if_changed(ai_dir / f"ai_log_{_safe_slug(day_key, 'log')}.md", "\n".join(blocks)):
            written += 1
        else:
            skipped += 1

    total_md = sum(1 for _ in vault_dir.rglob("*.md"))
    return ObsidianDrResult(
        ok=True,
        vault_dir=str(vault_dir),
        files_written=written,
        files_skipped=skipped,
        total_md_files=total_md,
    )


def extract_notion_page_id(raw_input: str) -> str:
    """从 Notion 页面 URL 或纯 ID 提取标准 36 位带连字符 UUID。"""
    cleaned = raw_input.strip()
    m_dash = _UUID_DASHED_RE.search(cleaned)
    if m_dash:
        return m_dash.group(1).lower()
    m_hex = _UUID_HEX_RE.findall(cleaned)
    if m_hex:
        h = m_hex[-1].lower()
        return f"{h[0:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:32]}"
    return ""


def build_notion_database_payloads(parent_page_id: str) -> dict[str, dict[str, Any]]:
    """构造 4 张标准化 Notion 容灾数据库的创建 Schema 载荷。"""
    parent = {"type": "page_id", "page_id": parent_page_id}
    return {
        "trades_executions": {
            "parent": parent,
            "title": [{"type": "text", "text": {"content": "FCOS_Trades_And_Executions"}}],
            "properties": {
                "RecordID": {"title": {}},
                "Symbol": {"rich_text": {}},
                "Side": {"select": {"options": [{"name": "BUY"}, {"name": "SELL"}]}},
                "Quantity": {"number": {"format": "number"}},
                "Price": {"number": {"format": "number"}},
                "Status": {"select": {}},
                "AccountMode": {"select": {"options": [{"name": "PAPER"}, {"name": "LIVE"}]}},
                "Strategy": {"rich_text": {}},
                "ExecutedAt": {"date": {}},
                "Notes": {"rich_text": {}},
            },
        },
        "intel_sciie": {
            "parent": parent,
            "title": [{"type": "text", "text": {"content": "FCOS_Intel_And_SCIIE"}}],
            "properties": {
                "Title": {"title": {}},
                "EventID": {"rich_text": {}},
                "Tier": {"select": {"options": [{"name": "S1"}, {"name": "S2"}, {"name": "S3"}]}},
                "Category": {"select": {}},
                "Tickers": {"multi_select": {}},
                "Verified": {"checkbox": {}},
                "ObservedAt": {"date": {}},
                "Summary": {"rich_text": {}},
            },
        },
        "predictions_reviews": {
            "parent": parent,
            "title": [{"type": "text", "text": {"content": "FCOS_Predictions_And_Reviews"}}],
            "properties": {
                "PredictionKey": {"title": {}},
                "Symbol": {"rich_text": {}},
                "Direction": {"select": {"options": [{"name": "up"}, {"name": "down"}]}},
                "Probability": {"number": {"format": "percent"}},
                "HorizonDays": {"number": {"format": "number"}},
                "Status": {"select": {}},
                "HitStatus": {"select": {}},
                "ObservedAt": {"date": {}},
                "Thesis": {"rich_text": {}},
            },
        },
        "ai_terminal_logs": {
            "parent": parent,
            "title": [{"type": "text", "text": {"content": "FCOS_AI_Terminal_Logs"}}],
            "properties": {
                "TurnID": {"title": {}},
                "SessionID": {"rich_text": {}},
                "Source": {"select": {}},
                "Role": {"select": {"options": [{"name": "user"}, {"name": "assistant"}]}},
                "Engine": {"rich_text": {}},
                "CreatedAt": {"date": {}},
                "Actions": {"rich_text": {}},
                "Content": {"rich_text": {}},
            },
        },
    }


def _notion_headers(token: str) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {token.strip()}",
        "Notion-Version": NOTION_API_VERSION,
        "Content-Type": "application/json",
    }


def _rich_text(val: str) -> list[dict[str, Any]]:
    clean = redact_secret_text(val)[:1900]
    if not clean:
        return []
    return [{"type": "text", "text": {"content": clean}}]


def provision_notion_dr_databases(
    *,
    notion_token: str,
    parent_page_id: str,
    transport: httpx.BaseTransport | None = None,
    timeout_seconds: float = 15.0,
) -> NotionProvisionResult:
    """在用户授权的 Notion 父页面下自动创建 4 张标准容灾数据库。"""
    norm_id = extract_notion_page_id(parent_page_id)
    if not notion_token.strip():
        return NotionProvisionResult(
            ok=False, parent_page_id=norm_id, error="Notion Integration Token 不能为空"
        )
    if not norm_id:
        return NotionProvisionResult(
            ok=False, parent_page_id="", error="无法解析有效的 Notion 父页面 ID"
        )

    db_ids: dict[str, str] = {}
    try:
        with httpx.Client(
            base_url=NOTION_API_BASE,
            headers=_notion_headers(notion_token),
            transport=transport,
            timeout=timeout_seconds,
        ) as client:
            check = client.get(f"/pages/{norm_id}")
            if check.status_code >= 400:
                return NotionProvisionResult(
                    ok=False,
                    parent_page_id=norm_id,
                    error=(
                        f"父页面访问失败（HTTP {check.status_code}），"
                        "请确认已在页面 Connections 授权该 Integration"
                    ),
                )
            for key, payload in build_notion_database_payloads(norm_id).items():
                resp = client.post("/databases", json=payload)
                if resp.status_code >= 400:
                    return NotionProvisionResult(
                        ok=False,
                        parent_page_id=norm_id,
                        database_ids=db_ids,
                        error=f"创建 {key} 数据库失败（HTTP {resp.status_code}）",
                    )
                body = resp.json()
                db_id = str(body.get("id", "")).strip()
                if not db_id:
                    return NotionProvisionResult(
                        ok=False,
                        parent_page_id=norm_id,
                        database_ids=db_ids,
                        error=f"Notion 返回缺少 {key} 的 database_id",
                    )
                db_ids[key] = db_id
    except (httpx.HTTPError, ValueError) as exc:
        return NotionProvisionResult(
            ok=False, parent_page_id=norm_id, database_ids=db_ids, error=str(exc)
        )

    return NotionProvisionResult(ok=True, parent_page_id=norm_id, database_ids=db_ids)


def run_notion_dr_selftest(
    *,
    notion_token: str,
    parent_page_id: str,
    database_ids: Mapping[str, str] | None = None,
    transport: httpx.BaseTransport | None = None,
    timeout_seconds: float = 15.0,
) -> DrSelftestResult:
    """校验 Notion Token、父页面授权及 4 张标准容灾库结构可达性。"""
    norm_id = extract_notion_page_id(parent_page_id)
    if not notion_token.strip() or not norm_id:
        return DrSelftestResult(
            ok=False,
            provider="notion",
            checked_target=norm_id,
            detail="",
            error="缺少 Notion Token 或有效父页面 ID",
        )
    try:
        with httpx.Client(
            base_url=NOTION_API_BASE,
            headers=_notion_headers(notion_token),
            transport=transport,
            timeout=timeout_seconds,
        ) as client:
            r_page = client.get(f"/pages/{norm_id}")
            if r_page.status_code >= 400:
                return DrSelftestResult(
                    ok=False,
                    provider="notion",
                    checked_target=norm_id,
                    detail="",
                    error=f"父页面鉴权失败（HTTP {r_page.status_code}）",
                )
            checked_dbs = 0
            if database_ids:
                for key, db_id in database_ids.items():
                    if not db_id.strip():
                        continue
                    norm_db_id = extract_notion_page_id(db_id)
                    if not norm_db_id:
                        return DrSelftestResult(
                            ok=False,
                            provider="notion",
                            checked_target=db_id,
                            detail="",
                            error=f"容灾数据库 {key} 的 ID 格式非法（必须为 32 位 Notion UUID）",
                        )
                    r_db = client.get(f"/databases/{norm_db_id}")
                    if r_db.status_code >= 400:
                        return DrSelftestResult(
                            ok=False,
                            provider="notion",
                            checked_target=db_id,
                            detail="",
                            error=f"容灾数据库 {key} 不可访问（HTTP {r_db.status_code}）",
                        )
                    checked_dbs += 1
        return DrSelftestResult(
            ok=True,
            provider="notion",
            checked_target=norm_id,
            detail=f"Notion Token 与父页面连通正常，已校验 {checked_dbs} 张容灾数据库",
        )
    except (httpx.HTTPError, ValueError) as exc:
        return DrSelftestResult(
            ok=False,
            provider="notion",
            checked_target=norm_id,
            detail="",
            error=str(exc),
        )


def _load_synced_ids(cursor_path: Path | None) -> set[str]:
    if cursor_path is None or not cursor_path.is_file():
        return set()
    try:
        raw = json.loads(cursor_path.read_text(encoding="utf-8"))
        items = raw.get("synced_ids", []) if isinstance(raw, dict) else []
        return {str(x) for x in items}
    except (OSError, ValueError):
        return set()


def _save_synced_ids(cursor_path: Path | None, synced_ids: set[str]) -> None:
    if cursor_path is None:
        return
    cursor_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = cursor_path.with_suffix(".tmp")
    tmp.write_text(
        json.dumps(
            {
                "updated_at_utc": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "synced_ids": sorted(synced_ids),
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
    tmp.replace(cursor_path)


def sync_notion_dr(
    session: Session,
    *,
    notion_token: str,
    database_ids: Mapping[str, str],
    ai_store: AiTerminalStore | None = None,
    cursor_path: Path | None = None,
    trades_records: Sequence[Mapping[str, Any]] = (),
    intel_records: Sequence[Mapping[str, Any]] = (),
    transport: httpx.BaseTransport | None = None,
    timeout_seconds: float = 15.0,
) -> NotionSyncResult:
    """按游标幂等增量同步交易、情报、预测与 AI 终端对话至 Notion 四张容灾库。"""
    if not notion_token.strip():
        return NotionSyncResult(
            ok=False, pages_created=0, pages_skipped_dedup=0, errors=["Notion Token 不能为空"]
        )

    synced = _load_synced_ids(cursor_path)
    created = 0
    skipped = 0
    errors: list[str] = []

    def _post_page(
        client: httpx.Client,
        dedup_key: str,
        db_key: str,
        props: dict[str, Any],
    ) -> None:
        nonlocal created, skipped
        raw_db_id = str(database_ids.get(db_key, "")).strip()
        if not raw_db_id:
            return
        db_id = extract_notion_page_id(raw_db_id) or raw_db_id
        if not re.fullmatch(r"[A-Za-z0-9\-]{1,64}", db_id):
            errors.append(f"{db_key}: 非法 database_id 格式")
            return
        if dedup_key in synced:
            skipped += 1
            return
        resp = client.post("/pages", json={"parent": {"database_id": db_id}, "properties": props})
        if resp.status_code >= 400:
            errors.append(f"{db_key}/{dedup_key}: HTTP {resp.status_code}")
            return
        synced.add(dedup_key)
        created += 1

    try:
        with httpx.Client(
            base_url=NOTION_API_BASE,
            headers=_notion_headers(notion_token),
            transport=transport,
            timeout=timeout_seconds,
        ) as client:
            for idx, tr in enumerate(trades_records):
                rid = str(tr.get("record_id") or tr.get("order_id") or f"tr-{idx}")
                exec_at = str(
                    tr.get("executed_at") or datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
                )
                _post_page(
                    client,
                    f"trade:{rid}",
                    "trades_executions",
                    {
                        "RecordID": {"title": _rich_text(rid)},
                        "Symbol": {"rich_text": _rich_text(str(tr.get("symbol", "")))},
                        "Side": {"select": {"name": str(tr.get("side", "BUY")).upper()}},
                        "Quantity": {"number": float(tr.get("quantity") or 0)},
                        "Price": {"number": float(tr.get("price") or 0)},
                        "Status": {"select": {"name": str(tr.get("status", "FILLED"))}},
                        "AccountMode": {"select": {"name": str(tr.get("account_mode", "PAPER"))}},
                        "Strategy": {"rich_text": _rich_text(str(tr.get("strategy", "manual")))},
                        "ExecutedAt": {"date": {"start": exec_at}},
                        "Notes": {"rich_text": _rich_text(str(tr.get("notes", "")))},
                    },
                )

            for idx, ev in enumerate(intel_records):
                eid = str(ev.get("event_id") or ev.get("id") or f"ev-{idx}")
                obs_at = str(
                    ev.get("observed_at") or datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
                )
                tickers_raw = ev.get("tickers") or []
                tickers = (
                    [{"name": str(t).upper()[:40]} for t in tickers_raw if str(t).strip()]
                    if isinstance(tickers_raw, list)
                    else []
                )
                _post_page(
                    client,
                    f"intel:{eid}",
                    "intel_sciie",
                    {
                        "Title": {"title": _rich_text(str(ev.get("title", eid)))},
                        "EventID": {"rich_text": _rich_text(eid)},
                        "Tier": {"select": {"name": str(ev.get("tier", "S2"))}},
                        "Category": {"select": {"name": str(ev.get("category", "产业链"))}},
                        "Tickers": {"multi_select": tickers},
                        "Verified": {"checkbox": bool(ev.get("verified", False))},
                        "ObservedAt": {"date": {"start": obs_at}},
                        "Summary": {"rich_text": _rich_text(str(ev.get("summary", "")))},
                    },
                )

            pred_rows = session.execute(
                select(Prediction, Security)
                .join(Security, Security.id == Prediction.security_id)
                .order_by(Prediction.observed_at.desc())
                .limit(200)
            ).all()
            outcome_by_pred = {
                int(o.prediction_id): o for o in session.scalars(select(Outcome)).all()
            }
            for pred, sec in pred_rows:
                out = outcome_by_pred.get(int(pred.id))
                hit_lbl = out.realized_direction if out is not None else "pending"
                _post_page(
                    client,
                    f"pred:{pred.prediction_key}",
                    "predictions_reviews",
                    {
                        "PredictionKey": {"title": _rich_text(pred.prediction_key)},
                        "Symbol": {"rich_text": _rich_text(sec.ticker)},
                        "Direction": {"select": {"name": pred.direction}},
                        "Probability": {"number": round(float(pred.probability), 4)},
                        "HorizonDays": {"number": int(pred.horizon_days)},
                        "Status": {"select": {"name": pred.status}},
                        "HitStatus": {"select": {"name": hit_lbl}},
                        "ObservedAt": {
                            "date": {"start": pred.observed_at.strftime("%Y-%m-%dT%H:%M:%SZ")}
                        },
                        "Thesis": {"rich_text": _rich_text(pred.thesis)},
                    },
                )

            store = ai_store if ai_store is not None else AiTerminalStore(
                settings.ai_terminal_db_path
            )
            for turn in store.list_turns(limit=500):
                _post_page(
                    client,
                    f"ai:{turn.turn_id}",
                    "ai_terminal_logs",
                    {
                        "TurnID": {"title": _rich_text(turn.turn_id)},
                        "SessionID": {"rich_text": _rich_text(turn.session_id)},
                        "Source": {"select": {"name": turn.source or "cockpit"}},
                        "Role": {"select": {"name": turn.role}},
                        "Engine": {"rich_text": _rich_text(turn.engine)},
                        "CreatedAt": {"date": {"start": turn.created_at_utc}},
                        "Actions": {"rich_text": _rich_text(", ".join(turn.actions))},
                        "Content": {"rich_text": _rich_text(turn.content)},
                    },
                )
    except (httpx.HTTPError, ValueError) as exc:
        errors.append(str(exc))

    _save_synced_ids(cursor_path, synced)
    return NotionSyncResult(
        ok=(len(errors) == 0),
        pages_created=created,
        pages_skipped_dedup=skipped,
        errors=errors,
    )
