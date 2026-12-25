"""Phase G-02: FCOS FastAPI 后端服务、多行业标签反查与只读 API。"""

from __future__ import annotations

import hashlib
import hmac
import os
import secrets
from collections.abc import Iterator
from datetime import UTC, datetime
from functools import lru_cache
from typing import Annotated, Any, Literal

from fastapi import Depends, FastAPI, HTTPException, Query, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import Engine, create_engine, func, select
from sqlalchemy.orm import Session, sessionmaker

from app.config_service import (
    ConfigNotFoundError,
    ConfigService,
    ConfigStateError,
    ConfigVersionSnapshot,
    QuantExperimentsConfig,
)
from app.llm.budget import BudgetConfig, BudgetGuard, BudgetStatus
from app.security import is_agent_actor, verify_agent_permission
from app.settings import settings
from domain.graph_service import (
    EvidenceTier,
    GraphService,
    RelationGovernanceError,
    RelationNotFoundError,
    RelationValidationError,
    RelationVersionSnapshot,
)
from domain.models.governance import AuditLog, ConfigVersion, LLMCallRecord
from domain.models.ingestion import Source, SourceHealth
from domain.models.market_forecast import (
    Briefing,
    Evaluation,
    MarketObservation,
    Outcome,
    Prediction,
)
from domain.models.universe import (
    Entity,
    EntityIndustryTag,
    IndustryTag,
    Security,
    UniverseMembership,
)
from forecast.evaluation_protocol import (
    LabeledForecastSample,
    UnlockReadinessReport,
    check_calibration_readiness,
)
from forecast.verifier import MIN_SAMPLE_FOR_RANKING, RankingEntry
from importers.universe_importer import query_entities_by_tag
from pipeline.spread_dynamics import (
    PricePoint,
    SpreadDynamicsResult,
    estimate_spread_dynamics,
)

_bearer_scheme = HTTPBearer(auto_error=False)


# ---------------------------------------------------------------------------
# Database Session Dependency (default: settings.database_url; overridable)
# ---------------------------------------------------------------------------


@lru_cache(maxsize=4)
def _get_engine(database_url: str) -> Engine:
    if database_url.startswith("sqlite:///") and database_url != "sqlite:///:memory:":
        from pathlib import Path

        Path(database_url.removeprefix("sqlite:///")).parent.mkdir(parents=True, exist_ok=True)
    return create_engine(database_url, future=True, pool_pre_ping=True)


def _get_session_factory(database_url: str) -> sessionmaker[Session]:
    return sessionmaker(bind=_get_engine(database_url), expire_on_commit=False)


def get_db() -> Iterator[Session]:
    """提供 SQLAlchemy Session 依赖（默认内嵌 SQLite，专业版可切 PostgreSQL，测试可覆写）。"""
    factory = _get_session_factory(settings.effective_database_url)
    with factory() as session:
        yield session


DBSession = Annotated[Session, Depends(get_db)]


# ---------------------------------------------------------------------------
# Pydantic Schemas
# ---------------------------------------------------------------------------


class SourceHealthItem(BaseModel):
    """单个数据源健康状态。"""

    model_config = ConfigDict(extra="forbid")

    source_id: int
    source_key: str
    name: str
    layer: str
    source_type: str
    is_enabled: bool
    status: str
    consecutive_failures: int
    last_success_at: datetime | None = None
    last_failure_at: datetime | None = None
    avg_latency_ms: float | None = None
    last_error: str | None = None


class SourceHealthSummary(BaseModel):
    """数据源健康汇总。"""

    model_config = ConfigDict(extra="forbid")

    total: int
    healthy: int
    degraded: int
    down: int
    sources: list[SourceHealthItem]


class HealthResponse(BaseModel):
    """系统健康、数据源与预算摘要响应。"""

    model_config = ConfigDict(extra="forbid")

    status: Literal["ok", "degraded"]
    env: str
    timezone: str
    timestamp: datetime
    sources: SourceHealthSummary
    budget: BudgetStatus


class UniverseAssetItem(BaseModel):
    """研究资产宇宙条目（三层关联视图）。"""

    model_config = ConfigDict(extra="forbid")

    membership_id: int
    universe_id: str
    tier: str
    status: str
    priority: int
    security_id: int
    ticker: str
    exchange: str
    asset_type: str
    currency: str
    filing_regime: str
    entity_id: int
    canonical_name: str
    entity_type: str
    is_public: bool
    sector_group: str | None = None
    cik: str | None = None
    lei: str | None = None
    aliases: list[str]
    coverage_note: str | None = None


class UniverseListResponse(BaseModel):
    """研究资产列表响应。"""

    model_config = ConfigDict(extra="forbid")

    total: int
    items: list[UniverseAssetItem]


class TagTreeNode(BaseModel):
    """行业标签树节点。"""

    model_config = ConfigDict(extra="forbid")

    id: int
    slug: str
    name: str
    tag_type: str
    parent_tag_id: int | None = None
    description: str | None = None
    is_active: bool
    entity_count: int = 0
    children: list[TagTreeNode] = Field(default_factory=list)


class TagTreeResponse(BaseModel):
    """多维行业标签树响应。"""

    model_config = ConfigDict(extra="forbid")

    total: int
    tree: list[TagTreeNode]


class TagSummary(BaseModel):
    """标签基础信息。"""

    model_config = ConfigDict(extra="forbid")

    id: int
    slug: str
    name: str
    tag_type: str
    parent_tag_id: int | None = None
    description: str | None = None


class TaggedEntityResponseItem(BaseModel):
    """按标签反查的企业暴露详情。"""

    model_config = ConfigDict(extra="forbid")

    entity_id: int
    canonical_name: str
    entity_type: str
    tag_slug: str
    tag_name: str
    is_primary: bool
    exposure_level: str
    segment_note: str | None = None
    tickers: list[str]


class TagEntitiesResponse(BaseModel):
    """按标签反查关联企业响应。"""

    model_config = ConfigDict(extra="forbid")

    tag: TagSummary
    total: int
    entities: list[TaggedEntityResponseItem]


class SeverityStats(BaseModel):
    """盘前简报 S1-S4 事件分级统计。"""

    model_config = ConfigDict(extra="forbid")

    s1_count: int = 0
    s2_count: int = 0
    s3_count: int = 0
    s4_omitted_count: int = 0
    s1_capped_count: int = 0
    pending_verification_count: int = 0
    data_gaps_count: int = 0
    conflicts_count: int = 0


class BriefingLatestResponse(BaseModel):
    """最新盘前简报响应。"""

    model_config = ConfigDict(extra="forbid")

    id: int
    briefing_type: str
    briefing_key: str
    title: str
    status: str
    content_markdown: str
    severity_stats: SeverityStats
    summary_json: dict[str, Any]
    published_at: datetime | None = None
    effective_at: datetime
    observed_at: datetime


class GraphRelationItem(BaseModel):
    """图谱关系条目（含实体名称与双时间快照）。"""

    model_config = ConfigDict(extra="forbid")

    relation_id: int
    version_id: int
    version: int
    source_entity_id: int
    source_entity_name: str | None = None
    target_entity_id: int
    target_entity_name: str | None = None
    relation_type: str
    is_active: bool
    weight: float
    confidence: float
    evidence_tier: EvidenceTier
    claim_id: int | None = None
    valid_from: datetime
    valid_to: datetime | None = None
    observed_from: datetime
    observed_to: datetime | None = None
    origin: str
    approval_status: str
    created_by: str
    approved_by: str | None = None
    approved_at: datetime | None = None
    attributes: dict[str, Any] = Field(default_factory=dict)


class GraphRelationsResponse(BaseModel):
    """图谱关系列表响应。"""

    model_config = ConfigDict(extra="forbid")

    total: int
    items: list[GraphRelationItem]


class RelationReviewRequest(BaseModel):
    """图谱关系人工审核请求（approve / reject）。"""

    model_config = ConfigDict(extra="forbid")

    decision: Literal["approve", "reject"]
    actor: str = Field(min_length=1)
    target_tier: Literal["A", "B"] = "B"
    weight: float | None = Field(default=None, ge=0.0)
    confidence: float | None = Field(default=None, ge=0.0, le=1.0)
    reason: str | None = None


class PredictionItem(BaseModel):
    """预测记录条目（含结算结果与评估指标）。"""

    model_config = ConfigDict(extra="forbid")

    id: int
    prediction_key: str
    event_id: int | None = None
    security_id: int
    ticker: str | None = None
    horizon_days: int
    direction: str
    probability: float
    expected_return: float | None = None
    thesis: str
    model_id: str
    status: str
    published_at: datetime | None = None
    effective_at: datetime
    observed_at: datetime
    target_at: datetime
    realized_direction: str | None = None
    realized_return: float | None = None
    is_hit: bool | None = None
    brier_score: float | None = None
    feature_snapshot_json: dict[str, Any] | None = None
    shadow_outputs_json: dict[str, Any] | None = None


class PredictionsListResponse(BaseModel):
    """预测记录列表响应。"""

    model_config = ConfigDict(extra="forbid")

    total: int
    items: list[PredictionItem]


class EvaluationSummaryResponse(BaseModel):
    """评估汇总响应（样本 < 100 时强制抑制排名结论）。"""

    model_config = ConfigDict(extra="forbid")

    sample_count: int
    min_sample_for_ranking: int = MIN_SAMPLE_FOR_RANKING
    hit_count: int
    hit_rate: float
    mean_brier_score: float
    mean_log_loss: float
    mae_return: float
    ranking_suppressed: bool
    model_rank: int | None = None
    ranking_conclusion: str | None = None
    ranked_entries: list[RankingEntry] = Field(default_factory=list)


class ConfigVersionItem(BaseModel):
    """配置版本条目。"""

    model_config = ConfigDict(extra="forbid")

    config_key: str
    version: int
    status: str
    payload: dict[str, Any]
    created_by: str
    created_at: datetime
    activated_at: datetime | None = None
    rollback_of: int | None = None


class ConfigListResponse(BaseModel):
    """配置版本列表响应。"""

    model_config = ConfigDict(extra="forbid")

    total: int
    items: list[ConfigVersionItem]


class ConfigActivateRequest(BaseModel):
    """配置激活请求。"""

    model_config = ConfigDict(extra="forbid")

    version: int = Field(ge=1)
    actor: str = Field(default="admin", min_length=1)
    comment: str | None = None


class ConfigRollbackRequest(BaseModel):
    """配置回滚请求。"""

    model_config = ConfigDict(extra="forbid")

    target_version: int | None = Field(default=None, ge=1)
    actor: str = Field(default="admin", min_length=1)
    comment: str | None = None


class QuantShadowDiagnosticsResponse(BaseModel):
    """v2.1 量化 Shadow 观测诊断汇总（只读，不影响生产预测）。"""

    model_config = ConfigDict(extra="forbid")

    generated_at: datetime
    active_quant_config: dict[str, Any]
    shadow_config_version: int | None = None
    calibration_readiness: UnlockReadinessReport
    latest_regimes: list[dict[str, Any]] = Field(default_factory=list)
    latest_beta_comparisons: list[dict[str, Any]] = Field(default_factory=list)


class ReadonlySignalItem(BaseModel):
    """面向外部量化系统的只读信号条目。"""

    model_config = ConfigDict(extra="forbid")

    prediction_key: str
    security_id: int
    ticker: str
    exchange: str
    direction: str
    probability: float
    expected_return: float | None = None
    horizon_days: int
    model_id: str
    status: str
    published_at: datetime | None = None
    effective_at: datetime
    observed_at: datetime
    target_at: datetime


class ReadonlySignalsResponse(BaseModel):
    """只读信号接口响应。"""

    model_config = ConfigDict(extra="forbid")

    total: int
    generated_at: datetime
    signals: list[ReadonlySignalItem]


# ---------------------------------------------------------------------------
# Internal Helpers
# ---------------------------------------------------------------------------


def _load_active_budget_config(db: Session) -> BudgetConfig:
    """尝试从当前 active 配置读取预算参数，缺失时回退默认值。"""
    active_row = db.scalar(
        select(ConfigVersion)
        .where(ConfigVersion.status == "active")
        .order_by(ConfigVersion.activated_at.desc(), ConfigVersion.id.desc())
        .limit(1)
    )
    if active_row is None or not isinstance(active_row.payload, dict):
        return BudgetConfig()
    budgets = active_row.payload.get("budgets")
    if not isinstance(budgets, dict):
        return BudgetConfig()
    return BudgetConfig(
        daily_limit_usd=float(budgets.get("daily_limit_usd", 10.0)),
        monthly_limit_usd=float(budgets.get("monthly_limit_usd", 200.0)),
        per_task_limit_usd=(
            float(budgets["per_task_limit_usd"])
            if budgets.get("per_task_limit_usd") is not None
            else None
        ),
        soft_alert_ratio=float(budgets.get("warning_threshold_ratio", 0.80)),
        s1_reserve_ratio=float(budgets.get("s1_reserve_ratio", 0.15)),
    )


def _compute_budget_status(db: Session) -> BudgetStatus:
    now = datetime.now(UTC)
    day_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    month_start = day_start.replace(day=1)

    daily_spent = float(
        db.scalar(
            select(func.coalesce(func.sum(LLMCallRecord.cost_usd), 0.0)).where(
                LLMCallRecord.created_at >= day_start
            )
        )
        or 0.0
    )
    monthly_spent = float(
        db.scalar(
            select(func.coalesce(func.sum(LLMCallRecord.cost_usd), 0.0)).where(
                LLMCallRecord.created_at >= month_start
            )
        )
        or 0.0
    )
    guard = BudgetGuard(
        config=_load_active_budget_config(db),
        initial_daily_spent_usd=daily_spent,
        initial_monthly_spent_usd=monthly_spent,
        initial_as_of=now,
    )
    return guard.evaluate(0.0, as_of=now)


def _extract_severity_stats(summary_json: dict[str, Any]) -> SeverityStats:
    raw_stats = summary_json.get("stats")
    src = raw_stats if isinstance(raw_stats, dict) else summary_json
    return SeverityStats(
        s1_count=int(src.get("s1_count", src.get("S1", 0)) or 0),
        s2_count=int(src.get("s2_count", src.get("S2", 0)) or 0),
        s3_count=int(src.get("s3_count", src.get("S3", 0)) or 0),
        s4_omitted_count=int(src.get("s4_omitted_count", src.get("S4", 0)) or 0),
        s1_capped_count=int(src.get("s1_capped_count", 0) or 0),
        pending_verification_count=int(src.get("pending_verification_count", 0) or 0),
        data_gaps_count=int(src.get("data_gaps_count", 0) or 0),
        conflicts_count=int(src.get("conflicts_count", 0) or 0),
    )


def _snapshot_to_config_item(snap: ConfigVersionSnapshot) -> ConfigVersionItem:
    return ConfigVersionItem(
        config_key=snap.config_key,
        version=snap.version,
        status=snap.status,
        payload=dict(snap.payload),
        created_by=snap.created_by,
        created_at=snap.created_at,
        activated_at=snap.activated_at,
        rollback_of=snap.rollback_of,
    )


def _relation_to_item(
    snap: RelationVersionSnapshot,
    entity_names: dict[int, str],
) -> GraphRelationItem:
    return GraphRelationItem(
        relation_id=snap.relation_id,
        version_id=snap.version_id,
        version=snap.version,
        source_entity_id=snap.source_entity_id,
        source_entity_name=entity_names.get(snap.source_entity_id),
        target_entity_id=snap.target_entity_id,
        target_entity_name=entity_names.get(snap.target_entity_id),
        relation_type=snap.relation_type,
        is_active=snap.is_active,
        weight=snap.weight,
        confidence=snap.confidence,
        evidence_tier=snap.evidence_tier,
        claim_id=snap.claim_id,
        valid_from=snap.valid_from,
        valid_to=snap.valid_to,
        observed_from=snap.observed_from,
        observed_to=snap.observed_to,
        origin=snap.origin,
        approval_status=snap.approval_status,
        created_by=snap.created_by,
        approved_by=snap.approved_by,
        approved_at=snap.approved_at,
        attributes=dict(snap.attributes),
    )


def _configured_readonly_tokens(request: Request) -> list[str]:
    state_tokens = getattr(request.app.state, "readonly_tokens", None)
    if isinstance(state_tokens, list | tuple | set):
        return [str(t).strip() for t in state_tokens if str(t).strip()]
    tokens: list[str] = []
    single = os.getenv("FCOS_READONLY_API_TOKEN", "").strip()
    if single:
        tokens.append(single)
    multi = os.getenv("FCOS_READONLY_TOKENS", "").strip()
    if multi:
        tokens.extend(t.strip() for t in multi.split(",") if t.strip())
    return tokens


def _token_fingerprint(token: str) -> str:
    digest = hashlib.sha256(token.encode("utf-8")).hexdigest()[:12]
    return f"token:{digest}"


def _verify_readonly_bearer(
    request: Request,
    db: DBSession,
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(_bearer_scheme)],
) -> str:
    """校验只读 API 的 Bearer Token，并写入不可变 AuditLog（绝不记录明文 Token）。"""
    now = datetime.now(UTC)
    allowed_tokens = _configured_readonly_tokens(request)
    presented = credentials.credentials.strip() if credentials is not None else ""

    if not credentials or credentials.scheme.lower() != "bearer" or not presented:
        db.add(
            AuditLog(
                category="readonly_api",
                action="get_signals_denied",
                actor="anonymous",
                target_ref=str(request.url.path),
                details={"reason": "missing_or_invalid_scheme"},
                created_at=now,
            )
        )
        db.commit()
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing or invalid Bearer token",
            headers={"WWW-Authenticate": "Bearer"},
        )

    matched = any(secrets.compare_digest(presented, expected) for expected in allowed_tokens)
    if not matched:
        db.add(
            AuditLog(
                category="readonly_api",
                action="get_signals_denied",
                actor=_token_fingerprint(presented),
                target_ref=str(request.url.path),
                details={"reason": "token_mismatch"},
                created_at=now,
            )
        )
        db.commit()
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid Bearer token",
            headers={"WWW-Authenticate": "Bearer"},
        )

    return _token_fingerprint(presented)


# ---------------------------------------------------------------------------
# FastAPI Application Factory
# ---------------------------------------------------------------------------


def create_app(*, readonly_tokens: list[str] | None = None) -> FastAPI:
    """创建并配置 FCOS FastAPI 应用实例。"""
    application = FastAPI(
        title="FCOS Backend API",
        version="0.1.0",
        description="FCOS Financial Cognitive Operating System Local API (Phase G-02)",
    )

    if readonly_tokens is not None:
        application.state.readonly_tokens = list(readonly_tokens)

    # 每次进程启动自动生成 256-bit 随机临时管理令牌（未配置 FCOS_ADMIN_TOKEN 时用于保护本机真实网络写请求）
    application.state.ephemeral_admin_token = secrets.token_urlsafe(32)

    allowed_hosts = {"127.0.0.1", "localhost", "::1", "[::1]", "testserver"}
    extra_hosts = os.environ.get("FCOS_ALLOWED_HOSTS", "").strip()
    if extra_hosts:
        for h in extra_hosts.split(","):
            h_clean = h.strip().lower()
            if h_clean:
                allowed_hosts.add(h_clean)

    @application.middleware("http")
    async def _host_guard_middleware(request: Request, call_next: Any) -> Any:
        """阻断 DNS Rebinding 攻击：仅放行本机回环 Host 头（或显式配置的 FCOS_ALLOWED_HOSTS）。"""
        raw_host = (request.headers.get("host") or "").strip().lower()
        if raw_host:
            if raw_host.startswith("["):
                host_only = raw_host.split("]", 1)[0] + "]"
            else:
                host_only = raw_host.rsplit(":", 1)[0]
            if host_only not in allowed_hosts:
                return JSONResponse(
                    status_code=status.HTTP_403_FORBIDDEN,
                    content={"detail": f"Host 头不在本机安全白名单内：{host_only}"},
                )
        return await call_next(request)

    cors_origins = [
        "http://tauri.localhost",
        "https://tauri.localhost",
        "tauri://localhost",
        "http://127.0.0.1:18730",
    ]
    if os.environ.get("FCOS_ENV", "dev").strip().lower() != "production":
        cors_origins.extend(
            [
                "http://localhost:5173",
                "http://127.0.0.1:5173",
                "http://localhost:1420",
            ]
        )

    application.add_middleware(
        CORSMiddleware,
        allow_origins=cors_origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["Content-Type", "Authorization"],
    )

    def _require_privileged_write(request: Request, actor: str, action: str) -> None:
        """特权写接口保护：校验管理令牌、防 DNS 重绑定与跨站写，并统一拦截自主 Agent/Worker 越权。"""
        expected = os.environ.get("FCOS_ADMIN_TOKEN", "").strip()
        is_prod = os.environ.get("FCOS_ENV", "dev").strip().lower() == "production"
        if is_prod and not expected:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="生产环境必须配置 FCOS_ADMIN_TOKEN 才能执行特权写操作",
            )
        if expected:
            auth_hdr = request.headers.get("authorization", "")
            scheme, _, tok = auth_hdr.partition(" ")
            if scheme.lower() != "bearer" or not hmac.compare_digest(tok.strip(), expected):
                raise HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail="特权写操作需要有效的管理 Bearer 令牌",
                )
        else:
            client_host = request.client.host if request.client else ""
            if client_host == "testclient":
                # 仅放行进程内单元测试 TestClient（不经网络套接字）
                pass
            elif client_host in {"127.0.0.1", "::1", "localhost"}:
                allow_insecure_dev = (
                    os.environ.get("FCOS_ALLOW_INSECURE_DEV", "").strip() == "1"
                )
                if not allow_insecure_dev:
                    ephemeral = str(
                        getattr(application.state, "ephemeral_admin_token", "")
                    )
                    auth_hdr = request.headers.get("authorization", "")
                    scheme, _, tok = auth_hdr.partition(" ")
                    if (
                        not ephemeral
                        or scheme.lower() != "bearer"
                        or not hmac.compare_digest(tok.strip(), ephemeral)
                    ):
                        raise HTTPException(
                            status_code=status.HTTP_401_UNAUTHORIZED,
                            detail="未配置 FCOS_ADMIN_TOKEN 时，本机写接口默认要求当前启动周期的临时管理令牌（或显式设置 FCOS_ALLOW_INSECURE_DEV=1）",
                        )
            else:
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="未配置管理令牌时仅允许本机回环调用特权写接口",
                )
        norm_actor = actor.strip().lower()
        if not norm_actor or is_agent_actor(norm_actor):
            try:
                verify_agent_permission(actor, action)
            except Exception as exc:
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail=str(exc),
                ) from exc

    @application.get("/api/health", response_model=HealthResponse, tags=["system"])
    def get_health(db: DBSession) -> HealthResponse:
        """返回系统运行状态、数据源健康度与预算摘要。"""
        rows = db.execute(
            select(Source, SourceHealth)
            .outerjoin(SourceHealth, Source.id == SourceHealth.source_id)
            .order_by(Source.id.asc())
        ).all()

        source_items: list[SourceHealthItem] = []
        healthy_count = 0
        degraded_count = 0
        down_count = 0

        for src, health in rows:
            src_status = health.status if health is not None else "unknown"
            if src_status == "healthy":
                healthy_count += 1
            elif src_status == "degraded":
                degraded_count += 1
            elif src_status in {"down", "unhealthy", "error"}:
                down_count += 1

            source_items.append(
                SourceHealthItem(
                    source_id=src.id,
                    source_key=src.source_key,
                    name=src.name,
                    layer=src.layer,
                    source_type=src.source_type,
                    is_enabled=src.is_enabled,
                    status=src_status,
                    consecutive_failures=health.consecutive_failures if health is not None else 0,
                    last_success_at=health.last_success_at if health is not None else None,
                    last_failure_at=health.last_failure_at if health is not None else None,
                    avg_latency_ms=health.avg_latency_ms if health is not None else None,
                    last_error=health.last_error if health is not None else None,
                )
            )

        budget_status = _compute_budget_status(db)
        sys_status: Literal["ok", "degraded"] = (
            "degraded"
            if (degraded_count > 0 or down_count > 0 or budget_status.degraded)
            else "ok"
        )

        return HealthResponse(
            status=sys_status,
            env=settings.env,
            timezone=settings.timezone,
            timestamp=datetime.now(UTC),
            sources=SourceHealthSummary(
                total=len(source_items),
                healthy=healthy_count,
                degraded=degraded_count,
                down=down_count,
                sources=source_items,
            ),
            budget=budget_status,
        )

    @application.get("/api/universe", response_model=UniverseListResponse, tags=["universe"])
    def list_universe(
        db: DBSession,
        tier: Annotated[str | None, Query()] = None,
        group: Annotated[str | None, Query()] = None,
        universe_id: Annotated[str | None, Query()] = None,
        membership_status: Annotated[str, Query(alias="status")] = "active",
    ) -> UniverseListResponse:
        """返回研究资产列表，支持按 tier（T1/T2/T3）与 group（sector_group）过滤。"""
        stmt = (
            select(UniverseMembership, Security, Entity)
            .join(Security, Security.id == UniverseMembership.security_id)
            .join(Entity, Entity.id == Security.entity_id)
        )
        if membership_status != "all":
            stmt = stmt.where(UniverseMembership.status == membership_status)
        if tier is not None:
            stmt = stmt.where(UniverseMembership.tier == tier)
        if group is not None:
            stmt = stmt.where(Entity.sector_group == group)
        if universe_id is not None:
            stmt = stmt.where(UniverseMembership.universe_id == universe_id)

        stmt = stmt.order_by(UniverseMembership.priority.asc(), Security.ticker.asc())
        rows = db.execute(stmt).all()

        items = [
            UniverseAssetItem(
                membership_id=membership.id,
                universe_id=membership.universe_id,
                tier=membership.tier,
                status=membership.status,
                priority=membership.priority,
                security_id=sec.id,
                ticker=sec.ticker,
                exchange=sec.exchange,
                asset_type=sec.asset_type,
                currency=sec.currency,
                filing_regime=sec.filing_regime,
                entity_id=entity.id,
                canonical_name=entity.canonical_name,
                entity_type=entity.entity_type,
                is_public=entity.is_public,
                sector_group=entity.sector_group,
                cik=entity.cik,
                lei=entity.lei,
                aliases=list(entity.aliases_json or []),
                coverage_note=sec.coverage_note,
            )
            for membership, sec, entity in rows
        ]
        return UniverseListResponse(total=len(items), items=items)

    @application.get("/api/tags", response_model=TagTreeResponse, tags=["tags"])
    def get_tag_tree(
        db: DBSession,
        include_inactive: Annotated[bool, Query()] = False,
    ) -> TagTreeResponse:
        """返回多维行业标签树。"""
        stmt = select(IndustryTag).order_by(IndustryTag.id.asc())
        if not include_inactive:
            stmt = stmt.where(IndustryTag.is_active.is_(True))
        tags = list(db.scalars(stmt).all())

        count_rows = db.execute(
            select(EntityIndustryTag.tag_id, func.count(EntityIndustryTag.id)).group_by(
                EntityIndustryTag.tag_id
            )
        ).all()
        counts_by_tag: dict[int, int] = {int(tid): int(cnt) for tid, cnt in count_rows}

        nodes_by_id: dict[int, TagTreeNode] = {
            tag.id: TagTreeNode(
                id=tag.id,
                slug=tag.slug,
                name=tag.name,
                tag_type=tag.tag_type,
                parent_tag_id=tag.parent_tag_id,
                description=tag.description,
                is_active=tag.is_active,
                entity_count=counts_by_tag.get(tag.id, 0),
                children=[],
            )
            for tag in tags
        }

        roots: list[TagTreeNode] = []
        for tag in tags:
            node = nodes_by_id[tag.id]
            if tag.parent_tag_id is not None and tag.parent_tag_id in nodes_by_id:
                nodes_by_id[tag.parent_tag_id].children.append(node)
            else:
                roots.append(node)

        return TagTreeResponse(total=len(tags), tree=roots)

    @application.get(
        "/api/tags/{slug}/entities",
        response_model=TagEntitiesResponse,
        tags=["tags"],
    )
    def get_entities_by_tag(slug: str, db: DBSession) -> TagEntitiesResponse:
        """按任意行业/主题标签 slug 反查所有关联企业与分部说明（segment_note）。"""
        tag = db.scalar(select(IndustryTag).where(IndustryTag.slug == slug))
        if tag is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Industry tag '{slug}' not found",
            )

        tagged = query_entities_by_tag(db, slug)
        entities = [
            TaggedEntityResponseItem(
                entity_id=item.entity_id,
                canonical_name=item.canonical_name,
                entity_type=item.entity_type,
                tag_slug=item.tag_slug,
                tag_name=item.tag_name,
                is_primary=item.is_primary,
                exposure_level=item.exposure_level,
                segment_note=item.segment_note,
                tickers=list(item.tickers),
            )
            for item in tagged
        ]

        return TagEntitiesResponse(
            tag=TagSummary(
                id=tag.id,
                slug=tag.slug,
                name=tag.name,
                tag_type=tag.tag_type,
                parent_tag_id=tag.parent_tag_id,
                description=tag.description,
            ),
            total=len(entities),
            entities=entities,
        )

    @application.get(
        "/api/briefings/latest",
        response_model=BriefingLatestResponse,
        tags=["briefings"],
    )
    def get_latest_briefing(
        db: DBSession,
        briefing_type: Annotated[str | None, Query()] = None,
    ) -> BriefingLatestResponse:
        """返回最新盘前简报与 S1-S4 统计。"""
        stmt = select(Briefing)
        if briefing_type is not None:
            stmt = stmt.where(Briefing.briefing_type == briefing_type)
        stmt = stmt.order_by(Briefing.effective_at.desc(), Briefing.id.desc()).limit(1)

        row = db.scalar(stmt)
        if row is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="No briefing found",
            )

        summary = dict(row.summary_json or {})
        return BriefingLatestResponse(
            id=row.id,
            briefing_type=row.briefing_type,
            briefing_key=row.briefing_key,
            title=row.title,
            status=row.status,
            content_markdown=row.content_markdown,
            severity_stats=_extract_severity_stats(summary),
            summary_json=summary,
            published_at=row.published_at,
            effective_at=row.effective_at,
            observed_at=row.observed_at,
        )

    @application.get(
        "/api/graph/relations",
        response_model=GraphRelationsResponse,
        tags=["graph"],
    )
    def list_graph_relations(
        db: DBSession,
        source_entity_id: Annotated[int | None, Query()] = None,
        target_entity_id: Annotated[int | None, Query()] = None,
        relation_type: Annotated[str | None, Query()] = None,
        tier: Annotated[EvidenceTier | None, Query()] = None,
        approval_status: Annotated[str | None, Query()] = None,
        include_falsified: Annotated[bool, Query()] = False,
    ) -> GraphRelationsResponse:
        """查询 SCIIE 图谱关系列表。"""
        effective_include_falsified = (
            include_falsified or tier == "X" or approval_status == "falsified"
        )
        service = GraphService(db)
        snapshots = service.query_relations(
            source_entity_id=source_entity_id,
            target_entity_id=target_entity_id,
            relation_type=relation_type,
            tiers=[tier] if tier is not None else None,
            include_falsified=effective_include_falsified,
        )
        if approval_status is not None:
            snapshots = [s for s in snapshots if s.approval_status == approval_status]

        entity_ids = {s.source_entity_id for s in snapshots} | {
            s.target_entity_id for s in snapshots
        }
        entity_names: dict[int, str] = {}
        if entity_ids:
            name_rows = db.execute(
                select(Entity.id, Entity.canonical_name).where(Entity.id.in_(entity_ids))
            ).all()
            entity_names = {int(eid): str(name) for eid, name in name_rows}

        items = [_relation_to_item(snap, entity_names) for snap in snapshots]
        return GraphRelationsResponse(total=len(items), items=items)

    @application.post(
        "/api/graph/relations/{relation_id}/review",
        response_model=GraphRelationItem,
        tags=["graph"],
    )
    def review_graph_relation(
        relation_id: int,
        req: RelationReviewRequest,
        request: Request,
        db: DBSession,
    ) -> GraphRelationItem:
        """人工审核图谱关系（approve 晋升为 A/B 正式关系，reject 标记为 X 证伪）。"""
        # 非回环、生产模式、配置管理令牌，或属于任何 Agent/Worker/模型自动化主体时须经特权鉴权；
        # 普通 system 名称继续交由 GraphService 判 422
        norm_actor = req.actor.strip().lower()
        client_host = request.client.host if request.client else ""
        is_loopback = client_host in {"127.0.0.1", "::1", "localhost", "testclient"}
        is_prod = os.environ.get("FCOS_ENV", "dev").strip().lower() == "production"
        if (
            not norm_actor
            or is_agent_actor(norm_actor)
            or is_prod
            or os.environ.get("FCOS_ADMIN_TOKEN", "").strip()
            or not is_loopback
        ):
            _require_privileged_write(request, req.actor, "approve_relation")
        service = GraphService(db)
        try:
            if req.decision == "approve":
                snap = service.approve_relation(
                    relation_id,
                    target_tier=req.target_tier,
                    actor=req.actor,
                    weight=req.weight,
                    confidence=req.confidence,
                    reason=req.reason,
                )
            else:
                snap = service.falsify_relation(
                    relation_id,
                    actor=req.actor,
                    reason=req.reason,
                )
        except RelationNotFoundError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
        except (RelationGovernanceError, RelationValidationError) as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=str(exc),
            ) from exc

        db.commit()

        name_rows = db.execute(
            select(Entity.id, Entity.canonical_name).where(
                Entity.id.in_([snap.source_entity_id, snap.target_entity_id])
            )
        ).all()
        entity_names = {int(eid): str(name) for eid, name in name_rows}
        return _relation_to_item(snap, entity_names)

    @application.get(
        "/api/predictions",
        response_model=PredictionsListResponse,
        tags=["forecast"],
    )
    def list_predictions(
        db: DBSession,
        pred_status: Annotated[str | None, Query(alias="status")] = None,
        security_id: Annotated[int | None, Query()] = None,
        model_id: Annotated[str | None, Query()] = None,
        limit: Annotated[int, Query(ge=1, le=500)] = 100,
        offset: Annotated[int, Query(ge=0)] = 0,
    ) -> PredictionsListResponse:
        """返回预测记录列表（含关联 ticker、实际结果与评估得分）。"""
        base_stmt = select(Prediction)
        if pred_status is not None:
            base_stmt = base_stmt.where(Prediction.status == pred_status)
        if security_id is not None:
            base_stmt = base_stmt.where(Prediction.security_id == security_id)
        if model_id is not None:
            base_stmt = base_stmt.where(Prediction.model_id == model_id)

        total = int(
            db.scalar(select(func.count()).select_from(base_stmt.subquery())) or 0
        )

        rows = db.execute(
            select(Prediction, Security.ticker, Outcome, Evaluation)
            .join(Security, Security.id == Prediction.security_id)
            .outerjoin(Outcome, Outcome.prediction_id == Prediction.id)
            .outerjoin(Evaluation, Evaluation.prediction_id == Prediction.id)
            .where(
                *([Prediction.status == pred_status] if pred_status is not None else []),
                *([Prediction.security_id == security_id] if security_id is not None else []),
                *([Prediction.model_id == model_id] if model_id is not None else []),
            )
            .order_by(Prediction.observed_at.desc(), Prediction.id.desc())
            .offset(offset)
            .limit(limit)
        ).all()

        items = [
            PredictionItem(
                id=pred.id,
                prediction_key=pred.prediction_key,
                event_id=pred.event_id,
                security_id=pred.security_id,
                ticker=ticker,
                horizon_days=pred.horizon_days,
                direction=pred.direction,
                probability=pred.probability,
                expected_return=pred.expected_return,
                thesis=pred.thesis,
                model_id=pred.model_id,
                status=pred.status,
                published_at=pred.published_at,
                effective_at=pred.effective_at,
                observed_at=pred.observed_at,
                target_at=pred.target_at,
                realized_direction=outcome.realized_direction if outcome is not None else None,
                realized_return=outcome.realized_return if outcome is not None else None,
                is_hit=ev.is_hit if ev is not None else None,
                brier_score=ev.brier_score if ev is not None else None,
                feature_snapshot_json=pred.feature_snapshot_json,
                shadow_outputs_json=pred.shadow_outputs_json,
            )
            for pred, ticker, outcome, ev in rows
        ]
        return PredictionsListResponse(total=total, items=items)

    @application.get(
        "/api/evaluations/summary",
        response_model=EvaluationSummaryResponse,
        tags=["forecast"],
    )
    def get_evaluations_summary(
        db: DBSession,
        metric_version: Annotated[str | None, Query()] = None,
        model_id: Annotated[str | None, Query()] = None,
    ) -> EvaluationSummaryResponse:
        """返回预测校准与命中率评估统计；样本数 < 100 时严格抑制排名结论。"""
        stmt = (
            select(Evaluation, Prediction, Outcome)
            .join(Prediction, Prediction.id == Evaluation.prediction_id)
            .join(Outcome, Outcome.id == Evaluation.outcome_id)
        )
        if metric_version is not None:
            stmt = stmt.where(Evaluation.metric_version == metric_version)
        if model_id is not None:
            stmt = stmt.where(Prediction.model_id == model_id)

        rows = db.execute(stmt).all()
        sample_count = len(rows)

        if sample_count == 0:
            return EvaluationSummaryResponse(
                sample_count=0,
                hit_count=0,
                hit_rate=0.0,
                mean_brier_score=0.0,
                mean_log_loss=0.0,
                mae_return=0.0,
                ranking_suppressed=True,
                model_rank=None,
                ranking_conclusion=None,
                ranked_entries=[],
            )

        hit_count = sum(1 for ev, _, _ in rows if ev.is_hit)
        hit_rate = hit_count / sample_count
        mean_brier = sum(ev.brier_score for ev, _, _ in rows) / sample_count
        log_losses = [ev.log_loss for ev, _, _ in rows if ev.log_loss is not None]
        mean_log_loss = (sum(log_losses) / len(log_losses)) if log_losses else 0.0
        mae_return = (
            sum(
                abs((pred.expected_return or 0.0) - outcome.realized_return)
                for _, pred, outcome in rows
            )
            / sample_count
        )

        if sample_count < MIN_SAMPLE_FOR_RANKING:
            return EvaluationSummaryResponse(
                sample_count=sample_count,
                hit_count=hit_count,
                hit_rate=hit_rate,
                mean_brier_score=mean_brier,
                mean_log_loss=mean_log_loss,
                mae_return=mae_return,
                ranking_suppressed=True,
                model_rank=None,
                ranking_conclusion=None,
                ranked_entries=[],
            )

        # 样本数 >= 100 时按 model_id 聚合排名（Brier Score 升序、命中率降序）
        grouped: dict[str, list[Evaluation]] = {}
        for ev, pred, _ in rows:
            grouped.setdefault(pred.model_id, []).append(ev)

        candidates: list[tuple[str, int, float, float, float]] = []
        for m_name, m_evals in grouped.items():
            m_n = len(m_evals)
            m_hits = sum(1 for e in m_evals if e.is_hit)
            m_brier = sum(e.brier_score for e in m_evals) / m_n
            m_ll_vals = [e.log_loss for e in m_evals if e.log_loss is not None]
            m_ll = (sum(m_ll_vals) / len(m_ll_vals)) if m_ll_vals else 0.0
            candidates.append((m_name, m_hits, m_hits / m_n, m_brier, m_ll))

        candidates.sort(key=lambda item: (item[3], -item[2], item[0]))
        ranked_entries = [
            RankingEntry(
                name=name,
                rank=idx + 1,
                hit_count=hits,
                hit_rate=rate,
                mean_brier_score=brier,
                mean_log_loss=logloss,
            )
            for idx, (name, hits, rate, brier, logloss) in enumerate(candidates)
        ]
        top = ranked_entries[0]
        return EvaluationSummaryResponse(
            sample_count=sample_count,
            hit_count=hit_count,
            hit_rate=hit_rate,
            mean_brier_score=mean_brier,
            mean_log_loss=mean_log_loss,
            mae_return=mae_return,
            ranking_suppressed=False,
            model_rank=top.rank,
            ranking_conclusion=(
                f"{top.name} ranked #1 of {len(ranked_entries)} "
                f"(mean_brier={top.mean_brier_score:.4f}, hit_rate={top.hit_rate:.2%})"
            ),
            ranked_entries=ranked_entries,
        )

    @application.get("/api/configs", response_model=ConfigListResponse, tags=["configs"])
    def list_configs(
        db: DBSession,
        config_key: Annotated[str | None, Query()] = None,
    ) -> ConfigListResponse:
        """列出配置中心所有版本（可按 config_key 过滤）。"""
        stmt = select(ConfigVersion)
        if config_key is not None:
            stmt = stmt.where(ConfigVersion.config_key == config_key)
        stmt = stmt.order_by(ConfigVersion.config_key.asc(), ConfigVersion.version.asc())

        rows = list(db.scalars(stmt).all())
        items = [
            ConfigVersionItem(
                config_key=row.config_key,
                version=row.version,
                status=row.status,
                payload=dict(row.payload),
                created_by=row.created_by,
                created_at=row.created_at,
                activated_at=row.activated_at,
                rollback_of=row.rollback_of,
            )
            for row in rows
        ]
        return ConfigListResponse(total=len(items), items=items)

    @application.post(
        "/api/configs/{config_key}/shadow",
        response_model=ConfigVersionItem,
        tags=["configs"],
    )
    def promote_config_to_shadow(
        config_key: str,
        req: ConfigActivateRequest,
        request: Request,
        db: DBSession,
    ) -> ConfigVersionItem:
        """将指定 draft 配置版本晋升为 shadow 灰度观测态。"""
        _require_privileged_write(request, req.actor, "activate_config")
        service = ConfigService(db)
        try:
            snap = service.promote_to_shadow(
                config_key,
                req.version,
                actor=req.actor,
                comment=req.comment,
            )
        except ConfigNotFoundError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
        except ConfigStateError as exc:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc

        db.commit()
        return _snapshot_to_config_item(snap)

    @application.post(
        "/api/configs/{config_key}/activate",
        response_model=ConfigVersionItem,
        tags=["configs"],
    )
    def activate_config(
        config_key: str,
        req: ConfigActivateRequest,
        request: Request,
        db: DBSession,
    ) -> ConfigVersionItem:
        """激活指定 draft 或 shadow 配置版本，并将原 active 版本标记为 superseded。"""
        _require_privileged_write(request, req.actor, "activate_config")
        service = ConfigService(db)
        try:
            snap = service.activate(
                config_key,
                req.version,
                actor=req.actor,
                comment=req.comment,
            )
        except ConfigNotFoundError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
        except ConfigStateError as exc:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc

        db.commit()
        return _snapshot_to_config_item(snap)

    @application.post(
        "/api/configs/{config_key}/rollback",
        response_model=ConfigVersionItem,
        tags=["configs"],
    )
    def rollback_config(
        config_key: str,
        request: Request,
        db: DBSession,
        req: ConfigRollbackRequest | None = None,
    ) -> ConfigVersionItem:
        """回滚至历史已激活配置版本并生成新的 active 版本。"""
        body = req or ConfigRollbackRequest()
        _require_privileged_write(request, body.actor, "activate_config")
        service = ConfigService(db)
        try:
            snap = service.rollback(
                config_key,
                body.target_version,
                actor=body.actor,
                comment=body.comment,
            )
        except ConfigNotFoundError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
        except ConfigStateError as exc:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc

        db.commit()
        return _snapshot_to_config_item(snap)

    @application.get(
        "/api/quant/shadow-diagnostics",
        response_model=QuantShadowDiagnosticsResponse,
        tags=["quant"],
    )
    def get_quant_shadow_diagnostics(
        db: DBSession,
        limit: Annotated[int, Query(ge=1, le=200)] = 50,
    ) -> QuantShadowDiagnosticsResponse:
        """汇总最新 Shadow 体制观测、四组 Beta 对比与校准器多维解锁就绪度（只读）。"""
        now = datetime.now(UTC)

        active_cfg_row = db.scalar(
            select(ConfigVersion)
            .where(ConfigVersion.status == "active")
            .order_by(ConfigVersion.activated_at.desc(), ConfigVersion.id.desc())
            .limit(1)
        )
        quant_cfg = QuantExperimentsConfig()
        if active_cfg_row is not None and isinstance(active_cfg_row.payload, dict):
            raw_q = active_cfg_row.payload.get("quant_experiments")
            if isinstance(raw_q, dict):
                quant_cfg = QuantExperimentsConfig.model_validate(raw_q)

        shadow_cfg_row = db.scalar(
            select(ConfigVersion)
            .where(ConfigVersion.status == "shadow")
            .order_by(ConfigVersion.updated_at.desc(), ConfigVersion.id.desc())
            .limit(1)
        )

        # 提取近期带 shadow_outputs_json 的预测，按 ticker 去重保留最新一条
        recent_preds = db.execute(
            select(Prediction, Security.ticker)
            .join(Security, Security.id == Prediction.security_id)
            .where(Prediction.shadow_outputs_json.is_not(None))
            .order_by(Prediction.observed_at.desc(), Prediction.id.desc())
            .limit(limit)
        ).all()

        seen_regime_tickers: set[str] = set()
        seen_beta_tickers: set[str] = set()
        latest_regimes: list[dict[str, Any]] = []
        latest_betas: list[dict[str, Any]] = []

        for pred, ticker in recent_preds:
            shadow = pred.shadow_outputs_json
            if not isinstance(shadow, dict):
                continue
            regime_obj = shadow.get("regime")
            if isinstance(regime_obj, dict) and ticker not in seen_regime_tickers:
                seen_regime_tickers.add(ticker)
                latest_regimes.append(regime_obj)
            beta_obj = shadow.get("beta_comparison")
            if isinstance(beta_obj, dict) and ticker not in seen_beta_tickers:
                seen_beta_tickers.add(ticker)
                latest_betas.append(beta_obj)

        # 从已结算预测计算校准器多维解锁状态（ESS + 样本数 + 类别 + 体制覆盖）
        settled_rows = db.execute(
            select(Prediction, Security.ticker, Outcome, Evaluation)
            .join(Security, Security.id == Prediction.security_id)
            .join(Outcome, Outcome.prediction_id == Prediction.id)
            .join(Evaluation, Evaluation.prediction_id == Prediction.id)
            .order_by(Prediction.observed_at.asc(), Prediction.id.asc())
        ).all()

        labeled_samples: list[LabeledForecastSample] = []
        for pred, ticker, outcome, ev in settled_rows:
            rdir = outcome.realized_direction
            norm_dir: Literal["up", "down", "flat"] = (
                "up" if rdir == "up" else ("down" if rdir == "down" else "flat")
            )
            regime_label = "normal"
            if isinstance(pred.feature_snapshot_json, dict):
                raw_reg = pred.feature_snapshot_json.get("vol_quantile_regime")
                if isinstance(raw_reg, str) and raw_reg:
                    regime_label = raw_reg
            labeled_samples.append(
                LabeledForecastSample(
                    sample_id=pred.prediction_key,
                    ticker=ticker,
                    as_of_time=pred.observed_at,
                    target_at=pred.target_at,
                    realized_direction=norm_dir,
                    is_hit=ev.is_hit,
                    raw_probability=max(0.0, min(1.0, float(pred.probability))),
                    realized_return=float(outcome.realized_return),
                    regime_label=regime_label,
                )
            )

        readiness = check_calibration_readiness(
            labeled_samples,
            min_ess=quant_cfg.calibration_min_ess,
            min_total_samples=quant_cfg.calibration_min_total_samples,
        )

        return QuantShadowDiagnosticsResponse(
            generated_at=now,
            active_quant_config=quant_cfg.model_dump(mode="json"),
            shadow_config_version=shadow_cfg_row.version if shadow_cfg_row is not None else None,
            calibration_readiness=readiness,
            latest_regimes=latest_regimes,
            latest_beta_comparisons=latest_betas,
        )

    @application.get(
        "/api/quant/spread-check",
        response_model=SpreadDynamicsResult,
        tags=["quant"],
    )
    def get_quant_spread_check(
        db: DBSession,
        ticker_a: Annotated[str, Query(min_length=1)],
        ticker_b: Annotated[str, Query(min_length=1)],
        as_of_time: Annotated[datetime | None, Query()] = None,
        lookback_window: Annotated[int, Query(ge=60, le=504)] = 120,
    ) -> SpreadDynamicsResult:
        """按双时间因果边界检验两标的价差平稳性与 OU 半衰期（不满足时返回 not_estimable）。"""
        cutoff = as_of_time if as_of_time is not None else datetime.now(UTC)
        norm_a = ticker_a.strip().upper()
        norm_b = ticker_b.strip().upper()

        def _load_price_points(tkr: str) -> list[PricePoint]:
            rows = db.execute(
                select(MarketObservation)
                .join(Security, Security.id == MarketObservation.security_id)
                .where(
                    func.upper(Security.ticker) == tkr,
                    MarketObservation.timeframe == "1d",
                    MarketObservation.observed_at <= cutoff,
                )
                .order_by(MarketObservation.effective_at.asc())
            ).scalars().all()
            return [
                PricePoint(
                    effective_date=row.effective_at.date(),
                    close_price=float(row.close_price),
                    observed_at=row.observed_at,
                )
                for row in rows
            ]

        return estimate_spread_dynamics(
            ticker_a=norm_a,
            ticker_b=norm_b,
            series_a=_load_price_points(norm_a),
            series_b=_load_price_points(norm_b),
            as_of_time=cutoff,
            lookback_window=lookback_window,
        )

    @application.get(
        "/api/readonly/v1/signals",
        response_model=ReadonlySignalsResponse,
        tags=["readonly"],
    )
    def get_readonly_signals(
        db: DBSession,
        actor: Annotated[str, Depends(_verify_readonly_bearer)],
        ticker: Annotated[str | None, Query()] = None,
        signal_status: Annotated[str, Query(alias="status")] = "active",
        limit: Annotated[int, Query(ge=1, le=500)] = 100,
    ) -> ReadonlySignalsResponse:
        """面向外部量化系统的只读信号接口（强制 Bearer Token 鉴权并写入 AuditLog）。"""
        stmt = (
            select(Prediction, Security)
            .join(Security, Security.id == Prediction.security_id)
            .order_by(Prediction.observed_at.desc(), Prediction.id.desc())
            .limit(limit)
        )
        if signal_status != "all":
            stmt = stmt.where(Prediction.status == signal_status)
        if ticker is not None:
            stmt = stmt.where(Security.ticker == ticker)

        rows = db.execute(stmt).all()
        signals = [
            ReadonlySignalItem(
                prediction_key=pred.prediction_key,
                security_id=pred.security_id,
                ticker=sec.ticker,
                exchange=sec.exchange,
                direction=pred.direction,
                probability=pred.probability,
                expected_return=pred.expected_return,
                horizon_days=pred.horizon_days,
                model_id=pred.model_id,
                status=pred.status,
                published_at=pred.published_at,
                effective_at=pred.effective_at,
                observed_at=pred.observed_at,
                target_at=pred.target_at,
            )
            for pred, sec in rows
        ]

        now = datetime.now(UTC)
        db.add(
            AuditLog(
                category="readonly_api",
                action="get_signals",
                actor=actor,
                target_ref="/api/readonly/v1/signals",
                details={
                    "ticker": ticker,
                    "status": signal_status,
                    "limit": limit,
                    "returned": len(signals),
                },
                created_at=now,
            )
        )
        db.commit()

        return ReadonlySignalsResponse(
            total=len(signals),
            generated_at=now,
            signals=signals,
        )

    return application


app = create_app()
