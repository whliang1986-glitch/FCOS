import { Bot, Terminal } from "lucide-react";
import { CustomAgent } from "../data/agentsData";
import { GraphRelationItem, IndustryTagItem, UniverseAsset } from "../data/fcosData";
import { AppLanguage, pickLang } from "../i18n/translations";
import { AiResearchHubView } from "./AiResearchHubView";
import { SubscriptionAgentHubView, SubscriptionEngineId } from "./SubscriptionAgentHubView";

export type AiCockpitMode = "chat" | "agents";

interface AiCockpitViewProps {
  language: AppLanguage;
  mode: AiCockpitMode;
  onChangeMode: (m: AiCockpitMode) => void;
  openApiConfigSeq?: number;
  activeEngine: SubscriptionEngineId;
  onChangeEngine: (eng: SubscriptionEngineId) => void;
  agents: CustomAgent[];
  onChangeAgents: (next: CustomAgent[]) => void;
  onSetPrimaryAgent: (id: string) => void;
  assets: UniverseAsset[];
  onAddAsset: (asset: UniverseAsset) => void;
  onClearAssets: () => void;
  onAddTag: (tag: IndustryTagItem, tickers?: string[]) => void;
  onAddRelation: (rel: Omit<GraphRelationItem, "id">) => void;
  onRunIntelScan?: () => Promise<void>;
  onNavigateTab: (tab: any) => void;
  onToast: (msg: string) => void;
}

/**
 * Unified AI Research Cockpit:
 * Fuses the former "AI Terminal" (multi-model chat) and "AI Research Hub" (agent squad & workflows)
 * into a single coherent workspace backed by the Shared AI Thread Bus.
 */
export function AiCockpitView({
  language,
  mode,
  onChangeMode,
  openApiConfigSeq = 0,
  activeEngine,
  onChangeEngine,
  agents,
  onChangeAgents,
  onSetPrimaryAgent,
  assets,
  onAddAsset,
  onClearAssets,
  onAddTag,
  onAddRelation,
  onRunIntelScan,
  onNavigateTab,
  onToast,
}: AiCockpitViewProps) {
  return (
    <div className="flex flex-col h-full gap-1.5 overflow-hidden">
      {/* Compact Unified Mode Switcher */}
      <div className="nexus-panel rounded-xl px-3 py-1.5 flex items-center justify-between gap-2 shrink-0 border border-[#00D9FF]/20">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => onChangeMode("chat")}
            className={`px-3 py-1 rounded-lg text-xs font-mono flex items-center gap-1.5 transition cursor-pointer ${
              mode === "chat"
                ? "bg-[#00D9FF]/20 text-[#00D9FF] border border-[#00D9FF]/45 font-bold"
                : "text-[#8295A8] hover:text-[#D7E2EC] border border-transparent"
            }`}
          >
            <Terminal className="w-3.5 h-3.5" />
            {pickLang(
              language,
              "多模型协同对话（AI 终端）",
              "Multi-Model Chat",
              "マルチモデル対話",
              "多模型協同對話"
            )}
          </button>
          <button
            type="button"
            onClick={() => onChangeMode("agents")}
            className={`px-3 py-1 rounded-lg text-xs font-mono flex items-center gap-1.5 transition cursor-pointer ${
              mode === "agents"
                ? "bg-[#9575FF]/20 text-[#c4b5fd] border border-[#9575FF]/45 font-bold"
                : "text-[#8295A8] hover:text-[#D7E2EC] border border-transparent"
            }`}
          >
            <Bot className="w-3.5 h-3.5" />
            {pickLang(
              language,
              `智能体编队与工作流 (${agents.length})`,
              `Agent Squad & Workflows (${agents.length})`,
              `エージェント編成 (${agents.length})`,
              `智能體編隊與工作流 (${agents.length})`
            )}
          </button>
        </div>

        <span className="text-[10px] font-mono opacity-65 hidden sm:inline">
          {pickLang(
            language,
            "与全局伴随抽屉 (Ctrl+J) 后台自动同步上下文",
            "Auto-synced with Global Copilot Drawer (Ctrl+J)"
          )}
        </span>
      </div>

      {/* Main Content (Keep-Alive so switching chat <-> agents never unmounts CLI hub or chat history) */}
      <div className="flex-1 min-h-0 overflow-hidden relative">
        <div className={mode === "chat" ? "h-full" : "hidden"}>
          <SubscriptionAgentHubView
            language={language}
            activeEngine={activeEngine}
            onChangeEngine={onChangeEngine}
            openApiConfigSeq={openApiConfigSeq}
            agents={agents}
            assets={assets}
            onAddAsset={onAddAsset}
            onClearAssets={onClearAssets}
            onAddTag={onAddTag}
            onAddRelation={onAddRelation}
            onNavigateTab={onNavigateTab}
            onToast={onToast}
          />
        </div>
        <div className={mode === "agents" ? "h-full" : "hidden"}>
          <AiResearchHubView
            language={language}
            agents={agents}
            assets={assets}
            onRunIntelScan={onRunIntelScan}
            onChangeAgents={onChangeAgents}
            onSetPrimaryAgent={onSetPrimaryAgent}
            onToast={onToast}
          />
        </div>
      </div>
    </div>
  );
}
