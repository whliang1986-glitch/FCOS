import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";
import { X, ExternalLink, Clock, FileCheck2, Layers } from "lucide-react";
import { BriefingEntry } from "../data/fcosData";
import { getSafeHttpUrl, openSafeExternalUrl } from "../utils/urlSafety";
import { AppLanguage, pickLang } from "../i18n/translations";

interface EvidenceChainModalProps {
  language?: AppLanguage;
  briefing: BriefingEntry | null;
  onClose: () => void;
  onClickTicker: (ticker: string) => void;
}

export function EvidenceChainModal({
  language = "zh-CN",
  briefing,
  onClose,
  onClickTicker,
}: EvidenceChainModalProps) {
  if (!briefing) return null;

  return createPortal(
    <AnimatePresence>
      <div className="fixed inset-0 z-[999] flex items-center justify-center p-4">
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onClose}
          className="fixed inset-0 bg-black/60 backdrop-blur-sm"
        />

        <motion.div
          initial={{ opacity: 0, scale: 0.96, y: 10 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.96 }}
          className="relative z-50 w-[680px] max-w-full max-h-[86vh] flex flex-col nexus-panel rounded-2xl overflow-hidden shadow-2xl"
        >
          {/* Header */}
          <div className="p-4 border-b border-slate-800 bg-[#0A1625] flex items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span className="fcos-intel-badge px-2 py-0.5 rounded text-[11px] font-mono font-bold bg-red-600 text-white">
                  {briefing.tier}
                </span>
                <span className="px-2 py-0.5 rounded text-[11px] font-mono border border-slate-700">
                  {briefing.intelCategory}
                </span>
                <span className="text-[11px] font-mono">
                  {pickLang(language, "锚点", "Anchor", "アンカー", "錨點")} {briefing.anchor_id}
                </span>
              </div>
              <h2 className="text-base font-bold leading-snug">{briefing.title}</h2>
            </div>
            <button
              onClick={onClose}
              className="p-1.5 rounded-lg hover:bg-slate-200/20 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Body */}
          <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
            {/* Extracted Core Elements */}
            <div className="rounded-xl bg-[#050B14] border border-slate-700 p-3.5 space-y-2">
              <div className="font-mono font-bold flex items-center gap-1.5">
                <Layers className="w-4 h-4" />{" "}
                {pickLang(language, "情报要素提炼", "Extracted Intel Elements", "抽出要素", "情報要素提煉")}
              </div>
              <div className="grid grid-cols-3 gap-2.5">
                <div className="rounded-lg bg-[#0A1625] border border-slate-700 p-2.5">
                  <div className="text-[10px] font-mono opacity-70">
                    {pickLang(language, "核心主体", "Subject", "主体", "核心主體")}
                  </div>
                  <div className="font-semibold mt-0.5">{briefing.extractedElements.subject}</div>
                </div>
                <div className="rounded-lg bg-[#0A1625] border border-slate-700 p-2.5">
                  <div className="text-[10px] font-mono opacity-70">
                    {pickLang(language, "关键指标 / 动作", "Key Metric / Action", "主要指標/動作", "關鍵指標 / 動作")}
                  </div>
                  <div className="font-semibold mt-0.5">{briefing.extractedElements.metric}</div>
                </div>
                <div className="rounded-lg bg-[#0A1625] border border-slate-700 p-2.5">
                  <div className="text-[10px] font-mono opacity-70">
                    {pickLang(language, "传导影响", "Transmission Impact", "波及影響", "傳導影響")}
                  </div>
                  <div className="font-semibold mt-0.5">{briefing.extractedElements.impact}</div>
                </div>
              </div>
            </div>

            {/* Detailed Evidence & Source Verification Link */}
            <div className="rounded-xl bg-[#050B14] border border-slate-700 p-3.5 space-y-2">
              <div className="font-mono font-bold flex items-center justify-between">
                <span className="flex items-center gap-1.5">
                  <FileCheck2 className="w-4 h-4" />{" "}
                  {pickLang(language, "证据链核验详情与信息源链接", "Evidence Verification & Source Link", "証拠検証とソースリンク", "證據鏈核驗詳情與資訊源連結")}
                </span>
                <span className="text-[11px]">
                  {briefing.verified
                    ? pickLang(language, "✓ 已通过双源核验", "✓ Dual-Source Verified", "✓ 二重検証済", "✓ 已通過雙源核驗")
                    : pickLang(language, "待进一步核实", "Pending Verification", "未検証", "待進一步核實")}
                </span>
              </div>
              <p className="leading-relaxed">{briefing.evidenceChain.detail}</p>
              <div className="rounded-lg bg-[#0A1625] border border-slate-700 p-2.5 font-mono text-[11px] italic">
                "{briefing.quote_text}"
              </div>

              <div className="pt-1 flex items-center justify-between gap-2">
                <span className="font-mono text-[11px]">
                  {pickLang(language, "来源：", "Source: ", "ソース：", "來源：")}
                  {briefing.evidenceChain.sourceName}
                </span>
                {getSafeHttpUrl(briefing.evidenceChain.sourceUrl) ? (
                  <a
                    href={getSafeHttpUrl(briefing.evidenceChain.sourceUrl)!}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      openSafeExternalUrl(briefing.evidenceChain.sourceUrl);
                    }}
                    className="px-3 py-1.5 rounded-lg bg-[var(--bg-2)] border border-[var(--line)] text-[var(--fg-1)] font-mono text-xs font-bold flex items-center gap-1.5 hover:underline"
                  >
                    {pickLang(language, "跳转浏览器查验原文", "Open Source in Browser", "ブラウザで原文確認", "跳轉瀏覽器查驗原文")}{" "}
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                ) : (
                  <span className="px-2.5 py-1 rounded-lg border border-slate-700/60 font-mono text-[11px] opacity-60">
                    {pickLang(language, "无有效外链", "No External Link")}
                  </span>
                )}
              </div>
            </div>

            {/* Event Timeline */}
            <div className="rounded-xl bg-[#050B14] border border-slate-700 p-3.5 space-y-2.5">
              <div className="font-mono font-bold flex items-center gap-1.5">
                <Clock className="w-4 h-4" />{" "}
                {pickLang(language, "情报事件演进时间线", "Event Evolution Timeline", "イベント推移タイムライン", "情報事件演進時間線")}
              </div>
              <div className="relative pl-4 border-l-2 border-slate-700 space-y-2.5">
                {briefing.evidenceChain.timeline.map((step, idx) => (
                  <div key={idx} className="relative rounded-lg bg-[#0A1625] border border-slate-700 p-2.5">
                    <span className="absolute -left-[21px] top-3 w-2.5 h-2.5 rounded-full bg-slate-900 border border-slate-500" />
                    <div className="font-mono text-[11px] font-bold">{step.time}</div>
                    <div className="mt-0.5">{step.event}</div>
                  </div>
                ))}
              </div>
            </div>

            {/* Related Tickers */}
            <div className="flex items-center justify-between pt-1">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="font-mono text-[11px]">
                  {pickLang(language, "关联标的：", "Related Tickers: ", "関連銘柄：", "關聯標的：")}
                </span>
                {briefing.tickers.map((t) => (
                  <button
                    key={t}
                    onClick={() => {
                      onClose();
                      onClickTicker(t);
                    }}
                    className="px-2 py-0.5 rounded border border-slate-700 font-mono text-xs font-bold hover:underline cursor-pointer"
                  >
                    ${t}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </motion.div>
      </div>
    </AnimatePresence>,
    document.body
  );
}
