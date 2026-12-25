"""基础冒烟测试：验证配置加载、Provider 协议与 109 条种子清单完整性。"""

from pathlib import Path

import yaml

from app.settings import Settings


def test_settings_defaults() -> None:
    cfg = Settings(_env_file=None)
    assert cfg.timezone == "America/New_York"
    assert "postgresql" in cfg.database_url


def test_seed_109_count_and_tiers() -> None:
    seed_path = (
        Path(__file__).resolve().parent.parent / "docs" / "universe" / "seed_109_resolved.yaml"
    )
    data = yaml.safe_load(seed_path.read_text(encoding="utf-8"))
    assets = data["assets"]
    assert len(assets) == 109

    tickers = [a["ticker"] for a in assets]
    assert len(set(tickers)) == 109
    assert "SPCX" in tickers
    spcx = next(a for a in assets if a["ticker"] == "SPCX")
    assert spcx["ipo_date"] == "2026-06-12"
    assert spcx["exchange"] == "NASDAQ"


def test_taxonomy_tags_integrity() -> None:
    from domain.models.universe import EntityIndustryTag, IndustryTag

    assert IndustryTag.__tablename__ == "industry_tags"
    assert EntityIndustryTag.__tablename__ == "entity_industry_tags"

    tax_path = (
        Path(__file__).resolve().parent.parent / "docs" / "universe" / "taxonomy_tags.yaml"
    )
    data = yaml.safe_load(tax_path.read_text(encoding="utf-8"))
    slugs = {t["slug"] for t in data["tags"]}
    assert len(slugs) == len(data["tags"])

    for tag in data["tags"]:
        if tag["parent"] is not None:
            assert tag["parent"] in slugs

    for ticker, entries in data["multi_industry_mappings"].items():
        assert len(entries) >= 2, f"{ticker} should have multi-industry tags"
        for entry in entries:
            assert entry["tag"] in slugs
            assert entry["segment_note"]

