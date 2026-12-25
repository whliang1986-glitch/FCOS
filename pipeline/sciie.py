"""Phase E-03: SCIIE 供应链多跳影响传导引擎（1-2 跳有限路径 + 多维影响矩阵 + 防前视）。"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Literal

from sqlalchemy import String, cast, func, literal, select
from sqlalchemy.orm import Session

from domain.models.intelligence import Relation, RelationVersion
from domain.models.universe import Entity, Security, UniverseMembership

EvidenceTier = Literal["A", "B", "C", "D", "X"]
ShockDirection = Literal["negative", "positive", "mixed"]
ImpactDirection = Literal["negative", "positive", "mixed", "neutral"]
IntensityBand = Literal["high", "medium", "low", "none"]
HorizonBand = Literal["immediate", "short_term", "medium_term"]

_TIER_ORDER: dict[str, int] = {"A": 1, "B": 2, "C": 3, "D": 4, "X": 5}
_ALLOWED_QUERY_TIERS = frozenset({"A", "B", "C"})
_FACT_CONFIDENCE_BY_TIER: dict[str, float] = {
    "A": 0.95,
    "B": 0.80,
    "C": 0.55,
    "D": 0.30,
}


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _parse_optional_iso(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        return _ensure_utc(datetime.fromisoformat(text))
    except ValueError:
        return None


def _band_from_magnitude(value: float) -> IntensityBand:
    if value >= 0.70:
        return "high"
    if value >= 0.40:
        return "medium"
    if value > 0.0:
        return "low"
    return "none"


def _horizon_from_lag(lag_days: int) -> HorizonBand:
    if lag_days <= 15:
        return "immediate"
    if lag_days <= 60:
        return "short_term"
    return "medium_term"


def _weakest_tier(tiers: Sequence[str]) -> Literal["A", "B", "C"]:
    worst = max(tiers, key=lambda t: _TIER_ORDER.get(t, 99))
    if worst == "A":
        return "A"
    if worst == "B":
        return "B"
    return "C"


@dataclass(frozen=True)
class SCIIEPathEdge:
    """路径上的单条有效关系边。"""

    relation_id: int
    version: int
    source_entity_id: int
    target_entity_id: int
    relation_type: str
    evidence_tier: Literal["A", "B", "C"]
    weight: float
    confidence: float
    bottleneck_factor: float
    lag_days: int
    mechanism: str
    source_ref: str
    observed_at: datetime


@dataclass(frozen=True)
class SCIIEPath:
    """1-2 跳供应链传导路径。"""

    hop_count: int
    entity_ids: tuple[int, ...]
    entity_tickers: tuple[str, ...]
    relation_ids: tuple[int, ...]
    edge_tiers: tuple[Literal["A", "B", "C"], ...]
    is_hypothesis: bool
    attenuation_factor: float
    path_confidence: float
    bottleneck_exposure: float
    total_lag_days: int
    mechanisms: tuple[str, ...]


@dataclass(frozen=True)
class CredibilityDimension:
    """多维矩阵维度 1：事实与关系可信度。"""

    path_evidence_tier: Literal["A", "B", "C"]
    fact_evidence_tier: Literal["A", "B", "C", "D"]
    fact_confidence: float
    relation_confidence: float
    is_hypothesis: bool
    has_formal_path: bool
    has_hypothesis_path: bool


@dataclass(frozen=True)
class TransmissionDimension:
    """多维矩阵维度 2：供应链传导强度与时滞。"""

    min_hop_count: int
    max_hop_count: int
    attenuated_weight: float
    bottleneck_exposure: float
    lag_days_min: int


@dataclass(frozen=True)
class OperationalImpactDimension:
    """多维矩阵维度 3：经营与财务影响维度（不混成单一分数）。"""

    direction: ImpactDirection
    cost_pressure: IntensityBand
    revenue_risk: IntensityBand
    capacity_constraint: IntensityBand
    horizon: HorizonBand


@dataclass(frozen=True)
class IndustryCounterDimension:
    """多维矩阵维度 4：传导机制与反证提示。"""

    mechanisms: list[str]
    counter_evidence: list[str]
    risk_notes: list[str]


@dataclass(frozen=True)
class ImpactMatrixRow:
    """单个受影响实体的多维影响矩阵行。"""

    entity_id: int
    entity_name: str
    ticker: str | None
    in_universe: bool
    is_hypothesis: bool
    credibility: CredibilityDimension
    transmission: TransmissionDimension
    operational_impact: OperationalImpactDimension
    industry_and_counter: IndustryCounterDimension
    paths: list[SCIIEPath] = field(default_factory=list)


@dataclass(frozen=True)
class OutOfUniverseCandidate:
    """清单外候选实体提示。"""

    name_or_ticker: str
    entity_id: int | None
    reason: str
    suggested_action: str = "review_for_universe_addition"


@dataclass(frozen=True)
class SCIIEAnalysisResult:
    """SCIIE 多跳影响分析完整输出。"""

    source_entity_id: int
    source_name: str
    source_ticker: str | None
    as_of_time: datetime
    event_type: str
    shock_direction: ShockDirection
    max_hops: int
    formal_paths: list[SCIIEPath]
    hypothesis_paths: list[SCIIEPath]
    impact_matrix: list[ImpactMatrixRow]
    out_of_universe_candidates: list[OutOfUniverseCandidate]


class SCIIEEngine:
    """SCIIE 有限路径图谱推演引擎（1-2 跳，支持双时间防前视与 A-X 隔离）。"""

    def __init__(
        self,
        session: Session,
        *,
        universe_id: str = "core_us_equity",
        hop_decay: float = 0.65,
    ) -> None:
        if not (0.0 < hop_decay <= 1.0):
            raise ValueError(f"hop_decay must be in (0, 1], got {hop_decay}")
        self.session = session
        self.universe_id = universe_id
        self.hop_decay = hop_decay

    def _resolve_source_entity(
        self,
        *,
        source_entity_id: int | None,
        source_ticker: str | None,
    ) -> tuple[Entity, str | None]:
        if source_entity_id is not None:
            ent = self.session.get(Entity, source_entity_id)
            if ent is None:
                raise ValueError(f"Source entity_id={source_entity_id} not found")
            ticker = self.session.scalar(
                select(Security.ticker)
                .where(Security.entity_id == ent.id)
                .order_by(Security.id.asc())
            )
            return ent, ticker

        if source_ticker is not None:
            norm_ticker = source_ticker.strip().upper()
            sec = self.session.scalar(
                select(Security).where(func.upper(Security.ticker) == norm_ticker)
            )
            if sec is None:
                raise ValueError(f"Source ticker={source_ticker!r} not found")
            ent = self.session.get(Entity, sec.entity_id)
            if ent is None:
                raise ValueError(f"Entity missing for ticker={source_ticker!r}")
            return ent, sec.ticker

        raise ValueError("Either source_entity_id or source_ticker must be provided")

    def _load_active_universe_entities(self) -> set[int]:
        rows = self.session.scalars(
            select(Security.entity_id)
            .join(UniverseMembership, UniverseMembership.security_id == Security.id)
            .where(
                UniverseMembership.universe_id == self.universe_id,
                UniverseMembership.status == "active",
            )
        ).all()
        return {int(eid) for eid in rows}

    def _query_recursive_paths(
        self,
        *,
        start_entity_id: int,
        as_of_utc: datetime,
        max_hops: int,
        include_hypotheses: bool,
    ) -> list[list[SCIIEPathEdge]]:
        """使用 WITH RECURSIVE CTE 执行 1-2 跳有限路径图谱查询（含双时间截断）。"""
        # 1. 每个 relation_id 取 observed_at <= as_of_utc 的最新版本
        latest_ver_sq = (
            select(
                RelationVersion.relation_id.label("relation_id"),
                func.max(RelationVersion.version).label("max_version"),
            )
            .where(RelationVersion.observed_at <= as_of_utc)
            .group_by(RelationVersion.relation_id)
            .subquery("latest_ver")
        )

        allowed_tiers = ("A", "B", "C") if include_hypotheses else ("A", "B")

        valid_edges_sq = (
            select(
                Relation.id.label("relation_id"),
                Relation.source_entity_id.label("source_entity_id"),
                Relation.target_entity_id.label("target_entity_id"),
                Relation.relation_type.label("relation_type"),
                Relation.current_version.label("current_version"),
                Relation.is_active.label("is_active"),
                RelationVersion.version.label("version"),
                RelationVersion.evidence_tier.label("evidence_tier"),
                RelationVersion.weight.label("weight"),
                RelationVersion.confidence.label("confidence"),
                RelationVersion.observed_at.label("observed_at"),
                RelationVersion.attributes_json.label("attributes_json"),
            )
            .join(
                latest_ver_sq,
                latest_ver_sq.c.relation_id == Relation.id,
            )
            .join(
                RelationVersion,
                (RelationVersion.relation_id == Relation.id)
                & (RelationVersion.version == latest_ver_sq.c.max_version),
            )
            .where(RelationVersion.evidence_tier.in_(allowed_tiers))
            .subquery("valid_edges")
        )

        # 2. WITH RECURSIVE 1-2 跳路径展开
        base_case = (
            select(
                literal(1).label("hop_count"),
                valid_edges_sq.c.target_entity_id.label("current_entity_id"),
                (
                    literal(",")
                    + cast(valid_edges_sq.c.source_entity_id, String)
                    + literal(",")
                    + cast(valid_edges_sq.c.target_entity_id, String)
                    + literal(",")
                ).label("visited_nodes"),
                cast(valid_edges_sq.c.relation_id, String).label("rel_seq"),
            )
            .where(
                valid_edges_sq.c.source_entity_id == start_entity_id,
                valid_edges_sq.c.target_entity_id != start_entity_id,
            )
        )

        paths_cte = base_case.cte(name="sciie_paths", recursive=True)

        if max_hops > 1:
            recursive_step = (
                select(
                    (paths_cte.c.hop_count + 1).label("hop_count"),
                    valid_edges_sq.c.target_entity_id.label("current_entity_id"),
                    (
                        paths_cte.c.visited_nodes
                        + cast(valid_edges_sq.c.target_entity_id, String)
                        + literal(",")
                    ).label("visited_nodes"),
                    (
                        paths_cte.c.rel_seq
                        + literal(",")
                        + cast(valid_edges_sq.c.relation_id, String)
                    ).label("rel_seq"),
                )
                .join(
                    valid_edges_sq,
                    valid_edges_sq.c.source_entity_id == paths_cte.c.current_entity_id,
                )
                .where(
                    paths_cte.c.hop_count < max_hops,
                    ~paths_cte.c.visited_nodes.contains(
                        literal(",")
                        + cast(valid_edges_sq.c.target_entity_id, String)
                        + literal(",")
                    ),
                )
            )
            paths_cte = paths_cte.union_all(recursive_step)

        cte_rows = self.session.execute(
            select(paths_cte.c.hop_count, paths_cte.c.rel_seq)
        ).all()

        if not cte_rows:
            return []

        # 3. 批量加载候选边详情并在 Python 中做严格语义过滤（rejected / observed_from / is_active）
        edge_rows = self.session.execute(select(valid_edges_sq)).all()
        edges_by_rel_id: dict[int, SCIIEPathEdge] = {}

        for row in edge_rows:
            attrs = dict(row.attributes_json or {})
            if attrs.get("review_status") == "rejected":
                continue
            # 若查询的是最新版本且关系已被停用，则排除；历史版本按当时快照判定
            if int(row.version) == int(row.current_version) and not bool(row.is_active):
                continue

            obs_at = _ensure_utc(row.observed_at)
            obs_from = _parse_optional_iso(attrs.get("observed_from"))
            if obs_at > as_of_utc:
                continue
            if obs_from is not None and obs_from > as_of_utc:
                continue

            tier_str = str(row.evidence_tier)
            if tier_str not in _ALLOWED_QUERY_TIERS:
                continue
            tier_lit: Literal["A", "B", "C"] = (
                "A" if tier_str == "A" else ("B" if tier_str == "B" else "C")
            )

            edges_by_rel_id[int(row.relation_id)] = SCIIEPathEdge(
                relation_id=int(row.relation_id),
                version=int(row.version),
                source_entity_id=int(row.source_entity_id),
                target_entity_id=int(row.target_entity_id),
                relation_type=str(row.relation_type),
                evidence_tier=tier_lit,
                weight=float(row.weight),
                confidence=float(row.confidence),
                bottleneck_factor=float(attrs.get("bottleneck_factor", 0.5)),
                lag_days=int(attrs.get("lag_days", 30)),
                mechanism=str(attrs.get("mechanism", row.relation_type)),
                source_ref=str(attrs.get("source_ref", "")),
                observed_at=obs_at,
            )

        raw_paths: list[list[SCIIEPathEdge]] = []
        seen_rel_seqs: set[tuple[int, ...]] = set()
        for _hop_count, rel_seq_str in cte_rows:
            rel_ids = tuple(int(part) for part in str(rel_seq_str).split(",") if part)
            if rel_ids in seen_rel_seqs:
                continue
            seen_rel_seqs.add(rel_ids)
            if all(rid in edges_by_rel_id for rid in rel_ids):
                raw_paths.append([edges_by_rel_id[rid] for rid in rel_ids])

        return raw_paths

    def analyze_impact(
        self,
        *,
        source_entity_id: int | None = None,
        source_ticker: str | None = None,
        as_of_time: datetime,
        event_type: str = "supply_constraint",
        shock_direction: ShockDirection = "negative",
        shock_severity: float = 0.85,
        event_evidence_tier: Literal["A", "B", "C", "D"] = "A",
        max_hops: int = 2,
        include_hypotheses: bool = True,
        mentioned_entities: Sequence[str] | None = None,
    ) -> SCIIEAnalysisResult:
        """执行 1-2 跳 SCIIE 传导分析并输出多维影响矩阵与清单外候选提示。"""
        if not (1 <= max_hops <= 2):
            raise ValueError(f"SCIIE only supports finite 1-2 hop queries, got max_hops={max_hops}")
        if not (0.0 <= shock_severity <= 1.0):
            raise ValueError(f"shock_severity must be in [0, 1], got {shock_severity}")

        as_of_utc = _ensure_utc(as_of_time)
        source_ent, resolved_src_ticker = self._resolve_source_entity(
            source_entity_id=source_entity_id,
            source_ticker=source_ticker,
        )

        active_universe_ids = self._load_active_universe_entities()
        entity_map = {e.id: e for e in self.session.scalars(select(Entity)).all()}
        ticker_by_entity: dict[int, str] = {}
        for eid, tkr in self.session.execute(
            select(Security.entity_id, Security.ticker).order_by(Security.id.asc())
        ).all():
            ticker_by_entity.setdefault(int(eid), str(tkr))

        raw_paths = self._query_recursive_paths(
            start_entity_id=source_ent.id,
            as_of_utc=as_of_utc,
            max_hops=max_hops,
            include_hypotheses=include_hypotheses,
        )

        formal_paths: list[SCIIEPath] = []
        hypothesis_paths: list[SCIIEPath] = []
        paths_by_target: dict[int, list[SCIIEPath]] = {}
        edges_by_target: dict[int, list[list[SCIIEPathEdge]]] = {}

        for edge_list in raw_paths:
            hop_count = len(edge_list)
            ent_ids = (
                edge_list[0].source_entity_id,
                *[e.target_entity_id for e in edge_list],
            )
            ent_tickers = tuple(
                ticker_by_entity.get(
                    eid,
                    entity_map[eid].canonical_name if eid in entity_map else str(eid),
                )
                for eid in ent_ids
            )
            rel_ids = tuple(e.relation_id for e in edge_list)
            tiers = tuple(e.evidence_tier for e in edge_list)
            is_hyp = any(t == "C" for t in tiers)

            weight_prod = 1.0
            conf_prod = 1.0
            bottleneck_min = 1.0
            total_lag = 0
            for idx, edge in enumerate(edge_list):
                decay = 1.0 if idx == 0 else self.hop_decay
                weight_prod *= edge.weight * decay
                conf_prod *= edge.confidence
                bottleneck_min = min(bottleneck_min, edge.bottleneck_factor)
                total_lag += edge.lag_days

            sciie_path = SCIIEPath(
                hop_count=hop_count,
                entity_ids=ent_ids,
                entity_tickers=ent_tickers,
                relation_ids=rel_ids,
                edge_tiers=tiers,
                is_hypothesis=is_hyp,
                attenuation_factor=round(weight_prod, 4),
                path_confidence=round(conf_prod, 4),
                bottleneck_exposure=round(bottleneck_min, 4),
                total_lag_days=total_lag,
                mechanisms=tuple(e.mechanism for e in edge_list if e.mechanism),
            )

            if is_hyp:
                hypothesis_paths.append(sciie_path)
            else:
                formal_paths.append(sciie_path)

            target_id = ent_ids[-1]
            paths_by_target.setdefault(target_id, []).append(sciie_path)
            edges_by_target.setdefault(target_id, []).append(edge_list)

        fact_conf = _FACT_CONFIDENCE_BY_TIER.get(event_evidence_tier, 0.5)
        impact_matrix: list[ImpactMatrixRow] = []
        out_of_universe: list[OutOfUniverseCandidate] = []
        seen_oou_keys: set[str] = set()

        for target_id, target_paths in sorted(
            paths_by_target.items(),
            key=lambda item: max(p.attenuation_factor for p in item[1]),
            reverse=True,
        ):
            target_ent = entity_map.get(target_id)
            target_name = (
                target_ent.canonical_name if target_ent is not None else f"entity:{target_id}"
            )
            target_ticker = ticker_by_entity.get(target_id)
            in_univ = target_id in active_universe_ids

            if not in_univ:
                key = target_ticker or target_name
                if key not in seen_oou_keys:
                    seen_oou_keys.add(key)
                    out_of_universe.append(
                        OutOfUniverseCandidate(
                            name_or_ticker=key,
                            entity_id=target_id,
                            reason="graph_entity_not_in_active_universe",
                        )
                    )

            target_formal = [p for p in target_paths if not p.is_hypothesis]
            target_hyp = [p for p in target_paths if p.is_hypothesis]
            has_formal = len(target_formal) > 0
            has_hyp = len(target_hyp) > 0
            row_is_hypothesis = not has_formal

            primary_pool = target_formal if has_formal else target_hyp
            best_path = max(primary_pool, key=lambda p: p.attenuation_factor)
            path_tier = _weakest_tier(best_path.edge_tiers)

            min_hop = min(p.hop_count for p in target_paths)
            max_hop = max(p.hop_count for p in target_paths)
            max_atten = max(p.attenuation_factor for p in primary_pool)
            max_bottleneck = max(p.bottleneck_exposure for p in primary_pool)
            min_lag = min(p.total_lag_days for p in primary_pool)

            effective_mag = shock_severity * max_atten
            cost_mag = effective_mag * (0.85 if shock_direction == "negative" else 0.35)
            rev_mag = effective_mag * max_bottleneck
            cap_mag = effective_mag * max_bottleneck

            op_direction: ImpactDirection = (
                "negative"
                if shock_direction == "negative"
                else ("positive" if shock_direction == "positive" else "mixed")
            )

            mechanisms: list[str] = []
            for p in target_paths:
                for m in p.mechanisms:
                    if m and m not in mechanisms:
                        mechanisms.append(m)

            counter_evidence: list[str] = []
            risk_notes: list[str] = []
            if row_is_hypothesis:
                counter_evidence.append("仅存在 C 级假设路径，尚无 A/B 级正式披露确认")
                risk_notes.append("hypothesis_only_requires_human_review")
            elif has_hyp:
                counter_evidence.append("同时存在已核实正式路径与 C 级假设路径，已做分层隔离")
            if min_hop == 2:
                counter_evidence.append("双跳间接传导受中间环节库存缓冲、替代供应商与长约锁价影响")
            if max_bottleneck < 0.75:
                counter_evidence.append("供应链环节存在多源替代可能，瓶颈传导可能弱于线性预期")
            if not counter_evidence:
                counter_evidence.append("需结合下游在手库存天数与季度资本开支指引核查缓冲空间")

            impact_matrix.append(
                ImpactMatrixRow(
                    entity_id=target_id,
                    entity_name=target_name,
                    ticker=target_ticker,
                    in_universe=in_univ,
                    is_hypothesis=row_is_hypothesis,
                    credibility=CredibilityDimension(
                        path_evidence_tier=path_tier,
                        fact_evidence_tier=event_evidence_tier,
                        fact_confidence=fact_conf,
                        relation_confidence=best_path.path_confidence,
                        is_hypothesis=row_is_hypothesis,
                        has_formal_path=has_formal,
                        has_hypothesis_path=has_hyp,
                    ),
                    transmission=TransmissionDimension(
                        min_hop_count=min_hop,
                        max_hop_count=max_hop,
                        attenuated_weight=round(max_atten, 4),
                        bottleneck_exposure=round(max_bottleneck, 4),
                        lag_days_min=min_lag,
                    ),
                    operational_impact=OperationalImpactDimension(
                        direction=op_direction,
                        cost_pressure=_band_from_magnitude(cost_mag),
                        revenue_risk=_band_from_magnitude(rev_mag),
                        capacity_constraint=_band_from_magnitude(cap_mag),
                        horizon=_horizon_from_lag(min_lag),
                    ),
                    industry_and_counter=IndustryCounterDimension(
                        mechanisms=mechanisms,
                        counter_evidence=counter_evidence,
                        risk_notes=risk_notes,
                    ),
                    paths=sorted(
                        target_paths,
                        key=lambda p: (p.is_hypothesis, p.hop_count, -p.attenuation_factor),
                    ),
                )
            )

        # 检查事件提及但不在活跃研究清单内的候选实体
        if mentioned_entities:
            active_tickers_upper = {
                ticker_by_entity[eid].upper(): eid
                for eid in active_universe_ids
                if eid in ticker_by_entity
            }
            active_names_lower = {
                entity_map[eid].canonical_name.lower(): eid
                for eid in active_universe_ids
                if eid in entity_map
            }
            all_names_lower = {
                ent.canonical_name.lower(): ent.id for ent in entity_map.values()
            }
            for raw_name in mentioned_entities:
                cleaned = raw_name.strip()
                if not cleaned:
                    continue
                upper_val = cleaned.upper()
                lower_val = cleaned.lower()
                if upper_val in active_tickers_upper or lower_val in active_names_lower:
                    continue
                if cleaned in seen_oou_keys:
                    continue
                seen_oou_keys.add(cleaned)
                matched_eid = all_names_lower.get(lower_val)
                reason = (
                    "entity_exists_but_not_in_active_universe"
                    if matched_eid is not None
                    else "mentioned_entity_not_in_universe"
                )
                out_of_universe.append(
                    OutOfUniverseCandidate(
                        name_or_ticker=cleaned,
                        entity_id=matched_eid,
                        reason=reason,
                    )
                )

        return SCIIEAnalysisResult(
            source_entity_id=source_ent.id,
            source_name=source_ent.canonical_name,
            source_ticker=resolved_src_ticker,
            as_of_time=as_of_utc,
            event_type=event_type,
            shock_direction=shock_direction,
            max_hops=max_hops,
            formal_paths=formal_paths,
            hypothesis_paths=hypothesis_paths,
            impact_matrix=impact_matrix,
            out_of_universe_candidates=out_of_universe,
        )
