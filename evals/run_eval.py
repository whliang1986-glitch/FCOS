"""Golden Seed 50 分类与锚点引用回归评估脚本（Phase D-04）。"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from pydantic import BaseModel, Field

PRIMARY_CATEGORIES: tuple[str, ...] = (
    "earnings_guidance",
    "supply_chain_capex",
    "macro_policy",
    "corporate_action",
    "product_tech",
    "market_rumor",
)

VALID_TIERS: tuple[str, ...] = ("S1", "S2", "S3", "S4")

DEFAULT_MACRO_F1_THRESHOLD: float = 0.85
DEFAULT_ANCHOR_VALIDITY_THRESHOLD: float = 0.95
DEFAULT_TOKEN_CONTAINMENT_THRESHOLD: float = 0.90

_ANCHOR_TAG_RE = re.compile(r"\[([A-Za-z]\d{3,})\]")
_TOKEN_RE = re.compile(r"[a-z0-9]+")


class GoldenSample(BaseModel):
    """精标黄金样本记录。"""

    id: str
    title: str
    anchored_text: str
    expected_category: str
    expected_tier: str
    expected_tickers: list[str]
    expected_anchor_id: str


class PredictionSample(BaseModel):
    """待评估模型预测记录。"""

    id: str
    predicted_category: str
    predicted_tier: str | None = None
    predicted_tickers: list[str] = Field(default_factory=list)
    predicted_anchor_id: str | None = None
    quote_text: str | None = None


class CategoryMetrics(BaseModel):
    """单个一级分类的 Precision / Recall / F1 统计。"""

    category: str
    support: int
    tp: int
    fp: int
    fn: int
    precision: float
    recall: float
    f1: float


class EvalReport(BaseModel):
    """结构化回归评估报告。"""

    total_samples: int
    matched_predictions: int
    macro_f1: float
    anchor_validity_rate: float
    valid_anchor_count: int
    tier_accuracy: float
    macro_f1_threshold: float
    anchor_validity_threshold: float
    passed_macro_f1: bool
    passed_anchor_validity: bool
    passed: bool
    per_category: dict[str, CategoryMetrics]
    missing_prediction_ids: list[str] = Field(default_factory=list)


def _normalize_anchor_id(anchor_id: str | None) -> str | None:
    if anchor_id is None:
        return None
    stripped = anchor_id.strip()
    if stripped.startswith("[") and stripped.endswith("]"):
        stripped = stripped[1:-1].strip()
    return stripped or None


def extract_anchor_paragraphs(anchored_text: str) -> dict[str, str]:
    """从带 `[P001]` 锚点的文本中解析每个锚点对应的段落正文。"""
    paragraphs: dict[str, str] = {}
    matches = list(_ANCHOR_TAG_RE.finditer(anchored_text))
    for idx, match in enumerate(matches):
        anchor_id = match.group(1)
        start = match.end()
        end = matches[idx + 1].start() if idx + 1 < len(matches) else len(anchored_text)
        body = anchored_text[start:end].strip()
        paragraphs[anchor_id] = body
    return paragraphs


def extract_anchor_ids(anchored_text: str) -> set[str]:
    """提取文本中出现的所有段落锚点 ID。"""
    return set(_ANCHOR_TAG_RE.findall(anchored_text))


def _tokenize(text: str) -> list[str]:
    return _TOKEN_RE.findall(text.lower())


def compute_token_containment(quote_text: str, paragraph_text: str) -> float:
    """计算引用短句在目标段落中的归一化 Token Containment 比率。"""
    quote_tokens = _tokenize(quote_text)
    if not quote_tokens:
        return 0.0
    paragraph_tokens = set(_tokenize(paragraph_text))
    hits = sum(1 for token in quote_tokens if token in paragraph_tokens)
    return hits / len(quote_tokens)


def _load_jsonl_dicts(path: Path) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    with path.open("r", encoding="utf-8") as handle:
        for line_num, raw_line in enumerate(handle, start=1):
            stripped = raw_line.strip()
            if not stripped:
                continue
            parsed = json.loads(stripped)
            if not isinstance(parsed, dict):
                raise ValueError(f"{path}:{line_num} must be a JSON object")
            records.append(parsed)
    return records


def load_golden_dataset(path: Path) -> list[GoldenSample]:
    """读取并校验 Golden JSONL 数据集。"""
    return [GoldenSample.model_validate(item) for item in _load_jsonl_dicts(path)]


def load_predictions(path: Path) -> list[PredictionSample]:
    """读取并校验预测结果 JSONL 文件。"""
    return [PredictionSample.model_validate(item) for item in _load_jsonl_dicts(path)]


def _coerce_golden(item: GoldenSample | Mapping[str, Any]) -> GoldenSample:
    if isinstance(item, GoldenSample):
        return item
    return GoldenSample.model_validate(dict(item))


def _coerce_prediction(item: PredictionSample | Mapping[str, Any]) -> PredictionSample:
    if isinstance(item, PredictionSample):
        return item
    return PredictionSample.model_validate(dict(item))


def evaluate_predictions(
    goldens: Sequence[GoldenSample | Mapping[str, Any]],
    predictions: Sequence[PredictionSample | Mapping[str, Any]],
    *,
    macro_f1_threshold: float = DEFAULT_MACRO_F1_THRESHOLD,
    anchor_validity_threshold: float = DEFAULT_ANCHOR_VALIDITY_THRESHOLD,
    categories: Sequence[str] = PRIMARY_CATEGORIES,
) -> EvalReport:
    """评估预测结果：计算各类别 Precision/Recall/F1、Macro-F1 与锚点引用有效率。"""
    golden_items = [_coerce_golden(g) for g in goldens]
    pred_items = [_coerce_prediction(p) for p in predictions]
    pred_by_id: dict[str, PredictionSample] = {p.id: p for p in pred_items}

    total_samples = len(golden_items)
    matched_predictions = 0
    valid_anchor_count = 0
    tier_correct = 0
    missing_prediction_ids: list[str] = []

    tp_map: dict[str, int] = dict.fromkeys(categories, 0)
    fp_map: dict[str, int] = dict.fromkeys(categories, 0)
    fn_map: dict[str, int] = dict.fromkeys(categories, 0)
    support_map: dict[str, int] = dict.fromkeys(categories, 0)

    for golden in golden_items:
        expected_cat = golden.expected_category
        if expected_cat in support_map:
            support_map[expected_cat] += 1

        pred = pred_by_id.get(golden.id)
        if pred is None:
            missing_prediction_ids.append(golden.id)
            if expected_cat in fn_map:
                fn_map[expected_cat] += 1
            continue

        matched_predictions += 1
        pred_cat = pred.predicted_category

        if pred_cat == expected_cat:
            if expected_cat in tp_map:
                tp_map[expected_cat] += 1
        else:
            if expected_cat in fn_map:
                fn_map[expected_cat] += 1
            if pred_cat in fp_map:
                fp_map[pred_cat] += 1

        if pred.predicted_tier is not None and pred.predicted_tier == golden.expected_tier:
            tier_correct += 1

        anchor_paragraphs = extract_anchor_paragraphs(golden.anchored_text)
        norm_anchor = _normalize_anchor_id(pred.predicted_anchor_id)
        if norm_anchor is not None and norm_anchor in anchor_paragraphs:
            if pred.quote_text is None:
                valid_anchor_count += 1
            else:
                containment = compute_token_containment(
                    pred.quote_text, anchor_paragraphs[norm_anchor]
                )
                if containment >= DEFAULT_TOKEN_CONTAINMENT_THRESHOLD:
                    valid_anchor_count += 1

    per_category: dict[str, CategoryMetrics] = {}
    for category in categories:
        tp = tp_map[category]
        fp = fp_map[category]
        fn = fn_map[category]
        precision = tp / (tp + fp) if (tp + fp) > 0 else 0.0
        recall = tp / (tp + fn) if (tp + fn) > 0 else 0.0
        f1 = (2.0 * precision * recall) / (precision + recall) if (precision + recall) > 0 else 0.0
        per_category[category] = CategoryMetrics(
            category=category,
            support=support_map[category],
            tp=tp,
            fp=fp,
            fn=fn,
            precision=round(precision, 6),
            recall=round(recall, 6),
            f1=round(f1, 6),
        )

    macro_f1 = (
        sum(metrics.f1 for metrics in per_category.values()) / len(per_category)
        if per_category
        else 0.0
    )
    anchor_validity_rate = valid_anchor_count / total_samples if total_samples > 0 else 0.0
    tier_accuracy = tier_correct / total_samples if total_samples > 0 else 0.0

    passed_macro_f1 = macro_f1 >= macro_f1_threshold
    passed_anchor_validity = anchor_validity_rate >= anchor_validity_threshold
    passed = passed_macro_f1 and passed_anchor_validity

    return EvalReport(
        total_samples=total_samples,
        matched_predictions=matched_predictions,
        macro_f1=round(macro_f1, 6),
        anchor_validity_rate=round(anchor_validity_rate, 6),
        valid_anchor_count=valid_anchor_count,
        tier_accuracy=round(tier_accuracy, 6),
        macro_f1_threshold=macro_f1_threshold,
        anchor_validity_threshold=anchor_validity_threshold,
        passed_macro_f1=passed_macro_f1,
        passed_anchor_validity=passed_anchor_validity,
        passed=passed,
        per_category=per_category,
        missing_prediction_ids=missing_prediction_ids,
    )


def main(argv: Sequence[str] | None = None) -> int:
    """命令行入口：加载黄金集与预测集并输出 JSON 评估报告。"""
    parser = argparse.ArgumentParser(description="FCOS Golden Seed 50 regression evaluator")
    parser.add_argument(
        "--golden",
        type=Path,
        default=Path("evals/golden_50.jsonl"),
        help="Path to golden JSONL dataset",
    )
    parser.add_argument(
        "--predictions",
        type=Path,
        required=True,
        help="Path to predictions JSONL dataset",
    )
    parser.add_argument(
        "--macro-f1-threshold",
        type=float,
        default=DEFAULT_MACRO_F1_THRESHOLD,
    )
    parser.add_argument(
        "--anchor-threshold",
        type=float,
        default=DEFAULT_ANCHOR_VALIDITY_THRESHOLD,
    )
    args = parser.parse_args(list(argv) if argv is not None else None)

    goldens = load_golden_dataset(args.golden)
    predictions = load_predictions(args.predictions)
    report = evaluate_predictions(
        goldens,
        predictions,
        macro_f1_threshold=args.macro_f1_threshold,
        anchor_validity_threshold=args.anchor_threshold,
    )
    print(report.model_dump_json(indent=2))
    return 0 if report.passed else 1


if __name__ == "__main__":
    sys.exit(main())
