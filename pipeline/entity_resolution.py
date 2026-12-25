"""Phase E-01: 实体消歧与解析（CIK / LEI / Ticker / Canonical Name / Aliases）。

功能特性：
1. 按确定性优先级精确匹配 Entity：
   CIK -> LEI -> Security(ticker/local_ticker) -> canonical_name -> aliases_json。
2. 支持中英文别名消歧（如“欧尼克” -> OKE）。
3. 存在跨交易所同名 ticker 或重名实体歧义时，返回 `ambiguous` 候选列表而非盲目合并。
"""

from __future__ import annotations

import re
from collections import defaultdict
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from domain.models.universe import Entity, Security

ResolutionStatus = Literal["resolved", "ambiguous", "unresolved"]
MatchField = Literal["cik", "lei", "ticker", "local_ticker", "canonical_name", "alias"]

_WHITESPACE_RE = re.compile(r"\s+")
_EXCHANGE_TICKER_RE = re.compile(r"^([A-Za-z0-9._-]{2,16}):([A-Za-z0-9._-]{1,32})$")
_CIK_PREFIX_RE = re.compile(r"^cik[:\s-]*(\d{1,10})$", re.IGNORECASE)


class SecurityRef(BaseModel):
    """实体关联证券的精简视图。"""

    model_config = ConfigDict(extra="forbid")

    security_id: int
    ticker: str
    exchange: str
    asset_type: str
    local_ticker: str | None = None
    local_exchange: str | None = None


class EntityCandidate(BaseModel):
    """消歧匹配到的候选实体。"""

    model_config = ConfigDict(extra="forbid")

    entity_id: int
    canonical_name: str
    entity_type: str
    cik: str | None = None
    lei: str | None = None
    matched_by: MatchField
    matched_value: str
    tickers: list[str] = Field(default_factory=list)
    exchanges: list[str] = Field(default_factory=list)
    securities: list[SecurityRef] = Field(default_factory=list)


class EntityResolutionResult(BaseModel):
    """实体消歧结果。"""

    model_config = ConfigDict(extra="forbid")

    mention_text: str
    normalized_mention: str
    status: ResolutionStatus
    entity: EntityCandidate | None = None
    candidates: list[EntityCandidate] = Field(default_factory=list)
    matched_by: MatchField | None = None
    reason: str | None = None


def _normalize_text(text: str) -> str:
    return _WHITESPACE_RE.sub(" ", text.strip())


def _build_candidate(
    session: Session,
    entity: Entity,
    *,
    matched_by: MatchField,
    matched_value: str,
    prefetched_securities: list[Security] | None = None,
) -> EntityCandidate:
    secs = (
        prefetched_securities
        if prefetched_securities is not None
        else list(
            session.scalars(
                select(Security).where(Security.entity_id == entity.id).order_by(Security.id.asc())
            ).all()
        )
    )
    sec_refs = [
        SecurityRef(
            security_id=sec.id,
            ticker=sec.ticker,
            exchange=sec.exchange,
            asset_type=sec.asset_type,
            local_ticker=sec.local_ticker,
            local_exchange=sec.local_exchange,
        )
        for sec in secs
    ]
    tickers = list(dict.fromkeys(sec.ticker for sec in secs))
    exchanges = list(dict.fromkeys(sec.exchange for sec in secs))
    return EntityCandidate(
        entity_id=entity.id,
        canonical_name=entity.canonical_name,
        entity_type=entity.entity_type,
        cik=entity.cik,
        lei=entity.lei,
        matched_by=matched_by,
        matched_value=matched_value,
        tickers=tickers,
        exchanges=exchanges,
        securities=sec_refs,
    )


def _finalize_candidates(
    *,
    mention_text: str,
    normalized_mention: str,
    candidates: list[EntityCandidate],
    matched_by: MatchField,
    ambiguous_reason: str,
) -> EntityResolutionResult:
    if len(candidates) == 1:
        only = candidates[0]
        return EntityResolutionResult(
            mention_text=mention_text,
            normalized_mention=normalized_mention,
            status="resolved",
            entity=only,
            candidates=[only],
            matched_by=matched_by,
        )
    return EntityResolutionResult(
        mention_text=mention_text,
        normalized_mention=normalized_mention,
        status="ambiguous",
        entity=None,
        candidates=candidates,
        matched_by=None,
        reason=ambiguous_reason,
    )


def _match_by_cik(session: Session, raw: str) -> list[EntityCandidate]:
    cik_match = _CIK_PREFIX_RE.match(raw)
    digits = cik_match.group(1) if cik_match else (raw if raw.isdigit() else None)
    if digits is None:
        # 仅当库内 cik 字符串与 raw 精确相等时匹配（非纯数字情况）
        entities = list(
            session.scalars(
                select(Entity)
                .where(Entity.cik.is_not(None), func.upper(Entity.cik) == raw.upper())
                .order_by(Entity.id.asc())
            ).all()
        )
    else:
        padded = digits.zfill(10)
        unpadded = digits.lstrip("0") or "0"
        candidates_pool = list(
            session.scalars(
                select(Entity).where(Entity.cik.is_not(None)).order_by(Entity.id.asc())
            ).all()
        )
        entities = []
        for ent in candidates_pool:
            if ent.cik is None:
                continue
            ent_cik = ent.cik.strip()
            if ent_cik == digits or (
                ent_cik.isdigit()
                and (ent_cik.zfill(10) == padded or (ent_cik.lstrip("0") or "0") == unpadded)
                and (cik_match is not None or len(digits) >= 6 or ent_cik == digits)
            ):
                entities.append(ent)

    return [
        _build_candidate(session, ent, matched_by="cik", matched_value=ent.cik or raw)
        for ent in entities
    ]


def _match_by_lei(session: Session, raw: str) -> list[EntityCandidate]:
    upper = raw.upper()
    entities = list(
        session.scalars(
            select(Entity)
            .where(Entity.lei.is_not(None), func.upper(Entity.lei) == upper)
            .order_by(Entity.id.asc())
        ).all()
    )
    return [
        _build_candidate(session, ent, matched_by="lei", matched_value=ent.lei or upper)
        for ent in entities
    ]


def _match_by_ticker(
    session: Session,
    raw: str,
    *,
    exchange: str | None,
) -> tuple[list[EntityCandidate], MatchField]:
    parsed_exchange = exchange.strip().upper() if exchange else None
    ticker_token = raw.lstrip("$").strip()

    ex_match = _EXCHANGE_TICKER_RE.match(ticker_token)
    if parsed_exchange is None and ex_match is not None:
        parsed_exchange = ex_match.group(1).upper()
        ticker_token = ex_match.group(2)

    ticker_upper = ticker_token.upper()
    if not ticker_upper:
        return [], "ticker"

    stmt = select(Security).where(
        or_(
            func.upper(Security.ticker) == ticker_upper,
            func.upper(Security.local_ticker) == ticker_upper,
        )
    )
    if parsed_exchange is not None:
        stmt = stmt.where(
            or_(
                func.upper(Security.exchange) == parsed_exchange,
                func.upper(Security.local_exchange) == parsed_exchange,
            )
        )
    stmt = stmt.order_by(Security.entity_id.asc(), Security.id.asc())
    matched_secs = list(session.scalars(stmt).all())
    if not matched_secs:
        return [], "ticker"

    grouped: dict[int, list[Security]] = defaultdict(list)
    for sec in matched_secs:
        grouped[sec.entity_id].append(sec)

    entities = list(
        session.scalars(
            select(Entity).where(Entity.id.in_(list(grouped.keys()))).order_by(Entity.id.asc())
        ).all()
    )

    all_local = all(sec.ticker.upper() != ticker_upper for sec in matched_secs)
    field: MatchField = "local_ticker" if all_local else "ticker"

    candidates = [
        _build_candidate(
            session,
            ent,
            matched_by=field,
            matched_value=ticker_upper,
        )
        for ent in entities
    ]
    return candidates, field


def _match_by_canonical_name(session: Session, normalized: str) -> list[EntityCandidate]:
    target = normalized.casefold()
    entities = list(session.scalars(select(Entity).order_by(Entity.id.asc())).all())
    matched = [
        ent for ent in entities if _normalize_text(ent.canonical_name).casefold() == target
    ]
    return [
        _build_candidate(
            session, ent, matched_by="canonical_name", matched_value=ent.canonical_name
        )
        for ent in matched
    ]


def _match_by_aliases(session: Session, normalized: str) -> list[EntityCandidate]:
    target = normalized.casefold()
    entities = list(session.scalars(select(Entity).order_by(Entity.id.asc())).all())
    results: list[EntityCandidate] = []
    for ent in entities:
        aliases = ent.aliases_json or []
        matched_alias: str | None = None
        for alias in aliases:
            if isinstance(alias, str) and _normalize_text(alias).casefold() == target:
                matched_alias = alias
                break
        if matched_alias is not None:
            results.append(
                _build_candidate(
                    session, ent, matched_by="alias", matched_value=matched_alias
                )
            )
    return results


def resolve_entity_mention(
    session: Session,
    mention_text: str,
    *,
    exchange: str | None = None,
) -> EntityResolutionResult:
    """按 CIK / LEI / ticker / canonical_name / aliases_json 精确消歧并匹配 Entity。

    存在跨交易所同名 ticker 或同名/同别名歧义时，返回 `status="ambiguous"` 与候选列表，
    严禁盲目合并或随机挑选单一实体。
    """
    normalized = _normalize_text(mention_text)
    if not normalized:
        return EntityResolutionResult(
            mention_text=mention_text,
            normalized_mention="",
            status="unresolved",
            reason="Empty mention text",
        )

    # 1. CIK 精确匹配
    cik_candidates = _match_by_cik(session, normalized)
    if cik_candidates:
        return _finalize_candidates(
            mention_text=mention_text,
            normalized_mention=normalized,
            candidates=cik_candidates,
            matched_by="cik",
            ambiguous_reason=f"Multiple entities share CIK '{normalized}'",
        )

    # 2. LEI 精确匹配
    lei_candidates = _match_by_lei(session, normalized)
    if lei_candidates:
        return _finalize_candidates(
            mention_text=mention_text,
            normalized_mention=normalized,
            candidates=lei_candidates,
            matched_by="lei",
            ambiguous_reason=f"Multiple entities share LEI '{normalized}'",
        )

    # 3. Ticker / Local Ticker 匹配（含跨交易所歧义拦截）
    ticker_candidates, ticker_field = _match_by_ticker(
        session, normalized, exchange=exchange
    )
    if ticker_candidates:
        exchanges_desc = ", ".join(
            sorted({ex for cand in ticker_candidates for ex in cand.exchanges})
        )
        return _finalize_candidates(
            mention_text=mention_text,
            normalized_mention=normalized,
            candidates=ticker_candidates,
            matched_by=ticker_field,
            ambiguous_reason=(
                f"Ambiguous ticker '{normalized}' across exchanges ({exchanges_desc})"
            ),
        )

    # 4. Canonical Name 匹配
    name_candidates = _match_by_canonical_name(session, normalized)
    if name_candidates:
        return _finalize_candidates(
            mention_text=mention_text,
            normalized_mention=normalized,
            candidates=name_candidates,
            matched_by="canonical_name",
            ambiguous_reason=f"Multiple entities share canonical_name '{normalized}'",
        )

    # 5. Aliases JSON 匹配（如 "欧尼克" -> OKE）
    alias_candidates = _match_by_aliases(session, normalized)
    if alias_candidates:
        return _finalize_candidates(
            mention_text=mention_text,
            normalized_mention=normalized,
            candidates=alias_candidates,
            matched_by="alias",
            ambiguous_reason=f"Multiple entities share alias '{normalized}'",
        )

    return EntityResolutionResult(
        mention_text=mention_text,
        normalized_mention=normalized,
        status="unresolved",
        reason=f"No entity matched '{normalized}'",
    )
