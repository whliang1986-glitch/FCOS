"""LLM 成本预算护栏（日/月硬预算、80% 软告警、100% 自动降级与 15% S1 预留额度）。"""

from collections.abc import Callable
from datetime import UTC, date, datetime
from typing import Literal

from pydantic import BaseModel, Field, model_validator

BudgetStatusCode = Literal[
    "ok",
    "soft_alert",
    "degraded_non_s1",
    "hard_limit_exceeded",
]

_EPSILON = 1e-9


class BudgetConfig(BaseModel):
    """预算护栏配置。"""

    daily_limit_usd: float = Field(default=10.0, ge=0.0)
    monthly_limit_usd: float = Field(default=200.0, ge=0.0)
    per_task_limit_usd: float | None = Field(default=None, ge=0.0)
    soft_alert_ratio: float = Field(default=0.80, gt=0.0, le=1.0)
    s1_reserve_ratio: float = Field(default=0.15, ge=0.0, lt=1.0)

    @model_validator(mode="after")
    def _validate_limits(self) -> "BudgetConfig":
        if self.monthly_limit_usd < self.daily_limit_usd:
            raise ValueError("monthly_limit_usd must be >= daily_limit_usd")
        return self


class BudgetStatus(BaseModel):
    """预算评估快照。"""

    allowed: bool
    status: BudgetStatusCode
    soft_alert: bool
    degraded: bool
    is_s1: bool
    daily_spent_usd: float
    monthly_spent_usd: float
    daily_limit_usd: float
    monthly_limit_usd: float
    daily_utilization: float
    monthly_utilization: float
    s1_daily_reserve_usd: float
    s1_monthly_reserve_usd: float
    daily_remaining_usd: float
    monthly_remaining_usd: float
    reason: str = ""


class BudgetExceededError(RuntimeError):
    """触发硬预算上限或 S1 预留额度保护时抛出的异常。"""

    def __init__(self, status: BudgetStatus) -> None:
        self.status = status
        super().__init__(status.reason or f"Budget exceeded: {status.status}")


class BudgetGuard:
    """日/月硬预算护栏：80% 软告警、100% 自动降级、15% S1 专用预留额度。"""

    def __init__(
        self,
        config: BudgetConfig | None = None,
        *,
        on_soft_alert: Callable[[BudgetStatus], None] | None = None,
        initial_daily_spent_usd: float = 0.0,
        initial_monthly_spent_usd: float = 0.0,
        initial_as_of: datetime | None = None,
    ) -> None:
        if initial_daily_spent_usd < 0.0 or initial_monthly_spent_usd < 0.0:
            raise ValueError("initial spend must be non-negative")

        self.config = config or BudgetConfig()
        self._on_soft_alert = on_soft_alert

        now = self._normalize_dt(initial_as_of)
        self._daily_spend: dict[date, float] = {now.date(): initial_daily_spent_usd}
        self._monthly_spend: dict[tuple[int, int], float] = {
            (now.year, now.month): initial_monthly_spent_usd
        }

    @staticmethod
    def _normalize_dt(as_of: datetime | None) -> datetime:
        if as_of is None:
            return datetime.now(UTC)
        if as_of.tzinfo is None:
            return as_of.replace(tzinfo=UTC)
        return as_of.astimezone(UTC)

    @property
    def s1_daily_reserve_usd(self) -> float:
        """每日为 S1 事件专用预留的额度（默认 15%）。"""
        return self.config.daily_limit_usd * self.config.s1_reserve_ratio

    @property
    def s1_monthly_reserve_usd(self) -> float:
        """每月为 S1 事件专用预留的额度（默认 15%）。"""
        return self.config.monthly_limit_usd * self.config.s1_reserve_ratio

    def get_daily_spent(self, as_of: datetime | None = None) -> float:
        """获取指定日期（UTC）的累计花费。"""
        dt = self._normalize_dt(as_of)
        return self._daily_spend.get(dt.date(), 0.0)

    def get_monthly_spent(self, as_of: datetime | None = None) -> float:
        """获取指定月份（UTC）的累计花费。"""
        dt = self._normalize_dt(as_of)
        return self._monthly_spend.get((dt.year, dt.month), 0.0)

    def evaluate(
        self,
        estimated_cost_usd: float = 0.0,
        *,
        is_s1: bool = False,
        as_of: datetime | None = None,
    ) -> BudgetStatus:
        """评估当前调用是否允许执行，并返回软告警/降级状态。"""
        if estimated_cost_usd < 0.0:
            raise ValueError("estimated_cost_usd must be non-negative")

        dt = self._normalize_dt(as_of)
        daily_spent = self.get_daily_spent(dt)
        monthly_spent = self.get_monthly_spent(dt)

        daily_limit = self.config.daily_limit_usd
        monthly_limit = self.config.monthly_limit_usd

        daily_util = (daily_spent / daily_limit) if daily_limit > 0.0 else 1.0
        monthly_util = (monthly_spent / monthly_limit) if monthly_limit > 0.0 else 1.0

        projected_daily = daily_spent + estimated_cost_usd
        projected_monthly = monthly_spent + estimated_cost_usd
        projected_daily_util = (projected_daily / daily_limit) if daily_limit > 0.0 else 1.0
        projected_monthly_util = (projected_monthly / monthly_limit) if monthly_limit > 0.0 else 1.0

        soft_alert = (
            max(daily_util, monthly_util, projected_daily_util, projected_monthly_util)
            >= self.config.soft_alert_ratio - _EPSILON
        )

        # 1. 单任务上限检查
        if (
            self.config.per_task_limit_usd is not None
            and estimated_cost_usd > self.config.per_task_limit_usd + _EPSILON
        ):
            return self._build_status(
                allowed=False,
                status="hard_limit_exceeded",
                soft_alert=soft_alert,
                degraded=True,
                is_s1=is_s1,
                daily_spent=daily_spent,
                monthly_spent=monthly_spent,
                reason="Estimated cost exceeds per_task_limit_usd",
            )

        # 2. 100% 日/月硬上限检查（S1 优先但绝不绕过硬上限）
        daily_hard_hit = (
            daily_spent >= daily_limit - _EPSILON
            or projected_daily > daily_limit + _EPSILON
        )
        monthly_hard_hit = (
            monthly_spent >= monthly_limit - _EPSILON
            or projected_monthly > monthly_limit + _EPSILON
        )
        if daily_hard_hit or monthly_hard_hit:
            return self._build_status(
                allowed=False,
                status="hard_limit_exceeded",
                soft_alert=True,
                degraded=True,
                is_s1=is_s1,
                daily_spent=daily_spent,
                monthly_spent=monthly_spent,
                reason="Daily or monthly hard budget limit reached",
            )

        # 3. 非 S1 调用不可侵占 15% S1 专用预留额度
        if not is_s1 and self.config.s1_reserve_ratio > 0.0:
            non_s1_daily_cap = daily_limit * (1.0 - self.config.s1_reserve_ratio)
            non_s1_monthly_cap = monthly_limit * (1.0 - self.config.s1_reserve_ratio)

            daily_reserve_hit = (
                daily_spent >= non_s1_daily_cap - _EPSILON
                or projected_daily > non_s1_daily_cap + _EPSILON
            )
            monthly_reserve_hit = (
                monthly_spent >= non_s1_monthly_cap - _EPSILON
                or projected_monthly > non_s1_monthly_cap + _EPSILON
            )
            if daily_reserve_hit or monthly_reserve_hit:
                return self._build_status(
                    allowed=False,
                    status="degraded_non_s1",
                    soft_alert=True,
                    degraded=True,
                    is_s1=is_s1,
                    daily_spent=daily_spent,
                    monthly_spent=monthly_spent,
                    reason="Non-S1 budget exhausted; 15% S1 reserve protected",
                )

        status_code: BudgetStatusCode = "soft_alert" if soft_alert else "ok"
        status = self._build_status(
            allowed=True,
            status=status_code,
            soft_alert=soft_alert,
            degraded=False,
            is_s1=is_s1,
            daily_spent=daily_spent,
            monthly_spent=monthly_spent,
            reason="Soft alert threshold reached" if soft_alert else "",
        )
        if soft_alert and self._on_soft_alert is not None:
            self._on_soft_alert(status)
        return status

    def record_spend(
        self,
        cost_usd: float,
        *,
        is_s1: bool = False,
        as_of: datetime | None = None,
    ) -> BudgetStatus:
        """记录实际调用费用并返回更新后的预算状态。"""
        if cost_usd < 0.0:
            raise ValueError("cost_usd must be non-negative")

        dt = self._normalize_dt(as_of)
        day_key = dt.date()
        month_key = (dt.year, dt.month)

        self._daily_spend[day_key] = self._daily_spend.get(day_key, 0.0) + cost_usd
        self._monthly_spend[month_key] = self._monthly_spend.get(month_key, 0.0) + cost_usd

        return self.evaluate(0.0, is_s1=is_s1, as_of=dt)

    def _build_status(
        self,
        *,
        allowed: bool,
        status: BudgetStatusCode,
        soft_alert: bool,
        degraded: bool,
        is_s1: bool,
        daily_spent: float,
        monthly_spent: float,
        reason: str,
    ) -> BudgetStatus:
        daily_limit = self.config.daily_limit_usd
        monthly_limit = self.config.monthly_limit_usd
        return BudgetStatus(
            allowed=allowed,
            status=status,
            soft_alert=soft_alert,
            degraded=degraded,
            is_s1=is_s1,
            daily_spent_usd=daily_spent,
            monthly_spent_usd=monthly_spent,
            daily_limit_usd=daily_limit,
            monthly_limit_usd=monthly_limit,
            daily_utilization=(daily_spent / daily_limit) if daily_limit > 0.0 else 1.0,
            monthly_utilization=(monthly_spent / monthly_limit) if monthly_limit > 0.0 else 1.0,
            s1_daily_reserve_usd=self.s1_daily_reserve_usd,
            s1_monthly_reserve_usd=self.s1_monthly_reserve_usd,
            daily_remaining_usd=max(0.0, daily_limit - daily_spent),
            monthly_remaining_usd=max(0.0, monthly_limit - monthly_spent),
            reason=reason,
        )
