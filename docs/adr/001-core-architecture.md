# ADR-001：FCOS 核心领域模型、双时间语义与本地原生运行时架构

- **状态**：已采纳（Phase A-03 冻结）
- **日期**：2026-11-16
- **关联文档**：[FCOS_开发计划书_v3.1.md](file:///c:/Users/whlia/Desktop/FCOS金融支持系统/docs/FCOS_开发计划书_v3.1.md)

## 1. 上下文与核心决策

### 决策 1：本地原生模块化单体（Windows / macOS，无 Docker / 无云端）
* **决定**：采用 Python 3.12 + `uv` 管理的模块化单体架构，直接运行在 Windows 或 macOS 原生环境中，连接本地原生安装的 PostgreSQL（+ pgvector 扩展）。
* **理由**：用户明确要求本地直接运行且不使用 Docker 或云端服务。通过标准化 `DATABASE_URL`、跨平台 `pathlib` 路径处理及提供 `scripts/setup_local.ps1`（Windows）与 `scripts/setup_local.sh`（macOS），保证双平台零容器化启动。
* **可测试性**：所有核心领域逻辑、SQLAlchemy 模型与服务接口在单元/集成测试中不依赖外部网络；数据库测试优先使用本地 PostgreSQL 测试库（并在无 PG 实例时提供清晰的本地 PG 安装检查）。

### 决策 2：三层资产建模与上市时间边界
* **决定**：严格分离 `entities`（发行人）→ `securities`（证券）→ `universe_memberships`（研究集合成员）。
* **约束**：
  * `securities` 唯一键为 `(exchange, ticker, asset_type)`，而非全局 `ticker`。
  * 显式维护 `ipo_date`（如 `SPCX` 为 `2026-06-12`）与 `predecessor_entity_id`（如 `SNDK` 关联 `WDC`），任何行情与回测查询必须校验 `target_date >= ipo_date`。

### 决策 3：双时间语义（Bi-temporal Semantics）与防前视
* **决定**：所有事件、证据、关系与宏观数据必须同时保存：
  * `effective_at` / `published_at`：现实世界发生或公开时间（UTC）。
  * `observed_at`：FCOS 系统实际抓取/入库时间（UTC）。
* **约束**：预测服务生成 `as_of_time` 快照时，SQL 查询必须硬性附加 `WHERE observed_at <= :as_of_time`，严禁将事后补录的关系或宏观修订值回填至历史快照。

### 决策 4：连接器与模型职责物理隔离
* **决定**：`connectors/` 仅负责协议拉取与写入 `raw_items`（幂等键 + 内容 Hash），严禁在连接器中导入 `LLMProvider` 或做出业务结论。
* **决定**：模型输出必须经 Pydantic 校验 + 段落锚点引用校验（`quote_anchor_id` + 归一化 Token Containment $\ge 0.90$）后方可写入正式业务表。
