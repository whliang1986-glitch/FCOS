"""FCOS Python 后端 ↔ QTS 双向只读桥接器（Bridge Protocol v1.1）。

职责与硬边界：
1. **FCOS → QTS 导出**：将 FCOS Python 后端的结构化情报简报、SCIIE A/B 级正式产业链边、
   每日预测快照与公开可交易研究自选池，按 Bridge Protocol v1.1 原子写入
   `%LOCALAPPDATA%/FCOS-QTS-Bridge/outbox/YYYY-MM-DD.jsonl`（严格 `observed_at <= as_of`、
   Decimal 定点字符串、当日 `envelope_id` 去重、绝不伪造第二独立外部信源）。
2. **符号防撞车**：自动过滤私有/非公开资产（如 `SPCX`，避免撞车美股同名 ETF）并将跨市场
   内部别名（如 `SKHYN`）映射为真实交易代码（`000660.KS`）。
3. **QTS → FCOS 行情回流**：以只读 Bearer Token 从 QTS `/v1/market/bars` 拉取已入湖日线收盘价，
   幂等回填至 FCOS `MarketObservation`，打通预测自动结算（`Outcome`/`Evaluation`）与 ESS 校准闭环。
4. **绝不触碰下单**：仅读写桥接 Outbox 与只读行情接口，绝不调用 QTS `/v1/commands`
   或任何交易写接口。
"""

from __future__ import annotations

import hashlib
import json
import os
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import httpx
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.briefing.generator import BriefingItem, BriefingReport
from domain.models.intelligence import Relation, RelationVersion
from domain.models.market_forecast import MarketObservation, Prediction
from domain.models.universe import Entity, Security, UniverseMembership

BRIDGE_PROTOCOL_VERSION = "1.1"

# 跨市场内部别名 -> 真实可交易行情代码；私有未上市实体不导出至 QTS 自选/行情池
_INTERNAL_TO_MARKET_SYMBOL: dict[str, str] = {
    "SKHYN": "000660.KS",
}
_PRIVATE_BLOCKLIST_SYMBOLS: frozenset[str] = frozenset({"SPCX"})

# 统一兼容 FCOS Python PrimaryCategory 与桌面端 IntelCategoryType -> QTS EventCategory
_CATEGORY_TO_QTS: dict[str, str] = {
    "公司公告": "EARNINGS_SURPRISE",
    "公司财报": "EARNINGS_SURPRISE",
    "产业链": "SUPPLY_SHOCK",
    "产业链动态": "SUPPLY_SHOCK",
    "监管与政策": "POLICY_STIMULUS",
    "重要政策": "POLICY_STIMULUS",
    "宏观": "RATE_DECISION",
    "美联储动态": "RATE_DECISION",
    "重要经济数据": "RATE_DECISION",
    "地缘与突发": "GEOPOLITICAL",
    "市场信号": "SUPPLY_SHOCK",
}

_SYMBOL_TO_SECTOR_ETFS: dict[str, tuple[str, ...]] = {
    "NVDA": ("SMH", "SOXX", "QQQ"),
    "TSM": ("SMH", "SOXX"),
    "ASML": ("SMH", "SOXX"),
    "AVGO": ("SMH", "SOXX", "QQQ"),
    "AMD": ("SMH", "SOXX"),
    "MU": ("SMH", "QQQ"),
    "000660.KS": ("SMH", "QQQ"),
    "VST": ("XLU", "GRID"),
    "CEG": ("XLU", "QQQ"),
    "NEE": ("XLU", "QQQ"),
    "ETN": ("GRID", "XLI"),
    "VRT": ("GRID", "XLI"),
    "MSFT": ("QQQ", "XLK"),
    "AMZN": ("QQQ", "XLY"),
    "GOOGL": ("QQQ", "XLC"),
    "GOOG": ("QQQ", "XLC"),
    "META": ("QQQ", "XLC"),
    "AAPL": ("QQQ", "XLK"),
    "LMT": ("ITA", "XLI"),
    "SPY": ("SPY",),
    "QQQ": ("QQQ",),
    "IWM": ("IWM",),
    "TLT": ("TLT",),
    "GLD": ("GLD",),
}


class BridgeExportSummary(BaseModel):
    """FCOS Python -> QTS Bridge Protocol v1.1 导出摘要。"""

    model_config = ConfigDict(extra="forbid")

    outbox_file: str
    as_of_utc: datetime
    envelopes_written: int = Field(ge=0)
    envelopes_deduplicated: int = Field(ge=0)
    intel_events_written: int = Field(ge=0)
    supply_chain_edges_exported: int = Field(ge=0)
    watchlist_symbols_exported: int = Field(ge=0)
    watchlist_private_skipped: int = Field(ge=0)
    forecasts_exported: int = Field(ge=0)


class QtsBarsSyncSummary(BaseModel):
    """QTS DataLake -> FCOS MarketObservation 只读行情回流摘要。"""

    model_config = ConfigDict(extra="forbid")

    qts_base_url: str
    tickers_requested: int = Field(ge=0)
    tickers_synced: int = Field(ge=0)
    bars_fetched: int = Field(ge=0)
    bars_inserted: int = Field(ge=0)
    bars_skipped: int = Field(ge=0)
    errors: list[str] = Field(default_factory=list)


def get_default_bridge_dir() -> Path:
    """定位 FCOS-QTS 共享只读桥接目录（与桌面端 Rust 与 QTS apid 完全同源）。"""
    override = os.environ.get("FCOS_BRIDGE_DIR", "").strip()
    if override:
        return Path(override)
    local_app = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app:
        return Path(local_app) / "FCOS-QTS-Bridge"
    return Path.home() / ".fcos-qts-bridge"


def normalize_market_symbol(ticker: str, *, local_ticker: str | None = None) -> str:
    """将 FCOS 内部代码规范化为跨系统可查询行情代码。"""
    clean = ticker.strip().upper()
    if clean in _INTERNAL_TO_MARKET_SYMBOL:
        return _INTERNAL_TO_MARKET_SYMBOL[clean]
    if local_ticker and local_ticker.strip() and clean.isalpha() and len(clean) >= 5:
        return local_ticker.strip().upper()
    return clean


def map_fcos_category_to_qts(category: str, *, title: str = "") -> str:
    """统一映射 FCOS（Python + 桌面端）中文分类至 QTS EventCategory 枚举。"""
    low = title.lower()
    if any(kw in low for kw in ("war", "tariff", "export ban", "sanction", "地缘", "战争", "制裁")):
        return "GEOPOLITICAL"
    return _CATEGORY_TO_QTS.get(category.strip(), "SUPPLY_SHOCK")


def map_symbols_to_sector_etfs(symbols: Sequence[str]) -> list[str]:
    """将标的列表映射为 QTS 可交易行业 ETF 篮子。"""
    seen: list[str] = []
    for sym in symbols:
        norm = normalize_market_symbol(sym)
        for etf in _SYMBOL_TO_SECTOR_ETFS.get(norm, ()):
            if etf not in seen:
                seen.append(etf)
    if not seen:
        return ["SPY", "QQQ"]
    return seen


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _format_utc(dt: datetime) -> str:
    return _ensure_utc(dt).strftime("%Y-%m-%dT%H:%M:%SZ")


def _decimal_str(val: float, digits: int = 4) -> str:
    quant = Decimal(10) ** (-digits)
    return str(Decimal(str(val)).quantize(quant))


def _load_existing_envelope_ids(outbox_file: Path) -> set[str]:
    ids: set[str] = set()
    if not outbox_file.is_file():
        return ids
    try:
        for line in outbox_file.read_text(encoding="utf-8").splitlines():
            raw = line.strip()
            if not raw:
                continue
            try:
                parsed = json.loads(raw)
            except json.JSONDecodeError:
                continue
            if isinstance(parsed, dict):
                eid = str(parsed.get("envelope_id", "")).strip()
                if eid:
                    ids.add(eid)
    except OSError:
        return ids
    return ids


def _append_envelope_idempotent(
    outbox_file: Path,
    *,
    seen_ids: set[str],
    envelope_id: str,
    channel: str,
    as_of_utc: datetime,
    payload: Mapping[str, Any],
    producer: str = "fcos_python_backend",
) -> bool:
    """以 Protocol v1.1 格式幂等追加单条 JSONL 信封；重复 envelope_id 自动跳过。"""
    if envelope_id in seen_ids:
        return False
    canonical = json.dumps(dict(payload), sort_keys=True, ensure_ascii=False)
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]
    as_of_iso = _format_utc(as_of_utc)
    envelope = {
        "protocol_version": BRIDGE_PROTOCOL_VERSION,
        "envelope_id": envelope_id,
        "channel": channel,
        "producer": producer,
        "produced_at_utc": as_of_iso,
        "as_of_utc": as_of_iso,
        "content_digest": digest,
        "payload": dict(payload),
    }
    outbox_file.parent.mkdir(parents=True, exist_ok=True)
    with outbox_file.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(envelope, ensure_ascii=False) + "\n")
        fh.flush()
        os.fsync(fh.fileno())
    seen_ids.add(envelope_id)
    return True


def _infer_briefing_direction(item: BriefingItem) -> int:
    text = f"{item.headline} {item.summary}".lower()
    bull = ("beat", "raise", "upgrade", "surge", "record", "cut rate", "扩产", "超预期", "利好")
    bear = (
        "miss",
        "cut",
        "downgrade",
        "plunge",
        "tariff",
        "ban",
        "shortage",
        "紧缺",
        "下调",
        "利空",
    )
    b_cnt = sum(1 for kw in bull if kw in text)
    s_cnt = sum(1 for kw in bear if kw in text)
    if b_cnt > s_cnt:
        return 1
    if s_cnt > b_cnt:
        return -1
    return 0


def export_fcos_state_to_bridge(
    session: Session,
    *,
    bridge_dir: Path | None = None,
    as_of_time: datetime | None = None,
    briefing: BriefingReport | None = None,
    briefing_directions: Mapping[str, int] | None = None,
    briefing_quant_meta: Mapping[str, Mapping[str, Any]] | None = None,
) -> BridgeExportSummary:
    """将 FCOS 数据库状态（图谱/自选/预测）与可选简报按 Protocol v1.1 幂等导出至 QTS Outbox。"""
    as_of_utc = _ensure_utc(as_of_time) if as_of_time is not None else datetime.now(UTC)
    root = bridge_dir if bridge_dir is not None else get_default_bridge_dir()
    outbox_file = root / "outbox" / f"{as_of_utc.strftime('%Y-%m-%d')}.jsonl"
    seen_ids = _load_existing_envelope_ids(outbox_file)

    written = 0
    deduped = 0
    intel_written = 0

    # 1. 导出结构化简报事件（intel_event，绝不伪造双源，忠实上报锚点来源与 v2.1 微结构预警）
    if briefing is not None:
        for item in briefing.items:
            direction = (
                int(briefing_directions[item.event_id])
                if briefing_directions and item.event_id in briefing_directions
                else _infer_briefing_direction(item)
            )
            if direction not in (-1, 1):
                continue
            norm_tickers = [
                normalize_market_symbol(t)
                for t in item.tickers
                if t.strip().upper() not in _PRIVATE_BLOCKLIST_SYMBOLS
            ]
            lead_sym = norm_tickers[0] if norm_tickers else "SPY"
            theme = f"{lead_sym}_CHAIN"
            qts_cat = map_fcos_category_to_qts(item.category, title=item.headline)
            mag = max(0.25, min(1.0, float(item.impact_score) / 100.0))

            sources: list[dict[str, Any]] = []
            seen_src: set[str] = set()
            for anc in item.anchors:
                sid = "".join(
                    ch if ch.isalnum() else "_" for ch in anc.source_name.strip().lower()
                ).strip("_") or "fcos_source"
                if sid in seen_src:
                    continue
                seen_src.add(sid)
                sources.append(
                    {
                        "source_id": sid,
                        "source_name": anc.source_name,
                        "reliability": "0.9000" if item.evidence_tier == "A" else "0.7500",
                        "url": "",
                        "anchor_id": anc.anchor_id,
                        "quote_text": anc.quote_text,
                    }
                )
            if not sources:
                sources.append(
                    {
                        "source_id": "fcos_pipeline",
                        "source_name": "FCOS Pipeline",
                        "reliability": "0.7500",
                        "url": "",
                        "anchor_id": "P001",
                        "quote_text": item.summary[:240] or item.headline,
                    }
                )

            qmeta = dict(briefing_quant_meta.get(item.event_id, {})) if briefing_quant_meta else {}
            payload: dict[str, Any] = {
                "item_id": item.event_id,
                "event_key": f"{qts_cat}:{theme}:{'+1' if direction > 0 else '-1'}",
                "tier": item.tier,
                "fcos_category": item.category,
                "qts_event_category": qts_cat,
                "theme": theme,
                "direction": direction,
                "magnitude": _decimal_str(mag, 4),
                "published_at_utc": _format_utc(as_of_utc),
                "observed_at_utc": _format_utc(as_of_utc),
                "title": item.headline,
                "summary": item.summary or item.headline,
                "mentioned_symbols": norm_tickers or [lead_sym],
                "mapped_etfs": map_symbols_to_sector_etfs(norm_tickers or [lead_sym]),
                "pricing_state": item.pricing_state,
                "corroboration_count": len(sources),
                "corroborating_sources": sources,
                "untrusted": True,
                **qmeta,
            }
            dig = hashlib.sha256(
                json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8")
            ).hexdigest()[:12]
            eid = f"fcos-py-intel-{item.event_id}-{dig}"
            if _append_envelope_idempotent(
                outbox_file,
                seen_ids=seen_ids,
                envelope_id=eid,
                channel="intel_event",
                as_of_utc=as_of_utc,
                payload=payload,
            ):
                written += 1
                intel_written += 1
            else:
                deduped += 1

    # 2. 导出活跃 A/B 级 SCIIE 正式传导边（supply_chain_snapshot）
    sec_rows = session.execute(
        select(Security.entity_id, Security.ticker, Security.local_ticker, Entity.is_public)
        .join(Entity, Entity.id == Security.entity_id)
        .order_by(Security.id.asc())
    ).all()
    entity_to_ticker: dict[int, str] = {}
    for eid_int, tkr, loc_tkr, _is_pub in sec_rows:
        norm_sym = normalize_market_symbol(tkr, local_ticker=loc_tkr)
        entity_to_ticker.setdefault(int(eid_int), norm_sym)

    rel_rows = session.execute(
        select(Relation, RelationVersion)
        .join(
            RelationVersion,
            (RelationVersion.relation_id == Relation.id)
            & (RelationVersion.version == Relation.current_version),
        )
        .where(
            Relation.is_active.is_(True),
            RelationVersion.observed_at <= as_of_utc,
            RelationVersion.evidence_tier.in_(("A", "B")),
        )
        .order_by(Relation.id.asc())
    ).all()

    edges_payload: list[dict[str, Any]] = []
    for rel, rel_ver in rel_rows:
        src_sym = entity_to_ticker.get(int(rel.source_entity_id), "")
        tgt_sym = entity_to_ticker.get(int(rel.target_entity_id), "")
        if not src_sym or not tgt_sym:
            continue
        etfs = map_symbols_to_sector_etfs([src_sym, tgt_sym])
        attrs = rel_ver.attributes_json if isinstance(rel_ver.attributes_json, dict) else {}
        mech = str(attrs.get("mechanism") or rel.relation_type)
        desc_low = f"{rel.relation_type} {mech}".lower()
        sign = (
            -1
            if any(
                kw in desc_low
                for kw in ("compet", "substitut", "headwind", "竞争", "替代", "利空", "压制")
            )
            else 1
        )
        weight_val = max(0.05, min(1.0, float(rel_ver.weight)))
        edges_payload.append(
            {
                "edge_id": f"rel-{rel.id}",
                "theme": f"{src_sym}_CHAIN",
                "source_symbol": src_sym,
                "target_symbol": tgt_sym,
                "etf_symbol": etfs[0],
                "transmission_sign": sign,
                "weight": _decimal_str(weight_val, 4),
                "evidence_tier": rel_ver.evidence_tier,
                "evidence_source": f"FCOS_PY_SCIIE_{rel_ver.evidence_tier}_{rel.id}:{mech[:60]}",
                "research_only": False,
            }
        )
    if edges_payload:
        sc_dig = hashlib.sha256(
            json.dumps(edges_payload, sort_keys=True, ensure_ascii=False).encode("utf-8")
        ).hexdigest()[:12]
        sc_payload = {
            "graph_version": f"py-sciie-{as_of_utc.strftime('%Y-%m-%d')}-{sc_dig}",
            "effective_at_utc": _format_utc(as_of_utc),
            "edges": edges_payload,
        }
        if _append_envelope_idempotent(
            outbox_file,
            seen_ids=seen_ids,
            envelope_id=f"fcos-py-sciie-{sc_dig}",
            channel="supply_chain_snapshot",
            as_of_utc=as_of_utc,
            payload=sc_payload,
        ):
            written += 1
        else:
            deduped += 1

    # 3. 导出公开可交易研究自选池（watchlist_sync，自动屏蔽非公开资产 SPCX 并规范化跨市场代码）
    uni_rows = session.execute(
        select(UniverseMembership, Security, Entity)
        .join(Security, Security.id == UniverseMembership.security_id)
        .join(Entity, Entity.id == Security.entity_id)
        .where(UniverseMembership.status != "archived")
        .order_by(UniverseMembership.priority.asc(), Security.ticker.asc())
    ).all()

    wl_symbols: list[dict[str, Any]] = []
    private_skipped = 0
    seen_wl: set[str] = set()
    for mem, sec, ent in uni_rows:
        raw_tkr = sec.ticker.strip().upper()
        if (
            not ent.is_public
            or sec.asset_type == "private_equity"
            or raw_tkr in _PRIVATE_BLOCKLIST_SYMBOLS
        ):
            private_skipped += 1
            continue
        market_sym = normalize_market_symbol(raw_tkr, local_ticker=sec.local_ticker)
        if market_sym in seen_wl:
            continue
        seen_wl.add(market_sym)
        wl_symbols.append(
            {
                "symbol": market_sym,
                "issuer": ent.canonical_name,
                "tier": mem.tier,
                "status": mem.status,
                "exchange": sec.local_exchange or sec.exchange,
                "asset_type": sec.asset_type,
                "currency": sec.currency,
            }
        )

    if wl_symbols:
        wl_dig = hashlib.sha256(
            json.dumps(wl_symbols, sort_keys=True, ensure_ascii=False).encode("utf-8")
        ).hexdigest()[:12]
        wl_payload = {
            "as_of_utc": _format_utc(as_of_utc),
            "read_only_watchlist_only": True,
            "explicit_clear": False,
            "symbols": wl_symbols,
        }
        if _append_envelope_idempotent(
            outbox_file,
            seen_ids=seen_ids,
            envelope_id=f"fcos-py-wl-{wl_dig}",
            channel="watchlist_sync",
            as_of_utc=as_of_utc,
            payload=wl_payload,
        ):
            written += 1
        else:
            deduped += 1

    # 4. 导出近期活跃预测快照（market_forecast，供 QTS 研究/因子挖掘参考，绝不直接下单）
    recent_preds = session.execute(
        select(Prediction, Security)
        .join(Security, Security.id == Prediction.security_id)
        .where(
            Prediction.observed_at <= as_of_utc,
            Prediction.status == "active",
        )
        .order_by(Prediction.observed_at.desc(), Prediction.id.desc())
        .limit(10)
    ).all()

    forecasts_exported = 0
    for pred, sec in recent_preds:
        market_sym = normalize_market_symbol(sec.ticker, local_ticker=sec.local_ticker)
        if market_sym in _PRIVATE_BLOCKLIST_SYMBOLS:
            continue
        fc_payload = {
            "note_id": pred.prediction_key,
            "trade_date_et": _ensure_utc(pred.observed_at).strftime("%Y-%m-%d"),
            "phase": "pre_market",
            "author_type": "fcos_quant",
            "author_name": pred.model_id,
            "as_of_utc": _format_utc(pred.observed_at),
            "target_symbols": [market_sym],
            "mapped_etfs": map_symbols_to_sector_etfs([market_sym]),
            "prediction_text": (
                f"[{pred.direction.upper()} p={pred.probability:.2f} "
                f"h={pred.horizon_days}d] {pred.thesis}"
            ),
            "analysis_text": pred.thesis,
            "post_review": None,
            "untrusted": True,
        }
        fc_dig = hashlib.sha256(
            json.dumps(fc_payload, sort_keys=True, ensure_ascii=False).encode("utf-8")
        ).hexdigest()[:12]
        if _append_envelope_idempotent(
            outbox_file,
            seen_ids=seen_ids,
            envelope_id=f"fcos-py-fc-{pred.prediction_key}-{fc_dig}",
            channel="market_forecast",
            as_of_utc=as_of_utc,
            payload=fc_payload,
        ):
            written += 1
            forecasts_exported += 1
        else:
            deduped += 1

    return BridgeExportSummary(
        outbox_file=str(outbox_file),
        as_of_utc=as_of_utc,
        envelopes_written=written,
        envelopes_deduplicated=deduped,
        intel_events_written=intel_written,
        supply_chain_edges_exported=len(edges_payload),
        watchlist_symbols_exported=len(wl_symbols),
        watchlist_private_skipped=private_skipped,
        forecasts_exported=forecasts_exported,
    )


def sync_qts_bars_to_fcos(
    session: Session,
    *,
    tickers: Sequence[str],
    qts_base_url: str = "http://127.0.0.1:8730",
    bearer_token: str = "",
    lookback_days: int = 180,
    as_of_time: datetime | None = None,
    transport: httpx.BaseTransport | None = None,
    timeout_seconds: float = 10.0,
) -> QtsBarsSyncSummary:
    """从 QTS `/v1/market/bars` 只读回流行情日线至 FCOS `MarketObservation`（严格幂等与防前视）。"""
    now_utc = _ensure_utc(as_of_time) if as_of_time is not None else datetime.now(UTC)
    start_d = (now_utc - timedelta(days=max(7, lookback_days))).date().isoformat()
    end_d = now_utc.date().isoformat()
    base = qts_base_url.rstrip("/")

    headers: dict[str, str] = {"Accept": "application/json"}
    if bearer_token.strip():
        headers["Authorization"] = f"Bearer {bearer_token.strip()}"

    tickers_synced = 0
    bars_fetched = 0
    bars_inserted = 0
    bars_skipped = 0
    errors: list[str] = []

    with httpx.Client(
        base_url=base,
        headers=headers,
        transport=transport,
        timeout=timeout_seconds,
    ) as client:
        for raw_tkr in tickers:
            tkr = raw_tkr.strip().upper()
            if not tkr or tkr in _PRIVATE_BLOCKLIST_SYMBOLS:
                continue
            sec = session.scalar(select(Security).where(func.upper(Security.ticker) == tkr))
            if sec is None:
                errors.append(f"FCOS 证券库未收录 {tkr}")
                continue
            qts_sym = normalize_market_symbol(tkr, local_ticker=sec.local_ticker)
            try:
                resp = client.get(
                    "/v1/market/bars",
                    params={
                        "symbol": qts_sym,
                        "interval": "1d",
                        "start": start_d,
                        "end": end_d,
                        "as_of": _format_utc(now_utc),
                    },
                )
                if resp.status_code >= 400:
                    errors.append(f"{tkr}({qts_sym}): HTTP {resp.status_code}")
                    continue
                body = resp.json()
            except (httpx.HTTPError, ValueError) as exc:
                errors.append(f"{tkr}({qts_sym}): {exc}")
                continue

            raw_bars = body.get("bars") if isinstance(body, dict) else None
            if not isinstance(raw_bars, list):
                continue

            existing_effs = {
                _ensure_utc(row.effective_at)
                for row in session.scalars(
                    select(MarketObservation).where(
                        MarketObservation.security_id == sec.id,
                        MarketObservation.timeframe == "1d",
                    )
                ).all()
            }

            synced_any = False
            for row in raw_bars:
                if not isinstance(row, dict):
                    continue
                raw_end = str(row.get("end") or row.get("start") or "").strip()
                if not raw_end:
                    continue
                try:
                    eff_dt = _ensure_utc(datetime.fromisoformat(raw_end.replace("Z", "+00:00")))
                    close_px = float(row["close"])
                    open_px = float(row["open"]) if row.get("open") is not None else close_px
                    high_px = float(row["high"]) if row.get("high") is not None else close_px
                    low_px = float(row["low"]) if row.get("low") is not None else close_px
                    vol = float(row.get("volume") or 0.0)
                except (KeyError, TypeError, ValueError):
                    continue

                if eff_dt > now_utc:
                    continue
                bars_fetched += 1
                if eff_dt in existing_effs:
                    bars_skipped += 1
                    continue

                obs = MarketObservation(
                    security_id=sec.id,
                    timeframe="1d",
                    open_price=open_px,
                    high_price=high_px,
                    low_price=low_px,
                    close_price=close_px,
                    volume=vol,
                    dollar_volume=round(close_px * vol, 4),
                    source_name=f"qts_datalake:{row.get('source', 'lake')}",
                    published_at=eff_dt,
                    effective_at=eff_dt,
                    observed_at=now_utc,
                )
                session.add(obs)
                existing_effs.add(eff_dt)
                bars_inserted += 1
                synced_any = True

            if synced_any:
                tickers_synced += 1

    session.flush()
    return QtsBarsSyncSummary(
        qts_base_url=base,
        tickers_requested=len(tickers),
        tickers_synced=tickers_synced,
        bars_fetched=bars_fetched,
        bars_inserted=bars_inserted,
        bars_skipped=bars_skipped,
        errors=errors,
    )
