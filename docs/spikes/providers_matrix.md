# Phase A-02：数据源与模型接口抽象矩阵（Providers Matrix）

> **设计原则**：业务代码严禁直接耦合任何第三方 SDK。所有外部能力均通过 `app/providers/base.py` 中的 `Protocol` 接口接入，支持本地环境变量动态启用、多供应商热插拔与降级链。

---

## 1. SearchProvider（L3 全网搜索与抽取接口）

| 适配器标识 | 适用场景 | 限频与特性 | 存储许可策略 |
| :--- | :--- | :--- | :--- |
| `tavily` | T1 高频主题/公司新闻发现 | 原生返回摘要与清洗正文，支持 `days` 时间窗 | 仅存 URL、标题、摘要与 Hash；正文仅用于当次抽取 |
| `exa` | 深度产业链与研究报告语义检索 | 支持语义相似与指定域名过滤 | 同上 |
| `brave` | 低成本补充新闻检索 | 适合广度补充，无正文抽取 | 同上 |
| `mock` | 本地离线单测与录制回放 | 零外部网络请求 | 测试夹具 |

---

## 2. MarketDataProvider（L4 行情与基准数据接口）

| 适配器标识 | 适用场景 | 关键能力要求 | 外盘 / 盘前支持 |
| :--- | :--- | :--- | :--- |
| `polygon` (Massive) | 美股实时/盘前盘后分钟级量价 | 支持盘前（04:00–09:30 ET）成交额精确统计（OPT-3 流动性门槛） | 美股极佳，不含 KRX |
| `fmp` / `alphavantage` | 财务、财报日历与基本面补充 | 支持多交易所代码与外汇汇率 | 部分支持外盘 |
| `yfinance` | 本地低成本/免费兜底行情 | 支持 `000660.KS`（SK 海力士）与 `KRW=X` 汇率、历史日线 | 支持 KRX 延迟行情与美股，盘前量价精度较弱 |
| `composite` | 组合路由器（默认推荐） | 美股盘前优先走 `polygon`，KRX/外盘兜底走 `yfinance` | 兼顾精度与 109 条全覆盖 |

---

## 3. EconomicDataProvider & Official Filings（L1 官方/宏观）

* **SEC EDGAR (`sec_edgar`)**：强制配置合规 `User-Agent: FCOS-Research/1.0 (contact@local)`，严格限制 $\le 8\text{ req/s}$（低于 SEC 官方 10 req/s 上限），支持 `10-K/10-Q/8-K/20-F/6-K/40-F/Form 4`。
* **FRED (`fred`)**：宏观利率、通胀、就业与美元指数，必须同时保存 `realtime_start`（发布日）与 `observation_date`（数据期）以区分初值与修订值。

---

## 4. LLMProvider & EmbeddingProvider

* **LLMProvider**：默认实现 `anthropic`（支持三段式 `cache_control: {"type": "ephemeral"}` 命中 Prompt Cache），预留 `openai_compatible` 接口以便后续扩展本地模型或备选供应商。
* **EmbeddingProvider**：默认支持 `openai`（`text-embedding-3-small` 1536 维）与本地 `sentence_transformers`（离线零成本方案，适合无云端依赖场景）。
