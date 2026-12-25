import { useEffect, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Search, Building2, Tag, Compass, Zap } from "lucide-react";
import { INITIAL_TAGS, INITIAL_UNIVERSE, IndustryTagItem, UniverseAsset } from "../data/fcosData";
import { AppLanguage, pickLang } from "../i18n/translations";

interface CommandPaletteProps {
  open: boolean;
  language?: AppLanguage;
  assets: UniverseAsset[];
  tags: IndustryTagItem[];
  onClose: () => void;
  onSelectAsset: (asset: UniverseAsset) => void;
  onOpenTickerKLine?: (ticker: string) => void;
  onSelectTag: (slug: string) => void;
  onJumpQts?: (page: string) => void;
}

const QTS_QUICK_PAGES: { page: string; zh: string; en: string; keywords: string }[] = [
  { page: "overview", zh: "QTS 运行总览与全景状态", en: "QTS Overview & Live Status", keywords: "qts overview console ledger 账本 总览 驾驶舱" },
  { page: "mars", zh: "QTS v3.0 策略室（S1/S2/S3 · Tear Sheet）", en: "QTS v3.0 Strategy Lab (S1/S2/S3 · Tear Sheet)", keywords: "qts v3 mars alpha regime s1 s2 s3 tearsheet autopilot 策略室 多因子 全自动 巡检" },
  { page: "optionsBook", zh: "QTS 期权引擎与 5×5 Spot×IV 压力矩阵", en: "QTS Options Engine & 5x5 Spot×IV Stress Matrix", keywords: "qts options s3 vrp book b stress greeks 期权 压力测试 波动率" },
  { page: "intel", zh: "QTS 情报自选与 SCIIE 影响评分", en: "QTS Intel, Watchlist & SCIIE Impact", keywords: "qts intel watchlist bridge 情报 自选 交易名单" },
  { page: "strategies", zh: "QTS 策略库与防过拟合门禁", en: "QTS Strategies & Anti-Overfitting Gate", keywords: "qts strategy backtest 策略 回测 过拟合" },
  { page: "factors", zh: "QTS 声明式因子研究库", en: "QTS Declarative Factor Registry", keywords: "qts factor 因子 验证" },
  { page: "marketLake", zh: "QTS 历史行情数据湖 & 按需入湖", en: "QTS Historical Market Lake & Ingest", keywords: "qts market lake bars kline 数据湖 历史行情 下载" },
  { page: "orders", zh: "QTS 委托订单簿", en: "QTS Order Book", keywords: "qts orders 订单 成交" },
  { page: "positions", zh: "QTS 实时持仓与仓位", en: "QTS Live Positions & Exposure", keywords: "qts positions 持仓 仓位" },
  { page: "risk", zh: "QTS 独立风控与告警", en: "QTS Risk Engine & Alerts", keywords: "qts risk alerts 风控 告警" },
  { page: "emergency", zh: "QTS 四级急停面板 (HALT)", en: "QTS Emergency HALT Panel", keywords: "qts halt emergency 急停 熔断" },
];

export function CommandPalette(props: CommandPaletteProps) {
  if (!props.open) return null;
  return <CommandPaletteInner {...props} />;
}

function CommandPaletteInner({
  open,
  language = "zh-CN",
  assets,
  tags,
  onClose,
  onSelectAsset,
  onOpenTickerKLine,
  onSelectTag,
  onJumpQts,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);

  // Merge live user assets/tags with built-in reference catalog so global Ctrl+K search never returns empty
  const mergedAssets = [
    ...assets,
    ...INITIAL_UNIVERSE.filter((u) => !assets.some((a) => a.ticker === u.ticker)),
  ];
  const mergedTags = [
    ...tags,
    ...INITIAL_TAGS.filter((t) => !tags.some((x) => x.slug === t.slug)),
  ];

  const q = query.trim().toLowerCase();
  const matchedAssets = mergedAssets
    .filter(
      (a) =>
        a.ticker.toLowerCase().includes(q) ||
        a.issuer.toLowerCase().includes(q) ||
        a.group.toLowerCase().includes(q)
    )
    .slice(0, 6);

  const matchedTags = mergedTags
    .filter((t) => t.name.toLowerCase().includes(q) || t.slug.toLowerCase().includes(q))
    .slice(0, 5);

  const matchedQts = onJumpQts
    ? QTS_QUICK_PAGES.filter(
        (item) =>
          !q ||
          item.zh.toLowerCase().includes(q) ||
          item.en.toLowerCase().includes(q) ||
          item.keywords.toLowerCase().includes(q) ||
          item.page.toLowerCase().includes(q)
      ).slice(0, q ? 6 : 4)
    : [];

  const flatActions: (() => void)[] = [
    ...matchedAssets.map((a) => () => {
      onSelectAsset(a);
      onClose();
    }),
    ...matchedTags.map((t) => () => {
      onSelectTag(t.slug);
      onClose();
    }),
    ...matchedQts.map((item) => () => {
      onJumpQts?.(item.page);
      onClose();
    }),
  ];
  const totalCount = flatActions.length;

  useEffect(() => {
    setActiveIdx(0);
  }, [query, open]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setActiveIdx(0);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        if (totalCount > 0) setActiveIdx((i) => (i + 1) % totalCount);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (totalCount > 0) setActiveIdx((i) => (i - 1 + totalCount) % totalCount);
      } else if (e.key === "Enter") {
        if (totalCount > 0) {
          e.preventDefault();
          const fn = flatActions[Math.min(activeIdx, totalCount - 1)];
          fn?.();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, totalCount, activeIdx, flatActions]);

  if (!open) return null;

  return (
    <AnimatePresence>
      <div className="fixed inset-0 z-50 flex items-start justify-center pt-24">
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onClose}
          className="fixed inset-0 bg-black/70 backdrop-blur-sm"
        />
        <motion.div
          initial={{ opacity: 0, scale: 0.96, y: -12 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.96 }}
          className="relative z-50 w-[560px] max-w-[92vw] rounded-2xl bg-[#080e1c]/95 border border-cyan-500/40 shadow-[0_24px_80px_rgba(0,0,0,0.9),0_0_32px_rgba(6,182,212,0.2)] overflow-hidden"
        >
          <div className="flex items-center gap-3 px-4 py-3.5 border-b border-cyan-500/20">
            <Search className="w-4 h-4 text-cyan-400" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={pickLang(
                language,
                "全局检索代码 (NVDA / SPCX)、企业名称或行业标签...",
                "Search tickers (NVDA / SPY), companies, tags, or QTS pages...",
                "銘柄・企業名・業界タグ・QTS画面を検索...",
                "全局檢索代碼 (NVDA / SPCX)、企業名稱或行業標籤..."
              )}
              className="flex-1 bg-transparent text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none"
            />
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">
              ESC
            </span>
          </div>

          <div className="max-h-96 overflow-y-auto p-2 space-y-3">
            {totalCount === 0 && (
              <div className="px-4 py-8 text-center text-xs font-mono text-slate-400">
                {pickLang(
                  language,
                  "未找到匹配的标的、行业标签或 QTS 页面。",
                  "No matching assets, tags, or QTS pages."
                )}
              </div>
            )}
            {matchedAssets.length > 0 && (
              <div>
                <div className="px-3 py-1 text-[10px] font-mono text-slate-500 uppercase flex items-center gap-1.5">
                  <Building2 className="w-3 h-3" />{" "}
                  {pickLang(
                    language,
                    `研究资产 (${matchedAssets.length})`,
                    `Research Assets (${matchedAssets.length})`,
                    `調査銘柄 (${matchedAssets.length})`,
                    `研究資產 (${matchedAssets.length})`
                  )}
                </div>
                {matchedAssets.map((a, idx) => (
                  <div
                    key={a.ticker}
                    onMouseEnter={() => setActiveIdx(idx)}
                    className={`w-full px-3 py-1.5 rounded-lg flex items-center justify-between gap-2 transition ${
                      activeIdx === idx ? "bg-cyan-500/20 ring-1 ring-cyan-400/40" : "hover:bg-cyan-500/15"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        onSelectAsset(a);
                        onClose();
                      }}
                      className="flex-1 flex items-center justify-between text-left min-w-0 cursor-pointer py-0.5"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="font-mono text-xs font-bold text-cyan-300 w-14 shrink-0">
                          {a.ticker}
                        </span>
                        <span className="text-xs text-slate-200 truncate">{a.issuer}</span>
                      </div>
                      <span className="text-[10px] font-mono text-slate-400 shrink-0">
                        {a.tier} · {a.group}
                      </span>
                    </button>
                    {onOpenTickerKLine && (
                      <button
                        type="button"
                        onClick={() => {
                          onOpenTickerKLine(a.ticker);
                          onClose();
                        }}
                        className="px-2 py-0.5 rounded bg-violet-500/20 hover:bg-violet-500/35 border border-violet-400/50 text-violet-200 text-[10px] font-mono shrink-0 cursor-pointer"
                        title={pickLang(language, `一步直达 QTS 查看 $${a.ticker} 多周期 K 线`, `Open $${a.ticker} K-Line in QTS`)}
                      >
                        ⚡ {pickLang(language, "K线", "Chart")}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}

            {matchedTags.length > 0 && (
              <div>
                <div className="px-3 py-1 text-[10px] font-mono text-slate-500 uppercase flex items-center gap-1.5">
                  <Tag className="w-3 h-3" />{" "}
                  {pickLang(
                    language,
                    `行业与主题标签 (${matchedTags.length})`,
                    `Industry & Theme Tags (${matchedTags.length})`,
                    `業界・テーマタグ (${matchedTags.length})`,
                    `行業與主題標籤 (${matchedTags.length})`
                  )}
                </div>
                {matchedTags.map((t, idx) => {
                  const flatIdx = matchedAssets.length + idx;
                  return (
                    <button
                      key={t.slug}
                      onMouseEnter={() => setActiveIdx(flatIdx)}
                      onClick={() => {
                        onSelectTag(t.slug);
                        onClose();
                      }}
                      className={`w-full px-3 py-2 rounded-lg flex items-center justify-between text-left transition ${
                        activeIdx === flatIdx ? "bg-cyan-500/20 ring-1 ring-cyan-400/40" : "hover:bg-cyan-500/15"
                      }`}
                    >
                      <span className="text-xs text-slate-200 flex items-center gap-2">
                        <Compass className="w-3.5 h-3.5 text-amber-400" />
                        {t.name}
                      </span>
                      <span className="text-[10px] font-mono text-slate-500">{t.tag_type}</span>
                    </button>
                  );
                })}
              </div>
            )}
            {onJumpQts && matchedQts.length > 0 && (
              <div>
                <div className="px-3 py-1 text-[10px] font-mono text-emerald-400/80 uppercase flex items-center gap-1.5">
                  <Zap className="w-3 h-3" />{" "}
                  {pickLang(
                    language,
                    `QTS 量化工作台直达 (${matchedQts.length})`,
                    `QTS Quant Shortcuts (${matchedQts.length})`,
                    `QTS クオンツ直行 (${matchedQts.length})`,
                    `QTS 量化工作台直達 (${matchedQts.length})`
                  )}
                </div>
                {matchedQts.map((item, idx) => {
                  const flatIdx = matchedAssets.length + matchedTags.length + idx;
                  return (
                    <button
                      key={item.page}
                      onMouseEnter={() => setActiveIdx(flatIdx)}
                      onClick={() => {
                        onJumpQts(item.page);
                        onClose();
                      }}
                      className={`w-full px-3 py-2 rounded-lg flex items-center justify-between text-left transition ${
                        activeIdx === flatIdx ? "bg-emerald-500/20 ring-1 ring-emerald-400/40" : "hover:bg-emerald-500/15"
                      }`}
                    >
                      <span className="text-xs text-slate-200 flex items-center gap-2">
                        <Zap className="w-3.5 h-3.5 text-emerald-400" />
                        {pickLang(language, item.zh, item.en)}
                      </span>
                      <span className="text-[10px] font-mono text-emerald-400/80">
                        QTS · /{item.page}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </motion.div>
      </div>
    </AnimatePresence>
  );
}
