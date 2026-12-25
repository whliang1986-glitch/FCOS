"""深度自检修复验证测试：权限绕过防护、空库 Alembic 迁移、真实 LLM HTTP Provider 与 Worker 闭环。"""

from __future__ import annotations

import json
from collections.abc import Iterator
from pathlib import Path

import httpx
import pytest
import yaml
from alembic import command as alembic_command
from alembic.config import Config as AlembicConfig
from fastapi.testclient import TestClient
from pydantic import BaseModel
from sqlalchemy import create_engine, inspect, select
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool
from typer.testing import CliRunner

import domain.models.governance  # noqa: F401
import domain.models.ingestion  # noqa: F401
import domain.models.intelligence  # noqa: F401
import domain.models.market_forecast  # noqa: F401
import domain.models.universe  # noqa: F401
from app.api.main import create_app, get_db
from app.cli import app as cli_app
from app.config_service import ConfigService
from app.llm.router import ModelRouter
from app.providers.llm_http import (
    AnthropicLLMProvider,
    LLMProviderHTTPError,
    OpenAILLMProvider,
)
from app.scheduler import enqueue_idempotent_job
from app.worker_runner import WorkerRunner
from domain.graph_service import GraphService
from domain.models.base import Base
from domain.models.governance import JobRun
from domain.models.universe import Entity

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_YAML = REPO_ROOT / "configs" / "default" / "fcos_default.yaml"
ALEMBIC_INI = REPO_ROOT / "alembic.ini"


# ---------------------------------------------------------------------------
# 1. API 权限绕过修复与生产环境强制 FCOS_ADMIN_TOKEN 验证
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "malicious_actor",
    ["worker", "worker:cron", "ai", "ai:claude", "autonomous_agent", "model:sonnet", "bot_x"],
)
def test_privileged_endpoints_block_all_agent_and_worker_actors(
    malicious_actor: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("FCOS_ADMIN_TOKEN", raising=False)
    monkeypatch.setenv("FCOS_ENV", "dev")

    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)

    with factory() as db:
        cfg_svc = ConfigService(db)
        raw = yaml.safe_load(DEFAULT_YAML.read_text(encoding="utf-8"))
        cfg_svc.create_draft("main", raw, created_by="admin")

        e1 = Entity(canonical_name="E1", entity_type="COMPANY")
        e2 = Entity(canonical_name="E2", entity_type="COMPANY")
        db.add_all([e1, e2])
        db.flush()
        rel = GraphService(db).create_relation(
            source_entity_id=e1.id,
            target_entity_id=e2.id,
            relation_type="SUPPLIES",
            evidence_tier="C",
            weight=0.7,
            confidence=0.7,
            origin="model",
            actor="model:sonnet",
        )
        db.commit()

        app = create_app()

        def _override() -> Iterator[Session]:
            yield db

        app.dependency_overrides[get_db] = _override
        with TestClient(app) as client:
            r_act = client.post(
                "/api/configs/main/activate",
                json={"version": 1, "actor": malicious_actor},
            )
            assert r_act.status_code == 403

            r_shd = client.post(
                "/api/configs/main/shadow",
                json={"version": 1, "actor": malicious_actor},
            )
            assert r_shd.status_code == 403

            r_rel = client.post(
                f"/api/graph/relations/{rel.relation_id}/review",
                json={"decision": "approve", "actor": malicious_actor, "target_tier": "A"},
            )
            assert r_rel.status_code == 403

        app.dependency_overrides.clear()
    engine.dispose()


def test_production_mode_requires_admin_token(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FCOS_ENV", "production")
    monkeypatch.delenv("FCOS_ADMIN_TOKEN", raising=False)

    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)

    with factory() as db:
        cfg_svc = ConfigService(db)
        raw = yaml.safe_load(DEFAULT_YAML.read_text(encoding="utf-8"))
        cfg_svc.create_draft("main", raw, created_by="admin")
        db.commit()

        app = create_app()

        def _override() -> Iterator[Session]:
            yield db

        app.dependency_overrides[get_db] = _override
        with TestClient(app) as client:
            # 生产环境未设置 FCOS_ADMIN_TOKEN 时，即便本机回环 + admin 也必须被 403 拦截
            resp = client.post(
                "/api/configs/main/activate",
                json={"version": 1, "actor": "admin"},
            )
            assert resp.status_code == 403

            # 设置 FCOS_ADMIN_TOKEN 后：无令牌 401，正确令牌 200
            monkeypatch.setenv("FCOS_ADMIN_TOKEN", "prod-super-secret-token")
            resp_no_tok = client.post(
                "/api/configs/main/activate",
                json={"version": 1, "actor": "admin"},
            )
            assert resp_no_tok.status_code == 401

            resp_ok = client.post(
                "/api/configs/main/activate",
                json={"version": 1, "actor": "admin"},
                headers={"Authorization": "Bearer prod-super-secret-token"},
            )
            assert resp_ok.status_code == 200
            assert resp_ok.json()["status"] == "active"

        app.dependency_overrides.clear()
    engine.dispose()


# ---------------------------------------------------------------------------
# 2. 全新空库 Alembic upgrade head 完整建表验证
# ---------------------------------------------------------------------------


def test_alembic_upgrade_head_on_brand_new_empty_db(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.settings import settings

    db_file = tmp_path / "fresh_fcos.db"
    db_url = f"sqlite:///{db_file.as_posix()}"
    monkeypatch.setattr(settings, "database_url", db_url)

    cfg = AlembicConfig(str(ALEMBIC_INI))
    cfg.set_main_option("script_location", str(REPO_ROOT / "migrations"))
    alembic_command.upgrade(cfg, "head")

    engine = create_engine(db_url, future=True)
    insp = inspect(engine)
    tables = set(insp.get_table_names())
    # 33 张业务表 + alembic_version
    assert len(tables - {"alembic_version"}) == 33
    pred_cols = {c["name"] for c in insp.get_columns("predictions")}
    assert "feature_snapshot_json" in pred_cols
    assert "shadow_outputs_json" in pred_cols
    engine.dispose()


# ---------------------------------------------------------------------------
# 3. 真实 Anthropic & OpenAI HTTP Provider（MockTransport 端到端校验 + 脱敏）
# ---------------------------------------------------------------------------


class _SampleOutput(BaseModel):
    summary: str
    score: int


def test_anthropic_http_provider_three_block_cache_and_router_integration() -> None:
    captured_payload: dict[str, object] = {}

    def _handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/v1/messages"
        assert request.headers["x-api-key"] == "sk-ant-test-key-1234567890"
        assert request.headers["anthropic-version"] == "2023-06-01"
        body = json.loads(request.content.decode("utf-8"))
        captured_payload.update(body)
        return httpx.Response(
            200,
            json={
                "model": "claude-sonnet-4-5",
                "stop_reason": "end_turn",
                "content": [
                    {
                        "type": "text",
                        "text": '```json\n{"summary": "CoWoS tight", "score": 88}\n```',
                    }
                ],
                "usage": {
                    "input_tokens": 200,
                    "cache_read_input_tokens": 1200,
                    "output_tokens": 40,
                },
            },
        )

    provider = AnthropicLLMProvider(
        api_key="sk-ant-test-key-1234567890",
        transport=httpx.MockTransport(_handler),
    )
    router = ModelRouter(default_provider=provider)
    routed = router.generate(
        run_id="run-http-1",
        task_type="pricing_explain",
        static_system_prompt="You are FCOS analyst.",
        semi_static_context="Universe: NVDA, TSM",
        dynamic_user_input="Analyze TSMC event.",
        response_schema=_SampleOutput,
    )

    assert routed.response.parsed_output == {"summary": "CoWoS tight", "score": 88}
    assert routed.response.cached_input_tokens == 1200
    assert routed.response.input_tokens == 1400
    assert routed.response.cost_usd > 0.0

    # 验证三段式 Prompt Caching 标记已发送
    sys_blocks = captured_payload["system"]
    assert isinstance(sys_blocks, list)
    assert sys_blocks[0]["cache_control"] == {"type": "ephemeral"}
    msgs = captured_payload["messages"]
    assert isinstance(msgs, list)
    assert msgs[0]["content"][0]["cache_control"] == {"type": "ephemeral"}


def test_openai_http_provider_and_secret_redaction_on_error() -> None:
    def _ok_handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/v1/chat/completions"
        assert request.headers["authorization"] == "Bearer sk-proj-testkey1234567890"
        body = json.loads(request.content.decode("utf-8"))
        assert body["response_format"] == {"type": "json_object"}
        return httpx.Response(
            200,
            json={
                "model": "gpt-4o",
                "choices": [
                    {
                        "message": {"content": '{"summary": "HBM4 ramp", "score": 91}'},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {
                    "prompt_tokens": 500,
                    "prompt_tokens_details": {"cached_tokens": 300},
                    "completion_tokens": 35,
                },
            },
        )

    ok_provider = OpenAILLMProvider(
        api_key="sk-proj-testkey1234567890",
        transport=httpx.MockTransport(_ok_handler),
    )
    resp = ok_provider.generate_structured(
        static_system_prompt="System",
        semi_static_context="Context",
        dynamic_user_input="Event",
        response_schema=_SampleOutput,
        model_id="gpt-4o",
    )
    assert resp.parsed_output == {"summary": "HBM4 ramp", "score": 91}
    assert resp.cached_input_tokens == 300

    # 验证上游 401 回显密钥时被强制脱敏
    def _err_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            401,
            text="Invalid key sk-ant-leakedsecret987654321 and Bearer tok_secret_xyz",
        )

    bad_provider = AnthropicLLMProvider(
        api_key="sk-ant-leakedsecret987654321",
        transport=httpx.MockTransport(_err_handler),
    )
    with pytest.raises(LLMProviderHTTPError) as exc_info:
        bad_provider.generate_structured(
            static_system_prompt="Sys",
            semi_static_context="",
            dynamic_user_input="In",
            response_schema=_SampleOutput,
            model_id="claude-sonnet-4-5",
        )
    msg = str(exc_info.value)
    assert "sk-ant-leakedsecret987654321" not in msg
    assert "tok_secret_xyz" not in msg
    assert "[REDACTED:" in msg


# ---------------------------------------------------------------------------
# 4. Worker 守护消费与 CLI 盘前幂等入队全链路测试
# ---------------------------------------------------------------------------


def test_worker_enqueue_and_run_once_end_to_end(tmp_path: Path) -> None:
    db_file = tmp_path / "fcos_worker.db"
    db_url = f"sqlite:///{db_file.as_posix()}"
    engine = create_engine(db_url, future=True)
    Base.metadata.create_all(engine)

    runner = CliRunner()
    # 1. 首次入队 2 个盘前任务
    res_enq1 = runner.invoke(
        cli_app,
        ["worker", "enqueue-premarket", "--force", "--db-url", db_url],
    )
    assert res_enq1.exit_code == 0
    enq1 = json.loads(res_enq1.output)
    assert len(enq1["enqueued_jobs"]) == 2
    assert len(enq1["deduplicated_jobs"]) == 0

    # 2. 再次入队应 100% 幂等去重
    res_enq2 = runner.invoke(
        cli_app,
        ["worker", "enqueue-premarket", "--force", "--db-url", db_url],
    )
    assert res_enq2.exit_code == 0
    enq2 = json.loads(res_enq2.output)
    assert len(enq2["enqueued_jobs"]) == 0
    assert len(enq2["deduplicated_jobs"]) == 2

    # 3. 通过 CLI 运行一次 Worker 消费所有排队任务
    res_run = runner.invoke(cli_app, ["worker", "run", "--once", "--db-url", db_url])
    assert res_run.exit_code == 0
    summary = json.loads(res_run.output)
    assert summary["processed_count"] == 2
    assert summary["succeeded_count"] == 2
    assert summary["failed_count"] == 0

    # 4. 验证未知 job_type 优雅失败重试而不崩溃
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    with factory() as db:
        enqueue_idempotent_job(
            db,
            job_type="unknown_job_type",
            idempotency_key="bad-1",
            max_attempts=1,
        )
        db.commit()
        w_sum = WorkerRunner(worker_id="w-test").run_once(db)
        assert w_sum.processed_count == 1
        assert w_sum.failed_count == 1
        row = db.scalar(select(JobRun).where(JobRun.idempotency_key == "bad-1"))
        assert row is not None
        assert row.status == "permanent_failed"

    engine.dispose()


def test_host_guard_blocks_dns_rebinding() -> None:
    """校验 Host 头白名单中间件可拦截非本机回环 Host（防御 DNS Rebinding）。"""
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)

    with factory() as db:
        app = create_app()

        def _override() -> Iterator[Session]:
            yield db

        app.dependency_overrides[get_db] = _override
        with TestClient(app) as client:
            r_bad = client.get("/api/health", headers={"Host": "evil.attacker.com:8000"})
            assert r_bad.status_code == 403
            r_ok = client.get("/api/health", headers={"Host": "127.0.0.1:8000"})
            assert r_ok.status_code == 200
        app.dependency_overrides.clear()
    engine.dispose()
