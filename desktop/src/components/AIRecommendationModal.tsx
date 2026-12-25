import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";
import { X, Cpu, Clock, AlertTriangle, ArrowUpRight, FileText } from "lucide-react";
import { AIRecommendationItem } from "../data/fcosData";
import { AppLanguage, pickLang } from "../i18n/translations";

interface AIRecommendationModalProps {
  language?: AppLanguage;
  item: AIRecommendationItem | null;
  onClose: () => void;
  onOpenTickerDrawer: (ticker: string) => void;
}

export function AIRecommendationModal({
  language = "zh-CN",
  item,
  onClose,
  onOpenTickerDrawer,
}: AIRecommendationModalProps) {
  if (!item) return null;

  return createPortal(
    <AnimatePresence>
      <div className="fixed inset-0 z-[999] flex items-center justify-center p-4">
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onClose}
          className="fixed inset-0 bg-black/75 backdrop-blur-sm"
        />

        <motion.div
          initial={{ opacity: 0, scale: 0.95, y: 12 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.95 }}
          className="relative z-50 w-[720px] max-w-full max-h-[88vh] flex flex-col nexus-panel nexus-panel-active rounded-2xl overflow-hidden"
        >
          {/* Header */}
          <div className="p-5 border-b border-[#00D9FF]/20 bg-[#0A1625]/95 flex items-start justify-between">
            <div>
              <div className="flex items-center gap-2 mb-1">
                <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-[#9575FF]/20 text-[#9575FF] border border-[#9575FF]/40 flex items-center gap-1">
                  <Cpu className="w-3 h-3" />{" "}
                  {pickLang(language, "AI 智能体最优标的分析", "AI Agent Top Ticker Analysis", "AI 銘柄分析", "AI 智能體最優標的分析")}
                </span>
                <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-[#00E5A8]/15 text-[#00E5A8] border border-[#00E5A8]/40">
                  {item.stance} · {item.horizon}
                </span>
                <span className="text-[10px] font-mono text-[#8295A8]">{item.pricing_state}</span>
              </div>
              <h2 className="text-lg font-bold text-[#D7E2EC]">
                ${item.ticker} — {item.issuer}
              </h2>
              <p className="text-xs text-[#00D9FF] mt-0.5">{item.headline}</p>
            </div>
            <button
              onClick={onClose}
              className="p-1.5 rounded-lg text-[#8295A8] hover:text-[#D7E2EC] hover:bg-slate-800 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Body */}
          <div className="flex-1 overflow-y-auto p-5 space-y-5">
            {/* AI Summary */}
            <div className="rounded-xl bg-[#050B14]/85 border border-[#9575FF]/30 p-4 space-y-2">
              <div className="text-xs font-mono text-[#9575FF] flex items-center justify-between">
                <span>
                  {pickLang(
                    language,
                    "AI 综合研判（仅作研究支持，非自动下单建议）",
                    "AI Research Synthesis (Research only — not trade advice)",
                    "AI 総合分析（リサーチ専用・自動発注対象外）",
                    "AI 綜合研判（僅作研究支持，非自動下單建議）"
                  )}
                </span>
                <span className="text-[10px] text-[#8295A8]">
                  {pickLang(language, "协作 Agent:", "Agents:", "参加AI:", "協作 Agent:")}{" "}
                  {item.agents_involved.join(" → ")}
                </span>
              </div>
              <p className="text-xs text-[#D7E2EC] leading-relaxed">{item.ai_summary}</p>
            </div>

            {/* Time-Ordered Causal Chain */}
            <div className="space-y-3">
              <div className="text-xs font-mono text-[#00D9FF] flex items-center gap-1.5">
                <Clock className="w-4 h-4" />{" "}
                {pickLang(
                  language,
                  "具体时间因果推演链（双时间防前视追踪）",
                  "Time-Ordered Causal Chain (Bi-Temporal Anti-Lookahead)",
                  "時系列因果チェーン（先読み防止）",
                  "具體時間因果推演鏈（雙時間防前視追蹤）"
                )}
              </div>
              <div className="relative pl-4 border-l-2 border-[#00D9FF]/30 space-y-3">
                {item.causal_chain.map((step, idx) => (
                  <div
                    key={idx}
                    className="relative rounded-xl bg-[#0A1625]/80 border border-[#00D9FF]/20 p-3.5"
                  >
                    <span className="absolute -left-[23px] top-4 w-3 h-3 rounded-full bg-[#00D9FF] ring-4 ring-[#050B14]" />
                    <div className="flex items-center justify-between text-[11px] font-mono mb-1">
                      <div className="flex items-center gap-2">
                        <span className="text-[#00D9FF] font-bold">{step.timestamp}</span>
                        <span className="px-1.5 py-0.5 rounded bg-[#00D9FF]/15 text-[#00D9FF]">
                          {step.stage}
                        </span>
                        <span className="text-[#9575FF]">{step.actor}</span>
                      </div>
                      <span className="px-1.5 py-0.5 rounded bg-[#00E5A8]/15 text-[#00E5A8]">
                        {pickLang(language, `证据 ${step.evidence_tier} 级`, `Tier ${step.evidence_tier} Evidence`, `証拠 ${step.evidence_tier}`, `證據 ${step.evidence_tier} 級`)}
                      </span>
                    </div>
                    <p className="text-xs text-[#D7E2EC] leading-relaxed">{step.description}</p>
                  </div>
                ))}
              </div>
            </div>

            {/* Anchor Quote & Invalidation */}
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-xl bg-[#050B14]/80 border border-[#00D9FF]/20 p-3.5 space-y-1.5">
                <div className="text-[11px] font-mono text-[#00D9FF] flex items-center gap-1">
                  <FileText className="w-3.5 h-3.5" />{" "}
                  {pickLang(language, "原文锚点证据", "Source Anchor Quote", "原文アンカー証拠", "原文錨點證據")}
                </div>
                <p className="text-[11px] font-mono text-[#8295A8] italic leading-relaxed">
                  {item.anchor_quote}
                </p>
              </div>
              <div className="rounded-xl bg-[#050B14]/80 border border-[#FF526B]/30 p-3.5 space-y-1.5">
                <div className="text-[11px] font-mono text-[#FF526B] flex items-center gap-1">
                  <AlertTriangle className="w-3.5 h-3.5" />{" "}
                  {pickLang(language, "失效与反证条件", "Invalidation & Disproof", "失効・反証条件", "失效與反證條件")}
                </div>
                <p className="text-[11px] text-[#D7E2EC] leading-relaxed">{item.invalidation}</p>
              </div>
            </div>
          </div>

          {/* Footer */}
          <div className="p-4 border-t border-[#00D9FF]/15 bg-[#0A1625]/90 flex items-center justify-between">
            <span className="text-[11px] font-mono text-[#8295A8]">
              {pickLang(
                language,
                "V1 边界：不生成下单指令 · 所有因果链可回溯至原始快照",
                "Boundary: No order generation · All causal links trace to source snapshots",
                "境界：発注不可・全因果チェーンを原本に追跡可能",
                "V1 邊界：不生成下單指令 · 所有因果鏈可回溯至原始快照"
              )}
            </span>
            <button
              onClick={() => {
                onClose();
                onOpenTickerDrawer(item.ticker);
              }}
              className="px-4 py-1.5 rounded-lg bg-[#00D9FF]/20 hover:bg-[#00D9FF]/30 border border-[#00D9FF]/50 text-[#00D9FF] text-xs font-mono flex items-center gap-1.5 transition cursor-pointer"
            >
              {pickLang(
                language,
                `打开 $${item.ticker} 企业全景工作区`,
                `Open $${item.ticker} Entity Panorama`,
                `$${item.ticker} 企業詳細を開く`,
                `開啟 $${item.ticker} 企業全景工作區`
              )}{" "}
              <ArrowUpRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </motion.div>
      </div>
    </AnimatePresence>,
    document.body
  );
}
