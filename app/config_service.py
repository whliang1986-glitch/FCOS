"""FCOS 配置中心与版本化引擎（Pydantic v2 强类型校验 + draft/active/rollback 状态机）。"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from domain.models.governance import AuditLog, ConfigVersion

TierName = Literal["T1", "T2", "T3"]
SourceLayer = Literal["L1", "L2", "L3", "L4"]
ForecastStage = Literal["F1", "F2"]
ConfigStatus = Literal["draft", "shadow", "active", "superseded", "rolled_back"]
BetaEstimatorName = Literal["static", "rolling_ols", "vasicek_shrunk", "kalman_prior"]


class ConfigServiceError(Exception):
    """配置服务基础异常。"""


class ConfigNotFoundError(ConfigServiceError):
    """请求的配置或版本不存在。"""


class ConfigStateError(ConfigServiceError):
    """非法的配置版本状态流转。"""


class TierConfig(BaseModel):
    """研究宇宙分层配置。"""

    model_config = ConfigDict(extra="forbid")

    description: str = Field(min_length=1)
    min_assets: int = Field(ge=0)
    max_assets: int = Field(ge=1)
    scan_priority: int = Field(ge=1, le=10)
    benchmark_tickers: list[str] = Field(default_factory=list)

    @model_validator(mode="after")
    def _validate_asset_bounds(self) -> TierConfig:
        if self.max_assets < self.min_assets:
            raise ValueError("max_assets must be greater than or equal to min_assets")
        return self


class ResearchUniverseConfig(BaseModel):
    """研究资产宇宙配置。"""

    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1)
    enabled: bool = True
    seed_file: str = Field(min_length=1)
    taxonomy_file: str = Field(min_length=1)
    tiers: dict[TierName, TierConfig] = Field(min_length=1)


class ScanJobConfig(BaseModel):
    """数据采集与扫描任务配置。"""

    model_config = ConfigDict(extra="forbid")

    enabled: bool = True
    source_layer: SourceLayer
    provider: str = Field(min_length=1)
    schedule_cron: str = Field(min_length=1)
    timezone: str = Field(default="America/New_York", min_length=1)
    target_tiers: list[TierName] = Field(min_length=1)
    queries: list[str] = Field(default_factory=list)
    max_items_per_run: int = Field(gt=0, le=5000)
    max_cost_usd_per_run: float = Field(ge=0.0)


class SeverityThresholdsConfig(BaseModel):
    """S1-S4 重要性分级阈值。"""

    model_config = ConfigDict(extra="forbid")

    s1_min_score: float = Field(ge=0.0, le=100.0)
    s2_min_score: float = Field(ge=0.0, le=100.0)
    s3_min_score: float = Field(ge=0.0, le=100.0)
    s4_min_score: float = Field(ge=0.0, le=100.0)

    @model_validator(mode="after")
    def _validate_monotonic_thresholds(self) -> SeverityThresholdsConfig:
        if not (
            self.s1_min_score > self.s2_min_score > self.s3_min_score >= self.s4_min_score
        ):
            raise ValueError(
                "severity thresholds must satisfy s1_min_score > s2_min_score "
                "> s3_min_score >= s4_min_score"
            )
        return self


class EvidenceVerificationConfig(BaseModel):
    """锚点引用与低证据降级配置。"""

    model_config = ConfigDict(extra="forbid")

    quote_containment_min: float = Field(ge=0.5, le=1.0, default=0.90)
    min_independent_sources_for_s1: int = Field(ge=1, default=2)
    low_evidence_downgrade_hours: int = Field(ge=1, le=168, default=24)


class DeduplicationConfig(BaseModel):
    """两阶段去重与事件聚类阈值。"""

    model_config = ConfigDict(extra="forbid")

    event_cluster_window_hours: int = Field(ge=1, le=168, default=48)
    event_vector_similarity_min: float = Field(gt=0.0, le=1.0, default=0.85)


class PricingStateConfig(BaseModel):
    """市场定价状态判定阈值（流动性硬门槛 + Beta 剥离 z-score）。"""

    model_config = ConfigDict(extra="forbid")

    liquidity_min_pct_adv20: float = Field(gt=0.0, le=1.0, default=0.005)
    excess_return_zscore_priced: float = Field(gt=0.0, default=2.0)
    excess_return_zscore_partial: float = Field(gt=0.0, default=1.0)
    benchmark_default: str = Field(default="SPY", min_length=1)

    @model_validator(mode="after")
    def _validate_zscores(self) -> PricingStateConfig:
        if self.excess_return_zscore_priced <= self.excess_return_zscore_partial:
            raise ValueError(
                "excess_return_zscore_priced must be greater than excess_return_zscore_partial"
            )
        return self


class ScoringRulesConfig(BaseModel):
    """情报评分、引用校验、去重与定价规则配置。"""

    model_config = ConfigDict(extra="forbid")

    severity_thresholds: SeverityThresholdsConfig
    evidence_verification: EvidenceVerificationConfig
    deduplication: DeduplicationConfig
    pricing_state: PricingStateConfig


def _default_degrade_tiers() -> list[TierName]:
    return ["T2"]


class BudgetsConfig(BaseModel):
    """模型与外部搜索硬预算护栏配置。"""

    model_config = ConfigDict(extra="forbid")

    daily_limit_usd: float = Field(gt=0.0)
    monthly_limit_usd: float = Field(gt=0.0)
    per_task_limit_usd: float = Field(gt=0.0)
    s1_reserve_ratio: float = Field(gt=0.0, le=0.50, default=0.15)
    warning_threshold_ratio: float = Field(gt=0.0, lt=1.0, default=0.80)
    hard_stop_threshold_ratio: float = Field(gt=0.0, le=1.0, default=1.00)
    degrade_pause_tiers: list[TierName] = Field(default_factory=_default_degrade_tiers)

    @model_validator(mode="after")
    def _validate_budget_hierarchy(self) -> BudgetsConfig:
        if self.monthly_limit_usd < self.daily_limit_usd:
            raise ValueError("monthly_limit_usd must be >= daily_limit_usd")
        if self.per_task_limit_usd > self.daily_limit_usd:
            raise ValueError("per_task_limit_usd must be <= daily_limit_usd")
        if self.warning_threshold_ratio >= self.hard_stop_threshold_ratio:
            raise ValueError("warning_threshold_ratio must be < hard_stop_threshold_ratio")
        return self


class ModelTarget(BaseModel):
    """模型路由目标（Provider + Model ID）。"""

    model_config = ConfigDict(extra="forbid")

    provider: str = Field(min_length=1)
    model: str = Field(min_length=1)


class ModelRouteConfig(BaseModel):
    """按任务类型配置的模型路由与 Prompt Caching 策略。"""

    model_config = ConfigDict(extra="forbid")

    primary_provider: str = Field(min_length=1)
    primary_model: str = Field(min_length=1)
    fallback_chain: list[ModelTarget] = Field(default_factory=list)
    prompt_caching_enabled: bool = True
    three_block_cache_order: bool = True
    temperature: float = Field(ge=0.0, le=1.0, default=0.0)
    max_tokens: int = Field(gt=0, le=200_000)
    timeout_seconds: int = Field(gt=0, le=600)


class ForecastJobConfig(BaseModel):
    """F1/F2 盘前预测任务与防前视规则配置。"""

    model_config = ConfigDict(extra="forbid")

    enabled: bool = True
    stage: ForecastStage
    schedule_cron: str = Field(min_length=1)
    timezone: str = Field(default="America/New_York", min_length=1)
    target_tiers: list[TierName] = Field(min_length=1)
    target_tickers: list[str] = Field(default_factory=list)
    horizon_trading_days: list[int] = Field(min_length=1)
    require_sciie_evidence: bool = False
    enforce_anti_lookahead: bool = True
    naive_benchmark_ticker: str = Field(default="SPY", min_length=1)

    @field_validator("horizon_trading_days")
    @classmethod
    def _validate_horizons(cls, value: list[int]) -> list[int]:
        if any(day <= 0 for day in value):
            raise ValueError("horizon_trading_days entries must be positive integers")
        return value

    @field_validator("enforce_anti_lookahead")
    @classmethod
    def _validate_anti_lookahead(cls, value: bool) -> bool:
        if not value:
            raise ValueError("enforce_anti_lookahead cannot be disabled")
        return value


class QuantExperimentsConfig(BaseModel):
    """西蒙斯量化融合实验与 Shadow 灰度参数配置（默认只作观测，不改生产预测）。"""

    model_config = ConfigDict(extra="forbid")

    shadow_mode_enabled: bool = True
    beta_estimator: BetaEstimatorName = "static"
    beta_min_observations: int = Field(ge=5, le=252, default=20)
    beta_rolling_window: int = Field(ge=20, le=252, default=60)
    beta_shrinkage_prior: float = Field(ge=0.0, le=3.0, default=1.0)
    kalman_process_noise_q: float = Field(gt=0.0, le=1.0, default=1e-4)
    kalman_obs_noise_r: float = Field(gt=0.0, le=1.0, default=1e-3)
    regime_vol_window: int = Field(ge=20, le=504, default=252)
    regime_ewma_span: int = Field(ge=5, le=120, default=20)
    hmm_enabled_in_shadow: bool = True
    hmm_n_states: int = Field(ge=2, le=5, default=3)
    amihud_self_quantile_window: int = Field(ge=10, le=252, default=60)
    amihud_spike_quantile: float = Field(gt=0.5, lt=1.0, default=0.95)
    calibration_min_ess: int = Field(ge=20, le=5000, default=60)
    calibration_min_total_samples: int = Field(ge=30, le=10000, default=150)

    @model_validator(mode="after")
    def _validate_windows(self) -> QuantExperimentsConfig:
        if self.beta_rolling_window < self.beta_min_observations:
            raise ValueError("beta_rolling_window must be >= beta_min_observations")
        if self.calibration_min_total_samples < self.calibration_min_ess:
            raise ValueError("calibration_min_total_samples must be >= calibration_min_ess")
        return self


class FCOSConfig(BaseModel):
    """FCOS 全局配置根 Schema（Pydantic v2）。"""

    model_config = ConfigDict(extra="forbid")

    version: str = Field(default="3.1", min_length=1)
    research_universes: dict[str, ResearchUniverseConfig] = Field(min_length=1)
    scan_jobs: dict[str, ScanJobConfig] = Field(min_length=1)
    scoring_rules: ScoringRulesConfig
    budgets: BudgetsConfig
    model_routes: dict[str, ModelRouteConfig] = Field(min_length=1)
    forecast_jobs: dict[str, ForecastJobConfig] = Field(min_length=1)
    quant_experiments: QuantExperimentsConfig = Field(default_factory=QuantExperimentsConfig)


@dataclass(frozen=True, slots=True)
class ConfigVersionSnapshot:
    """不可变配置版本快照。"""

    config_key: str
    version: int
    status: ConfigStatus
    config: FCOSConfig
    payload: dict[str, Any]
    created_by: str
    created_at: datetime
    activated_at: datetime | None = None
    rollback_of: int | None = None


@dataclass(frozen=True, slots=True)
class AuditLogSnapshot:
    """不可变配置审计日志快照。"""

    category: str
    action: str
    actor: str
    target_ref: str | None
    details: dict[str, Any]
    created_at: datetime


@dataclass(slots=True)
class _InMemoryVersionEntry:
    config_key: str
    version: int
    status: ConfigStatus
    payload: dict[str, Any]
    created_by: str
    created_at: datetime
    activated_at: datetime | None = None
    rollback_of: int | None = None


@dataclass(slots=True)
class _InMemoryStore:
    versions: dict[str, list[_InMemoryVersionEntry]] = field(default_factory=dict)
    audit_logs: list[AuditLogSnapshot] = field(default_factory=list)


class ConfigService:
    """配置版本化状态机（支持纯内存与 SQLAlchemy Session 双模式）。"""

    def __init__(self, session: Session | None = None) -> None:
        self._session = session
        self._memory = _InMemoryStore()

    @staticmethod
    def load_yaml(path: str | Path) -> FCOSConfig:
        """从 YAML 文件加载并按 Pydantic v2 Schema 严格校验。"""
        yaml_path = Path(path)
        raw: object = yaml.safe_load(yaml_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            raise ValueError(f"Expected YAML mapping at {yaml_path}, got {type(raw).__name__}")
        return FCOSConfig.model_validate(raw)

    def create_draft(
        self,
        config_key: str,
        payload: FCOSConfig | dict[str, Any],
        *,
        created_by: str = "system",
        comment: str | None = None,
    ) -> ConfigVersionSnapshot:
        """校验配置并创建新的 draft 版本，同时记录审计日志。"""
        if not config_key.strip():
            raise ValueError("config_key must not be empty")

        validated = (
            payload if isinstance(payload, FCOSConfig) else FCOSConfig.model_validate(payload)
        )
        normalized_payload = validated.model_dump(mode="json")
        now = datetime.now(UTC)

        if self._session is not None:
            next_ver = self._next_db_version(self._session, config_key)
            row = ConfigVersion(
                config_key=config_key,
                version=next_ver,
                status="draft",
                payload=normalized_payload,
                activated_at=None,
                rollback_of=None,
                created_by=created_by,
                created_at=now,
                updated_at=now,
            )
            self._session.add(row)
            self._record_audit_db(
                self._session,
                action="create_draft",
                actor=created_by,
                target_ref=f"{config_key}:v{next_ver}",
                details={"config_key": config_key, "version": next_ver, "comment": comment},
                created_at=now,
            )
            self._session.flush()
            return self._snapshot_from_orm(row, validated)

        entries = self._memory.versions.setdefault(config_key, [])
        next_ver = (max((e.version for e in entries), default=0)) + 1
        entry = _InMemoryVersionEntry(
            config_key=config_key,
            version=next_ver,
            status="draft",
            payload=normalized_payload,
            created_by=created_by,
            created_at=now,
        )
        entries.append(entry)
        self._memory.audit_logs.append(
            AuditLogSnapshot(
                category="config",
                action="create_draft",
                actor=created_by,
                target_ref=f"{config_key}:v{next_ver}",
                details={"config_key": config_key, "version": next_ver, "comment": comment},
                created_at=now,
            )
        )
        return self._snapshot_from_memory(entry, validated)

    def create_draft_from_yaml(
        self,
        config_key: str,
        path: str | Path,
        *,
        created_by: str = "system",
        comment: str | None = None,
    ) -> ConfigVersionSnapshot:
        """从 YAML 文件加载配置并创建 draft 版本。"""
        cfg = self.load_yaml(path)
        return self.create_draft(config_key, cfg, created_by=created_by, comment=comment)

    def promote_to_shadow(
        self,
        config_key: str,
        version: int,
        *,
        actor: str = "system",
        comment: str | None = None,
    ) -> ConfigVersionSnapshot:
        """将指定 draft 版本晋升为 shadow 灰度观测态（同时把旧 shadow 标记为 superseded）。"""
        now = datetime.now(UTC)

        if self._session is not None:
            target = self._get_db_version(self._session, config_key, version)
            if target.status != "draft":
                raise ConfigStateError(
                    f"Only 'draft' version can be promoted to shadow, got '{target.status}' "
                    f"for {config_key}:v{version}"
                )
            validated = FCOSConfig.model_validate(target.payload)
            prev_shadow = self._get_db_shadow(self._session, config_key)
            prev_shadow_version: int | None = None
            if prev_shadow is not None:
                prev_shadow_version = prev_shadow.version
                prev_shadow.status = "superseded"
                prev_shadow.updated_at = now

            target.status = "shadow"
            target.updated_at = now

            self._record_audit_db(
                self._session,
                action="promote_to_shadow",
                actor=actor,
                target_ref=f"{config_key}:v{version}",
                details={
                    "config_key": config_key,
                    "version": version,
                    "previous_shadow_version": prev_shadow_version,
                    "comment": comment,
                },
                created_at=now,
            )
            self._session.flush()
            return self._snapshot_from_orm(target, validated)

        target_mem = self._get_memory_version(config_key, version)
        if target_mem.status != "draft":
            raise ConfigStateError(
                f"Only 'draft' version can be promoted to shadow, got '{target_mem.status}' "
                f"for {config_key}:v{version}"
            )
        validated = FCOSConfig.model_validate(target_mem.payload)
        prev_shadow_mem = self._get_memory_shadow(config_key)
        prev_shadow_version = None
        if prev_shadow_mem is not None:
            prev_shadow_version = prev_shadow_mem.version
            prev_shadow_mem.status = "superseded"

        target_mem.status = "shadow"
        self._memory.audit_logs.append(
            AuditLogSnapshot(
                category="config",
                action="promote_to_shadow",
                actor=actor,
                target_ref=f"{config_key}:v{version}",
                details={
                    "config_key": config_key,
                    "version": version,
                    "previous_shadow_version": prev_shadow_version,
                    "comment": comment,
                },
                created_at=now,
            )
        )
        return self._snapshot_from_memory(target_mem, validated)

    def activate(
        self,
        config_key: str,
        version: int,
        *,
        actor: str = "system",
        comment: str | None = None,
    ) -> ConfigVersionSnapshot:
        """将指定 draft 或 shadow 版本激活为 active，并将原 active 版本标记为 superseded。"""
        now = datetime.now(UTC)

        if self._session is not None:
            target = self._get_db_version(self._session, config_key, version)
            if target.status not in ("draft", "shadow"):
                raise ConfigStateError(
                    f"Only 'draft' or 'shadow' version can be activated, got '{target.status}' "
                    f"for {config_key}:v{version}"
                )
            validated = FCOSConfig.model_validate(target.payload)
            prev_active = self._get_db_active(self._session, config_key)
            prev_version: int | None = None
            if prev_active is not None:
                prev_version = prev_active.version
                prev_active.status = "superseded"
                prev_active.updated_at = now

            target.status = "active"
            target.activated_at = now
            target.updated_at = now

            self._record_audit_db(
                self._session,
                action="activate",
                actor=actor,
                target_ref=f"{config_key}:v{version}",
                details={
                    "config_key": config_key,
                    "version": version,
                    "previous_version": prev_version,
                    "comment": comment,
                },
                created_at=now,
            )
            self._session.flush()
            return self._snapshot_from_orm(target, validated)

        target_mem = self._get_memory_version(config_key, version)
        if target_mem.status not in ("draft", "shadow"):
            raise ConfigStateError(
                f"Only 'draft' or 'shadow' version can be activated, got '{target_mem.status}' "
                f"for {config_key}:v{version}"
            )
        validated = FCOSConfig.model_validate(target_mem.payload)
        prev_mem = self._get_memory_active(config_key)
        prev_version = None
        if prev_mem is not None:
            prev_version = prev_mem.version
            prev_mem.status = "superseded"

        target_mem.status = "active"
        target_mem.activated_at = now

        self._memory.audit_logs.append(
            AuditLogSnapshot(
                category="config",
                action="activate",
                actor=actor,
                target_ref=f"{config_key}:v{version}",
                details={
                    "config_key": config_key,
                    "version": version,
                    "previous_version": prev_version,
                    "comment": comment,
                },
                created_at=now,
            )
        )
        return self._snapshot_from_memory(target_mem, validated)

    def rollback(
        self,
        config_key: str,
        target_version: int | None = None,
        *,
        actor: str = "system",
        comment: str | None = None,
    ) -> ConfigVersionSnapshot:
        """回滚至历史已激活版本，生成新的 active 版本并记录 rollback_of 与审计日志。"""
        now = datetime.now(UTC)

        if self._session is not None:
            current_active = self._get_db_active(self._session, config_key)
            if current_active is None:
                raise ConfigStateError(f"No active version to rollback for '{config_key}'")

            if target_version is None:
                candidates = self._session.scalars(
                    select(ConfigVersion)
                    .where(
                        ConfigVersion.config_key == config_key,
                        ConfigVersion.version != current_active.version,
                        ConfigVersion.activated_at.is_not(None),
                    )
                    .order_by(ConfigVersion.version.desc())
                ).all()
                if not candidates:
                    raise ConfigStateError(
                        f"No prior activated version available to rollback for '{config_key}'"
                    )
                target_row = candidates[0]
            else:
                target_row = self._get_db_version(self._session, config_key, target_version)
                if target_row.version == current_active.version:
                    raise ConfigStateError(
                        f"Cannot rollback to currently active version v{target_version}"
                    )
                if target_row.activated_at is None:
                    raise ConfigStateError(
                        f"Cannot rollback to unactivated draft version v{target_version}"
                    )

            validated = FCOSConfig.model_validate(target_row.payload)
            next_ver = self._next_db_version(self._session, config_key)
            current_active.status = "rolled_back"
            current_active.updated_at = now

            new_row = ConfigVersion(
                config_key=config_key,
                version=next_ver,
                status="active",
                payload=validated.model_dump(mode="json"),
                activated_at=now,
                rollback_of=target_row.version,
                created_by=actor,
                created_at=now,
                updated_at=now,
            )
            self._session.add(new_row)
            self._record_audit_db(
                self._session,
                action="rollback",
                actor=actor,
                target_ref=f"{config_key}:v{next_ver}",
                details={
                    "config_key": config_key,
                    "version": next_ver,
                    "rolled_back_from": current_active.version,
                    "rollback_of": target_row.version,
                    "comment": comment,
                },
                created_at=now,
            )
            self._session.flush()
            return self._snapshot_from_orm(new_row, validated)

        current_mem = self._get_memory_active(config_key)
        if current_mem is None:
            raise ConfigStateError(f"No active version to rollback for '{config_key}'")

        entries = self._memory.versions.get(config_key, [])
        if target_version is None:
            mem_candidates = [
                e
                for e in sorted(entries, key=lambda item: item.version, reverse=True)
                if e.version != current_mem.version and e.activated_at is not None
            ]
            if not mem_candidates:
                raise ConfigStateError(
                    f"No prior activated version available to rollback for '{config_key}'"
                )
            target_mem = mem_candidates[0]
        else:
            target_mem = self._get_memory_version(config_key, target_version)
            if target_mem.version == current_mem.version:
                raise ConfigStateError(
                    f"Cannot rollback to currently active version v{target_version}"
                )
            if target_mem.activated_at is None:
                raise ConfigStateError(
                    f"Cannot rollback to unactivated draft version v{target_version}"
                )

        validated = FCOSConfig.model_validate(target_mem.payload)
        next_ver = max((e.version for e in entries), default=0) + 1
        current_mem.status = "rolled_back"

        new_entry = _InMemoryVersionEntry(
            config_key=config_key,
            version=next_ver,
            status="active",
            payload=validated.model_dump(mode="json"),
            created_by=actor,
            created_at=now,
            activated_at=now,
            rollback_of=target_mem.version,
        )
        entries.append(new_entry)
        self._memory.audit_logs.append(
            AuditLogSnapshot(
                category="config",
                action="rollback",
                actor=actor,
                target_ref=f"{config_key}:v{next_ver}",
                details={
                    "config_key": config_key,
                    "version": next_ver,
                    "rolled_back_from": current_mem.version,
                    "rollback_of": target_mem.version,
                    "comment": comment,
                },
                created_at=now,
            )
        )
        return self._snapshot_from_memory(new_entry, validated)

    def get_active(self, config_key: str) -> ConfigVersionSnapshot | None:
        """获取指定 config_key 当前处于 active 状态的配置版本快照。"""
        if self._session is not None:
            row = self._get_db_active(self._session, config_key)
            if row is None:
                return None
            return self._snapshot_from_orm(row, FCOSConfig.model_validate(row.payload))

        entry = self._get_memory_active(config_key)
        if entry is None:
            return None
        return self._snapshot_from_memory(entry, FCOSConfig.model_validate(entry.payload))

    def get_shadow(self, config_key: str) -> ConfigVersionSnapshot | None:
        """获取指定 config_key 当前处于 shadow 灰度态的配置版本快照。"""
        if self._session is not None:
            row = self._get_db_shadow(self._session, config_key)
            if row is None:
                return None
            return self._snapshot_from_orm(row, FCOSConfig.model_validate(row.payload))

        entry = self._get_memory_shadow(config_key)
        if entry is None:
            return None
        return self._snapshot_from_memory(entry, FCOSConfig.model_validate(entry.payload))

    def get_version(self, config_key: str, version: int) -> ConfigVersionSnapshot:
        """获取指定版本的配置快照。"""
        if self._session is not None:
            row = self._get_db_version(self._session, config_key, version)
            return self._snapshot_from_orm(row, FCOSConfig.model_validate(row.payload))

        entry = self._get_memory_version(config_key, version)
        return self._snapshot_from_memory(entry, FCOSConfig.model_validate(entry.payload))

    def list_versions(self, config_key: str) -> list[ConfigVersionSnapshot]:
        """按版本号升序列出指定 config_key 的全部历史版本。"""
        if self._session is not None:
            rows = self._session.scalars(
                select(ConfigVersion)
                .where(ConfigVersion.config_key == config_key)
                .order_by(ConfigVersion.version.asc())
            ).all()
            return [
                self._snapshot_from_orm(row, FCOSConfig.model_validate(row.payload))
                for row in rows
            ]

        entries = sorted(self._memory.versions.get(config_key, []), key=lambda item: item.version)
        return [
            self._snapshot_from_memory(entry, FCOSConfig.model_validate(entry.payload))
            for entry in entries
        ]

    def list_audit_logs(self, config_key: str | None = None) -> list[AuditLogSnapshot]:
        """按时间升序列出配置变更审计日志。"""
        if self._session is not None:
            stmt = (
                select(AuditLog)
                .where(AuditLog.category == "config")
                .order_by(AuditLog.id.asc())
            )
            rows = self._session.scalars(stmt).all()
            snapshots = [
                AuditLogSnapshot(
                    category=row.category,
                    action=row.action,
                    actor=row.actor,
                    target_ref=row.target_ref,
                    details=dict(row.details),
                    created_at=row.created_at,
                )
                for row in rows
            ]
        else:
            snapshots = list(self._memory.audit_logs)

        if config_key is not None:
            prefix = f"{config_key}:"
            return [
                log
                for log in snapshots
                if log.target_ref is not None and log.target_ref.startswith(prefix)
            ]
        return snapshots

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    @staticmethod
    def _next_db_version(session: Session, config_key: str) -> int:
        latest = session.scalar(
            select(ConfigVersion.version)
            .where(ConfigVersion.config_key == config_key)
            .order_by(ConfigVersion.version.desc())
            .limit(1)
        )
        return (latest or 0) + 1

    @staticmethod
    def _get_db_version(session: Session, config_key: str, version: int) -> ConfigVersion:
        row = session.scalar(
            select(ConfigVersion).where(
                ConfigVersion.config_key == config_key,
                ConfigVersion.version == version,
            )
        )
        if row is None:
            raise ConfigNotFoundError(f"Config version not found: {config_key}:v{version}")
        return row

    @staticmethod
    def _get_db_active(session: Session, config_key: str) -> ConfigVersion | None:
        return session.scalar(
            select(ConfigVersion).where(
                ConfigVersion.config_key == config_key,
                ConfigVersion.status == "active",
            )
        )

    @staticmethod
    def _get_db_shadow(session: Session, config_key: str) -> ConfigVersion | None:
        return session.scalar(
            select(ConfigVersion).where(
                ConfigVersion.config_key == config_key,
                ConfigVersion.status == "shadow",
            )
        )

    @staticmethod
    def _record_audit_db(
        session: Session,
        *,
        action: str,
        actor: str,
        target_ref: str,
        details: dict[str, Any],
        created_at: datetime,
    ) -> None:
        session.add(
            AuditLog(
                category="config",
                action=action,
                actor=actor,
                target_ref=target_ref,
                details=details,
                created_at=created_at,
            )
        )

    def _get_memory_version(self, config_key: str, version: int) -> _InMemoryVersionEntry:
        for entry in self._memory.versions.get(config_key, []):
            if entry.version == version:
                return entry
        raise ConfigNotFoundError(f"Config version not found: {config_key}:v{version}")

    def _get_memory_active(self, config_key: str) -> _InMemoryVersionEntry | None:
        for entry in self._memory.versions.get(config_key, []):
            if entry.status == "active":
                return entry
        return None

    def _get_memory_shadow(self, config_key: str) -> _InMemoryVersionEntry | None:
        for entry in self._memory.versions.get(config_key, []):
            if entry.status == "shadow":
                return entry
        return None

    @staticmethod
    def _snapshot_from_orm(row: ConfigVersion, config: FCOSConfig) -> ConfigVersionSnapshot:
        status: ConfigStatus
        if row.status in ("draft", "shadow", "active", "superseded", "rolled_back"):
            status = row.status  # type: ignore[assignment]
        else:
            raise ConfigStateError(f"Unexpected stored status '{row.status}'")
        return ConfigVersionSnapshot(
            config_key=row.config_key,
            version=row.version,
            status=status,
            config=config,
            payload=dict(row.payload),
            created_by=row.created_by,
            created_at=row.created_at,
            activated_at=row.activated_at,
            rollback_of=row.rollback_of,
        )

    @staticmethod
    def _snapshot_from_memory(
        entry: _InMemoryVersionEntry,
        config: FCOSConfig,
    ) -> ConfigVersionSnapshot:
        return ConfigVersionSnapshot(
            config_key=entry.config_key,
            version=entry.version,
            status=entry.status,
            config=config,
            payload=dict(entry.payload),
            created_by=entry.created_by,
            created_at=entry.created_at,
            activated_at=entry.activated_at,
            rollback_of=entry.rollback_of,
        )
