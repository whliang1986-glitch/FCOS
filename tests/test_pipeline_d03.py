"""Phase D-03 单元测试：阶段二结构化事件聚类归并与独立证据源计数。"""

from datetime import date

import pytest

from pipeline.event_clustering import (
    ClusteredEvent,
    EventItemInput,
    cluster_item_to_event,
    cluster_items,
    compute_independent_source_count,
    compute_item_similarity,
)


def test_reuters_and_bloomberg_tsmc_cowos_expansion_merge_and_count_two_sources() -> None:
    """路透与彭博对同一台积电 CoWoS 扩产事件的报道成功归并并计为 2 个独立源。"""
    reuters_item = EventItemInput(
        item_id="item-reuters-1",
        primary_ticker="TSM",
        entity_id=2330,
        event_type="capacity_expansion",
        effective_date=date(2026, 10, 15),
        headline="TSMC plans to expand CoWoS advanced packaging capacity to 80,000 wpm",
        summary=(
            "TSMC will expand CoWoS packaging capacity to 80,000 wafers per month "
            "in 2026 with $5B capital expenditure."
        ),
        key_metrics={"cowos_wpm": 80000, "capex_bn_usd": 5.0, "target_year": 2026},
        source_name="Reuters",
    )
    bloomberg_item = EventItemInput(
        item_id="item-bloomberg-1",
        primary_ticker="TSM",
        entity_id=2330,
        event_type="capacity_expansion",
        effective_date=date(2026, 10, 15),
        headline="TSMC boosts CoWoS packaging output target to 80,000 wafers monthly",
        summary=(
            "Taiwan Semiconductor Manufacturing Co. is ramping CoWoS capacity to "
            "80,000 wafers per month by 2026, investing $5B."
        ),
        key_metrics={"cowos_wpm": 80000, "capex_bn_usd": 5.0, "target_year": 2026},
        source_name="Bloomberg",
    )

    events: list[ClusteredEvent] = []
    ev1, is_new1 = cluster_item_to_event(reuters_item, events)
    ev2, is_new2 = cluster_item_to_event(bloomberg_item, events)

    assert is_new1 is True
    assert is_new2 is False
    assert len(events) == 1
    assert ev1 is ev2
    assert len(ev1.items) == 2
    assert ev1.independent_source_count == 2
    assert compute_independent_source_count(ev1) == 2
    assert ev1.metadata_json["independent_sources"] == ["bloomberg", "reuters"]


def test_reprint_chain_deduplicates_independent_sources() -> None:
    """同一原始报道的多次转载（origin_source / reprint_chain）只计 1 个独立源。"""
    reuters_original = EventItemInput(
        item_id="item-reuters",
        primary_ticker="TSM",
        entity_id=2330,
        event_type="capacity_expansion",
        effective_date=date(2026, 10, 15),
        headline="TSMC expands CoWoS capacity to 80,000 wpm",
        summary="TSMC will expand CoWoS packaging capacity to 80,000 wafers per month in 2026.",
        key_metrics={"cowos_wpm": 80000},
        source_name="Reuters",
    )
    yahoo_reprint = EventItemInput(
        item_id="item-yahoo-reprint",
        primary_ticker="TSM",
        entity_id=2330,
        event_type="capacity_expansion",
        effective_date=date(2026, 10, 15),
        headline="TSMC expands CoWoS capacity to 80,000 wpm",
        summary="TSMC will expand CoWoS packaging capacity to 80,000 wafers per month in 2026.",
        key_metrics={"cowos_wpm": 80000},
        source_name="Yahoo Finance",
        origin_source="Reuters",
        reprint_chain=["Reuters", "Yahoo Finance"],
    )
    msn_reprint = EventItemInput(
        item_id="item-msn-reprint",
        primary_ticker="TSM",
        entity_id=2330,
        event_type="capacity_expansion",
        effective_date=date(2026, 10, 15),
        headline="TSMC expands CoWoS capacity to 80,000 wpm",
        summary="TSMC will expand CoWoS packaging capacity to 80,000 wafers per month in 2026.",
        key_metrics={"cowos_wpm": 80000},
        source_name="MSN",
        reprint_chain=["https://www.reuters.com/tech/tsmc", "MSN"],
    )
    bloomberg_independent = EventItemInput(
        item_id="item-bloomberg",
        primary_ticker="TSM",
        entity_id=2330,
        event_type="capacity_expansion",
        effective_date=date(2026, 10, 15),
        headline="TSMC raises CoWoS packaging target to 80,000 wafers monthly",
        summary="TSMC is raising CoWoS packaging capacity to 80,000 wafers per month in 2026.",
        key_metrics={"cowos_wpm": 80000},
        source_name="Bloomberg.com",
    )

    events = cluster_items([reuters_original, yahoo_reprint, msn_reprint])
    assert len(events) == 1
    assert len(events[0].items) == 3
    assert events[0].independent_source_count == 1

    merged_event, is_new = cluster_item_to_event(bloomberg_independent, events)
    assert is_new is False
    assert len(merged_event.items) == 4
    assert merged_event.independent_source_count == 2
    assert compute_independent_source_count(merged_event.items) == 2


def test_same_day_different_events_remain_separate() -> None:
    """同一天同一公司的两件不同事件（如财报 vs 工厂停电）绝不合并。"""
    earnings_item = EventItemInput(
        item_id="item-earnings",
        primary_ticker="TSM",
        entity_id=2330,
        event_type="earnings",
        effective_date=date(2026, 10, 15),
        headline="TSMC Q3 revenue jumps 39% YoY to $23.5B",
        summary="TSMC reported Q3 revenue of $23.5B and gross margin of 57.8%, beating estimates.",
        key_metrics={"revenue_bn_usd": 23.5, "gross_margin_pct": 57.8},
        source_name="Reuters",
    )
    outage_item = EventItemInput(
        item_id="item-outage",
        primary_ticker="TSM",
        entity_id=2330,
        event_type="factory_outage",
        effective_date=date(2026, 10, 15),
        headline="Power outage briefly halts TSMC Tainan Fab 18",
        summary="A substation voltage dip caused a brief power outage at TSMC Fab 18 in Tainan.",
        key_metrics={"affected_fab": "Fab18", "downtime_hours": 2},
        source_name="Bloomberg",
    )

    events = cluster_items([earnings_item, outage_item])
    assert len(events) == 2
    assert {ev.event_type for ev in events} == {"earnings", "factory_outage"}
    assert all(ev.independent_source_count == 1 for ev in events)


def test_different_dates_never_merge_by_default() -> None:
    """不同日期的报道在默认窗口（date_window_days=0）下绝不误合并。"""
    day1_item = EventItemInput(
        item_id="item-day1",
        primary_ticker="TSM",
        entity_id=2330,
        event_type="capacity_expansion",
        effective_date=date(2026, 10, 15),
        headline="TSMC expands CoWoS capacity to 80,000 wpm",
        summary="TSMC will expand CoWoS packaging capacity to 80,000 wafers per month in 2026.",
        key_metrics={"cowos_wpm": 80000},
        source_name="Reuters",
    )
    day2_item = EventItemInput(
        item_id="item-day2",
        primary_ticker="TSM",
        entity_id=2330,
        event_type="capacity_expansion",
        effective_date=date(2026, 10, 16),
        headline="TSMC expands CoWoS capacity to 80,000 wpm",
        summary="TSMC will expand CoWoS packaging capacity to 80,000 wafers per month in 2026.",
        key_metrics={"cowos_wpm": 80000},
        source_name="Bloomberg",
    )

    events_strict = cluster_items([day1_item, day2_item])
    assert len(events_strict) == 2

    events_windowed = cluster_items([day1_item, day2_item], date_window_days=1)
    assert len(events_windowed) == 1
    assert events_windowed[0].independent_source_count == 2


def test_different_event_type_never_merges_even_with_high_text_similarity() -> None:
    """即使摘要高度相似，不同 event_type 也绝不误合并。"""
    item_a = EventItemInput(
        item_id="item-a",
        primary_ticker="TSM",
        event_type="guidance_update",
        effective_date=date(2026, 10, 15),
        headline="TSMC raises 2026 CoWoS capex guidance to $5B",
        summary="TSMC raises 2026 CoWoS capex guidance to $5B for 80,000 wpm capacity.",
        key_metrics={"capex_bn_usd": 5.0},
        source_name="Reuters",
    )
    item_b = EventItemInput(
        item_id="item-b",
        primary_ticker="TSM",
        event_type="capacity_expansion",
        effective_date=date(2026, 10, 15),
        headline="TSMC raises 2026 CoWoS capex guidance to $5B",
        summary="TSMC raises 2026 CoWoS capex guidance to $5B for 80,000 wpm capacity.",
        key_metrics={"capex_bn_usd": 5.0},
        source_name="Bloomberg",
    )

    assert compute_item_similarity(item_a, item_b) == pytest.approx(1.0)
    events = cluster_items([item_a, item_b])
    assert len(events) == 2


def test_chinese_reports_and_same_type_unrelated_events() -> None:
    """支持中文新闻二元组聚类，且同日同类型但内容无关的事件保持分离。"""
    cls_cowos = EventItemInput(
        item_id="item-cls",
        primary_ticker="TSM",
        event_type="capacity_expansion",
        effective_date=date(2026, 10, 15),
        headline="台积电宣布CoWoS先进封装扩产至8万片",
        summary="台积电计划2026年将CoWoS先进封装月产能扩产至80000片，资本开支50亿美元。",
        key_metrics={"cowos_wpm": 80000},
        source_name="财联社",
    )
    jiemian_cowos = EventItemInput(
        item_id="item-jiemian",
        primary_ticker="TSM",
        event_type="capacity_expansion",
        effective_date=date(2026, 10, 15),
        headline="台积电CoWoS封装月产能将扩产至80000片",
        summary="台积电将于2026年把CoWoS先进封装产能提升至每月80000片，投入50亿美元。",
        key_metrics={"cowos_wpm": 80000},
        source_name="界面新闻",
    )
    unrelated_same_type = EventItemInput(
        item_id="item-unrelated",
        primary_ticker="TSM",
        event_type="capacity_expansion",
        effective_date=date(2026, 10, 15),
        headline="TSMC Arizona Fab 21 begins 4nm cleanroom equipment installation",
        summary="TSMC Arizona Fab 21 started installing 4nm lithography tools in Phoenix.",
        key_metrics={"node_nm": 4, "location": "Arizona"},
        source_name="WSJ",
    )

    events = cluster_items([cls_cowos, jiemian_cowos, unrelated_same_type])
    assert len(events) == 2
    cowos_event = next(ev for ev in events if ev.key_metrics.get("cowos_wpm") == 80000)
    assert cowos_event.independent_source_count == 2
    assert len(cowos_event.items) == 2
