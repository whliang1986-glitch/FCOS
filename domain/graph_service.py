"""Phase E-01: SCIIE 图谱关系版本化、双时间有效期与 A-X 证据等级治理服务。

核心约束：
1. 支持 `Relation` 与 `RelationVersion` 的双时间有效期：
   - 事实有效区间：`valid_from`（映射 `effective_at`）与 `valid_to`
   - 系统获知区间：`observed_from`（映射 `observed_at`）与 `observed_to`
2. 支持 `A / B / C / D / X` 五级证据等级管理与版本追溯。
3. 硬规则：严禁模型输出的 `C / D` 候选关系未经人工确认直接晋升为 `A / B` 正式关系；
   必须经 `approve_relation` 并记录真实人工 `actor` 与不可变 `AuditLog`。
"""

from __future__ import annotations

from collections.abc import Collection
from datetime import UTC, datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from domain.models.governance import AuditLog
from domain.models.intelligence import Relation, RelationVersion

EvidenceTier = Literal["A", "B", "C", "D", "X"]
RelationOrigin = Literal["human", "seed", "model"]
ApprovalStatus = Literal["approved", "pending_review", "falsified"]

VALID_TIERS: frozenset[str] = frozenset({"A", "B", "C", "D", "X"})
OFFICIAL_TIERS: frozenset[str] = frozenset({"A", "B"})
CANDIDATE_TIERS: frozenset[str] = frozenset({"C", "D"})

_NON_HUMAN_ACTORS: frozenset[str] = frozenset(
    {
        "",
        "system",
        "model",
        "llm",
        "auto",
        "pipeline",
        "sonnet",
        "haiku",
        "opus",
        "bot",
    }
)


class GraphServiceError(Exception):
    """图谱服务基础异常。"""


class RelationNotFoundError(GraphServiceError):
    """请求的关系或版本不存在。"""


class RelationAlreadyExistsError(GraphServiceError):
    """同一 (source_entity_id, target_entity_id, relation_type) 已存在关系。"""


class RelationGovernanceError(GraphServiceError):
    """违反 A-X 证据等级与人工确认治理规则。"""


class RelationValidationError(GraphServiceError):
    """双时间区间或参数校验失败。"""


class RelationVersionSnapshot(BaseModel):
    """关系版本快照（含双时间区间与治理元数据）。"""

    model_config = ConfigDict(extra="forbid")

    relation_id: int
    version_id: int
    version: int
    source_entity_id: int
    target_entity_id: int
    relation_type: str
    is_active: bool
    weight: float
    confidence: float
    evidence_tier: EvidenceTier
    claim_id: int | None = None
    published_at: datetime | None = None
    valid_from: datetime
    valid_to: datetime | None = None
    observed_from: datetime
    observed_to: datetime | None = None
    origin: RelationOrigin = "human"
    approval_status: ApprovalStatus = "approved"
    created_by: str = "system"
    approved_by: str | None = None
    approved_at: datetime | None = None
    attributes: dict[str, Any] = Field(default_factory=dict)


def _to_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _parse_optional_dt(value: Any) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return _to_utc(value)
    if isinstance(value, str):
        return _to_utc(datetime.fromisoformat(value))
    raise RelationValidationError(f"Invalid datetime value in attributes_json: {value!r}")


def _is_non_human_actor(actor: str) -> bool:
    normalized = actor.strip().lower()
    if normalized in _NON_HUMAN_ACTORS:
        return True
    return any(normalized.startswith(prefix) for prefix in ("model:", "llm:", "pipeline:", "bot:"))


def _validate_interval(
    start: datetime,
    end: datetime | None,
    *,
    label: str,
) -> None:
    if end is not None and end <= start:
        raise RelationValidationError(
            f"{label}_to ({end.isoformat()}) must be strictly after "
            f"{label}_from ({start.isoformat()})"
        )


def _validate_tier(tier: str) -> EvidenceTier:
    if tier not in VALID_TIERS:
        raise RelationValidationError(
            f"Unsupported evidence_tier {tier!r}; expected one of {sorted(VALID_TIERS)}"
        )
    return tier  # type: ignore[return-value]


def _default_approval_status(tier: EvidenceTier, origin: RelationOrigin) -> ApprovalStatus:
    if tier == "X":
        return "falsified"
    if tier in CANDIDATE_TIERS or origin == "model":
        return "pending_review"
    return "approved"


def _to_snapshot(relation: Relation, ver: RelationVersion) -> RelationVersionSnapshot:
    attrs = dict(ver.attributes_json or {})
    valid_from = _parse_optional_dt(attrs.get("valid_from")) or _to_utc(ver.effective_at)
    valid_to = _parse_optional_dt(attrs.get("valid_to"))
    observed_from = _parse_optional_dt(attrs.get("observed_from")) or _to_utc(ver.observed_at)
    observed_to = _parse_optional_dt(attrs.get("observed_to"))
    approved_at = _parse_optional_dt(attrs.get("approved_at"))

    origin_raw = attrs.get("origin", "human")
    origin: RelationOrigin = (
        origin_raw if origin_raw in {"human", "seed", "model"} else "human"
    )
    tier = _validate_tier(ver.evidence_tier)
    status_raw = attrs.get("approval_status")
    approval_status: ApprovalStatus = (
        status_raw
        if status_raw in {"approved", "pending_review", "falsified"}
        else _default_approval_status(tier, origin)
    )

    reserved_keys = {
        "valid_from",
        "valid_to",
        "observed_from",
        "observed_to",
        "origin",
        "approval_status",
        "created_by",
        "approved_by",
        "approved_at",
        "review_note",
    }
    custom_attrs = {k: v for k, v in attrs.items() if k not in reserved_keys}

    return RelationVersionSnapshot(
        relation_id=relation.id,
        version_id=ver.id,
        version=ver.version,
        source_entity_id=relation.source_entity_id,
        target_entity_id=relation.target_entity_id,
        relation_type=relation.relation_type,
        is_active=relation.is_active,
        weight=ver.weight,
        confidence=ver.confidence,
        evidence_tier=tier,
        claim_id=ver.claim_id,
        published_at=_to_utc(ver.published_at) if ver.published_at is not None else None,
        valid_from=valid_from,
        valid_to=valid_to,
        observed_from=observed_from,
        observed_to=observed_to,
        origin=origin,
        approval_status=approval_status,
        created_by=str(attrs.get("created_by", "system")),
        approved_by=attrs.get("approved_by"),
        approved_at=approved_at,
        attributes=custom_attrs,
    )


def _is_active_in_interval(
    snap: RelationVersionSnapshot,
    *,
    valid_at: datetime | None,
    observed_at: datetime | None,
) -> bool:
    if valid_at is not None:
        v_at = _to_utc(valid_at)
        if v_at < snap.valid_from:
            return False
        if snap.valid_to is not None and v_at >= snap.valid_to:
            return False
    if observed_at is not None:
        o_at = _to_utc(observed_at)
        if o_at < snap.observed_from:
            return False
        if snap.observed_to is not None and o_at >= snap.observed_to:
            return False
    return True


class GraphService:
    """SCIIE 关系图谱服务：双时间版本管理、A-X 证据等级与人工审核审计。"""

    def __init__(self, session: Session) -> None:
        self._session = session

    def create_relation(
        self,
        *,
        source_entity_id: int,
        target_entity_id: int,
        relation_type: str,
        evidence_tier: EvidenceTier,
        weight: float = 1.0,
        confidence: float = 0.5,
        valid_from: datetime | None = None,
        valid_to: datetime | None = None,
        observed_from: datetime | None = None,
        observed_to: datetime | None = None,
        published_at: datetime | None = None,
        claim_id: int | None = None,
        origin: RelationOrigin = "human",
        actor: str = "system",
        attributes: dict[str, Any] | None = None,
        reason: str | None = None,
    ) -> RelationVersionSnapshot:
        """创建新关系及其 v1 版本快照。

        硬规则：模型输出（`origin="model"` 或非人工 actor）严禁直接创建 `A/B` 正式关系。
        """
        tier = _validate_tier(evidence_tier)
        if not (0.0 <= confidence <= 1.0):
            raise RelationValidationError("confidence must be within [0.0, 1.0]")

        if (
            (origin == "model" or _is_non_human_actor(actor))
            and tier in OFFICIAL_TIERS
            and origin != "seed"
        ):
            raise RelationGovernanceError(
                "Model or automated outputs cannot directly create A/B official relations; "
                "must enter as C/D candidate and pass approve_relation."
            )

        existing = self._session.scalar(
            select(Relation).where(
                Relation.source_entity_id == source_entity_id,
                Relation.target_entity_id == target_entity_id,
                Relation.relation_type == relation_type,
            )
        )
        if existing is not None:
            raise RelationAlreadyExistsError(
                f"Relation ({source_entity_id}, {target_entity_id}, {relation_type}) already exists"
            )

        obs_from = _to_utc(observed_from or datetime.now(UTC))
        obs_to = _to_utc(observed_to) if observed_to is not None else None
        val_from = _to_utc(valid_from or obs_from)
        val_to = _to_utc(valid_to) if valid_to is not None else None
        pub_at = _to_utc(published_at) if published_at is not None else None

        _validate_interval(val_from, val_to, label="valid")
        _validate_interval(obs_from, obs_to, label="observed")

        approval_status = _default_approval_status(tier, origin)
        approved_by = actor if approval_status == "approved" else None
        approved_at = obs_from.isoformat() if approval_status == "approved" else None

        relation = Relation(
            source_entity_id=source_entity_id,
            target_entity_id=target_entity_id,
            relation_type=relation_type,
            current_version=1,
            is_active=(tier != "X"),
        )
        self._session.add(relation)
        self._session.flush()

        attrs: dict[str, Any] = dict(attributes or {})
        attrs.update(
            {
                "valid_from": val_from.isoformat(),
                "valid_to": val_to.isoformat() if val_to is not None else None,
                "observed_from": obs_from.isoformat(),
                "observed_to": obs_to.isoformat() if obs_to is not None else None,
                "origin": origin,
                "approval_status": approval_status,
                "created_by": actor,
                "approved_by": approved_by,
                "approved_at": approved_at,
                "review_note": reason,
            }
        )

        ver = RelationVersion(
            relation_id=relation.id,
            version=1,
            weight=weight,
            confidence=confidence,
            evidence_tier=tier,
            claim_id=claim_id,
            published_at=pub_at,
            effective_at=val_from,
            observed_at=obs_from,
            attributes_json=attrs,
        )
        self._session.add(ver)
        self._session.flush()

        self._record_audit(
            action="create_relation",
            actor=actor,
            target_ref=f"relation:{relation.id}:v1",
            details={
                "relation_id": relation.id,
                "version": 1,
                "source_entity_id": source_entity_id,
                "target_entity_id": target_entity_id,
                "relation_type": relation_type,
                "evidence_tier": tier,
                "origin": origin,
                "approval_status": approval_status,
                "reason": reason,
            },
            created_at=obs_from,
        )
        self._session.flush()
        return _to_snapshot(relation, ver)

    def add_relation_version(
        self,
        relation_id: int,
        *,
        evidence_tier: EvidenceTier | None = None,
        weight: float | None = None,
        confidence: float | None = None,
        valid_from: datetime | None = None,
        valid_to: datetime | None = None,
        observed_from: datetime | None = None,
        observed_to: datetime | None = None,
        published_at: datetime | None = None,
        claim_id: int | None = None,
        origin: RelationOrigin = "human",
        actor: str = "system",
        attributes: dict[str, Any] | None = None,
        reason: str | None = None,
    ) -> RelationVersionSnapshot:
        """追加新版本快照（关闭上一版本的 `observed_to`）。

        硬规则：严禁将当前处于 `C/D`（或 `pending_review`）的候选关系通过本方法直接晋升为 `A/B`，
        必须调用 `approve_relation`。
        """
        relation, prev_ver = self._get_relation_and_latest_version(relation_id)
        prev_snap = _to_snapshot(relation, prev_ver)

        new_tier = (
            _validate_tier(evidence_tier)
            if evidence_tier is not None
            else prev_snap.evidence_tier
        )
        new_weight = weight if weight is not None else prev_snap.weight
        new_confidence = confidence if confidence is not None else prev_snap.confidence
        if not (0.0 <= new_confidence <= 1.0):
            raise RelationValidationError("confidence must be within [0.0, 1.0]")

        # 硬规则校验 1：禁止未确认的 C/D 候选关系直接晋升为 A/B
        if (
            prev_snap.evidence_tier in CANDIDATE_TIERS
            or prev_snap.approval_status == "pending_review"
        ) and new_tier in OFFICIAL_TIERS:
            raise RelationGovernanceError(
                f"Relation {relation_id} is a {prev_snap.evidence_tier} candidate "
                f"(status={prev_snap.approval_status}) and cannot be promoted to {new_tier} "
                "without human approval via approve_relation()."
            )

        # 硬规则校验 2：模型或自动化 actor 严禁直接输出 A/B
        if (origin == "model" or _is_non_human_actor(actor)) and new_tier in OFFICIAL_TIERS:
            raise RelationGovernanceError(
                "Model or automated outputs cannot assign A/B tier directly; "
                "must use approve_relation() with a human actor."
            )

        obs_from = _to_utc(observed_from or datetime.now(UTC))
        obs_to = _to_utc(observed_to) if observed_to is not None else None
        val_from = _to_utc(valid_from) if valid_from is not None else prev_snap.valid_from
        val_to = _to_utc(valid_to) if valid_to is not None else prev_snap.valid_to
        pub_at = (
            _to_utc(published_at)
            if published_at is not None
            else prev_snap.published_at
        )

        _validate_interval(val_from, val_to, label="valid")
        _validate_interval(obs_from, obs_to, label="observed")

        self._close_observed_interval(prev_ver, obs_from)

        next_version = relation.current_version + 1
        relation.current_version = next_version
        relation.is_active = new_tier != "X"

        approval_status = (
            "falsified"
            if new_tier == "X"
            else (
                "pending_review"
                if new_tier in CANDIDATE_TIERS or origin == "model"
                else prev_snap.approval_status
            )
        )

        merged_custom = dict(prev_snap.attributes)
        if attributes:
            merged_custom.update(attributes)

        attrs: dict[str, Any] = {
            **merged_custom,
            "valid_from": val_from.isoformat(),
            "valid_to": val_to.isoformat() if val_to is not None else None,
            "observed_from": obs_from.isoformat(),
            "observed_to": obs_to.isoformat() if obs_to is not None else None,
            "origin": origin,
            "approval_status": approval_status,
            "created_by": actor,
            "approved_by": prev_snap.approved_by if approval_status == "approved" else None,
            "approved_at": (
                prev_snap.approved_at.isoformat()
                if approval_status == "approved" and prev_snap.approved_at is not None
                else None
            ),
            "review_note": reason,
        }

        new_ver = RelationVersion(
            relation_id=relation.id,
            version=next_version,
            weight=new_weight,
            confidence=new_confidence,
            evidence_tier=new_tier,
            claim_id=claim_id if claim_id is not None else prev_ver.claim_id,
            published_at=pub_at,
            effective_at=val_from,
            observed_at=obs_from,
            attributes_json=attrs,
        )
        self._session.add(new_ver)
        self._session.flush()

        self._record_audit(
            action="update_relation_version",
            actor=actor,
            target_ref=f"relation:{relation.id}:v{next_version}",
            details={
                "relation_id": relation.id,
                "version": next_version,
                "from_tier": prev_snap.evidence_tier,
                "to_tier": new_tier,
                "origin": origin,
                "approval_status": approval_status,
                "reason": reason,
            },
            created_at=obs_from,
        )
        self._session.flush()
        return _to_snapshot(relation, new_ver)

    def approve_relation(
        self,
        relation_id: int,
        *,
        target_tier: Literal["A", "B"] = "B",
        actor: str,
        observed_from: datetime | None = None,
        valid_from: datetime | None = None,
        valid_to: datetime | None = None,
        weight: float | None = None,
        confidence: float | None = None,
        reason: str | None = None,
    ) -> RelationVersionSnapshot:
        """人工审核确认候选关系，将其晋升为 A 或 B 正式关系，并写入 AuditLog。"""
        if target_tier not in OFFICIAL_TIERS:
            raise RelationValidationError(
                f"approve_relation target_tier must be 'A' or 'B', got {target_tier!r}"
            )
        if _is_non_human_actor(actor):
            raise RelationGovernanceError(
                f"approve_relation requires a human reviewer actor, got {actor!r}"
            )

        relation, prev_ver = self._get_relation_and_latest_version(relation_id)
        prev_snap = _to_snapshot(relation, prev_ver)
        if prev_snap.evidence_tier == "X":
            raise RelationGovernanceError(
                f"Relation {relation_id} is falsified (tier X) and cannot be approved directly."
            )

        obs_from = _to_utc(observed_from or datetime.now(UTC))
        val_from = _to_utc(valid_from) if valid_from is not None else prev_snap.valid_from
        val_to = _to_utc(valid_to) if valid_to is not None else prev_snap.valid_to
        _validate_interval(val_from, val_to, label="valid")

        new_weight = weight if weight is not None else prev_snap.weight
        new_confidence = confidence if confidence is not None else prev_snap.confidence
        if not (0.0 <= new_confidence <= 1.0):
            raise RelationValidationError("confidence must be within [0.0, 1.0]")

        self._close_observed_interval(prev_ver, obs_from)

        next_version = relation.current_version + 1
        relation.current_version = next_version
        relation.is_active = True

        attrs: dict[str, Any] = {
            **prev_snap.attributes,
            "valid_from": val_from.isoformat(),
            "valid_to": val_to.isoformat() if val_to is not None else None,
            "observed_from": obs_from.isoformat(),
            "observed_to": None,
            "origin": prev_snap.origin,
            "approval_status": "approved",
            "created_by": prev_snap.created_by,
            "approved_by": actor,
            "approved_at": obs_from.isoformat(),
            "review_note": reason,
        }

        new_ver = RelationVersion(
            relation_id=relation.id,
            version=next_version,
            weight=new_weight,
            confidence=new_confidence,
            evidence_tier=target_tier,
            claim_id=prev_ver.claim_id,
            published_at=prev_ver.published_at,
            effective_at=val_from,
            observed_at=obs_from,
            attributes_json=attrs,
        )
        self._session.add(new_ver)
        self._session.flush()

        self._record_audit(
            action="approve_relation",
            actor=actor,
            target_ref=f"relation:{relation.id}:v{next_version}",
            details={
                "relation_id": relation.id,
                "version": next_version,
                "previous_version": prev_snap.version,
                "from_tier": prev_snap.evidence_tier,
                "to_tier": target_tier,
                "previous_status": prev_snap.approval_status,
                "reason": reason,
            },
            created_at=obs_from,
        )
        self._session.flush()
        return _to_snapshot(relation, new_ver)

    def falsify_relation(
        self,
        relation_id: int,
        *,
        actor: str,
        observed_from: datetime | None = None,
        valid_to: datetime | None = None,
        reason: str | None = None,
    ) -> RelationVersionSnapshot:
        """将关系标记为 X（已证伪/失效），停用主表并记录 AuditLog。"""
        if not actor.strip():
            raise RelationGovernanceError("falsify_relation requires a non-empty actor")

        relation, prev_ver = self._get_relation_and_latest_version(relation_id)
        prev_snap = _to_snapshot(relation, prev_ver)

        obs_from = _to_utc(observed_from or datetime.now(UTC))
        val_to = _to_utc(valid_to) if valid_to is not None else prev_snap.valid_to
        _validate_interval(prev_snap.valid_from, val_to, label="valid")

        self._close_observed_interval(prev_ver, obs_from)

        next_version = relation.current_version + 1
        relation.current_version = next_version
        relation.is_active = False

        attrs: dict[str, Any] = {
            **prev_snap.attributes,
            "valid_from": prev_snap.valid_from.isoformat(),
            "valid_to": val_to.isoformat() if val_to is not None else None,
            "observed_from": obs_from.isoformat(),
            "observed_to": None,
            "origin": prev_snap.origin,
            "approval_status": "falsified",
            "created_by": actor,
            "approved_by": prev_snap.approved_by,
            "approved_at": (
                prev_snap.approved_at.isoformat() if prev_snap.approved_at is not None else None
            ),
            "review_note": reason,
        }

        new_ver = RelationVersion(
            relation_id=relation.id,
            version=next_version,
            weight=prev_snap.weight,
            confidence=prev_snap.confidence,
            evidence_tier="X",
            claim_id=prev_ver.claim_id,
            published_at=prev_ver.published_at,
            effective_at=prev_snap.valid_from,
            observed_at=obs_from,
            attributes_json=attrs,
        )
        self._session.add(new_ver)
        self._session.flush()

        self._record_audit(
            action="falsify_relation",
            actor=actor,
            target_ref=f"relation:{relation.id}:v{next_version}",
            details={
                "relation_id": relation.id,
                "version": next_version,
                "from_tier": prev_snap.evidence_tier,
                "to_tier": "X",
                "reason": reason,
            },
            created_at=obs_from,
        )
        self._session.flush()
        return _to_snapshot(relation, new_ver)

    def get_relation_at(
        self,
        relation_id: int,
        *,
        valid_at: datetime,
        observed_at: datetime,
        include_falsified: bool = False,
    ) -> RelationVersionSnapshot | None:
        """按双时间点 (valid_at, observed_at) 追溯关系在当时认知下的有效版本。"""
        relation = self._session.get(Relation, relation_id)
        if relation is None:
            raise RelationNotFoundError(f"Relation {relation_id} not found")

        versions = list(
            self._session.scalars(
                select(RelationVersion)
                .where(RelationVersion.relation_id == relation_id)
                .order_by(RelationVersion.version.desc())
            ).all()
        )
        for ver in versions:
            snap = _to_snapshot(relation, ver)
            if not include_falsified and snap.evidence_tier == "X":
                continue
            if _is_active_in_interval(snap, valid_at=valid_at, observed_at=observed_at):
                return snap
        return None

    def query_relations(
        self,
        *,
        source_entity_id: int | None = None,
        target_entity_id: int | None = None,
        relation_type: str | None = None,
        valid_at: datetime | None = None,
        observed_at: datetime | None = None,
        tiers: Collection[EvidenceTier] | None = None,
        include_falsified: bool = False,
    ) -> list[RelationVersionSnapshot]:
        """按实体、关系类型、证据等级与双时间切面查询关系快照。"""
        stmt = select(Relation).order_by(Relation.id.asc())
        if source_entity_id is not None:
            stmt = stmt.where(Relation.source_entity_id == source_entity_id)
        if target_entity_id is not None:
            stmt = stmt.where(Relation.target_entity_id == target_entity_id)
        if relation_type is not None:
            stmt = stmt.where(Relation.relation_type == relation_type)

        relations = list(self._session.scalars(stmt).all())
        allowed_tiers = set(tiers) if tiers is not None else None
        results: list[RelationVersionSnapshot] = []

        for rel in relations:
            versions = list(
                self._session.scalars(
                    select(RelationVersion)
                    .where(RelationVersion.relation_id == rel.id)
                    .order_by(RelationVersion.version.desc())
                ).all()
            )
            matched: RelationVersionSnapshot | None = None
            if valid_at is None and observed_at is None:
                if versions:
                    matched = _to_snapshot(rel, versions[0])
            else:
                for ver in versions:
                    snap = _to_snapshot(rel, ver)
                    if _is_active_in_interval(snap, valid_at=valid_at, observed_at=observed_at):
                        matched = snap
                        break

            if matched is None:
                continue
            if not include_falsified and matched.evidence_tier == "X":
                continue
            if allowed_tiers is not None and matched.evidence_tier not in allowed_tiers:
                continue
            results.append(matched)

        return results

    def list_versions(self, relation_id: int) -> list[RelationVersionSnapshot]:
        """按版本号升序列出某关系的所有历史版本。"""
        relation = self._session.get(Relation, relation_id)
        if relation is None:
            raise RelationNotFoundError(f"Relation {relation_id} not found")
        versions = list(
            self._session.scalars(
                select(RelationVersion)
                .where(RelationVersion.relation_id == relation_id)
                .order_by(RelationVersion.version.asc())
            ).all()
        )
        return [_to_snapshot(relation, ver) for ver in versions]

    def list_audit_logs(self, relation_id: int | None = None) -> list[AuditLog]:
        """按时间/ID 升序列出图谱治理审计日志。"""
        stmt = (
            select(AuditLog)
            .where(AuditLog.category == "graph")
            .order_by(AuditLog.id.asc())
        )
        rows = list(self._session.scalars(stmt).all())
        if relation_id is None:
            return rows
        prefix = f"relation:{relation_id}:"
        return [row for row in rows if (row.target_ref or "").startswith(prefix)]

    def _get_relation_and_latest_version(
        self, relation_id: int
    ) -> tuple[Relation, RelationVersion]:
        relation = self._session.get(Relation, relation_id)
        if relation is None:
            raise RelationNotFoundError(f"Relation {relation_id} not found")
        ver = self._session.scalar(
            select(RelationVersion)
            .where(
                RelationVersion.relation_id == relation_id,
                RelationVersion.version == relation.current_version,
            )
        )
        if ver is None:
            raise RelationNotFoundError(
                f"Relation {relation_id} missing version {relation.current_version}"
            )
        return relation, ver

    @staticmethod
    def _close_observed_interval(prev_ver: RelationVersion, observed_to: datetime) -> None:
        attrs = dict(prev_ver.attributes_json or {})
        if attrs.get("observed_to") is None:
            prev_obs_from = _parse_optional_dt(attrs.get("observed_from")) or _to_utc(
                prev_ver.observed_at
            )
            if observed_to < prev_obs_from:
                raise RelationValidationError(
                    f"New observed_from ({observed_to.isoformat()}) cannot precede "
                    f"previous version observed_from ({prev_obs_from.isoformat()})"
                )
            attrs["observed_to"] = observed_to.isoformat()
            prev_ver.attributes_json = attrs

    def _record_audit(
        self,
        *,
        action: str,
        actor: str,
        target_ref: str,
        details: dict[str, Any],
        created_at: datetime,
    ) -> None:
        self._session.add(
            AuditLog(
                category="graph",
                action=action,
                actor=actor,
                target_ref=target_ref,
                details=details,
                created_at=created_at,
            )
        )
