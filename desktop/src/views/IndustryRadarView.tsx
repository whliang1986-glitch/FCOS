import { useState } from "react";
import { motion } from "framer-motion";
import { Layers, Sparkles, Tag, Building2, Plus, Search, Trash2, Bot } from "lucide-react";
import { IndustryTagItem, TaggedEntityItem } from "../data/fcosData";
import { ContextMenuItem } from "../components/ContextMenu";
import { recordEditLog } from "../utils/editHistory";
import { AppLanguage, pickLang } from "../i18n/translations";

interface IndustryRadarViewProps {
  language?: AppLanguage;
  tags: IndustryTagItem[];
  selectedSlug: string;
  onSelectSlug: (slug: string) => void;
  tagMappings: Record<string, TaggedEntityItem[]>;
  onAddTag: (tag: IndustryTagItem, initialTickers?: string[]) => void;
  onDeleteTag: (slug: string) => void;
  onClickTicker: (ticker: string) => void;
  onOpenAddTagModal: (presetTicker?: string) => void;
  onOpenContextMenu: (e: React.MouseEvent, items: ContextMenuItem[]) => void;
  onRemoveTagMapping: (slug: string, ticker: string) => void;
  onToast?: (msg: string) => void;
}

const EXPOSURE_STYLE: Record<TaggedEntityItem["exposure_level"], string> = {
  core: "bg-emerald-500/15 text-emerald-300 border-emerald-500/40",
  significant: "bg-cyan-500/15 text-cyan-300 border-cyan-500/40",
  emerging: "bg-amber-500/15 text-amber-300 border-amber-500/40",
};

export function IndustryRadarView({
  language = "zh-CN",
  tags,
  selectedSlug,
  onSelectSlug,
  tagMappings,
  onAddTag,
  onDeleteTag,
  onClickTicker,
  onOpenAddTagModal,
  onOpenContextMenu,
  onRemoveTagMapping,
  onToast,
}: IndustryRadarViewProps) {
  const [tagSearch, setTagSearch] = useState("");
  const [showNewTagForm, setShowNewTagForm] = useState(false);
  const [newTagName, setNewTagName] = useState("");
  const [newTagType, setNewTagType] = useState<"sector" | "theme">("theme");
  const [newTagDesc, setNewTagDesc] = useState("");
  const [agentCmd, setAgentCmd] = useState("");

  const activeTag = tags.find((t) => t.slug === selectedSlug) ?? tags[0];
  const activeSlug = activeTag?.slug ?? selectedSlug;
  const entities = tagMappings[activeSlug] ?? [];

  const filteredTags = tags.filter(
    (t) =>
      !tagSearch.trim() ||
      t.name.toLowerCase().includes(tagSearch.trim().toLowerCase()) ||
      t.slug.toLowerCase().includes(tagSearch.trim().toLowerCase())
  );

  const handleCreateTag = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTagName.trim()) return;
    const slug = `tag-${Date.now()}`;
    onAddTag({
      slug,
      name: newTagName.trim(),
      tag_type: newTagType,
      parent_slug: null,
      description: newTagDesc.trim() || "自定义行业/主题标签",
    });
    recordEditLog("多维行业", `手动新增标签「${newTagName.trim()}」`);
    setNewTagName("");
    setNewTagDesc("");
    setShowNewTagForm(false);
  };

  const handleAgentCommand = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = agentCmd.trim();
    if (!raw) return;

    const upper = raw.toUpperCase();
    if (raw.includes("删") || raw.includes("移除") || /\b(DELETE|REMOVE|DEL)\b/.test(upper)) {
      const low = raw.toLowerCase();
      const hit = tags.find(
        (t) =>
          low.includes(t.name.toLowerCase()) ||
          low.includes(t.slug.toLowerCase())
      );
      if (hit) {
        onDeleteTag(hit.slug);
        recordEditLog("智能体 · 多维行业", `执行指令删除标签「${hit.name}」`);
        onToast?.(
          pickLang(
            language,
            `智能体已删除标签「${hit.name}」`,
            `Agent deleted tag "${hit.name}"`
          )
        );
      } else {
        onToast?.(
          pickLang(language, "未找到匹配的标签名称", "No matching industry tag found")
        );
      }
      setAgentCmd("");
      return;
    }

    const STOP = new Set([
      "CREATE",
      "ADD",
      "NEW",
      "TAG",
      "THEME",
      "SECTOR",
      "FOR",
      "WITH",
      "AND",
      "LINK",
      "AI",
      "THE",
    ]);
    const tickers = (raw.match(/\b[A-Z]{2,5}\b/g) ?? []).filter((tk) => !STOP.has(tk));
    const withoutTickers = tickers.reduce(
      (acc, tk) => acc.replace(new RegExp(`\\b${tk}\\b`, "g"), ""),
      raw
    );
    const cleanedName =
      withoutTickers
        .replace(/创建|添加|新增|标签|主题|行业|并关联|关联|\b(?:create|add|new|tag|theme|sector|for|with|link)\b/gi, "")
        .replace(/[,，、]+/g, " ")
        .trim() || `AI Theme ${tags.length + 1}`;
    const slug = `ag-tag-${Date.now()}`;
    onAddTag(
      {
        slug,
        name: cleanedName,
        tag_type: "theme",
        parent_slug: null,
        description: `由智能体根据指令「${raw}」自动构建的行业主题标签`,
      },
      tickers
    );
    recordEditLog("智能体 · 多维行业", `创建标签「${cleanedName}」${tickers.length ? `并关联 ${tickers.join(",")}` : ""}`);
    setAgentCmd("");
  };

  const buildEntityMenu = (ent: TaggedEntityItem): ContextMenuItem[] => [
    {
      id: "detail",
      label: `查看 ${ent.ticker} 企业全景`,
      tone: "accent",
      onClick: () => onClickTicker(ent.ticker),
    },
    {
      id: "remove",
      label: `从「${activeTag?.name ?? activeSlug}」移除`,
      dividerBefore: true,
      tone: "danger",
      onClick: () => onRemoveTagMapping(activeSlug, ent.ticker),
    },
  ];

  return (
    <div className="flex flex-col gap-3.5 h-full overflow-hidden">
      {/* Top Agent Command Bar for Industry & Theme Tags */}
      <form
        onSubmit={handleAgentCommand}
        className="hud-panel rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 shrink-0"
      >
        <div className="flex items-center gap-2 flex-1 min-w-[280px]">
          <Bot className="w-4 h-4 text-[#9575FF] shrink-0" />
          <input
            value={agentCmd}
            onChange={(e) => setAgentCmd(e.target.value)}
            placeholder={pickLang(language, "交代智能体添加/删减标签：如「创建 算力芯片 标签并关联 NVDA, TSM」...", "Command agent to add/remove industry tags (e.g. Create AI Chips tag for NVDA, TSM)...", "AIに業界タグの作成/削除を指示...", "交代智能體新增/刪減標籤：如「建立 算力晶片 標籤並關聯 NVDA, TSM」...")}
            className="flex-1 px-3 py-1.5 rounded-lg bg-slate-950/80 border border-slate-700/80 text-xs text-slate-100 focus:outline-none focus:border-cyan-400"
          />
          <button
            type="submit"
            className="px-3 py-1.5 rounded-lg bg-[#9575FF]/20 hover:bg-[#9575FF]/30 border border-[#9575FF]/50 text-[#9575FF] text-xs font-mono flex items-center gap-1 shrink-0 cursor-pointer"
          >
            <Sparkles className="w-3.5 h-3.5" /> {pickLang(language, "智能体执行", "Run Agent", "AI実行", "智能體執行")}
          </button>
        </div>
        <button
          type="button"
          onClick={() => setShowNewTagForm((v) => !v)}
          className="px-3 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/50 text-cyan-200 text-xs font-mono flex items-center gap-1 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" /> {pickLang(language, "手动新增标签", "New Tag", "タグ追加", "手動新增標籤")}
        </button>
      </form>

      {showNewTagForm && (
        <form
          onSubmit={handleCreateTag}
          className="hud-panel rounded-xl px-4 py-3 flex flex-wrap items-center gap-2.5 text-xs shrink-0"
        >
          <input
            required
            value={newTagName}
            onChange={(e) => setNewTagName(e.target.value)}
            placeholder={pickLang(language, "标签名称（如：人工智能算力 / 半导体设备）", "Tag name (e.g. AI Compute / Semi Equipment)")}
            className="w-56 px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-slate-100"
          />
          <select
            value={newTagType}
            onChange={(e) => setNewTagType(e.target.value as "sector" | "theme")}
            className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-cyan-300 font-mono"
          >
            <option value="theme">{pickLang(language, "跨行业主题 (Theme)", "Cross-Sector Theme")}</option>
            <option value="sector">{pickLang(language, "行业板块 (Sector)", "Industry Sector")}</option>
          </select>
          <input
            value={newTagDesc}
            onChange={(e) => setNewTagDesc(e.target.value)}
            placeholder={pickLang(language, "标签定义与说明...", "Tag description...")}
            className="flex-1 px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-slate-100"
          />
          <button
            type="submit"
            className="px-3 py-1.5 rounded-lg bg-emerald-500/20 border border-emerald-500/50 text-emerald-300 font-mono cursor-pointer"
          >
            {pickLang(language, "保存标签", "Save Tag", "タグ保存", "儲存標籤")}
          </button>
        </form>
      )}

      <div className="grid grid-cols-12 gap-4 flex-1 overflow-hidden">
        {/* Left: Tag List */}
        <div className="col-span-4 hud-panel rounded-xl p-4 flex flex-col gap-3 overflow-hidden">
          <div className="flex items-center justify-between border-b border-cyan-500/15 pb-2">
            <div className="flex items-center gap-2 text-cyan-300">
              <Layers className="w-4 h-4" />
              <span className="text-xs font-mono uppercase tracking-wider">
                {pickLang(language, "行业与主题标签", "Industry & Theme Tags", "業界・テーマタグ", "行業與主題標籤")} ({tags.length})
              </span>
            </div>
          </div>

          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              value={tagSearch}
              onChange={(e) => setTagSearch(e.target.value)}
              placeholder={pickLang(language, "过滤行业 / 主题标签...", "Filter sector / theme tags...", "タグを検索...", "過濾行業 / 主題標籤...")}
              className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-slate-950/80 border border-slate-700/80 text-xs text-slate-100 focus:outline-none focus:border-cyan-400"
            />
          </div>

          <div className="flex-1 overflow-y-auto flex flex-col gap-1 pr-1">
            {filteredTags.length === 0 ? (
              <div className="text-xs font-mono text-slate-400 text-center py-10 space-y-1.5">
                {tags.length === 0 ? (
                  <>
                    <div>{pickLang(language, "当前行业与主题标签已清空（0 个）", "No industry/theme tags (0)")}</div>
                    <div className="text-[11px] opacity-80">
                      {pickLang(language, "可点击右上角「+ 手动新增标签」或通过上方智能体指令框创建", "Click '+ New Tag' or use the agent bar above to create tags")}
                    </div>
                  </>
                ) : (
                  <>
                    <div>
                      {pickLang(
                        language,
                        `未匹配到包含「${tagSearch}」的行业/主题标签`,
                        `No tags matching "${tagSearch}"`
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => setTagSearch("")}
                      className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-600 text-cyan-300 text-[11px] cursor-pointer"
                    >
                      {pickLang(language, "清空搜索词", "Clear search")}
                    </button>
                  </>
                )}
              </div>
            ) : (
              filteredTags.map((tag) => {
                const isSelected = tag.slug === activeSlug;
                const count = (tagMappings[tag.slug] ?? []).length;
                return (
                  <div
                    key={tag.slug}
                    onClick={() => onSelectSlug(tag.slug)}
                    className={`px-3 py-2 rounded-lg text-xs transition-all flex items-center justify-between cursor-pointer group ${
                      isSelected
                        ? "bg-cyan-500/20 text-cyan-200 border border-cyan-400/50"
                        : "hover:bg-slate-800/60 text-slate-300 border border-transparent"
                    }`}
                  >
                    <span className="flex items-center gap-2 truncate">
                      {tag.tag_type === "theme" ? (
                        <Sparkles className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                      ) : (
                        <Tag className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                      )}
                      <span className="truncate font-medium">{tag.name}</span>
                    </span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <span className="text-[10px] font-mono text-slate-500">{count}</span>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          if (
                            window.confirm(
                              pickLang(
                                language,
                                `确认删除行业标签「${tag.name}」及其全部标的映射吗？`,
                                `Delete industry tag "${tag.name}" and all its symbol mappings?`
                              )
                            )
                          ) {
                            onDeleteTag(tag.slug);
                          }
                        }}
                        className="p-0.5 text-slate-500 hover:text-rose-400 opacity-0 group-hover:opacity-100"
                        title="删除标签"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Right: Entities under Selected Tag */}
        <div className="col-span-8 hud-panel hud-panel-glow rounded-xl p-4 flex flex-col gap-3 overflow-hidden">
          {!activeTag ? (
            <div className="flex-1 flex flex-col items-center justify-center text-xs font-mono text-slate-400 gap-2">
              <Building2 className="w-8 h-8 text-cyan-400/40" />
              <span>
                {pickLang(
                  language,
                  "请先在上方新增或由智能体创建行业/主题标签",
                  "Create an industry/theme tag above or via the agent bar"
                )}
              </span>
            </div>
          ) : (
            <>
              <div className="flex items-start justify-between border-b border-cyan-500/15 pb-3">
                <div>
                  <h2 className="text-base font-bold text-slate-100">{activeTag.name}</h2>
                  <p className="text-xs text-slate-400 mt-0.5">{activeTag.description}</p>
                </div>
                <button
                  onClick={() => onOpenAddTagModal()}
                  className="px-3 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/50 text-cyan-200 text-xs font-mono flex items-center gap-1.5 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />{" "}
                  {pickLang(language, "关联企业至此标签", "Link Entity to Tag", "企業をタグ付け", "關聯企業至此標籤")}
                </button>
              </div>

              <div className="flex-1 overflow-y-auto space-y-2.5 pr-1">
                {entities.length === 0 ? (
                  <div className="text-xs font-mono text-slate-400 text-center py-10">
                    {pickLang(
                      language,
                      "该标签下暂无关联企业，可点击右上角「+ 关联企业至此标签」添加。",
                      "No linked entities yet. Click '+ Link Entity to Tag' to add one."
                    )}
                  </div>
                ) : (
                  entities.map((ent, idx) => (
                    <motion.div
                      key={ent.ticker}
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ delay: idx * 0.03 }}
                      onClick={() => onClickTicker(ent.ticker)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        onOpenContextMenu(e, buildEntityMenu(ent));
                      }}
                      className="rounded-xl bg-slate-950/75 hover:bg-slate-900 border border-slate-800 hover:border-cyan-500/40 p-3.5 cursor-pointer transition flex items-start justify-between gap-4"
                    >
                      <div className="space-y-1">
                        <div className="flex items-center gap-2">
                          <Building2 className="w-4 h-4 text-cyan-400" />
                          <span className="font-mono text-sm font-bold text-cyan-300">
                            ${ent.ticker}
                          </span>
                          <span className="text-sm font-semibold text-slate-100">
                            {ent.issuer}
                          </span>
                        </div>
                        <p className="text-xs text-slate-300 pl-6">{ent.segment_note}</p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span
                          className={`px-2 py-0.5 rounded text-[11px] font-mono border ${
                            EXPOSURE_STYLE[ent.exposure_level]
                          }`}
                        >
                          敞口: {ent.exposure_level.toUpperCase()}
                        </span>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            onRemoveTagMapping(activeSlug, ent.ticker);
                          }}
                          className="p-1 text-slate-400 hover:text-rose-400"
                          title="移除该关联企业"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </motion.div>
                  ))
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
