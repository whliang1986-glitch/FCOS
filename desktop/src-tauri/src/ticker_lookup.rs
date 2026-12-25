//! 美股/ETF 股票代码自动档案补全（Finnhub Profile2 + Yahoo Search + 内置词典兜底 + 拼写纠错）。
//!
//! 安全红线：
//! - Finnhub API Key 仅从 Windows DPAPI 保险库读取，经 `curl.exe --config -` 标准输入传递 Header，绝不进命令行参数；
//! - 严格限定代码字符集（仅 `A-Z0-9.-`，长度 ≤ 10），杜绝 URL 注入。

use serde::Serialize;
use std::io::Write;
use std::process::{Command, Stdio};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Debug, Clone, Serialize)]
pub struct TickerProfileResult {
    pub found: bool,
    pub ticker: String,
    pub issuer: String,
    pub exchange: String,
    pub group: String,
    pub asset_type: String, // "EQUITY" | "ETF"
    pub source: String,
    pub suggestion_ticker: String,
    pub suggestion_issuer: String,
}

fn sanitize_ticker(raw: &str) -> String {
    raw.trim()
        .trim_start_matches('$')
        .to_ascii_uppercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-')
        .take(10)
        .collect()
}

pub fn normalize_exchange(raw: &str) -> String {
    let up = raw.trim().to_ascii_uppercase();
    if up.contains("NASDAQ") || up == "NMS" || up == "NGM" || up == "NCM" || up == "NAS" {
        return "NASDAQ".to_string();
    }
    if up.contains("ARCA") || up == "PCX" || up == "BATS" || up == "BTS" || up == "AMEX" || up == "ASE" {
        return "NYSE ARCA".to_string();
    }
    if up.contains("NEW YORK") || up.contains("NYSE") || up == "NYQ" {
        return "NYSE".to_string();
    }
    if up.is_empty() {
        return "NASDAQ".to_string();
    }
    up.chars().take(18).collect()
}

pub fn map_industry_to_zh(industry: &str, sector: &str, is_etf: bool) -> String {
    if is_etf {
        return "指数与主题 ETF".to_string();
    }
    let combined = format!("{} {}", industry, sector).to_ascii_lowercase();
    if combined.contains("semiconductor") || combined.contains("chip") {
        return "半导体与AI算力".to_string();
    }
    if combined.contains("software") || combined.contains("cloud") || combined.contains("internet") || combined.contains("interactive media") {
        return "云计算与软件平台".to_string();
    }
    if combined.contains("consumer electronics") || combined.contains("hardware") || combined.contains("technology") {
        return "科技、硬件与端侧AI".to_string();
    }
    if combined.contains("auto") || combined.contains("electric vehicle") {
        return "智能汽车与自动驾驶".to_string();
    }
    if combined.contains("aerospace") || combined.contains("defense") || combined.contains("space") {
        return "航空航天与国防科技".to_string();
    }
    if combined.contains("bank") || combined.contains("financial") || combined.contains("capital market") || combined.contains("insurance") {
        return "金融与资本市场".to_string();
    }
    if combined.contains("biotech") || combined.contains("pharma") || combined.contains("health") || combined.contains("medical") {
        return "医疗与生物科技".to_string();
    }
    if combined.contains("oil") || combined.contains("gas") || combined.contains("energy") {
        return "能源与油气".to_string();
    }
    if combined.contains("utility") || combined.contains("utilities") || combined.contains("power") || combined.contains("electric") {
        return "公用事业与电力基础设施".to_string();
    }
    if combined.contains("retail") || combined.contains("consumer") || combined.contains("e-commerce") {
        return "消费与新零售".to_string();
    }
    if combined.contains("industrial") || combined.contains("machinery") || combined.contains("electrical equipment") {
        return "高端制造与工业基础设施".to_string();
    }
    if combined.contains("communication") || combined.contains("telecom") || combined.contains("media") {
        return "通信与数字媒体".to_string();
    }
    if combined.contains("real estate") || combined.contains("reit") {
        return "房地产与 REITs".to_string();
    }
    if combined.contains("material") || combined.contains("mining") || combined.contains("gold") || combined.contains("metal") {
        return "原材料与贵金属".to_string();
    }
    let clean = industry.trim();
    if !clean.is_empty() {
        return clean.chars().take(28).collect();
    }
    "美股核心研究标的".to_string()
}

// 常用核心美股与 ETF 极速本地字典（离线可用 + 拼写纠错参考）
const LOCAL_PROFILES: &[(&str, &str, &str, &str, &str)] = &[
    ("AAPL", "Apple Inc.", "NASDAQ", "科技、硬件与端侧AI", "EQUITY"),
    ("MSFT", "Microsoft Corporation", "NASDAQ", "云计算与软件平台", "EQUITY"),
    ("NVDA", "NVIDIA Corporation", "NASDAQ", "半导体与AI算力", "EQUITY"),
    ("AMZN", "Amazon.com, Inc.", "NASDAQ", "云计算与消费零售", "EQUITY"),
    ("GOOGL", "Alphabet Inc.", "NASDAQ", "云计算与AI大模型", "EQUITY"),
    ("GOOG", "Alphabet Inc.", "NASDAQ", "云计算与AI大模型", "EQUITY"),
    ("META", "Meta Platforms, Inc.", "NASDAQ", "社交广告与AI算力", "EQUITY"),
    ("TSLA", "Tesla, Inc.", "NASDAQ", "智能汽车与自动驾驶", "EQUITY"),
    ("TSM", "Taiwan Semiconductor Manufacturing", "NYSE", "半导体晶圆代工", "EQUITY"),
    ("AVGO", "Broadcom Inc.", "NASDAQ", "半导体与AI网络芯片", "EQUITY"),
    ("AMD", "Advanced Micro Devices, Inc.", "NASDAQ", "半导体与AI算力", "EQUITY"),
    ("MU", "Micron Technology, Inc.", "NASDAQ", "半导体与HBM存储", "EQUITY"),
    ("ASML", "ASML Holding N.V.", "NASDAQ", "半导体光刻设备", "EQUITY"),
    ("PLTR", "Palantir Technologies Inc.", "NASDAQ", "AI数据平台与国防软件", "EQUITY"),
    ("ORCL", "Oracle Corporation", "NYSE", "云基础设施与数据库", "EQUITY"),
    ("NFLX", "Netflix, Inc.", "NASDAQ", "流媒体与数字娱乐", "EQUITY"),
    ("COIN", "Coinbase Global, Inc.", "NASDAQ", "数字资产交易平台", "EQUITY"),
    ("MSTR", "Strategy Inc. (MicroStrategy)", "NASDAQ", "企业软件与数字资产", "EQUITY"),
    ("ARM", "Arm Holdings plc", "NASDAQ", "半导体架构授权", "EQUITY"),
    ("SMCI", "Super Micro Computer, Inc.", "NASDAQ", "AI服务器与液冷硬件", "EQUITY"),
    ("VRT", "Vertiv Holdings Co", "NYSE", "数据中心散热与电力", "EQUITY"),
    ("VST", "Vistra Corp.", "NYSE", "公用事业与AI核电电力", "EQUITY"),
    ("CEG", "Constellation Energy Corp.", "NASDAQ", "清洁核电与AI电力", "EQUITY"),
    ("ETN", "Eaton Corporation plc", "NYSE", "电网与数据中心配电", "EQUITY"),
    ("RKLB", "Rocket Lab USA, Inc.", "NASDAQ", "商业航天与发射服务", "EQUITY"),
    ("JPM", "JPMorgan Chase & Co.", "NYSE", "金融与大型商业银行", "EQUITY"),
    ("LLY", "Eli Lilly and Company", "NYSE", "医疗与创新医药", "EQUITY"),
    ("UNH", "UnitedHealth Group Inc.", "NYSE", "医疗保险与健康服务", "EQUITY"),
    ("BRK.B", "Berkshire Hathaway Inc.", "NYSE", "综合金融与价值控股", "EQUITY"),
    ("SPY", "SPDR S&P 500 ETF Trust", "NYSE ARCA", "宽基指数 ETF（标普500）", "ETF"),
    ("QQQ", "Invesco QQQ Trust", "NASDAQ", "宽基指数 ETF（纳指100）", "ETF"),
    ("IWM", "iShares Russell 2000 ETF", "NYSE ARCA", "宽基指数 ETF（罗素2000）", "ETF"),
    ("DIA", "SPDR Dow Jones Industrial Average ETF", "NYSE ARCA", "宽基指数 ETF（道琼斯）", "ETF"),
    ("SMH", "VanEck Semiconductor ETF", "NASDAQ", "行业主题 ETF（半导体）", "ETF"),
    ("SOXX", "iShares Semiconductor ETF", "NASDAQ", "行业主题 ETF（半导体）", "ETF"),
    ("TLT", "iShares 20+ Year Treasury Bond ETF", "NASDAQ", "固定收益 ETF（长久期美债）", "ETF"),
    ("IEF", "iShares 7-10 Year Treasury Bond ETF", "NASDAQ", "固定收益 ETF（中期美债）", "ETF"),
    ("SGOV", "iShares 0-3 Month Treasury Bond ETF", "NYSE ARCA", "现金防御 ETF（短债国库券）", "ETF"),
    ("GLD", "SPDR Gold Shares", "NYSE ARCA", "大宗商品 ETF（黄金）", "ETF"),
    ("USO", "United States Oil Fund, LP", "NYSE ARCA", "大宗商品 ETF（原油）", "ETF"),
    ("HYG", "iShares iBoxx High Yield Corporate Bond ETF", "NYSE ARCA", "信用债 ETF（高收益债）", "ETF"),
    ("LQD", "iShares iBoxx Investment Grade Corporate Bond ETF", "NYSE ARCA", "信用债 ETF（投资级债）", "ETF"),
    ("TIP", "iShares TIPS Bond ETF", "NYSE ARCA", "固定收益 ETF（通胀保值债）", "ETF"),
    ("XLK", "Technology Select Sector SPDR Fund", "NYSE ARCA", "行业轮动 ETF（科技）", "ETF"),
    ("XLF", "Financial Select Sector SPDR Fund", "NYSE ARCA", "行业轮动 ETF（金融）", "ETF"),
    ("XLE", "Energy Select Sector SPDR Fund", "NYSE ARCA", "行业轮动 ETF（能源）", "ETF"),
    ("XLV", "Health Care Select Sector SPDR Fund", "NYSE ARCA", "行业轮动 ETF（医疗）", "ETF"),
    ("XLI", "Industrial Select Sector SPDR Fund", "NYSE ARCA", "行业轮动 ETF（工业）", "ETF"),
    ("XLY", "Consumer Discretionary Select Sector SPDR Fund", "NYSE ARCA", "行业轮动 ETF（可选消费）", "ETF"),
    ("XLP", "Consumer Staples Select Sector SPDR Fund", "NYSE ARCA", "行业轮动 ETF（必选消费）", "ETF"),
    ("XLU", "Utilities Select Sector SPDR Fund", "NYSE ARCA", "行业轮动 ETF（公用事业）", "ETF"),
    ("XLC", "Communication Services Select Sector SPDR Fund", "NYSE ARCA", "行业轮动 ETF（通信服务）", "ETF"),
    ("XLB", "Materials Select Sector SPDR Fund", "NYSE ARCA", "行业轮动 ETF（原材料）", "ETF"),
    ("XLRE", "Real Estate Select Sector SPDR Fund", "NYSE ARCA", "行业轮动 ETF（房地产）", "ETF"),
];

fn levenshtein(a: &str, b: &str) -> usize {
    let av: Vec<char> = a.chars().collect();
    let bv: Vec<char> = b.chars().collect();
    let (m, n) = (av.len(), bv.len());
    let mut dp = vec![vec![0usize; n + 1]; m + 1];
    for (i, row) in dp.iter_mut().enumerate().take(m + 1) {
        row[0] = i;
    }
    for (j, cell) in dp[0].iter_mut().enumerate().take(n + 1) {
        *cell = j;
    }
    for i in 1..=m {
        for j in 1..=n {
            let cost = usize::from(av[i - 1] != bv[j - 1]);
            dp[i][j] = (dp[i - 1][j] + 1)
                .min(dp[i][j - 1] + 1)
                .min(dp[i - 1][j - 1] + cost);
        }
    }
    dp[m][n]
}

pub fn lookup_local_dictionary(ticker: &str) -> Option<TickerProfileResult> {
    for &(sym, issuer, exch, grp, atype) in LOCAL_PROFILES {
        if sym == ticker {
            return Some(TickerProfileResult {
                found: true,
                ticker: sym.to_string(),
                issuer: issuer.to_string(),
                exchange: exch.to_string(),
                group: grp.to_string(),
                asset_type: atype.to_string(),
                source: "local_catalog".to_string(),
                suggestion_ticker: String::new(),
                suggestion_issuer: String::new(),
            });
        }
    }
    None
}

pub fn find_typo_suggestion(ticker: &str) -> Option<(String, String)> {
    if ticker.len() < 2 {
        return None;
    }
    let mut best: Option<(usize, &str, &str)> = None;
    for &(sym, issuer, _, _, _) in LOCAL_PROFILES {
        let d = levenshtein(ticker, sym);
        if d == 1 || (ticker.len() >= 4 && d == 2 && sym.starts_with(&ticker[..1])) {
            if best.map(|(bd, _, _)| d < bd).unwrap_or(true) {
                best = Some((d, sym, issuer));
            }
        }
    }
    best.map(|(_, s, i)| (s.to_string(), i.to_string()))
}

fn sanitize_curl_config_value(val: &str) -> Option<&str> {
    let trimmed = val.trim();
    if trimmed.is_empty()
        || trimmed
            .bytes()
            .any(|b| b < 0x20 || b == 0x7f || b == b'"' || b == b'\\')
    {
        return None;
    }
    Some(trimmed)
}

fn is_allowed_lookup_url(url: &str) -> bool {
    let Some(clean) = sanitize_curl_config_value(url) else {
        return false;
    };
    if clean.contains(char::is_whitespace) || clean.contains('@') {
        return false;
    }
    clean.starts_with("https://finnhub.io/")
        || clean.starts_with("https://query1.finance.yahoo.com/")
}

fn curl_get_json_with_config(url: &str, extra_header: Option<&str>) -> Option<serde_json::Value> {
    if !is_allowed_lookup_url(url) {
        return None;
    }
    let mut cfg = format!("url = \"{}\"\n", url.trim());
    if let Some(hdr) = extra_header {
        let safe_hdr = sanitize_curl_config_value(hdr)?;
        cfg.push_str(&format!("header = \"{}\"\n", safe_hdr));
    }
    let mut cmd = Command::new("curl.exe");
    cmd.args([
        "-sS",
        "--proto",
        "=https",
        "--max-redirs",
        "2",
        "--max-filesize",
        "2097152",
        "--connect-timeout",
        "4",
        "--max-time",
        "6",
        "-H",
        "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) FCOS/0.2",
        "--config",
        "-",
    ])
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::null());
    crate::apply_windows_proxy_env(&mut cmd);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd.spawn().ok()?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(cfg.as_bytes());
    }
    let out = crate::wait_child_with_timeout(child, std::time::Duration::from_secs(9))?;
    if !out.status.success() || out.stdout.is_empty() || out.stdout.len() > 2 * 1024 * 1024 {
        return None;
    }
    serde_json::from_slice::<serde_json::Value>(&out.stdout).ok()
}

fn fetch_finnhub_profile(ticker: &str) -> Option<TickerProfileResult> {
    let token = crate::dpapi_get("finnhub").trim().to_string();
    if token.is_empty() {
        return None;
    }
    let url = format!("https://finnhub.io/api/v1/stock/profile2?symbol={}", ticker);
    let hdr = format!("X-Finnhub-Token: {}", token);
    let json = curl_get_json_with_config(&url, Some(&hdr))?;
    let name = json.get("name")?.as_str()?.trim();
    if name.is_empty() {
        return None;
    }
    let exch = normalize_exchange(json.get("exchange").and_then(|v| v.as_str()).unwrap_or(""));
    let ind = json.get("finnhubIndustry").and_then(|v| v.as_str()).unwrap_or("");
    let name_up = name.to_ascii_uppercase();
    let is_reit_or_bank = name_up.contains("REALTY")
        || name_up.contains("REIT")
        || name_up.contains("PROPERTY")
        || name_up.contains("BANK")
        || name_up.contains("BANCORP");
    let is_etf = !is_reit_or_bank
        && (name_up.contains("ETF")
            || (name_up.contains("TRUST")
                && (name_up.contains("SPDR")
                    || name_up.contains("ISHARES")
                    || name_up.contains("INVESCO")
                    || name_up.contains("VANECK")
                    || name_up.contains("SELECT SECTOR")
                    || name_up.contains("INDEX")
                    || name_up.contains("QQQ")
                    || name_up.contains("S&P"))));
    Some(TickerProfileResult {
        found: true,
        ticker: ticker.to_string(),
        issuer: name.to_string(),
        exchange: exch,
        group: map_industry_to_zh(ind, "", is_etf),
        asset_type: if is_etf { "ETF" } else { "EQUITY" }.to_string(),
        source: "finnhub".to_string(),
        suggestion_ticker: String::new(),
        suggestion_issuer: String::new(),
    })
}

fn fetch_yahoo_search_profile(ticker: &str) -> (Option<TickerProfileResult>, Option<(String, String)>) {
    let url = format!(
        "https://query1.finance.yahoo.com/v1/finance/search?q={}&quotesCount=6&newsCount=0",
        ticker
    );
    let Some(json) = curl_get_json_with_config(&url, None) else {
        return (None, None);
    };
    let Some(quotes) = json.get("quotes").and_then(|v| v.as_array()) else {
        return (None, None);
    };
    let mut first_us_suggestion: Option<(String, String)> = None;
    for q in quotes {
        let sym = q.get("symbol").and_then(|v| v.as_str()).unwrap_or("").trim().to_ascii_uppercase();
        let qtype = q.get("quoteType").and_then(|v| v.as_str()).unwrap_or("").trim().to_ascii_uppercase();
        if qtype != "EQUITY" && qtype != "ETF" {
            continue;
        }
        let name = q
            .get("longname")
            .or_else(|| q.get("shortname"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if name.is_empty() {
            continue;
        }
        if first_us_suggestion.is_none() && !sym.contains('.') {
            first_us_suggestion = Some((sym.clone(), name.to_string()));
        }
        if sym == ticker {
            let exch = normalize_exchange(
                q.get("exchDisp")
                    .or_else(|| q.get("exchange"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(""),
            );
            let ind = q.get("industryDisp").or_else(|| q.get("industry")).and_then(|v| v.as_str()).unwrap_or("");
            let sec = q.get("sectorDisp").or_else(|| q.get("sector")).and_then(|v| v.as_str()).unwrap_or("");
            let is_etf = qtype == "ETF";
            return (
                Some(TickerProfileResult {
                    found: true,
                    ticker: sym,
                    issuer: name.to_string(),
                    exchange: exch,
                    group: map_industry_to_zh(ind, sec, is_etf),
                    asset_type: if is_etf { "ETF" } else { "EQUITY" }.to_string(),
                    source: "yahoo".to_string(),
                    suggestion_ticker: String::new(),
                    suggestion_issuer: String::new(),
                }),
                None,
            );
        }
    }
    (None, first_us_suggestion)
}

fn lookup_ticker_blocking(raw: String) -> TickerProfileResult {
    let tk = sanitize_ticker(&raw);
    if tk.is_empty() {
        return TickerProfileResult {
            found: false,
            ticker: String::new(),
            issuer: String::new(),
            exchange: "NASDAQ".to_string(),
            group: String::new(),
            asset_type: "EQUITY".to_string(),
            source: "empty".to_string(),
            suggestion_ticker: String::new(),
            suggestion_issuer: String::new(),
        };
    }
    // 1. 极速命中常用美股/ETF 本地词典（零延迟、免限流）
    if let Some(hit) = lookup_local_dictionary(&tk) {
        return hit;
    }
    // 2. Finnhub Profile2（使用 DPAPI 加密 Key）
    if let Some(hit) = fetch_finnhub_profile(&tk) {
        return hit;
    }
    // 3. Yahoo Search 兜底（覆盖全部美股个股与冷门 ETF）
    let (y_hit, y_sug) = fetch_yahoo_search_profile(&tk);
    if let Some(hit) = y_hit {
        return hit;
    }
    let sug = find_typo_suggestion(&tk).or(y_sug);
    TickerProfileResult {
        found: false,
        ticker: tk,
        issuer: String::new(),
        exchange: "NASDAQ".to_string(),
        group: String::new(),
        asset_type: "EQUITY".to_string(),
        source: "not_found".to_string(),
        suggestion_ticker: sug.as_ref().map(|(s, _)| s.clone()).unwrap_or_default(),
        suggestion_issuer: sug.as_ref().map(|(_, i)| i.clone()).unwrap_or_default(),
    }
}

#[tauri::command]
pub async fn lookup_ticker_profile(ticker: String) -> TickerProfileResult {
    tauri::async_runtime::spawn_blocking(move || lookup_ticker_blocking(ticker))
        .await
        .unwrap_or_else(|_| TickerProfileResult {
            found: false,
            ticker: String::new(),
            issuer: String::new(),
            exchange: "NASDAQ".to_string(),
            group: String::new(),
            asset_type: "EQUITY".to_string(),
            source: "error".to_string(),
            suggestion_ticker: String::new(),
            suggestion_issuer: String::new(),
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_local_catalog_and_suggests_typos() {
        let aapl = lookup_local_dictionary("AAPL").expect("AAPL in local catalog");
        assert_eq!(aapl.issuer, "Apple Inc.");
        assert_eq!(aapl.exchange, "NASDAQ");
        assert_eq!(aapl.asset_type, "EQUITY");

        let spy = lookup_local_dictionary("SPY").expect("SPY in local catalog");
        assert_eq!(spy.exchange, "NYSE ARCA");
        assert_eq!(spy.asset_type, "ETF");

        let sug = find_typo_suggestion("APLL").expect("typo APLL -> AAPL");
        assert_eq!(sug.0, "AAPL");
        assert_eq!(sug.1, "Apple Inc.");
    }

    #[test]
    fn maps_exchanges_and_industries_to_chinese() {
        assert_eq!(normalize_exchange("NASDAQ NMS - GLOBAL MARKET"), "NASDAQ");
        assert_eq!(normalize_exchange("NYSE ARCA"), "NYSE ARCA");
        assert_eq!(map_industry_to_zh("Semiconductors", "Technology", false), "半导体与AI算力");
        assert_eq!(map_industry_to_zh("", "", true), "指数与主题 ETF");
    }

    #[test]
    fn blocks_curl_config_injection_and_disallowed_hosts() {
        assert!(is_allowed_lookup_url("https://finnhub.io/api/v1/stock/profile2?symbol=AAPL"));
        assert!(is_allowed_lookup_url("https://query1.finance.yahoo.com/v1/finance/search?q=AAPL"));
        assert!(!is_allowed_lookup_url("http://finnhub.io/api/v1/stock/profile2?symbol=AAPL"));
        assert!(!is_allowed_lookup_url("https://127.0.0.1:8730/v1/status"));
        assert!(!is_allowed_lookup_url("https://finnhub.io@evil.example/api"));
        assert!(sanitize_curl_config_value("X-Finnhub-Token: valid_key_123").is_some());
        assert!(sanitize_curl_config_value("X-Finnhub-Token: bad\"\noutput = \"C:/pwn").is_none());
        assert!(sanitize_curl_config_value("X-Finnhub-Token: bad\\escape").is_none());
    }
}
