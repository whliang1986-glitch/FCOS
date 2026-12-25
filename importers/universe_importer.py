"""Phase C-01: 109 条研究资产宇宙与多维行业标签导入器。"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

import yaml
from sqlalchemy import select
from sqlalchemy.orm import Session

from domain.models.universe import (
    Entity,
    EntityIndustryTag,
    IndustryTag,
    MembershipChangeLog,
    ResearchUniverse,
    Security,
    UniverseMembership,
)

DEFAULT_SEED_PATH = (
    Path(__file__).resolve().parent.parent / "docs" / "universe" / "seed_109_resolved.yaml"
)
DEFAULT_TAXONOMY_PATH = (
    Path(__file__).resolve().parent.parent / "docs" / "universe" / "taxonomy_tags.yaml"
)

GROUP_TO_TAG_SLUG: dict[str, str] = {
    "指数与主题 ETF": "asset-mgmt-alts",
    "大型科技与互联网": "cloud-ai-infra",
    "半导体与存储": "semiconductors",
    "AI 基础设施与电气设备": "cloud-ai-infra",
    "航天与国防": "aerospace-defense",
    "金融": "financials",
    "必需消费与零售": "consumer-retail",
    "医疗健康": "healthcare",
    "工业与运输": "industrial-auto",
    "原材料与矿业": "materials-mining",
    "油气与中游": "oil-gas-ep",
    "电力公用事业与核能": "power-utilities",
}

TIER_PRIORITY: dict[str, int] = {
    "T1": 10,
    "T2": 50,
    "T3": 100,
}


@dataclass(frozen=True)
class ImportPreview:
    """导入预览差异统计。"""

    added: int
    updated: int
    unchanged: int
    conflicts: int
    conflict_messages: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class ImportCommitResult:
    """导入提交结果统计。"""

    universe_id: str
    entities_created: int
    entities_updated: int
    securities_created: int
    securities_updated: int
    memberships_created: int
    memberships_updated: int
    memberships_unchanged: int
    change_logs_created: int
    tags_created: int
    tags_updated: int
    entity_tags_created: int
    entity_tags_updated: int


@dataclass(frozen=True)
class TaggedEntityInfo:
    """按行业标签反查的企业与分部暴露信息。"""

    entity_id: int
    canonical_name: str
    entity_type: str
    tag_slug: str
    tag_name: str
    is_primary: bool
    exposure_level: str
    segment_note: str | None
    tickers: list[str]


@dataclass(frozen=True)
class _DesiredTagSpec:
    tag_slug: str
    is_primary: bool
    exposure_level: str
    segment_note: str | None


def _load_yaml_dict(path: str | Path) -> dict[str, Any]:
    raw = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"Expected YAML mapping in {path}")
    return raw


def _parse_ipo_date(value: Any) -> date | None:
    if value is None:
        return None
    if isinstance(value, date) and not isinstance(value, datetime):
        return value
    if isinstance(value, str):
        return date.fromisoformat(value)
    raise ValueError(f"Unsupported ipo_date value: {value!r}")


def _build_coverage_note(asset: dict[str, Any]) -> str | None:
    cov = asset.get("coverage_note")
    note = asset.get("note")
    parts = [str(p) for p in (cov, note) if p]
    return "; ".join(parts) if parts else None


def _security_key(asset: dict[str, Any]) -> tuple[str, str, str]:
    return (
        str(asset["exchange"]),
        str(asset["ticker"]),
        str(asset.get("asset_type", "EQUITY")),
    )


def _collect_entity_tag_specs(
    assets: list[dict[str, Any]],
    multi_mappings: dict[str, list[dict[str, Any]]],
) -> dict[str, dict[str, _DesiredTagSpec]]:
    """按 canonical_name (issuer) 聚合每个实体的全部目标标签映射。"""
    by_issuer: dict[str, dict[str, _DesiredTagSpec]] = {}

    for asset in assets:
        issuer = str(asset["issuer"])
        ticker = str(asset["ticker"])
        specs = by_issuer.setdefault(issuer, {})

        for entry in multi_mappings.get(ticker, []):
            slug = str(entry["tag"])
            specs[slug] = _DesiredTagSpec(
                tag_slug=slug,
                is_primary=bool(entry.get("is_primary", False)),
                exposure_level=str(entry.get("exposure", "significant")),
                segment_note=str(entry["segment_note"]) if entry.get("segment_note") else None,
            )

    for asset in assets:
        issuer = str(asset["issuer"])
        group = str(asset["group"])
        base_slug = GROUP_TO_TAG_SLUG.get(group)
        if base_slug is None:
            continue
        specs = by_issuer.setdefault(issuer, {})
        if base_slug not in specs:
            has_primary = any(spec.is_primary for spec in specs.values())
            specs[base_slug] = _DesiredTagSpec(
                tag_slug=base_slug,
                is_primary=not has_primary,
                exposure_level="core",
                segment_note=f"主行业归属：{group}",
            )

    return by_issuer


def _validate_inputs(
    seed: dict[str, Any],
    taxonomy: dict[str, Any],
) -> list[str]:
    conflicts: list[str] = []
    assets: list[dict[str, Any]] = seed.get("assets", [])
    tags: list[dict[str, Any]] = taxonomy.get("tags", [])
    multi_mappings: dict[str, list[dict[str, Any]]] = taxonomy.get("multi_industry_mappings", {})

    tag_slugs = {str(t["slug"]) for t in tags}

    for tag in tags:
        parent = tag.get("parent")
        if parent is not None and str(parent) not in tag_slugs:
            conflicts.append(f"Tag {tag['slug']} references missing parent {parent}")

    seen_sec_keys: set[tuple[str, str, str]] = set()
    for asset in assets:
        sec_key = _security_key(asset)
        if sec_key in seen_sec_keys:
            conflicts.append(f"Duplicate security key in seed: {sec_key}")
        seen_sec_keys.add(sec_key)

        group = str(asset["group"])
        base_slug = GROUP_TO_TAG_SLUG.get(group)
        if base_slug is None or base_slug not in tag_slugs:
            conflicts.append(f"Asset {asset['ticker']} has unmapped group: {group}")

    for ticker, entries in multi_mappings.items():
        for entry in entries:
            slug = str(entry["tag"])
            if slug not in tag_slugs:
                conflicts.append(
                    f"multi_industry_mappings[{ticker}] references unknown tag: {slug}"
                )

    return conflicts


def _entity_changed(entity: Entity, asset: dict[str, Any]) -> bool:
    expected_type = "ETF" if asset.get("asset_type") == "ETF" else "COMPANY"
    expected_aliases = list(asset.get("aliases", []))
    return (
        entity.entity_type != expected_type
        or entity.sector_group != str(asset["group"])
        or (bool(expected_aliases) and entity.aliases_json != expected_aliases)
    )


def _security_changed(security: Security, asset: dict[str, Any]) -> bool:
    return (
        security.currency != str(asset.get("currency", "USD"))
        or security.filing_regime != str(asset.get("filing_regime", "10-K/8-K"))
        or security.adr_ratio != asset.get("adr_ratio")
        or security.local_exchange != asset.get("local_exchange")
        or security.local_ticker != asset.get("local_ticker")
        or security.ipo_date != _parse_ipo_date(asset.get("ipo_date"))
        or security.coverage_note != _build_coverage_note(asset)
    )


def _membership_changed(membership: UniverseMembership, asset: dict[str, Any]) -> bool:
    tier = str(asset["tier"])
    priority = TIER_PRIORITY.get(tier, 100)
    return (
        membership.tier != tier
        or membership.status != "active"
        or membership.priority != priority
    )


def preview_universe_import(
    session: Session,
    seed_path: str | Path = DEFAULT_SEED_PATH,
    taxonomy_path: str | Path = DEFAULT_TAXONOMY_PATH,
) -> ImportPreview:
    """只读预览研究资产宇宙导入差异（新增/更新/未变更/冲突数量）。"""
    seed = _load_yaml_dict(seed_path)
    taxonomy = _load_yaml_dict(taxonomy_path)

    conflict_messages = _validate_inputs(seed, taxonomy)
    assets: list[dict[str, Any]] = seed.get("assets", [])
    multi_mappings: dict[str, list[dict[str, Any]]] = taxonomy.get("multi_industry_mappings", {})
    universe_id = str(seed["universe_id"])

    existing_entities = {
        e.canonical_name: e for e in session.scalars(select(Entity)).all()
    }
    existing_entities_by_id = {e.id: e for e in existing_entities.values()}
    existing_securities = {
        (s.exchange, s.ticker, s.asset_type): s for s in session.scalars(select(Security)).all()
    }
    existing_memberships = {
        m.security_id: m
        for m in session.scalars(
            select(UniverseMembership).where(UniverseMembership.universe_id == universe_id)
        ).all()
    }
    existing_tags = {t.slug: t for t in session.scalars(select(IndustryTag)).all()}
    existing_entity_tags: dict[tuple[int, int], EntityIndustryTag] = {
        (et.entity_id, et.tag_id): et
        for et in session.scalars(select(EntityIndustryTag)).all()
    }

    desired_tags_by_issuer = _collect_entity_tag_specs(assets, multi_mappings)

    added = 0
    updated = 0
    unchanged = 0
    conflicts = len(conflict_messages)

    for asset in assets:
        sec_key = _security_key(asset)
        issuer = str(asset["issuer"])
        security = existing_securities.get(sec_key)

        if security is None:
            added += 1
            continue

        sec_entity = existing_entities_by_id.get(security.entity_id)
        if sec_entity is not None and sec_entity.canonical_name != issuer:
            conflicts += 1
            conflict_messages.append(
                f"Security {sec_key} belongs to {sec_entity.canonical_name!r}, not {issuer!r}"
            )
            continue

        membership = existing_memberships.get(security.id)
        if membership is None:
            added += 1
            continue

        entity = existing_entities.get(issuer)
        is_dirty = (
            entity is None
            or _entity_changed(entity, asset)
            or _security_changed(security, asset)
            or _membership_changed(membership, asset)
        )

        if not is_dirty and entity is not None:
            for spec in desired_tags_by_issuer.get(issuer, {}).values():
                tag = existing_tags.get(spec.tag_slug)
                if tag is None:
                    is_dirty = True
                    break
                rel = existing_entity_tags.get((entity.id, tag.id))
                if rel is None or (
                    rel.is_primary != spec.is_primary
                    or rel.exposure_level != spec.exposure_level
                    or rel.segment_note != spec.segment_note
                ):
                    is_dirty = True
                    break

        if is_dirty:
            updated += 1
        else:
            unchanged += 1

    return ImportPreview(
        added=added,
        updated=updated,
        unchanged=unchanged,
        conflicts=conflicts,
        conflict_messages=conflict_messages,
    )


def _upsert_universe(session: Session, seed: dict[str, Any]) -> ResearchUniverse:
    universe_id = str(seed["universe_id"])
    universe = session.get(ResearchUniverse, universe_id)
    description = str(seed["source_document"]) if seed.get("source_document") else None
    if universe is None:
        universe = ResearchUniverse(
            id=universe_id,
            name=universe_id,
            description=description,
            is_active=True,
        )
        session.add(universe)
        session.flush()
    else:
        if universe.description != description:
            universe.description = description
        if not universe.is_active:
            universe.is_active = True
    return universe


def _upsert_tags(
    session: Session,
    tags_data: list[dict[str, Any]],
) -> tuple[dict[str, IndustryTag], int, int]:
    existing = {t.slug: t for t in session.scalars(select(IndustryTag)).all()}
    created = 0
    updated = 0

    for item in tags_data:
        slug = str(item["slug"])
        name = str(item["name"])
        tag_type = str(item.get("tag_type", "sub_industry"))
        tag = existing.get(slug)
        if tag is None:
            tag = IndustryTag(slug=slug, name=name, tag_type=tag_type, is_active=True)
            session.add(tag)
            existing[slug] = tag
            created += 1
        else:
            changed = False
            if tag.name != name:
                tag.name = name
                changed = True
            if tag.tag_type != tag_type:
                tag.tag_type = tag_type
                changed = True
            if not tag.is_active:
                tag.is_active = True
                changed = True
            if changed:
                updated += 1

    session.flush()

    for item in tags_data:
        slug = str(item["slug"])
        parent_slug = item.get("parent")
        parent_id = existing[str(parent_slug)].id if parent_slug is not None else None
        tag = existing[slug]
        if tag.parent_tag_id != parent_id:
            tag.parent_tag_id = parent_id

    session.flush()
    return existing, created, updated


def _execute_commit(
    session: Session,
    seed: dict[str, Any],
    taxonomy: dict[str, Any],
) -> ImportCommitResult:
    conflicts = _validate_inputs(seed, taxonomy)
    if conflicts:
        raise ValueError("Universe import validation failed: " + "; ".join(conflicts))

    now_utc = datetime.now(UTC)
    assets: list[dict[str, Any]] = seed.get("assets", [])
    tags_data: list[dict[str, Any]] = taxonomy.get("tags", [])
    multi_mappings: dict[str, list[dict[str, Any]]] = taxonomy.get("multi_industry_mappings", {})

    universe = _upsert_universe(session, seed)
    tags_by_slug, tags_created, tags_updated = _upsert_tags(session, tags_data)

    entities_by_name = {e.canonical_name: e for e in session.scalars(select(Entity)).all()}
    securities_by_key = {
        (s.exchange, s.ticker, s.asset_type): s for s in session.scalars(select(Security)).all()
    }
    memberships_by_sec_id = {
        m.security_id: m
        for m in session.scalars(
            select(UniverseMembership).where(UniverseMembership.universe_id == universe.id)
        ).all()
    }

    entities_created = 0
    entities_updated = 0
    securities_created = 0
    securities_updated = 0
    memberships_created = 0
    memberships_updated = 0
    memberships_unchanged = 0
    change_logs_created = 0

    updated_entities: set[int] = set()
    securities_by_ticker: dict[str, Security] = {}

    for asset in assets:
        issuer = str(asset["issuer"])
        expected_type = "ETF" if asset.get("asset_type") == "ETF" else "COMPANY"
        expected_aliases = list(asset.get("aliases", []))

        entity = entities_by_name.get(issuer)
        if entity is None:
            entity = Entity(
                canonical_name=issuer,
                entity_type=expected_type,
                is_public=True,
                sector_group=str(asset["group"]),
                aliases_json=expected_aliases,
            )
            session.add(entity)
            session.flush()
            entities_by_name[issuer] = entity
            entities_created += 1
        elif _entity_changed(entity, asset):
            entity.entity_type = expected_type
            entity.sector_group = str(asset["group"])
            if expected_aliases:
                entity.aliases_json = expected_aliases
            if entity.id not in updated_entities:
                entities_updated += 1
                updated_entities.add(entity.id)

        sec_key = _security_key(asset)
        security = securities_by_key.get(sec_key)
        ipo_date = _parse_ipo_date(asset.get("ipo_date"))
        coverage_note = _build_coverage_note(asset)

        if security is None:
            security = Security(
                entity_id=entity.id,
                ticker=str(asset["ticker"]),
                exchange=str(asset["exchange"]),
                asset_type=str(asset.get("asset_type", "EQUITY")),
                currency=str(asset.get("currency", "USD")),
                filing_regime=str(asset.get("filing_regime", "10-K/8-K")),
                adr_ratio=asset.get("adr_ratio"),
                local_exchange=asset.get("local_exchange"),
                local_ticker=asset.get("local_ticker"),
                ipo_date=ipo_date,
                coverage_note=coverage_note,
            )
            session.add(security)
            session.flush()
            securities_by_key[sec_key] = security
            securities_created += 1
        else:
            if security.entity_id != entity.id:
                raise ValueError(
                    f"Security {sec_key} already bound to entity_id={security.entity_id}, "
                    f"cannot rebind to {issuer!r}"
                )
            if _security_changed(security, asset):
                security.currency = str(asset.get("currency", "USD"))
                security.filing_regime = str(asset.get("filing_regime", "10-K/8-K"))
                security.adr_ratio = asset.get("adr_ratio")
                security.local_exchange = asset.get("local_exchange")
                security.local_ticker = asset.get("local_ticker")
                security.ipo_date = ipo_date
                security.coverage_note = coverage_note
                securities_updated += 1

        securities_by_ticker[security.ticker] = security

        tier = str(asset["tier"])
        priority = TIER_PRIORITY.get(tier, 100)
        membership = memberships_by_sec_id.get(security.id)

        if membership is None:
            membership = UniverseMembership(
                universe_id=universe.id,
                security_id=security.id,
                tier=tier,
                status="active",
                priority=priority,
                added_at=now_utc,
                ended_at=None,
            )
            session.add(membership)
            session.flush()
            memberships_by_sec_id[security.id] = membership
            memberships_created += 1

            session.add(
                MembershipChangeLog(
                    membership_id=membership.id,
                    action="added",
                    old_values=None,
                    new_values={"tier": tier, "status": "active", "priority": priority},
                    actor="universe_importer",
                    reason="Initial/seed universe import",
                    created_at=now_utc,
                )
            )
            change_logs_created += 1
        elif _membership_changed(membership, asset):
            old_values = {
                "tier": membership.tier,
                "status": membership.status,
                "priority": membership.priority,
            }
            new_values = {"tier": tier, "status": "active", "priority": priority}
            membership.tier = tier
            membership.status = "active"
            membership.priority = priority
            membership.ended_at = None
            memberships_updated += 1

            session.add(
                MembershipChangeLog(
                    membership_id=membership.id,
                    action="updated",
                    old_values=old_values,
                    new_values=new_values,
                    actor="universe_importer",
                    reason="Universe import update",
                    created_at=now_utc,
                )
            )
            change_logs_created += 1
        else:
            memberships_unchanged += 1

    # Second pass: resolve predecessor_entity_id (e.g., SNDK -> WDC)
    for asset in assets:
        pred_ticker = asset.get("predecessor_ticker")
        if not pred_ticker:
            continue
        pred_sec = securities_by_ticker.get(str(pred_ticker))
        if pred_sec is None:
            continue
        entity = entities_by_name[str(asset["issuer"])]
        if entity.predecessor_entity_id != pred_sec.entity_id:
            entity.predecessor_entity_id = pred_sec.entity_id

    # Upsert EntityIndustryTag mappings
    existing_entity_tags = {
        (et.entity_id, et.tag_id): et
        for et in session.scalars(select(EntityIndustryTag)).all()
    }
    desired_tags_by_issuer = _collect_entity_tag_specs(assets, multi_mappings)
    entity_tags_created = 0
    entity_tags_updated = 0

    for issuer, specs in desired_tags_by_issuer.items():
        entity = entities_by_name[issuer]
        for spec in specs.values():
            tag = tags_by_slug[spec.tag_slug]
            rel = existing_entity_tags.get((entity.id, tag.id))
            if rel is None:
                rel = EntityIndustryTag(
                    entity_id=entity.id,
                    tag_id=tag.id,
                    is_primary=spec.is_primary,
                    exposure_level=spec.exposure_level,
                    segment_note=spec.segment_note,
                    evidence_tier="A",
                    effective_at=now_utc,
                    observed_at=now_utc,
                )
                session.add(rel)
                existing_entity_tags[(entity.id, tag.id)] = rel
                entity_tags_created += 1
            elif (
                rel.is_primary != spec.is_primary
                or rel.exposure_level != spec.exposure_level
                or rel.segment_note != spec.segment_note
            ):
                rel.is_primary = spec.is_primary
                rel.exposure_level = spec.exposure_level
                rel.segment_note = spec.segment_note
                entity_tags_updated += 1

    session.flush()

    return ImportCommitResult(
        universe_id=universe.id,
        entities_created=entities_created,
        entities_updated=entities_updated,
        securities_created=securities_created,
        securities_updated=securities_updated,
        memberships_created=memberships_created,
        memberships_updated=memberships_updated,
        memberships_unchanged=memberships_unchanged,
        change_logs_created=change_logs_created,
        tags_created=tags_created,
        tags_updated=tags_updated,
        entity_tags_created=entity_tags_created,
        entity_tags_updated=entity_tags_updated,
    )


def commit_universe_import(
    session: Session,
    seed_path: str | Path = DEFAULT_SEED_PATH,
    taxonomy_path: str | Path = DEFAULT_TAXONOMY_PATH,
) -> ImportCommitResult:
    """在事务内幂等写入研究资产宇宙、实体、证券、成员关系、审计日志与多维行业标签。"""
    seed = _load_yaml_dict(seed_path)
    taxonomy = _load_yaml_dict(taxonomy_path)

    if session.in_transaction():
        with session.begin_nested():
            result = _execute_commit(session, seed, taxonomy)
        session.commit()
        return result

    with session.begin():
        return _execute_commit(session, seed, taxonomy)


def query_entities_by_tag(session: Session, tag_slug: str) -> list[TaggedEntityInfo]:
    """按行业/主题标签 slug 反查该标签下所有企业及其分部说明与证券代码。"""
    tag = session.scalar(select(IndustryTag).where(IndustryTag.slug == tag_slug))
    if tag is None:
        return []

    rows = session.execute(
        select(EntityIndustryTag, Entity)
        .join(Entity, Entity.id == EntityIndustryTag.entity_id)
        .where(EntityIndustryTag.tag_id == tag.id)
        .order_by(EntityIndustryTag.is_primary.desc(), Entity.canonical_name.asc())
    ).all()

    if not rows:
        return []

    entity_ids = [entity.id for _, entity in rows]
    sec_rows = session.execute(
        select(Security.entity_id, Security.ticker)
        .where(Security.entity_id.in_(entity_ids))
        .order_by(Security.id.asc())
    ).all()

    tickers_by_entity: dict[int, list[str]] = {}
    for entity_id, ticker in sec_rows:
        tickers_by_entity.setdefault(entity_id, []).append(ticker)

    return [
        TaggedEntityInfo(
            entity_id=entity.id,
            canonical_name=entity.canonical_name,
            entity_type=entity.entity_type,
            tag_slug=tag.slug,
            tag_name=tag.name,
            is_primary=rel.is_primary,
            exposure_level=rel.exposure_level,
            segment_note=rel.segment_note,
            tickers=tickers_by_entity.get(entity.id, []),
        )
        for rel, entity in rows
    ]
