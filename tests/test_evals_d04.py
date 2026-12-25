"""Phase D-04 tests: Golden Seed 50 dataset & regression evaluation script."""

from __future__ import annotations

import json
from collections import Counter
from pathlib import Path

from evals.run_eval import (
    PRIMARY_CATEGORIES,
    VALID_TIERS,
    EvalReport,
    PredictionSample,
    evaluate_predictions,
    extract_anchor_ids,
    load_golden_dataset,
    main,
)

GOLDEN_PATH = Path("evals/golden_50.jsonl")


def test_golden_50_dataset_structure_and_coverage() -> None:
    """验证 golden_50.jsonl 恰好 50 条，均匀覆盖 6 大类、S1-S4 与核心实体及有效锚点。"""
    assert GOLDEN_PATH.exists(), "evals/golden_50.jsonl must exist"
    goldens = load_golden_dataset(GOLDEN_PATH)
    assert len(goldens) == 50

    ids = [item.id for item in goldens]
    assert len(set(ids)) == 50

    category_counts = Counter(item.expected_category for item in goldens)
    assert set(category_counts.keys()) == set(PRIMARY_CATEGORIES)
    for category in PRIMARY_CATEGORIES:
        assert category_counts[category] >= 8

    tier_counts = Counter(item.expected_tier for item in goldens)
    assert set(tier_counts.keys()) == set(VALID_TIERS)
    for tier in VALID_TIERS:
        assert tier_counts[tier] >= 10

    all_tickers = {ticker for item in goldens for ticker in item.expected_tickers}
    for required_ticker in ("NVDA", "TSM", "SPCX", "VST", "SKHYN"):
        assert required_ticker in all_tickers

    for item in goldens:
        assert item.title.strip()
        assert item.anchored_text.strip()
        assert len(item.expected_tickers) >= 1
        anchors = extract_anchor_ids(item.anchored_text)
        assert item.expected_anchor_id in anchors


def test_evaluate_predictions_passing_perfect_and_near_perfect() -> None:
    """验证达标场景（全对与高准确率）的指标计算与门槛判定。"""
    goldens = load_golden_dataset(GOLDEN_PATH)
    perfect_preds = [
        PredictionSample(
            id=g.id,
            predicted_category=g.expected_category,
            predicted_tier=g.expected_tier,
            predicted_tickers=list(g.expected_tickers),
            predicted_anchor_id=g.expected_anchor_id,
        )
        for g in goldens
    ]

    report = evaluate_predictions(goldens, perfect_preds)
    assert isinstance(report, EvalReport)
    assert report.total_samples == 50
    assert report.matched_predictions == 50
    assert report.macro_f1 == 1.0
    assert report.anchor_validity_rate == 1.0
    assert report.tier_accuracy == 1.0
    assert report.passed_macro_f1 is True
    assert report.passed_anchor_validity is True
    assert report.passed is True
    assert report.missing_prediction_ids == []

    # 模拟 2 条分类错误（Macro-F1 ~ 0.96 >= 0.85）与 1 条锚点无效（98% >= 95%）仍应达标
    near_preds = [p.model_copy() for p in perfect_preds]
    near_preds[0].predicted_category = "macro_policy"
    near_preds[10].predicted_category = "product_tech"
    near_preds[20].predicted_anchor_id = "P999"

    near_report = evaluate_predictions(goldens, near_preds)
    assert near_report.macro_f1 >= 0.85
    assert near_report.anchor_validity_rate == 0.98
    assert near_report.passed_macro_f1 is True
    assert near_report.passed_anchor_validity is True
    assert near_report.passed is True


def test_evaluate_predictions_failing_macro_f1_and_per_category_metrics() -> None:
    """验证 Macro-F1 不达标时的 Precision / Recall / F1 精确计算与失败判定。"""
    goldens = load_golden_dataset(GOLDEN_PATH)
    # 故意将半数以上样本错误预测为同一类，确保 Macro-F1 < 0.85，同时保持锚点全有效
    preds = []
    for idx, g in enumerate(goldens):
        pred_cat = g.expected_category if idx % 2 == 0 else "market_rumor"
        preds.append(
            PredictionSample(
                id=g.id,
                predicted_category=pred_cat,
                predicted_tier=g.expected_tier,
                predicted_anchor_id=g.expected_anchor_id,
            )
        )

    report = evaluate_predictions(goldens, preds)
    assert report.anchor_validity_rate == 1.0
    assert report.passed_anchor_validity is True
    assert report.macro_f1 < 0.85
    assert report.passed_macro_f1 is False
    assert report.passed is False

    # 验证单类 Precision / Recall / F1 与 TP/FP/FN 一致性
    rumor_metrics = report.per_category["market_rumor"]
    assert rumor_metrics.tp > 0
    assert rumor_metrics.fp > 0
    expected_prec = round(rumor_metrics.tp / (rumor_metrics.tp + rumor_metrics.fp), 6)
    expected_rec = round(rumor_metrics.tp / (rumor_metrics.tp + rumor_metrics.fn), 6)
    assert rumor_metrics.precision == expected_prec
    assert rumor_metrics.recall == expected_rec


def test_evaluate_predictions_failing_anchor_validity_and_containment() -> None:
    """验证锚点引用有效率不达标（含不存在锚点与 quote_text 不匹配）时的阈值判定。"""
    goldens = load_golden_dataset(GOLDEN_PATH)
    preds = [
        PredictionSample(
            id=g.id,
            predicted_category=g.expected_category,
            predicted_tier=g.expected_tier,
            predicted_anchor_id=g.expected_anchor_id,
        )
        for g in goldens
    ]

    # 制造 4 条无效锚点：2 条不存在锚点，2 条 quote_text 与段落无关（containment < 0.90）
    preds[0].predicted_anchor_id = "P999"
    preds[1].predicted_anchor_id = None
    preds[2].quote_text = "completely fabricated hallucinated sentence unrelated to semiconductor"
    preds[3].quote_text = "hallucinated numbers 999 billion unauthorized claim"

    # 同时验证合法 quote_text 满足 >= 0.90 containment 可以通过
    preds[4].quote_text = "Vistra Corp. raised its 2026 ongoing operations Adjusted EBITDA guidance"

    report = evaluate_predictions(goldens, preds)
    assert report.macro_f1 == 1.0
    assert report.passed_macro_f1 is True
    assert report.valid_anchor_count == 46
    assert report.anchor_validity_rate == 0.92
    assert report.passed_anchor_validity is False
    assert report.passed is False


def test_evaluate_predictions_missing_predictions_and_cli_exit_codes(tmp_path: Path) -> None:
    """验证缺失预测样本统计及 CLI 入口退出码（达标 0 / 不达标 1）。"""
    goldens = load_golden_dataset(GOLDEN_PATH)
    pass_file = tmp_path / "pass_preds.jsonl"
    fail_file = tmp_path / "fail_preds.jsonl"

    with pass_file.open("w", encoding="utf-8") as handle:
        for g in goldens:
            row = {
                "id": g.id,
                "predicted_category": g.expected_category,
                "predicted_tier": g.expected_tier,
                "predicted_anchor_id": g.expected_anchor_id,
            }
            handle.write(json.dumps(row) + "\n")

    with fail_file.open("w", encoding="utf-8") as handle:
        for g in goldens[:40]:
            row = {
                "id": g.id,
                "predicted_category": "earnings_guidance",
                "predicted_anchor_id": "P999",
            }
            handle.write(json.dumps(row) + "\n")

    assert main(["--golden", str(GOLDEN_PATH), "--predictions", str(pass_file)]) == 0
    assert main(["--golden", str(GOLDEN_PATH), "--predictions", str(fail_file)]) == 1
