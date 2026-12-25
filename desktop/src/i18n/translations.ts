export type AppLanguage = "zh-CN" | "zh-TW" | "en" | "ja";
export type FontSizeMode = "small" | "medium" | "large";
export type ThemeMode = "dark" | "light" | "system";

export function pickLang(
  lang: AppLanguage,
  zhCN: string,
  en: string,
  ja?: string,
  zhTW?: string
): string {
  if (lang === "en") return en;
  if (lang === "ja") return ja ?? en;
  if (lang === "zh-TW") return zhTW ?? zhCN;
  return zhCN;
}

export interface UIStrings {
  appSubtitle: string;
  searchPlaceholder: string;
  motionFull: string;
  motionReduced: string;
  nyClock: string;
  budget: string;
  apiLive: string;
  localMode: string;
  nav: Record<string, string>;
  map: {
    mode2d: string;
    mode3d: string;
    periodLabel: string;
    day1: string;
    day3: string;
    day7: string;
    day14: string;
    dayUnit: string;
    eventCountSuffix: string;
    pauseSpin: string;
    autoSpin: string;
    zoomIn: string;
    zoomOut: string;
    resetView: string;
    hint2d: string;
    hint3d: string;
  };
  command: {
    globalEvents: string;
    assetUniverse: string;
    marketRegime: string;
    systemHealth: string;
    spatialTitle: string;
    tabUniverse: string;
    tabSciie: string;
    openWorkspace: string;
    aiRecTitle: string;
    horizonPrefix: string;
    priorityIntel: string;
    allIntel: string;
  };
  drawer: {
    overview: string;
    evidence: string;
    timeline: string;
    related: string;
    runs: string;
    notes: string;
  };
  settings: {
    appearanceTitle: string;
    languageLabel: string;
    fontSizeLabel: string;
    fontSmall: string;
    fontMedium: string;
    fontLarge: string;
    themeLabel: string;
    themeDark: string;
    themeLight: string;
    themeSystem: string;
    securityPrompt: string;
    securityBroker: string;
    enforced: string;
    blocked: string;
  };
}

export const TRANSLATIONS: Record<AppLanguage, UIStrings> = {
  "zh-CN": {
    appSubtitle: "金融资产投资分析",
    searchPlaceholder: "全局命令与检索（资产 / 行业标签 / 研究指令）...",
    motionFull: "全动效",
    motionReduced: "低动态",
    nyClock: "美东时间",
    budget: "日预算",
    apiLive: "实时连接",
    localMode: "本地模式",
    nav: {
      nexus: "指挥中心",
      intelligence: "情报中心",
      calendar: "事件日历",
      universe: "资产宇宙",
      industry: "多维行业",
      sciie: "供应链图谱",
      market: "每日行情分析",
      research: "智能体中心",
      codex: "AI 终端",
      knowledge: "知识资料库",
      governance: "系统治理",
    },
    map: {
      mode2d: "完整展开地图",
      mode3d: "可旋转地球",
      periodLabel: "周期",
      day1: "1天",
      day3: "3天",
      day7: "1周",
      day14: "14天",
      dayUnit: "天",
      eventCountSuffix: "条事件",
      pauseSpin: "暂停自转",
      autoSpin: "自动旋转",
      zoomIn: "放大",
      zoomOut: "缩小",
      resetView: "重置视角",
      hint2d: "双击放大 · 滚轮缩放 · 拖拽平移地图",
      hint3d: "双击放大 · 滚轮缩放 · 拖拽旋转地球",
    },
    command: {
      globalEvents: "全球热点事件",
      assetUniverse: "研究资产宇宙",
      marketRegime: "当前市场状态",
      systemHealth: "系统运行健康",
      spatialTitle: "中央工作台",
      tabUniverse: "资产宇宙",
      tabSciie: "产业链",
      openWorkspace: "打开研究工作区",
      aiRecTitle: "推荐标的",
      horizonPrefix: "周期",
      priorityIntel: "高优情报流",
      allIntel: "全部情报",
    },
    drawer: {
      overview: "概览",
      evidence: "证据链",
      timeline: "时间线",
      related: "关联关系",
      runs: "运行记录",
      notes: "研究笔记",
    },
    settings: {
      appearanceTitle: "界面外观与语言设置",
      languageLabel: "系统语言",
      fontSizeLabel: "界面字体大小",
      fontSmall: "小",
      fontMedium: "中",
      fontLarge: "大",
      themeLabel: "操作界面主题",
      themeDark: "深色模式",
      themeLight: "浅色模式",
      themeSystem: "跟随系统",
      securityPrompt: "提示词注入隔离与日志凭证脱敏",
      securityBroker: "券商写权限与自动下单阻断",
      enforced: "强制生效",
      blocked: "已物理隔离",
    },
  },
  "zh-TW": {
    appSubtitle: "金融資產投資分析",
    searchPlaceholder: "全域命令與檢索（資產 / 產業標籤 / 研究指令）...",
    motionFull: "全動效",
    motionReduced: "低動態",
    nyClock: "美東時間",
    budget: "日預算",
    apiLive: "即時連線",
    localMode: "本地模式",
    nav: {
      nexus: "指揮中心",
      intelligence: "情報中心",
      calendar: "事件日曆",
      universe: "資產宇宙",
      industry: "多維產業",
      sciie: "供應鏈圖譜",
      market: "每日行情分析",
      research: "智能體中心",
      codex: "AI 終端",
      knowledge: "知識資料庫",
      governance: "系統治理",
    },
    map: {
      mode2d: "完整展開地圖",
      mode3d: "可旋轉地球",
      periodLabel: "週期",
      day1: "1天",
      day3: "3天",
      day7: "1週",
      day14: "14天",
      dayUnit: "天",
      eventCountSuffix: "條事件",
      pauseSpin: "暫停自轉",
      autoSpin: "自動旋轉",
      zoomIn: "放大",
      zoomOut: "縮小",
      resetView: "重置視角",
      hint2d: "雙擊放大 · 滾輪縮放 · 拖曳平移地圖",
      hint3d: "雙擊放大 · 滾輪縮放 · 拖曳旋轉地球",
    },
    command: {
      globalEvents: "全球熱點事件",
      assetUniverse: "研究資產宇宙",
      marketRegime: "當前市場狀態",
      systemHealth: "系統運行健康",
      spatialTitle: "中央工作台",
      tabUniverse: "資產宇宙",
      tabSciie: "產業鏈",
      openWorkspace: "開啟研究工作區",
      aiRecTitle: "推薦標的",
      horizonPrefix: "週期",
      priorityIntel: "高優情報流",
      allIntel: "全部情報",
    },
    drawer: {
      overview: "概覽",
      evidence: "證據鏈",
      timeline: "時間線",
      related: "關聯關係",
      runs: "運行記錄",
      notes: "研究筆記",
    },
    settings: {
      appearanceTitle: "介面外觀與語言設定",
      languageLabel: "系統語言",
      fontSizeLabel: "介面字體大小",
      fontSmall: "小",
      fontMedium: "中",
      fontLarge: "大",
      themeLabel: "操作介面主題",
      themeDark: "深色模式",
      themeLight: "淺色模式",
      themeSystem: "跟隨系統",
      securityPrompt: "提示詞注入隔離與日誌憑證脫敏",
      securityBroker: "券商寫權限與自動下單阻斷",
      enforced: "強制生效",
      blocked: "已物理隔離",
    },
  },
  en: {
    appSubtitle: "FINANCIAL ASSET INVESTMENT ANALYSIS",
    searchPlaceholder: "Global command & search (Tickers / Tags / Research)...",
    motionFull: "Motion",
    motionReduced: "Reduced",
    nyClock: "NY TIME",
    budget: "BUDGET",
    apiLive: "API LIVE",
    localMode: "LOCAL",
    nav: {
      nexus: "Command",
      intelligence: "Intelligence",
      calendar: "Calendar",
      universe: "Universe",
      industry: "Industries",
      sciie: "SCIIE Graph",
      market: "Daily Analysis",
      research: "AI Research",
      codex: "AI Terminal",
      knowledge: "Knowledge",
      governance: "Governance",
    },
    map: {
      mode2d: "2D Full Map",
      mode3d: "3D Globe",
      periodLabel: "Window",
      day1: "1D",
      day3: "3D",
      day7: "7D",
      day14: "14D",
      dayUnit: "Days",
      eventCountSuffix: "Events",
      pauseSpin: "Pause",
      autoSpin: "Spin",
      zoomIn: "Zoom In",
      zoomOut: "Zoom Out",
      resetView: "Reset View",
      hint2d: "Double-click zoom · Wheel zoom · Drag to pan",
      hint3d: "Double-click zoom · Wheel zoom · Drag to rotate",
    },
    command: {
      globalEvents: "GLOBAL EVENTS",
      assetUniverse: "ASSET UNIVERSE",
      marketRegime: "MARKET REGIME",
      systemHealth: "SYSTEM HEALTH",
      spatialTitle: "CENTRAL WORKBENCH",
      tabUniverse: "Universe",
      tabSciie: "Supply Chain",
      openWorkspace: "Open Workspace",
      aiRecTitle: "RECOMMENDED TARGETS",
      horizonPrefix: "Horizon",
      priorityIntel: "PRIORITY INTELLIGENCE",
      allIntel: "View All",
    },
    drawer: {
      overview: "Overview",
      evidence: "Evidence",
      timeline: "Timeline",
      related: "Related",
      runs: "Runs",
      notes: "Notes",
    },
    settings: {
      appearanceTitle: "Interface Appearance & Language",
      languageLabel: "Language",
      fontSizeLabel: "Font Size",
      fontSmall: "Small",
      fontMedium: "Medium",
      fontLarge: "Large",
      themeLabel: "Theme Mode",
      themeDark: "Dark",
      themeLight: "Light",
      themeSystem: "System",
      securityPrompt: "Prompt Injection Isolation & Log Secret Redaction",
      securityBroker: "Broker Write Access & Auto-Order Blocked",
      enforced: "ENFORCED",
      blocked: "BLOCKED (V1)",
    },
  },
  ja: {
    appSubtitle: "金融資産投資分析システム",
    searchPlaceholder: "グローバル検索・コマンド（銘柄 / 業界タグ / リサーチ）...",
    motionFull: "モーション",
    motionReduced: "低モーション",
    nyClock: "NY時間",
    budget: "日次予算",
    apiLive: "API接続中",
    localMode: "ローカル",
    nav: {
      nexus: "指令センター",
      intelligence: "インテリジェンス",
      calendar: "イベント暦",
      universe: "資産ユニバース",
      industry: "業界レーダー",
      sciie: "SCIIE トポロジ",
      market: "毎日相場分析",
      research: "AI リサーチ",
      codex: "AI ターミナル",
      knowledge: "ナレッジ庫",
      governance: "システム管理",
    },
    map: {
      mode2d: "2D 展開マップ",
      mode3d: "3D 回転地球儀",
      periodLabel: "期間",
      day1: "1日",
      day3: "3日",
      day7: "1週間",
      day14: "14日",
      dayUnit: "日",
      eventCountSuffix: "件",
      pauseSpin: "一時停止",
      autoSpin: "自動回転",
      zoomIn: "拡大",
      zoomOut: "縮小",
      resetView: "視点リセット",
      hint2d: "ダブルクリック拡大 · ホイール拡大縮小 · ドラッグ移動",
      hint3d: "ダブルクリック拡大 · ホイール拡大縮小 · ドラッグ回転",
    },
    command: {
      globalEvents: "世界イベント",
      assetUniverse: "研究資産数",
      marketRegime: "市場レジーム",
      systemHealth: "システム状態",
      spatialTitle: "中央ワークベンチ",
      tabUniverse: "資産ユニバース",
      tabSciie: "サプライチェーン",
      openWorkspace: "分析画面を開く",
      aiRecTitle: "推奨銘柄",
      horizonPrefix: "期間",
      priorityIntel: "優先インテリジェンス",
      allIntel: "すべて表示",
    },
    drawer: {
      overview: "概要",
      evidence: "根拠チェーン",
      timeline: "タイムライン",
      related: "関連関係",
      runs: "実行履歴",
      notes: "メモ",
    },
    settings: {
      appearanceTitle: "外観・フォント・言語設定",
      languageLabel: "表示言語",
      fontSizeLabel: "フォントサイズ",
      fontSmall: "小",
      fontMedium: "中",
      fontLarge: "大",
      themeLabel: "テーマ設定",
      themeDark: "ダーク",
      themeLight: "ライト",
      themeSystem: "システム連動",
      securityPrompt: "プロンプト注入隔離・機密情報マスク",
      securityBroker: "証券会社発注・自動売買ブロック",
      enforced: "強制有効",
      blocked: "ブロック済み",
    },
  },
};
