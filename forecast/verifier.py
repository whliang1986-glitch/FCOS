"""到期自动验证与校准评估（Phase F1-03）：对照实际行情与朴素基准生成 Outcome 与 Evaluation。"""

from __future__ import annotations

import math
from collections.abc import Sequence
from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from domain.models.market_forecast import Evaluation, Outcome, Prediction
from forecast.baselines import (
    DEFAULT_FLAT_THRESHOLD,
    BaselinePrediction,
    Direction,
    classify_direction,
)
from forecast.engine import ensure_utc

MIN_SAMPLE_FOR_RANKING = 100
_PROB_EPS = 1e-15


class BaselineEvaluationResult(BaseModel):
    """单个朴素基准在单条预测到期时的评估结果。"""

    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1)
    direction: Direction
    is_hit: bool
    brier_score: float = Field(ge=0.0, le=1.0)
    log_loss: float = Field(ge=0.0)
    abs_return_error: float = Field(ge=0.0)


class SettlementResult(BaseModel):
    """单条预测到期结算结果（包含模型与朴素基准评估）。"""

    model_config = ConfigDict(extra="forbid")

    prediction_id: int | None = None
    prediction_key: str = Field(min_length=1)
    realized_direction: Direction
    realized_return: float
    benchmark_return: float
    excess_return: float
    resolved_at: datetime
    is_hit: bool
    brier_score: float = Field(ge=0.0, le=1.0)
    log_loss: float = Field(ge=0.0)
    abs_return_error: float = Field(ge=0.0)
    baseline_results: dict[str, BaselineEvaluationResult] = Field(default_factory=dict)


class RankingEntry(BaseModel):
    """样本数 >= 100 时生成的模型/基准排名条目。"""

    model_config = ConfigDict(extra="forbid")

    name: str
    rank: int = Field(ge=1)
    hit_count: int = Field(ge=0)
    hit_rate: float = Field(ge=0.0, le=1.0)
    mean_brier_score: float = Field(ge=0.0)
    mean_log_loss: float = Field(ge=0.0)


class VerificationSummary(BaseModel):
    """批量评估汇总：sample_count < 100 时强制抑制排名结论。"""

    model_config = ConfigDict(extra="forbid")

    sample_count: int = Field(ge=0)
    hit_count: int = Field(ge=0)
    hit_rate: float = Field(ge=0.0, le=1.0)
    mean_brier_score: float = Field(ge=0.0)
    mean_log_loss: float = Field(ge=0.0)
    mae_return: float = Field(ge=0.0)
    ranking_suppressed: bool
    model_rank: int | None = None
    ranking_conclusion: str | None = None
    ranked_entries: list[RankingEntry] = Field(default_factory=list)


def compute_brier_score(probability: float, is_hit: bool) -> float:
    """计算二元命中 Brier Score = (p - y)^2。"""
    p = max(0.0, min(1.0, probability))
    y = 1.0 if is_hit else 0.0
    return (p - y) ** 2


def compute_log_loss(probability: float, is_hit: bool) -> float:
    """计算二元对数损失 Log Loss（带数值裁剪防溢出）。"""
    p = max(_PROB_EPS, min(1.0 - _PROB_EPS, probability))
    if is_hit:
        return -math.log(p)
    return -math.log(1.0 - p)


class OutcomeVerifier:
    """到期自动验证器：生成 Outcome 与 Evaluation，并在样本不足 100 时抑制排名结论。"""

    def __init__(
        self,
        *,
        flat_threshold: float = DEFAULT_FLAT_THRESHOLD,
        metric_version: str = "v1",
        min_sample_for_ranking: int = MIN_SAMPLE_FOR_RANKING,
    ) -> None:
        self._flat_threshold = flat_threshold
        self._metric_version = metric_version
        self._min_sample_for_ranking = min_sample_for_ranking

    def settle_prediction(
        self,
        *,
        prediction: Prediction,
        resolved_at: datetime,
        realized_return: float,
        baselines: dict[str, BaselinePrediction] | None = None,
        benchmark_name: str = "hold_benchmark",
        session: Session | None = None,
    ) -> SettlementResult:
        """对单个到期 Prediction 进行结算，生成 Outcome 与 Evaluation。"""
        resolved_utc = ensure_utc(resolved_at)
        target_utc = ensure_utc(prediction.target_at)
        if resolved_utc < target_utc:
            raise ValueError(
                f"Cannot settle prediction {prediction.prediction_key!r} before target_at: "
                f"resolved_at={resolved_utc.isoformat()} < target_at={target_utc.isoformat()}"
            )

        realized_dir = classify_direction(realized_return, flat_threshold=self._flat_threshold)
        bench_ret = 0.0
        if baselines and benchmark_name in baselines:
            bench_ret = baselines[benchmark_name].expected_return
        excess_ret = realized_return - bench_ret

        is_hit = prediction.direction == realized_dir
        brier = compute_brier_score(prediction.probability, is_hit)
        logloss = compute_log_loss(prediction.probability, is_hit)
        abs_err = abs((prediction.expected_return or 0.0) - realized_return)

        baseline_evals: dict[str, BaselineEvaluationResult] = {}
        if baselines:
            for b_name, b_pred in baselines.items():
                b_hit = b_pred.direction == realized_dir
                baseline_evals[b_name] = BaselineEvaluationResult(
                    name=b_name,
                    direction=b_pred.direction,
                    is_hit=b_hit,
                    brier_score=compute_brier_score(b_pred.probability, b_hit),
                    log_loss=compute_log_loss(b_pred.probability, b_hit),
                    abs_return_error=abs(b_pred.expected_return - realized_return),
                )

        if session is not None:
            self._persist_outcome_and_evaluation(
                session=session,
                prediction_id=prediction.id,
                realized_dir=realized_dir,
                realized_return=realized_return,
                benchmark_return=bench_ret,
                excess_return=excess_ret,
                resolved_utc=resolved_utc,
                is_hit=is_hit,
                brier_score=brier,
                log_loss=logloss,
                postmortem_note=self._build_postmortem_note(
                    prediction.direction, realized_dir, realized_return, baseline_evals
                ),
            )

        return SettlementResult(
            prediction_id=prediction.id,
            prediction_key=prediction.prediction_key,
            realized_direction=realized_dir,
            realized_return=realized_return,
            benchmark_return=bench_ret,
            excess_return=excess_ret,
            resolved_at=resolved_utc,
            is_hit=is_hit,
            brier_score=brier,
            log_loss=logloss,
            abs_return_error=abs_err,
            baseline_results=baseline_evals,
        )

    def _build_postmortem_note(
        self,
        predicted_dir: str,
        realized_dir: Direction,
        realized_return: float,
        baseline_evals: dict[str, BaselineEvaluationResult],
    ) -> str:
        base_hits = ", ".join(
            f"{k}:{'hit' if v.is_hit else 'miss'}" for k, v in sorted(baseline_evals.items())
        )
        return (
            f"pred={predicted_dir}, realized={realized_dir} ({realized_return:.4%}); "
            f"baselines=[{base_hits}]"
        )

    def _persist_outcome_and_evaluation(
        self,
        *,
        session: Session,
        prediction_id: int,
        realized_dir: Direction,
        realized_return: float,
        benchmark_return: float,
        excess_return: float,
        resolved_utc: datetime,
        is_hit: bool,
        brier_score: float,
        log_loss: float,
        postmortem_note: str,
    ) -> tuple[Outcome, Evaluation]:
        existing_outcome = session.scalar(
            select(Outcome).where(Outcome.prediction_id == prediction_id)
        )
        if existing_outcome is None:
            outcome = Outcome(
                prediction_id=prediction_id,
                realized_direction=realized_dir,
                realized_return=realized_return,
                benchmark_return=benchmark_return,
                excess_return=excess_return,
                resolved_at=resolved_utc,
                published_at=resolved_utc,
                effective_at=resolved_utc,
                observed_at=resolved_utc,
            )
            session.add(outcome)
            session.flush()
        else:
            outcome = existing_outcome

        existing_eval = session.scalar(
            select(Evaluation).where(
                Evaluation.prediction_id == prediction_id,
                Evaluation.outcome_id == outcome.id,
                Evaluation.metric_version == self._metric_version,
            )
        )
        if existing_eval is None:
            evaluation = Evaluation(
                prediction_id=prediction_id,
                outcome_id=outcome.id,
                metric_version=self._metric_version,
                is_hit=is_hit,
                brier_score=brier_score,
                log_loss=log_loss,
                postmortem_note=postmortem_note,
            )
            session.add(evaluation)
            session.flush()
        else:
            evaluation = existing_eval

        return outcome, evaluation

    def summarize(
        self,
        results: Sequence[SettlementResult],
        *,
        model_name: str = "fcos_model",
    ) -> VerificationSummary:
        """汇总命中数与误差；强制检查 sample_count < 100 时抑制排名结论。"""
        sample_count = len(results)
        if sample_count == 0:
            return VerificationSummary(
                sample_count=0,
                hit_count=0,
                hit_rate=0.0,
                mean_brier_score=0.0,
                mean_log_loss=0.0,
                mae_return=0.0,
                ranking_suppressed=True,
                model_rank=None,
                ranking_conclusion=None,
                ranked_entries=[],
            )

        hit_count = sum(1 for r in results if r.is_hit)
        hit_rate = hit_count / sample_count
        mean_brier = sum(r.brier_score for r in results) / sample_count
        mean_log_loss = sum(r.log_loss for r in results) / sample_count
        mae_return = sum(r.abs_return_error for r in results) / sample_count

        ranking_suppressed = sample_count < self._min_sample_for_ranking
        if ranking_suppressed:
            return VerificationSummary(
                sample_count=sample_count,
                hit_count=hit_count,
                hit_rate=hit_rate,
                mean_brier_score=mean_brier,
                mean_log_loss=mean_log_loss,
                mae_return=mae_return,
                ranking_suppressed=True,
                model_rank=None,
                ranking_conclusion=None,
                ranked_entries=[],
            )

        # 样本量 >= 100：汇总模型与各朴素基准指标并按 Brier Score 升序排名
        candidates: list[tuple[str, int, float, float, float]] = [
            (model_name, hit_count, hit_rate, mean_brier, mean_log_loss)
        ]

        baseline_names = sorted({name for r in results for name in r.baseline_results})
        for b_name in baseline_names:
            b_items = [r.baseline_results[b_name] for r in results if b_name in r.baseline_results]
            if not b_items:
                continue
            b_n = len(b_items)
            b_hits = sum(1 for b in b_items if b.is_hit)
            candidates.append(
                (
                    b_name,
                    b_hits,
                    b_hits / b_n,
                    sum(b.brier_score for b in b_items) / b_n,
                    sum(b.log_loss for b in b_items) / b_n,
                )
            )

        candidates.sort(key=lambda item: (item[3], -item[2], item[0]))
        ranked_entries = [
            RankingEntry(
                name=name,
                rank=idx + 1,
                hit_count=hits,
                hit_rate=rate,
                mean_brier_score=brier,
                mean_log_loss=logloss,
            )
            for idx, (name, hits, rate, brier, logloss) in enumerate(candidates)
        ]
        model_rank = next(entry.rank for entry in ranked_entries if entry.name == model_name)
        conclusion = (
            f"{model_name} ranked #{model_rank} of {len(ranked_entries)} "
            f"(mean_brier={mean_brier:.4f}, hit_rate={hit_rate:.2%})"
        )

        return VerificationSummary(
            sample_count=sample_count,
            hit_count=hit_count,
            hit_rate=hit_rate,
            mean_brier_score=mean_brier,
            mean_log_loss=mean_log_loss,
            mae_return=mae_return,
            ranking_suppressed=False,
            model_rank=model_rank,
            ranking_conclusion=conclusion,
            ranked_entries=ranked_entries,
        )
