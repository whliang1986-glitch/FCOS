"""Phase E-02: T1 核心产业链种子图导入器与关系审核队列操作。"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

import yaml
from sqlalchemy import select
from sqlalchemy.orm import Session

from domain.models.governance import AuditLog
from domain.models.intelligence import Relation, RelationVersion
from domain.models.universe import Entity, Security

DEFAULT_GRAPH_SEED_PATH = (
    Path(__file__).resolve().parent.parent / "docs" / "universe" / "seed_graph_t1.yaml"
)

ALLOWED_EVIDENCE_TIERS = frozenset({"A", "B", "C", "D", "X"})
SEED_EVIDENCE_TIERS = frozenset({"A", "B"})
APPROVABLE_TIERS = frozenset({"A", "B", "C"})


@dataclass(frozen=True)
class GraphSeedImportResult:
    """种子图幂等导入结果统计。"""

    relations_created: int
    relations_updated: int
    relations_unchanged: int
    versions_created: int
    total_seed_relations: int


@dataclass(frozen=True)
class PendingRelationItem:
    """待审核队列中的候选关系条目。"""

    relation_id: int
    version: int
    source_entity_id: int
    source_ticker: str | None
    source_name: str
    target_entity_id: int
    target_ticker: str | None
    target_name: str
    relation_type: str
    evidence_tier: str
    weight: float
    confidence: float
    mechanism: str | None
    source_ref: str | None
    observed_at: datetime
    review_status: str


@dataclass(frozen=True)
class ReviewDecisionResult:
    """关系审核（approve/reject）操作结果。"""

    relation_id: int
    new_version: int
    previous_tier: str
    new_tier: str
    review_status: str
    is_active: bool


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _parse_datetime(value: Any, *, fallback: datetime) -> datetime:
    if value is None:
        return fallback
    if isinstance(value, datetime):
        return _ensure_utc(value)
    if isinstance(value, str):
        text = value.strip()
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        return _ensure_utc(datetime.fromisoformat(text))
    raise ValueError(f"Unsupported datetime value: {value!r}")


def _load_seed_yaml(path: str | Path) -> dict[str, Any]:
    raw = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"Expected YAML mapping in {path}")
    return raw


def _build_ticker_entity_map(session: Session) -> dict[str, int]:
    rows = session.execute(select(Security.ticker, Security.entity_id)).all()
    mapping: dict[str, int] = {}
    for ticker, entity_id in rows:
        mapping.setdefault(str(ticker).upper(), int(entity_id))
    return mapping


def _build_entity_ticker_map(session: Session) -> dict[int, str]:
    rows = session.execute(
        select(Security.entity_id, Security.ticker).order_by(Security.id.asc())
    ).all()
    mapping: dict[int, str] = {}
    for entity_id, ticker in rows:
        mapping.setdefault(int(entity_id), str(ticker))
    return mapping


def _build_seed_attributes(entry: dict[str, Any], observed_at: datetime) -> dict[str, Any]:
    return {
        "review_status": "approved",
        "is_seed": True,
        "source_ticker": str(entry["source_ticker"]).upper(),
        "target_ticker": str(entry["target_ticker"]).upper(),
        "direction": str(entry.get("direction", "upstream_to_downstream")),
        "mechanism": str(entry.get("mechanism", "")),
        "bottleneck_factor": float(entry.get("bottleneck_factor", 0.5)),
        "lag_days": int(entry.get("lag_days", 30)),
        "source_ref": str(entry.get("source_ref", "")),
        "observed_from": observed_at.isoformat(),
    }


def _version_matches_seed(
    current: RelationVersion,
    *,
    weight: float,
    confidence: float,
    evidence_tier: str,
    observed_at: datetime,
    effective_at: datetime,
    attributes: dict[str, Any],
) -> bool:
    if abs(float(current.weight) - weight) > 1e-9:
        return False
    if abs(float(current.confidence) - confidence) > 1e-9:
        return False
    if str(current.evidence_tier) != evidence_tier:
        return False
    if _ensure_utc(current.observed_at) != _ensure_utc(observed_at):
        return False
    if _ensure_utc(current.effective_at) != _ensure_utc(effective_at):
        return False

    cur_attrs = dict(current.attributes_json or {})
    compare_keys = (
        "review_status",
        "is_seed",
        "source_ticker",
        "target_ticker",
        "direction",
        "mechanism",
        "bottleneck_factor",
        "lag_days",
        "source_ref",
        "observed_from",
    )
    return all(cur_attrs.get(k) == attributes.get(k) for k in compare_keys)


def import_seed_graph(
    session: Session,
    seed_path: str | Path = DEFAULT_GRAPH_SEED_PATH,
    *,
    actor: str = "graph_seed_importer",
) -> GraphSeedImportResult:
    """幂等导入 T1 种子关系图谱至 Relation 与 RelationVersion。"""
    data = _load_seed_yaml(seed_path)
    raw_relations = data.get("relations", [])
    if not isinstance(raw_relations, list):
        raise ValueError("Seed graph YAML 'relations' must be a list")

    ticker_to_entity = _build_ticker_entity_map(session)
    now_utc = datetime.now(UTC)

    relations_created = 0
    relations_updated = 0
    relations_unchanged = 0
    versions_created = 0

    for idx, entry in enumerate(raw_relations):
        if not isinstance(entry, dict):
            raise ValueError(f"Relation entry #{idx} must be a mapping")

        src_ticker = str(entry["source_ticker"]).upper()
        tgt_ticker = str(entry["target_ticker"]).upper()
        rel_type = str(entry["relation_type"])
        tier = str(entry["evidence_tier"]).upper()

        if tier not in SEED_EVIDENCE_TIERS:
            raise ValueError(
                f"Seed relation {src_ticker}->{tgt_ticker} ({rel_type}) has invalid seed tier "
                f"{tier!r}; only A/B allowed in seed"
            )

        if src_ticker not in ticker_to_entity:
            raise ValueError(f"Unknown source_ticker in seed graph: {src_ticker!r}")
        if tgt_ticker not in ticker_to_entity:
            raise ValueError(f"Unknown target_ticker in seed graph: {tgt_ticker!r}")

        src_entity_id = ticker_to_entity[src_ticker]
        tgt_entity_id = ticker_to_entity[tgt_ticker]
        if src_entity_id == tgt_entity_id:
            raise ValueError(f"Self-loop relation not allowed: {src_ticker}->{tgt_ticker}")

        weight = float(entry["weight"])
        confidence = float(entry["confidence"])
        if not (0.0 <= weight <= 1.0):
            raise ValueError(f"weight must be in [0, 1], got {weight}")
        if not (0.0 <= confidence <= 1.0):
            raise ValueError(f"confidence must be in [0, 1], got {confidence}")

        observed_at = _parse_datetime(entry.get("observed_from"), fallback=now_utc)
        effective_at = _parse_datetime(entry.get("effective_at"), fallback=observed_at)
        attributes = _build_seed_attributes(entry, observed_at)

        existing = session.scalar(
            select(Relation).where(
                Relation.source_entity_id == src_entity_id,
                Relation.target_entity_id == tgt_entity_id,
                Relation.relation_type == rel_type,
            )
        )

        if existing is None:
            relation = Relation(
                source_entity_id=src_entity_id,
                target_entity_id=tgt_entity_id,
                relation_type=rel_type,
                current_version=1,
                is_active=True,
            )
            session.add(relation)
            session.flush()

            version_row = RelationVersion(
                relation_id=relation.id,
                version=1,
                weight=weight,
                confidence=confidence,
                evidence_tier=tier,
                effective_at=effective_at,
                published_at=effective_at,
                observed_at=observed_at,
                attributes_json=attributes,
            )
            session.add(version_row)
            relations_created += 1
            versions_created += 1
        else:
            current_ver = session.scalar(
                select(RelationVersion).where(
                    RelationVersion.relation_id == existing.id,
                    RelationVersion.version == existing.current_version,
                )
            )
            if (
                current_ver is not None
                and existing.is_active
                and _version_matches_seed(
                    current_ver,
                    weight=weight,
                    confidence=confidence,
                    evidence_tier=tier,
                    observed_at=observed_at,
                    effective_at=effective_at,
                    attributes=attributes,
                )
            ):
                relations_unchanged += 1
                continue

            next_version = existing.current_version + 1
            existing.current_version = next_version
            existing.is_active = True
            session.add(
                RelationVersion(
                    relation_id=existing.id,
                    version=next_version,
                    weight=weight,
                    confidence=confidence,
                    evidence_tier=tier,
                    effective_at=effective_at,
                    published_at=effective_at,
                    observed_at=observed_at,
                    attributes_json=attributes,
                )
            )
            relations_updated += 1
            versions_created += 1

    session.add(
        AuditLog(
            category="graph_seed",
            action="import_seed_graph",
            actor=actor,
            target_ref=str(Path(seed_path).name),
            details={
                "relations_created": relations_created,
                "relations_updated": relations_updated,
                "relations_unchanged": relations_unchanged,
                "versions_created": versions_created,
            },
            created_at=now_utc,
        )
    )
    session.commit()

    return GraphSeedImportResult(
        relations_created=relations_created,
        relations_updated=relations_updated,
        relations_unchanged=relations_unchanged,
        versions_created=versions_created,
        total_seed_relations=len(raw_relations),
    )


def submit_candidate_relation(
    session: Session,
    *,
    source_entity_id: int,
    target_entity_id: int,
    relation_type: str,
    evidence_tier: Literal["C", "D"] = "C",
    weight: float = 0.5,
    confidence: float = 0.5,
    mechanism: str = "",
    source_ref: str = "",
    bottleneck_factor: float = 0.5,
    lag_days: int = 30,
    observed_at: datetime | None = None,
    effective_at: datetime | None = None,
    submitted_by: str = "sonnet_extractor",
) -> PendingRelationItem:
    """将 C/D 级候选关系写入待审核队列（严禁自动晋升为 A/B）。"""
    if evidence_tier not in ("C", "D"):
        raise ValueError(f"Candidate relation tier must be C or D, got {evidence_tier!r}")
    if source_entity_id == target_entity_id:
        raise ValueError("Self-loop candidate relation is not allowed")

    obs_utc = _ensure_utc(observed_at) if observed_at is not None else datetime.now(UTC)
    eff_utc = _ensure_utc(effective_at) if effective_at is not None else obs_utc

    attributes: dict[str, Any] = {
        "review_status": "pending",
        "is_seed": False,
        "direction": "upstream_to_downstream",
        "mechanism": mechanism,
        "bottleneck_factor": float(bottleneck_factor),
        "lag_days": int(lag_days),
        "source_ref": source_ref,
        "submitted_by": submitted_by,
        "observed_from": obs_utc.isoformat(),
    }

    existing = session.scalar(
        select(Relation).where(
            Relation.source_entity_id == source_entity_id,
            Relation.target_entity_id == target_entity_id,
            Relation.relation_type == relation_type,
        )
    )

    if existing is None:
        relation = Relation(
            source_entity_id=source_entity_id,
            target_entity_id=target_entity_id,
            relation_type=relation_type,
            current_version=1,
            is_active=True,
        )
        session.add(relation)
        session.flush()
        ver_num = 1
    else:
        ver_num = existing.current_version + 1
        existing.current_version = ver_num
        existing.is_active = True
        relation = existing

    session.add(
        RelationVersion(
            relation_id=relation.id,
            version=ver_num,
            weight=weight,
            confidence=confidence,
            evidence_tier=evidence_tier,
            effective_at=eff_utc,
            published_at=eff_utc,
            observed_at=obs_utc,
            attributes_json=attributes,
        )
    )
    session.commit()

    src_ent = session.get(Entity, source_entity_id)
    tgt_ent = session.get(Entity, target_entity_id)
    entity_tickers = _build_entity_ticker_map(session)

    return PendingRelationItem(
        relation_id=relation.id,
        version=ver_num,
        source_entity_id=source_entity_id,
        source_ticker=entity_tickers.get(source_entity_id),
        source_name=src_ent.canonical_name if src_ent is not None else f"entity:{source_entity_id}",
        target_entity_id=target_entity_id,
        target_ticker=entity_tickers.get(target_entity_id),
        target_name=tgt_ent.canonical_name if tgt_ent is not None else f"entity:{target_entity_id}",
        relation_type=relation_type,
        evidence_tier=evidence_tier,
        weight=weight,
        confidence=confidence,
        mechanism=mechanism or None,
        source_ref=source_ref or None,
        observed_at=obs_utc,
        review_status="pending",
    )


def list_pending_relations(session: Session) -> list[PendingRelationItem]:
    """列出所有处于待审核状态（review_status == 'pending'）的活跃候选关系。"""
    rows = session.execute(
        select(Relation, RelationVersion)
        .join(
            RelationVersion,
            (RelationVersion.relation_id == Relation.id)
            & (RelationVersion.version == Relation.current_version),
        )
        .where(Relation.is_active.is_(True))
        .order_by(Relation.id.asc())
    ).all()

    entity_tickers = _build_entity_ticker_map(session)
    entities = {e.id: e for e in session.scalars(select(Entity)).all()}

    pending: list[PendingRelationItem] = []
    for relation, ver in rows:
        attrs = dict(ver.attributes_json or {})
        if attrs.get("review_status") != "pending":
            continue
        src_ent = entities.get(relation.source_entity_id)
        tgt_ent = entities.get(relation.target_entity_id)
        pending.append(
            PendingRelationItem(
                relation_id=relation.id,
                version=ver.version,
                source_entity_id=relation.source_entity_id,
                source_ticker=entity_tickers.get(relation.source_entity_id),
                source_name=(
                    src_ent.canonical_name
                    if src_ent is not None
                    else f"entity:{relation.source_entity_id}"
                ),
                target_entity_id=relation.target_entity_id,
                target_ticker=entity_tickers.get(relation.target_entity_id),
                target_name=(
                    tgt_ent.canonical_name
                    if tgt_ent is not None
                    else f"entity:{relation.target_entity_id}"
                ),
                relation_type=relation.relation_type,
                evidence_tier=ver.evidence_tier,
                weight=float(ver.weight),
                confidence=float(ver.confidence),
                mechanism=str(attrs["mechanism"]) if attrs.get("mechanism") else None,
                source_ref=str(attrs["source_ref"]) if attrs.get("source_ref") else None,
                observed_at=_ensure_utc(ver.observed_at),
                review_status="pending",
            )
        )
    return pending


def approve_relation(
    session: Session,
    relation_id: int,
    *,
    new_tier: Literal["A", "B", "C"] = "B",
    reviewer: str = "human",
    note: str | None = None,
    observed_at: datetime | None = None,
) -> ReviewDecisionResult:
    """人工审核通过候选关系，生成新版本并记录不可变审计日志。"""
    if new_tier not in APPROVABLE_TIERS:
        raise ValueError(f"Approved tier must be one of A/B/C, got {new_tier!r}")

    relation = session.get(Relation, relation_id)
    if relation is None:
        raise ValueError(f"Relation id={relation_id} not found")

    current_ver = session.scalar(
        select(RelationVersion).where(
            RelationVersion.relation_id == relation.id,
            RelationVersion.version == relation.current_version,
        )
    )
    if current_ver is None:
        raise ValueError(f"Current version missing for relation_id={relation_id}")

    now_utc = _ensure_utc(observed_at) if observed_at is not None else datetime.now(UTC)
    next_version = relation.current_version + 1
    previous_tier = str(current_ver.evidence_tier)

    new_attrs = dict(current_ver.attributes_json or {})
    new_attrs["review_status"] = "approved"
    new_attrs["reviewed_by"] = reviewer
    new_attrs["reviewed_at"] = now_utc.isoformat()
    new_attrs["previous_tier"] = previous_tier
    if note is not None:
        new_attrs["review_note"] = note

    relation.current_version = next_version
    relation.is_active = True

    session.add(
        RelationVersion(
            relation_id=relation.id,
            version=next_version,
            weight=float(current_ver.weight),
            confidence=float(current_ver.confidence),
            evidence_tier=new_tier,
            claim_id=current_ver.claim_id,
            effective_at=_ensure_utc(current_ver.effective_at),
            published_at=(
                _ensure_utc(current_ver.published_at)
                if current_ver.published_at is not None
                else None
            ),
            observed_at=now_utc,
            attributes_json=new_attrs,
        )
    )
    session.add(
        AuditLog(
            category="graph_review",
            action="approve_relation",
            actor=reviewer,
            target_ref=f"relation:{relation_id}",
            details={
                "previous_tier": previous_tier,
                "new_tier": new_tier,
                "new_version": next_version,
                "note": note,
            },
            created_at=now_utc,
        )
    )
    session.commit()

    return ReviewDecisionResult(
        relation_id=relation.id,
        new_version=next_version,
        previous_tier=previous_tier,
        new_tier=new_tier,
        review_status="approved",
        is_active=True,
    )


def reject_relation(
    session: Session,
    relation_id: int,
    *,
    reviewer: str = "human",
    reason: str | None = None,
    mark_falsified: bool = True,
    observed_at: datetime | None = None,
) -> ReviewDecisionResult:
    """人工驳回候选关系（默认标记为 X 级已证伪并停用），记录审计日志。"""
    relation = session.get(Relation, relation_id)
    if relation is None:
        raise ValueError(f"Relation id={relation_id} not found")

    current_ver = session.scalar(
        select(RelationVersion).where(
            RelationVersion.relation_id == relation.id,
            RelationVersion.version == relation.current_version,
        )
    )
    if current_ver is None:
        raise ValueError(f"Current version missing for relation_id={relation_id}")

    now_utc = _ensure_utc(observed_at) if observed_at is not None else datetime.now(UTC)
    next_version = relation.current_version + 1
    previous_tier = str(current_ver.evidence_tier)
    new_tier = "X" if mark_falsified else previous_tier

    new_attrs = dict(current_ver.attributes_json or {})
    new_attrs["review_status"] = "rejected"
    new_attrs["reviewed_by"] = reviewer
    new_attrs["reviewed_at"] = now_utc.isoformat()
    new_attrs["previous_tier"] = previous_tier
    if reason is not None:
        new_attrs["rejection_reason"] = reason

    relation.current_version = next_version
    relation.is_active = False

    session.add(
        RelationVersion(
            relation_id=relation.id,
            version=next_version,
            weight=float(current_ver.weight),
            confidence=float(current_ver.confidence),
            evidence_tier=new_tier,
            claim_id=current_ver.claim_id,
            effective_at=_ensure_utc(current_ver.effective_at),
            published_at=(
                _ensure_utc(current_ver.published_at)
                if current_ver.published_at is not None
                else None
            ),
            observed_at=now_utc,
            attributes_json=new_attrs,
        )
    )
    session.add(
        AuditLog(
            category="graph_review",
            action="reject_relation",
            actor=reviewer,
            target_ref=f"relation:{relation_id}",
            details={
                "previous_tier": previous_tier,
                "new_tier": new_tier,
                "new_version": next_version,
                "reason": reason,
            },
            created_at=now_utc,
        )
    )
    session.commit()

    return ReviewDecisionResult(
        relation_id=relation.id,
        new_version=next_version,
        previous_tier=previous_tier,
        new_tier=new_tier,
        review_status="rejected",
        is_active=False,
    )
