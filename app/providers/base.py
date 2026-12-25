"""外部能力供应商抽象接口（Protocol）。

硬规则：业务代码只依赖本模块定义的接口与数据结构，严禁直接耦合特定第三方 SDK。
"""

from datetime import datetime
from typing import Any, Literal, Protocol

from pydantic import BaseModel


class SearchResultItem(BaseModel):
    """统一搜索结果条目。"""

    url: str
    title: str
    snippet: str
    published_at: datetime | None = None
    source_domain: str = ""
    raw_content: str | None = None


class MarketQuoteBar(BaseModel):
    """统一行情观察条（区分盘前/盘中/盘后与数据源类型）。"""

    ticker: str
    exchange: str
    timestamp: datetime
    open: float | None = None
    high: float | None = None
    low: float | None = None
    close: float
    volume: float = 0.0
    dollar_volume: float = 0.0
    currency: str = "USD"
    session: Literal["premarket", "regular", "afterhours", "daily"] = "daily"
    data_quality: Literal["official", "delayed", "snapshot"] = "official"
    source_provider: str


class EconomicDataPoint(BaseModel):
    """统一宏观经济数据点（含发布日与数据期，防前视）。"""

    series_id: str
    observation_date: datetime
    realtime_start: datetime
    value: float
    unit: str = ""
    source_provider: str


class LLMMessageBlock(BaseModel):
    """支持三段式 Prompt Caching 的消息块。"""

    role: Literal["system", "user", "assistant"]
    content: str
    cache_control: bool = False


class LLMResponse(BaseModel):
    """统一模型调用返回结构。"""

    parsed_output: dict[str, Any]
    provider: str
    model_id: str
    input_tokens: int = 0
    cached_input_tokens: int = 0
    output_tokens: int = 0
    cost_usd: float = 0.0
    latency_ms: int = 0
    finish_reason: str = "stop"


class SearchProvider(Protocol):
    """L3 全网搜索/抽取供应商接口（可插拔多实例）。"""

    provider_name: str

    def search(
        self,
        query: str,
        *,
        recency_hours: int | None = None,
        max_results: int = 10,
        include_domains: list[str] | None = None,
    ) -> list[SearchResultItem]: ...


class MarketDataProvider(Protocol):
    """L4 行情与外盘汇率供应商接口（可插拔多实例）。"""

    provider_name: str

    def fetch_bars(
        self,
        ticker: str,
        exchange: str,
        start: datetime,
        end: datetime,
        *,
        interval: str = "1d",
        include_extended_hours: bool = True,
    ) -> list[MarketQuoteBar]: ...

    def fetch_fx_rate(self, base_currency: str, quote_currency: str, as_of: datetime) -> float: ...


class EconomicDataProvider(Protocol):
    """L1 宏观经济数据供应商接口。"""

    provider_name: str

    def fetch_series(
        self,
        series_id: str,
        start: datetime,
        end: datetime,
        *,
        as_of: datetime | None = None,
    ) -> list[EconomicDataPoint]: ...


class LLMProvider(Protocol):
    """统一大模型调用接口（强制三段式 Cache 排序）。"""

    provider_name: str

    def generate_structured(
        self,
        *,
        static_system_prompt: str,
        semi_static_context: str,
        dynamic_user_input: str,
        response_schema: type[BaseModel],
        model_id: str,
        max_tokens: int = 2048,
        timeout_seconds: float = 60.0,
    ) -> LLMResponse: ...


class EmbeddingProvider(Protocol):
    """向量嵌入接口。"""

    provider_name: str
    dimensions: int

    def embed_texts(self, texts: list[str]) -> list[list[float]]: ...


class NotificationProvider(Protocol):
    """告警与简报通知接口。"""

    provider_name: str

    def send(
        self,
        *,
        title: str,
        body: str,
        severity: Literal["S1", "S2", "SYSTEM"],
        dedup_key: str,
        metadata: dict[str, Any] | None = None,
    ) -> bool: ...
