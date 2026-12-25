"""配置中心与版本化引擎单元测试（不依赖外部 Postgres）。"""

from __future__ import annotations

from collections.abc import Iterator
from copy import deepcopy
from pathlib import Path
from typing import Any

import pytest
import yaml
from pydantic import ValidationError
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.config_service import (
    ConfigNotFoundError,
    ConfigService,
    ConfigStateError,
    FCOSConfig,
)
from domain.models.base import Base

DEFAULT_YAML_PATH = (
    Path(__file__).resolve().parent.parent / "configs" / "default" / "fcos_default.yaml"
)


def _load_default_dict() -> dict[str, Any]:
    raw = yaml.safe_load(DEFAULT_YAML_PATH.read_text(encoding="utf-8"))
    assert isinstance(raw, dict)
    return raw


@pytest.fixture(params=["memory", "sqlite"])
def config_service(request: pytest.FixtureRequest) -> Iterator[ConfigService]:
    """同时覆盖纯内存模式与 SQLite 内存数据库 Session 模式。"""
    if request.param == "memory":
        yield ConfigService(session=None)
        return

    engine = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(engine)
    session_factory = sessionmaker(bind=engine, expire_on_commit=False)
    with session_factory() as session:
        yield ConfigService(session=session)
    engine.dispose()


def test_load_default_yaml_v31_sections() -> None:
    cfg = ConfigService.load_yaml(DEFAULT_YAML_PATH)

    assert isinstance(cfg, FCOSConfig)
    assert "core_us_equity" in cfg.research_universes
    assert set(cfg.research_universes["core_us_equity"].tiers.keys()) == {"T1", "T2", "T3"}
    assert "SPY" in cfg.research_universes["core_us_equity"].tiers["T3"].benchmark_tickers

    assert "edgar_core_filings" in cfg.scan_jobs
    assert cfg.scan_jobs["edgar_core_filings"].source_layer == "L1"
    assert cfg.scan_jobs["t1_high_freq_search"].source_layer == "L3"

    assert cfg.scoring_rules.evidence_verification.quote_containment_min == pytest.approx(0.90)
    assert cfg.scoring_rules.pricing_state.liquidity_min_pct_adv20 == pytest.approx(0.005)
    assert cfg.budgets.s1_reserve_ratio == pytest.approx(0.15)
    assert cfg.budgets.warning_threshold_ratio == pytest.approx(0.80)

    assert cfg.model_routes["classification_extract"].three_block_cache_order is True
    assert cfg.forecast_jobs["f1_index_etf_premarket"].stage == "F1"
    assert cfg.forecast_jobs["f1_index_etf_premarket"].enforce_anti_lookahead is True


@pytest.mark.parametrize(
    "mutator",
    [
        lambda d: d["budgets"].__setitem__("daily_limit_usd", 0.0),
        lambda d: d["budgets"].__setitem__("monthly_limit_usd", 5.0),
        lambda d: d["budgets"].__setitem__("per_task_limit_usd", 999.0),
        lambda d: d["budgets"].__setitem__("s1_reserve_ratio", 0.75),
        lambda d: d["budgets"].__setitem__("warning_threshold_ratio", 1.0),
        lambda d: d["scoring_rules"]["severity_thresholds"].__setitem__("s1_min_score", 50.0),
        lambda d: d["scoring_rules"]["evidence_verification"].__setitem__(
            "quote_containment_min", 0.40
        ),
        lambda d: d["scoring_rules"]["pricing_state"].__setitem__("liquidity_min_pct_adv20", 0.0),
        lambda d: d["scoring_rules"]["pricing_state"].__setitem__(
            "excess_return_zscore_priced", 0.5
        ),
        lambda d: d["forecast_jobs"]["f1_index_etf_premarket"].__setitem__(
            "enforce_anti_lookahead", False
        ),
        lambda d: d.__setitem__("unexpected_top_key", True),
    ],
)
def test_invalid_budget_and_threshold_rejected(mutator: Any) -> None:
    payload = deepcopy(_load_default_dict())
    mutator(payload)

    service = ConfigService()
    with pytest.raises(ValidationError):
        service.create_draft("fcos_default", payload)


def test_draft_active_rollback_lifecycle_and_audit(config_service: ConfigService) -> None:
    key = "fcos_default"
    assert config_service.get_active(key) is None

    v1_payload = _load_default_dict()
    v1_draft = config_service.create_draft(
        key, v1_payload, created_by="alice", comment="initial baseline"
    )
    assert v1_draft.version == 1
    assert v1_draft.status == "draft"
    assert config_service.get_active(key) is None

    v1_active = config_service.activate(key, 1, actor="alice", comment="go live")
    assert v1_active.status == "active"
    assert v1_active.activated_at is not None
    active_now = config_service.get_active(key)
    assert active_now is not None
    assert active_now.version == 1
    assert active_now.config.budgets.daily_limit_usd == pytest.approx(15.0)

    v2_payload = deepcopy(v1_payload)
    v2_payload["budgets"]["daily_limit_usd"] = 25.0
    v2_draft = config_service.create_draft(
        key, v2_payload, created_by="bob", comment="raise daily budget"
    )
    assert v2_draft.version == 2
    assert v2_draft.status == "draft"

    v2_active = config_service.activate(key, 2, actor="bob", comment="promote v2")
    assert v2_active.version == 2
    assert v2_active.status == "active"
    assert config_service.get_version(key, 1).status == "superseded"
    active_v2 = config_service.get_active(key)
    assert active_v2 is not None
    assert active_v2.config.budgets.daily_limit_usd == pytest.approx(25.0)

    # 回滚至 v1，生成 v3 并记录 rollback_of=1
    v3_rollback = config_service.rollback(key, actor="carol", comment="revert budget spike")
    assert v3_rollback.version == 3
    assert v3_rollback.status == "active"
    assert v3_rollback.rollback_of == 1
    assert v3_rollback.config.budgets.daily_limit_usd == pytest.approx(15.0)
    assert config_service.get_version(key, 2).status == "rolled_back"

    versions = config_service.list_versions(key)
    assert [v.version for v in versions] == [1, 2, 3]
    assert [v.status for v in versions] == ["superseded", "rolled_back", "active"]

    logs = config_service.list_audit_logs(key)
    assert [log.action for log in logs] == [
        "create_draft",
        "activate",
        "create_draft",
        "activate",
        "rollback",
    ]
    assert logs[-1].actor == "carol"
    assert logs[-1].details["rollback_of"] == 1
    assert logs[-1].details["rolled_back_from"] == 2


def test_illegal_state_transitions(config_service: ConfigService) -> None:
    key = "fcos_default"
    with pytest.raises(ConfigNotFoundError):
        config_service.activate(key, 99)

    with pytest.raises(ConfigStateError):
        config_service.rollback(key)

    draft1 = config_service.create_draft_from_yaml(key, DEFAULT_YAML_PATH, created_by="tester")
    config_service.activate(key, draft1.version, actor="tester")

    # 不可重复激活已 active 版本
    with pytest.raises(ConfigStateError):
        config_service.activate(key, 1)

    # 无历史已激活版本可回滚
    with pytest.raises(ConfigStateError):
        config_service.rollback(key)

    # 创建未激活的 v2 draft，不可回滚至未激活的 draft 或当前 active
    config_service.create_draft_from_yaml(key, DEFAULT_YAML_PATH, created_by="tester")
    with pytest.raises(ConfigStateError):
        config_service.rollback(key, target_version=2)
    with pytest.raises(ConfigStateError):
        config_service.rollback(key, target_version=1)


def test_sqlite_session_persistence_across_service_instances() -> None:
    engine = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(engine)
    session_factory = sessionmaker(bind=engine, expire_on_commit=False)

    with session_factory() as session:
        svc1 = ConfigService(session=session)
        draft = svc1.create_draft_from_yaml("prod", DEFAULT_YAML_PATH, created_by="ops")
        svc1.activate("prod", draft.version, actor="ops")
        session.commit()

    with session_factory() as session:
        svc2 = ConfigService(session=session)
        active = svc2.get_active("prod")
        assert active is not None
        assert active.version == 1
        assert len(svc2.list_audit_logs("prod")) == 2

    engine.dispose()
