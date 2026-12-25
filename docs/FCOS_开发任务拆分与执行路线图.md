# FCOS 开发任务拆分与执行路线图（WBS）

> 本文件将 [FCOS_开发计划书_v3.1.md](file:///c:/Users/whlia/Desktop/FCOS金融支持系统/docs/FCOS_开发计划书_v3.1.md) 拆分为可按切片（Slice）逐步落地的工程任务。开发严格遵循**依赖顺序与退出条件**，每完成一个切片即通过对应测试与人工验收，再进入下一切片。

---

## 一、 全局依赖与并行关系图

```mermaid
flowchart TD
    A["Phase A: 决策冻结与 Spike"] --> B["Phase B: 工程底座"]
    B --> C["Phase C: 资产宇宙与采集"]
    B --> G["Phase G: 治理深化与部署 (可与 D-F 并行)"]
    C --> D["Phase D: 情报流水线与简报 v0"]
    D --> F1["Phase F1: 市场定价与 T3 指数预测"]
    D --> E["Phase E: 知识图谱与 SCIIE"]
    E --> F2["Phase F2: T1 个股事件预测"]
    F1 --> F2
    F2 --> H["Phase H: 试运行与 200 条回归集演进"]
    G --> H
```

---

## 二、 详细任务拆分清单（Phase A – Phase H）

### Phase A：决策冻结与技术 Spike（无代码，锁定边界）

| 任务 ID | 任务名称 | 前置 | 交付物 / 产出路径 | 验收标准（DoD） | 需用户拍板 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **A-01** | **109 条种子资产分层与身份裁决** | 无 | `docs/universe/seed_109_resolved.yaml` | 完成 T1（15–30 家）选定；确认 `SPCX`（SpaceX，Nasdaq，2026-06-12 IPO，记录上市日期边界）、`SKHYN`（`000660.KS`）、`SNDK`（WDC 分拆前驱）、`GOOG/GOOGL` 及 14 家 ADR 的申报表与交易所映射 | **是** |
| **A-02** | **数据源与模型 API Spike** | 无 | `docs/spikes/providers_matrix.md` | 核实 Search API（Tavily/Exa）、MarketData（需覆盖美股盘前量价 + 韩国 KRX + 汇率）、Embedding 选型、限频、费用与存储许可条款 | **是** |
| **A-03** | **核心架构决策记录（ADR-001~004）** | A-01, A-02 | `docs/adr/001-domain-model.md` 等 | 冻结三层资产模型、双时间语义、配置版本化、任务幂等与租约、安全与防前视边界；暂不写业务代码 | **是** |

---

### Phase B：工程底座（搭建可测试、可恢复的骨架）

| 任务 ID | 任务名称 | 前置 | 交付物 / 涉及目录 | 验收标准（DoD） |
| :--- | :--- | :--- | :--- | :--- |
| **B-01** | **模块化单体仓库与本地原生环境初始化** | A-03 | `pyproject.toml`, `scripts/setup_local.(ps1\|sh)`, `app/`, `domain/`, `tests/`, `.github/workflows/` | 支持 Windows/macOS 原生 Python 虚拟环境（无需 Docker/云端）连接本地 `PostgreSQL + pgvector`；`ruff`、`mypy`、`pytest` 跑通 |
| **B-02** | **PostgreSQL 核心 Schema 与迁移** | B-01 | `migrations/versions/`, `domain/models/` | 落库全部 15 个领域表；含双时间字段（`published_at/effective_at/observed_at`）、复合唯一键、外键与保留策略；空库正反向迁移测试通过 |
| **B-03** | **配置中心与版本化引擎** | B-02 | `app/config_service.py`, `configs/default/*.yaml` | 支持 YAML 导入、Pydantic 校验、`draft → active → rollback` 状态机与审计日志；变更无需重启 |
| **B-04** | **任务队列、调度器与租约恢复** | B-02 | `app/scheduler.py`, `app/worker.py` | 支持 `America/New_York` 交易日历触发、幂等键、`lease_until` 租约超时回收、指数退避与连续失败告警；崩溃恢复集成测试通过 |
| **B-05** | **Model Router 与三段式 Cache 接口** | B-03 | `app/llm/router.py`, `app/llm/providers/` | 实现 `LLMProvider` 抽象、三段式 Prompt Caching 消息编排、降级链、成本账本 `cost_ledger` 与硬预算/S1 预留额度单测 |

---

### Phase C：研究资产宇宙与多源采集

| 任务 ID | 任务名称 | 前置 | 交付物 / 涉及目录 | 验收标准（DoD） |
| :--- | :--- | :--- | :--- | :--- |
| **C-01** | **109 条研究资产宇宙导入器** | B-02, A-01 | `importers/universe_importer.py`, CLI 命令 | 支持源文件哈希幂等、预览（新增/缺失/冲突/待确认）、事务提交与对账报告；109 条全部通过，历史快照价不进实时表 |
| **C-02** | **SEC EDGAR 官方连接器（L1）** | B-04 | `connectors/edgar.py`, `tests/fixtures/edgar/` | 合规 `User-Agent` 与限频、游标增量拉取 `10-K/10-Q/8-K/20-F/6-K/Form 4` 并写 `raw_items`；基于录制响应完成幂等测试 |
| **C-03** | **RSS、宏观（FRED）与搜索连接器（L2/L3）** | B-04, A-02 | `connectors/rss.py`, `connectors/fred.py`, `connectors/search.py` | 按 T1/T2 层级预算派发；接入 `source_health` 健康监控与连续失败告警；严禁连接器内调用模型 |
| **C-04** | **行情与外汇基础连接器（L4）** | B-04, A-02 | `connectors/market_data.py` | 支持美股日内/盘前量价、T3 ETF 对照及外盘（KRX + 汇率）拉取，区分截图/延迟/正式行情 |

---

### Phase D：情报流水线与盘前简报 v0（最早可用里程碑）

| 任务 ID | 任务名称 | 前置 | 交付物 / 涉及目录 | 验收标准（DoD） |
| :--- | :--- | :--- | :--- | :--- |
| **D-01** | **规范化、段落锚点快照与阶段一粗去重** | C-02, C-03 | `pipeline/normalize.py`, `pipeline/dedup_stage1.py` | HTML/iXBRL 清洗为带 `[P001]` 锚点的 Markdown 快照；URL/Hash/转载粗去重拦截率与可逆性测试通过 |
| **D-02** | **Haiku 分类抽取与锚点引用校验** | B-05, D-01 | `pipeline/classify_extract.py`, `prompts/classify_v1.md` | 抽取 6 大类、实体、事件、关键数值及 `quote_anchor_id`；校验锚点存在且归一化 Token Containment $\ge 0.90$；失败自动降级 Sonnet 或入 `needs_review` |
| **D-03** | **阶段二：结构化事件聚类归并** | D-02 | `pipeline/event_clustering.py` | 按 `(entity_id, event_type, effective_date)` + 窗口向量相似度归并跨媒体报道；准确计算独立证据源数 |
| **D-04** | **Golden Seed 50 精标集与回归脚本** | D-02 | `evals/golden_50.jsonl`, `evals/run_eval.py` | 人工精标 50 条核心样本（覆盖 6 大类与 S1/S2 边界）；跑通分类宏平均 $\text{F1} \ge 0.85$、引用有效率 $\ge 95\%$ |
| **D-05** | **S1–S4 规则引擎与盘前简报 v0** | D-03, D-04 | `pipeline/scoring.py`, `app/briefing/generator.py` | 可编辑 S1–S4 矩阵与全局升级、传闻超时降级；每天 07:30 ET 输出简报（含数据缺口与 **1 行 CLI 快捷纠错指令**） |

---

### Phase F1：市场定价状态与 T3 指数/ETF 预测（前置启动，尽早攒样本）

| 任务 ID | 任务名称 | 前置 | 交付物 / 涉及目录 | 验收标准（DoD） |
| :--- | :--- | :--- | :--- | :--- |
| **F1-01** | **市场窗口统计与定价状态判定** | C-04, D-03 | `pipeline/pricing_state.py` | 确定性代码计算流动性阈值过滤（不达标标 `无法判断`）与 Beta 剥离超额收益 $z\text{-score}$；Sonnet 5.5 仅做文字解释 |
| **F1-02** | **预测契约、防前视快照与 T3 预判** | B-05, F1-01 | `forecast/engine.py`, `forecast/baselines.py` | 08:30 ET 生成 `SPY/QQQ/IWM/DRAM` 预判；`predictions` append-only；**防前视注入测试必败** |
| **F1-03** | **到期自动验证与盘后复盘 v0** | F1-02 | `forecast/verifier.py`, `app/briefing/postmarket.py` | 16:30 ET 自动对照朴素基准结算到期预测；样本 $< 100$ 时只展示命中数与误差，不展示排名 |

---

### Phase E：知识图谱与 SCIIE 供应链影响引擎

| 任务 ID | 任务名称 | 前置 | 交付物 / 涉及目录 | 验收标准（DoD） |
| :--- | :--- | :--- | :--- | :--- |
| **E-01** | **实体消歧、关系版本与 A–X 等级** | D-03 | `domain/graph_service.py`, `pipeline/entity_resolution.py` | 支持双时间有效期、A/B/C/D/X 等级变更审计；严禁未经人工确认的 C/D 候选自动晋升为 A/B 正式关系 |
| **E-02** | **T1 种子图导入与极简审核工作流** | E-01, A-01 | `importers/graph_seed.py`, CLI/单页审核命令 | 导入 15–30 家 T1 手工 A/B 级关系；Sonnet 5.5 抽取财报 C/D 候选入队列，提供快捷 `approve/reject` 审核流 |
| **E-03** | **SCIIE 传导路径与多维影响矩阵** | E-02 | `pipeline/sciie.py` | 基于 Postgres 递归查询实现 1–2 跳有限路径推演；输出事实/关系可信度、经营/行业影响、反证与清单外候选实体 |

---

### Phase F2：T1 个股事件影响预测

| 任务 ID | 任务名称 | 前置 | 交付物 / 涉及目录 | 验收标准（DoD） |
| :--- | :--- | :--- | :--- | :--- |
| **F2-01** | **SCIIE 接入预测与 T1 个股预判** | E-03, F1-02 | `forecast/equity_forecaster.py` | 将 SCIIE 影响路径与事件窗口定价状态接入 Opus 5.5 盘前预判，覆盖 T1 核心个股；全链路防前视测试通过 |

---

### Phase G：治理深化、UI 与发布验收（可与 D–F 并行）

| 任务 ID | 任务名称 | 前置 | 交付物 / 涉及目录 | 验收标准（DoD） |
| :--- | :--- | :--- | :--- | :--- |
| **G-01** | **预算硬上限、审计日志与安全测试** | B-05 | `tests/security/`, `app/audit.py` | 提示注入、恶意来源、敏感日志脱敏、80% 告警与 100% 自动降级测试全部通过 |
| **G-02** | **轻量配置后台与只读 API** | B-03 | `app/api/readonly.py`, `app/web/` | 提供配置 `draft/active/rollback`、关系队列审核界面、多行业标签反查接口及只读 API（独立鉴权与审计） |
| **G-03** | **备份恢复与故障演练** | B-02 | `infra/backup.sh`, `infra/restore_verify.py` | 在干净环境完成 Postgres 备份恢复抽检与 Worker 断网/重启故障演练，满足第 15 节全部发布门槛 |
| **G-04** | **科幻风桌面端 App 打包（Windows/macOS）** | G-02, F2-01 | `desktop/` (React + Vite + Tailwind + Framer Motion + 桌面壳打包) | 科学合理的多维行业/简报/SCIIE 拓扑/预测复盘 HUD 界面、流畅动效，打包为本地原生桌面端 App |

---

### Phase H：试运行与 200 条回归集演进

| 任务 ID | 任务名称 | 前置 | 交付物 / 涉及目录 | 验收标准（DoD） |
| :--- | :--- | :--- | :--- | :--- |
| **H-01** | **盘前试运行与标注集自然扩充** | A–G | `evals/regression_200.jsonl`, 周报产出 | 每日审阅简报并使用 1 行快捷命令纠错，2–3 周内将回归集从 50 条扩充至 200 条；输出去留/调参评估报告 |

---

## 三、 立即启动的第一步（当前待办）

按照计划，开发从 **Phase A（决策冻结与技术 Spike）** 启动。在写第一行业务代码之前，建议按以下顺序推进：
1. **确认 `A-01`（T1 名单与 109 条特殊身份裁决）**：我可先根据 v3.0 第 4 节的 109 条清单生成一份结构化的 `seed_109_resolved.yaml` 初稿（标出建议的 20 家 T1 名单及 `SPCX/SKHYN/SNDK/ADR` 处理方案）供你审阅拍板。
2. **明确 `A-02`（数据源与部署环境偏好）**：确认你手头已有的行情/搜索 API 订阅（如 Polygon/AlphaVantage/Yahoo/Tavily/Exa 等）及运行环境（本地 Docker / 云服务器），以便编写 `providers_matrix.md` 与 `ADR`。
3. **输出 `A-03`（核心 ADR）与 `B-01/B-02`（仓库骨架 + Postgres Schema）**，正式进入编码阶段。
