//! 企业基本面档案、股息数据、SEC 官方财报公告与机构评级/新闻聚合引擎。
//!
//! 安全红线：
//! - Finnhub API Key 仅从 Windows DPAPI 保险库读取，经 `curl.exe --config -` 标准输入传递 Header，绝不进命令行参数；
//! - 严格限定 HTTPS 域名白名单（仅 `finnhub.io`、`data.sec.gov`、`www.sec.gov`），拦截 `\r`/`\n`/`"`/`\` 等配置注入字符；
//! - 进程内内存缓存（基本面与财报 6 小时，新闻 20 分钟），防止频繁点开抽屉触发限流。

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CompanyFundamentals {
    pub name: String,
    pub country: String,
    pub industry: String,
    pub exchange: String,
    pub ipo: String,
    pub weburl: String,
    pub market_cap_musd: Option<f64>,
    pub shares_outstanding_m: Option<f64>,
    pub pe_ttm: Option<f64>,
    pub pb_annual: Option<f64>,
    pub ps_ttm: Option<f64>,
    pub gross_margin_ttm: Option<f64>,
    pub net_margin_ttm: Option<f64>,
    pub roe_ttm: Option<f64>,
    pub revenue_growth_yoy: Option<f64>,
    pub eps_growth_yoy: Option<f64>,
    pub week52_high: Option<f64>,
    pub week52_low: Option<f64>,
    pub beta: Option<f64>,
    pub dividend_yield_pct: Option<f64>,
    pub dividend_per_share_annual: Option<f64>,
    pub payout_ratio_ttm: Option<f64>,
    pub dividend_growth_5y: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnalystRecommendationPeriod {
    pub period: String,
    pub strong_buy: i64,
    pub buy: i64,
    pub hold: i64,
    pub sell: i64,
    pub strong_sell: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompanyFilingItem {
    pub form: String,
    pub filed_date: String,
    pub report_date: String,
    pub description: String,
    pub url: String,
    pub source: String,
    #[serde(default)]
    pub items: Vec<String>,
    #[serde(default)]
    pub item_summary: String,
    #[serde(default)]
    pub insider_signal: String,
    #[serde(default)]
    pub insider_detail: String,
    #[serde(default)]
    pub impact_level: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompanyEarningsItem {
    pub period: String,
    pub actual: Option<f64>,
    pub estimate: Option<f64>,
    pub surprise_pct: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompanyNewsItem {
    pub headline: String,
    pub summary: String,
    pub source: String,
    pub url: String,
    pub datetime: String,
    pub is_analyst_report: bool,
    pub institution: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CompanyDossierResult {
    pub ok: bool,
    pub ticker: String,
    pub fetched_at: String,
    pub fundamentals: CompanyFundamentals,
    pub recommendations: Vec<AnalystRecommendationPeriod>,
    pub earnings: Vec<CompanyEarningsItem>,
    pub next_earnings_date: String,
    pub filings: Vec<CompanyFilingItem>,
    pub news: Vec<CompanyNewsItem>,
    pub note: String,
}

struct CachedDossier {
    fetched: Instant,
    fetched_epoch_sec: u64,
    data: CompanyDossierResult,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedDossierFile {
    fetched_epoch_sec: u64,
    data: CompanyDossierResult,
}

const DOSSIER_FRESH_SECS: u64 = 2 * 3600; // 2 小时内直接使用，不发起外网请求
const DOSSIER_MAX_STALE_SECS: u64 = 14 * 24 * 3600; // 14 天内秒开旧档案并后台静默刷新

static DOSSIER_CACHE: OnceLock<Mutex<HashMap<String, CachedDossier>>> = OnceLock::new();
static DOSSIER_REFRESHING: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static DOSSIER_TMP_SEQ: AtomicU64 = AtomicU64::new(0);
static SEC_CIK_MAP: OnceLock<Mutex<Option<(Instant, HashMap<String, String>)>>> = OnceLock::new();

fn dossier_cache_dir() -> Option<PathBuf> {
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        let trimmed = local_app.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed).join("FCOS-Desktop").join("dossiers"));
        }
    }
    std::env::var("USERPROFILE")
        .ok()
        .map(|p| PathBuf::from(p).join(".fcos_desktop").join("dossiers"))
}

fn dossier_disk_path(tk: &str) -> Option<PathBuf> {
    let dir = dossier_cache_dir()?;
    let safe: String = tk
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '.')
        .take(16)
        .collect();
    if safe.is_empty() {
        return None;
    }
    Some(dir.join(format!("{}.json", safe)))
}

fn load_dossier_from_disk(path: &Path) -> Option<PersistedDossierFile> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str::<PersistedDossierFile>(&text).ok()
}

fn save_dossier_to_disk(path: &Path, entry: &PersistedDossierFile) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string(entry) {
        let seq = DOSSIER_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = path.with_file_name(format!(
            "dossier.{}.{}.tmp",
            std::process::id(),
            seq
        ));
        if fs::write(&tmp, text).is_ok() {
            if fs::rename(&tmp, path).is_err() {
                let _ = fs::copy(&tmp, path);
                let _ = fs::remove_file(&tmp);
            }
        }
    }
}

fn spawn_background_dossier_refresh(tk: String) {
    let inflight = DOSSIER_REFRESHING.get_or_init(|| Mutex::new(HashSet::new()));
    let should_spawn = inflight
        .lock()
        .map(|mut set| set.insert(tk.clone()))
        .unwrap_or(false);
    if !should_spawn {
        return;
    }
    std::thread::spawn(move || {
        let _ = fetch_company_dossier_network(&tk);
        if let Ok(mut set) = inflight.lock() {
            set.remove(&tk);
        }
    });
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

pub(crate) fn sanitize_curl_config_value(val: &str) -> Option<&str> {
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

pub(crate) fn is_allowed_dossier_url(url: &str) -> bool {
    let Some(clean) = sanitize_curl_config_value(url) else {
        return false;
    };
    if clean.contains(char::is_whitespace) || clean.contains('@') {
        return false;
    }
    clean.starts_with("https://finnhub.io/")
        || clean.starts_with("https://data.sec.gov/")
        || clean.starts_with("https://www.sec.gov/")
}

fn curl_get_text(url: &str, extra_header: Option<&str>, user_agent: &str, max_bytes: usize) -> Option<String> {
    if !is_allowed_dossier_url(url) {
        return None;
    }
    let safe_ua = sanitize_curl_config_value(user_agent)?;
    let mut cfg = format!("url = \"{}\"\n", url.trim());
    cfg.push_str(&format!("user-agent = \"{}\"\n", safe_ua));
    if let Some(hdr) = extra_header {
        let safe_hdr = sanitize_curl_config_value(hdr)?;
        cfg.push_str(&format!("header = \"{}\"\n", safe_hdr));
    }
    let max_bytes_str = max_bytes.to_string();
    let mut cmd = Command::new("curl.exe");
    cmd.args([
        "-sS",
        "--proto",
        "=https",
        "--max-redirs",
        "2",
        "--max-filesize",
        &max_bytes_str,
        "--connect-timeout",
        "5",
        "--max-time",
        "9",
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
    let out = crate::wait_child_with_timeout(child, std::time::Duration::from_secs(12))?;
    if !out.status.success() || out.stdout.is_empty() || out.stdout.len() > max_bytes {
        return None;
    }
    String::from_utf8(out.stdout).ok()
}

fn curl_get_json(url: &str, extra_header: Option<&str>, user_agent: &str) -> Option<serde_json::Value> {
    let text = curl_get_text(url, extra_header, user_agent, 8 * 1024 * 1024)?;
    serde_json::from_str::<serde_json::Value>(&text).ok()
}

fn json_f64(obj: &serde_json::Value, key: &str) -> Option<f64> {
    obj.get(key)
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite())
}

fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    // Howard Hinnant's civil_from_days algorithm (UTC, zero external crate dependencies)
    let z = days_since_epoch + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m as u32, d as u32)
}

fn format_unix_date(ts: i64) -> String {
    if ts <= 0 {
        return String::new();
    }
    let days = ts.div_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!("{:04}-{:02}-{:02}", y, m, d)
}

fn format_unix_datetime_utc(ts: i64) -> String {
    let days = ts.div_euclid(86_400);
    let rem = ts.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    let hh = rem / 3600;
    let mm = (rem % 3600) / 60;
    format!("{:04}-{:02}-{:02} {:02}:{:02} UTC", y, m, d, hh, mm)
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

const KNOWN_INSTITUTIONS: &[(&str, &str)] = &[
    ("goldman sachs", "Goldman Sachs"),
    ("morgan stanley", "Morgan Stanley"),
    ("jpmorgan", "JPMorgan"),
    ("jp morgan", "JPMorgan"),
    ("bank of america", "BofA Securities"),
    ("bofa", "BofA Securities"),
    ("citigroup", "Citigroup"),
    ("citi ", "Citigroup"),
    ("barclays", "Barclays"),
    ("ubs", "UBS"),
    ("jefferies", "Jefferies"),
    ("wedbush", "Wedbush"),
    ("bernstein", "Bernstein"),
    ("wells fargo", "Wells Fargo"),
    ("raymond james", "Raymond James"),
    ("deutsche bank", "Deutsche Bank"),
    ("rbc capital", "RBC Capital"),
    ("piper sandler", "Piper Sandler"),
    ("td cowen", "TD Cowen"),
    ("cowen", "TD Cowen"),
    ("evercore", "Evercore ISI"),
    ("mizuho", "Mizuho"),
    ("needham", "Needham"),
    ("stifel", "Stifel"),
    ("baird", "Baird"),
    ("keybanc", "KeyBanc"),
    ("oppenheimer", "Oppenheimer"),
    ("cantor fitzgerald", "Cantor Fitzgerald"),
    ("hsbc", "HSBC"),
    ("macquarie", "Macquarie"),
    ("truist", "Truist"),
    ("wolfe research", "Wolfe Research"),
    ("rosenblatt", "Rosenblatt"),
    ("melius", "Melius Research"),
    ("guggenheim", "Guggenheim"),
    ("morningstar", "Morningstar"),
];

pub(crate) fn classify_analyst_news(headline: &str, summary: &str) -> (bool, String) {
    let combined = format!("{} {}", headline, summary).to_ascii_lowercase();
    let mut inst = String::new();
    for (needle, label) in KNOWN_INSTITUTIONS {
        if combined.contains(needle) {
            inst = (*label).to_string();
            break;
        }
    }
    let has_rating_cue = combined.contains("price target")
        || combined.contains("upgrade")
        || combined.contains("downgrade")
        || combined.contains("initiates")
        || combined.contains("reiterates")
        || combined.contains("maintains")
        || combined.contains("overweight")
        || combined.contains("underweight")
        || combined.contains("outperform")
        || combined.contains("buy rating")
        || combined.contains("sell rating")
        || combined.contains("analyst")
        || combined.contains("pt raised")
        || combined.contains("pt lowered")
        || combined.contains("目标价")
        || combined.contains("评级")
        || combined.contains("研报");
    let is_report = has_rating_cue || !inst.is_empty();
    (is_report, inst)
}

fn lookup_sec_cik(ticker: &str) -> Option<String> {
    let lock = SEC_CIK_MAP.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = lock.lock() {
        if let Some((ts, ref map)) = *guard {
            if ts.elapsed() < Duration::from_secs(24 * 3600) {
                return map.get(ticker).cloned();
            }
        }
    }
    let json = curl_get_json(
        "https://www.sec.gov/files/company_tickers.json",
        None,
        "FCOS-Desktop/0.2 (research@fcos.local)",
    )?;
    let obj = json.as_object()?;
    let mut map = HashMap::with_capacity(obj.len());
    for (_, entry) in obj {
        let tk = entry
            .get("ticker")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_uppercase();
        let cik_num = entry
            .get("cik_str")
            .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok())));
        if let (false, Some(n)) = (tk.is_empty(), cik_num) {
            map.insert(tk, format!("{:010}", n));
        }
    }
    let hit = map.get(ticker).cloned();
    if let Ok(mut guard) = lock.lock() {
        *guard = Some((Instant::now(), map));
    }
    hit
}

fn describe_sec_8k_items(items: &[String]) -> (String, &'static str) {
    let mut labels: Vec<String> = Vec::new();
    let mut impact = "LOW";
    for raw in items {
        let code = raw.trim();
        let (lbl, lv) = match code {
            "1.01" => ("重大协议签署 (1.01)", "HIGH"),
            "1.02" => ("重大协议终止 (1.02)", "HIGH"),
            "1.03" => ("破产/接管程序 (1.03)", "HIGH"),
            "1.05" => ("重大网络安全事件 (1.05)", "HIGH"),
            "2.01" => ("重大并购/资产处置 (2.01)", "HIGH"),
            "2.02" => ("业绩与财务快报 (2.02)", "HIGH"),
            "2.05" => ("裁员/重组成本 (2.05)", "HIGH"),
            "2.06" => ("重大资产减值 (2.06)", "HIGH"),
            "3.01" => ("退市/合规警示 (3.01)", "HIGH"),
            "4.02" => ("财报重述/不可依赖 (4.02)", "HIGH"),
            "5.02" => ("核心高管/董事变动 (5.02)", "HIGH"),
            "7.01" => ("Reg FD 重大披露 (7.01)", "MEDIUM"),
            "8.01" => ("其他重大事项 (8.01)", "MEDIUM"),
            "5.07" => ("股东大会投票结果 (5.07)", "LOW"),
            "9.01" => continue, // 附件清单不单列
            _ => continue,
        };
        if lv == "HIGH" {
            impact = "HIGH";
        } else if lv == "MEDIUM" && impact == "LOW" {
            impact = "MEDIUM";
        }
        labels.push(lbl.to_string());
    }
    (labels.join(" · "), impact)
}

fn extract_xml_tag(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{}>", tag);
    let close = format!("</{}>", tag);
    let s = xml.find(&open)? + open.len();
    let e = xml[s..].find(&close)?;
    Some(xml[s..s + e].trim().to_string())
}

fn extract_xml_nested_value(block: &str, tag: &str) -> Option<String> {
    let open = format!("<{}>", tag);
    let close = format!("</{}>", tag);
    let s = block.find(&open)? + open.len();
    let e = block[s..].find(&close)?;
    let inner = &block[s..s + e];
    extract_xml_tag(inner, "value").or_else(|| Some(inner.trim().to_string()))
}

/// 解析 SEC Form 4 XML，区分高管真金白银公开市场买入 (P-code) 与 10b5-1 预设计划/期权行权。
pub(crate) fn parse_form4_xml(xml: &str) -> (String, String, &'static str) {
    let owner = extract_xml_tag(xml, "rptOwnerName").unwrap_or_else(|| "内部人".to_string());
    let title = extract_xml_tag(xml, "officerTitle").unwrap_or_default();
    let is_10b5_1 = extract_xml_tag(xml, "aff10b5One")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false)
        || xml.to_ascii_lowercase().contains("10b5-1");

    let mut buy_shares: f64 = 0.0;
    let mut buy_usd: f64 = 0.0;
    let mut sell_shares: f64 = 0.0;
    let mut sell_usd: f64 = 0.0;
    let mut has_exercise = false;

    let mut cursor = xml;
    while let Some(pos) = cursor.find("<nonDerivativeTransaction>") {
        let rest = &cursor[pos + "<nonDerivativeTransaction>".len()..];
        let Some(end) = rest.find("</nonDerivativeTransaction>") else {
            break;
        };
        let block = &rest[..end];
        let code = extract_xml_tag(block, "transactionCode")
            .unwrap_or_default()
            .trim()
            .to_ascii_uppercase();
        let shares = extract_xml_nested_value(block, "transactionShares")
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|n| n.is_finite() && *n > 0.0)
            .unwrap_or(0.0);
        let price = extract_xml_nested_value(block, "transactionPricePerShare")
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|n| n.is_finite() && *n > 0.0)
            .unwrap_or(0.0);
        match code.as_str() {
            "P" => {
                buy_shares += shares;
                buy_usd += shares * price;
            }
            "S" => {
                sell_shares += shares;
                sell_usd += shares * price;
            }
            "M" | "A" | "F" | "G" => {
                has_exercise = true;
            }
            _ => {}
        }
        cursor = &rest[end + "</nonDerivativeTransaction>".len()..];
    }

    let role_prefix = if !title.is_empty() {
        format!("{} ({})", owner, title)
    } else {
        owner
    };

    if buy_shares > 0.0 {
        let avg_px = if buy_usd > 0.0 { buy_usd / buy_shares } else { 0.0 };
        let val_str = if buy_usd >= 1_000_000.0 {
            format!("约 ${:.2}M", buy_usd / 1_000_000.0)
        } else if buy_usd >= 1_000.0 {
            format!("约 ${:.0}K", buy_usd / 1_000.0)
        } else {
            format!("{:.0} 股", buy_shares)
        };
        let detail = if avg_px > 0.0 {
            format!("{} 公开市场真买 {:.0} 股 @ ${:.2}（{}）", role_prefix, buy_shares, avg_px, val_str)
        } else {
            format!("{} 公开市场真买 {:.0} 股", role_prefix, buy_shares)
        };
        return ("HIGH_CONVICTION_BUY".to_string(), detail, "HIGH");
    }

    if sell_shares > 0.0 {
        let val_str = if sell_usd >= 1_000_000.0 {
            format!("约 ${:.2}M", sell_usd / 1_000_000.0)
        } else if sell_usd >= 1_000.0 {
            format!("约 ${:.0}K", sell_usd / 1_000.0)
        } else {
            format!("{:.0} 股", sell_shares)
        };
        if is_10b5_1 {
            return (
                "PLAN_10B5_1".to_string(),
                format!("{} 按 10b5-1 预设计划减持 {:.0} 股（{}，例行噪音低）", role_prefix, sell_shares, val_str),
                "LOW",
            );
        }
        return (
            "OPEN_MARKET_SELL".to_string(),
            format!("{} 非计划公开市场减持 {:.0} 股（{}）", role_prefix, sell_shares, val_str),
            "MEDIUM",
        );
    }

    if has_exercise {
        return (
            "OPTION_EXERCISE".to_string(),
            format!("{} 股权激励授予/行权或代扣税（常规操作）", role_prefix),
            "LOW",
        );
    }
    (String::new(), String::new(), "LOW")
}

fn fetch_sec_filings(ticker: &str) -> Vec<CompanyFilingItem> {
    let Some(cik) = lookup_sec_cik(ticker) else {
        return Vec::new();
    };
    let url = format!("https://data.sec.gov/submissions/CIK{}.json", cik);
    let Some(json) = curl_get_json(&url, None, "FCOS-Desktop/0.2 (research@fcos.local)") else {
        return Vec::new();
    };
    let mut list = parse_sec_submissions_filings(&json, &cik);

    // Enrich up to 3 latest Form 4 filings with raw XML P-code / 10b5-1 decoding
    let mut enriched_f4 = 0usize;
    for fl in list.iter_mut() {
        if fl.form != "4" || enriched_f4 >= 3 {
            continue;
        }
        // Strip XSLT stylesheet prefix (e.g. xslF345X05/form4.xml -> form4.xml) to fetch clean XML
        let xml_url = if let Some(idx) = fl.url.find("/xsl") {
            let after = &fl.url[idx + 1..];
            if let Some(slash) = after.find('/') {
                format!("{}/{}", &fl.url[..idx], &after[slash + 1..])
            } else {
                fl.url.clone()
            }
        } else {
            fl.url.clone()
        };
        if xml_url.to_ascii_lowercase().ends_with(".xml") {
            if let Some(xml) = curl_get_text(&xml_url, None, "FCOS-Desktop/0.2 (research@fcos.local)", 512 * 1024) {
                let (sig, detail, imp) = parse_form4_xml(&xml);
                if !sig.is_empty() {
                    fl.insider_signal = sig;
                    fl.insider_detail = detail.clone();
                    fl.impact_level = imp.to_string();
                    if !detail.is_empty() {
                        fl.description = detail;
                    }
                }
            }
            enriched_f4 += 1;
        }
    }
    list
}

pub(crate) fn parse_sec_submissions_filings(json: &serde_json::Value, cik_padded: &str) -> Vec<CompanyFilingItem> {
    let Some(recent) = json.pointer("/filings/recent") else {
        return Vec::new();
    };
    let forms = recent.get("form").and_then(|v| v.as_array());
    let dates = recent.get("filingDate").and_then(|v| v.as_array());
    let reports = recent.get("reportDate").and_then(|v| v.as_array());
    let accs = recent.get("accessionNumber").and_then(|v| v.as_array());
    let docs = recent.get("primaryDocument").and_then(|v| v.as_array());
    let descs = recent.get("primaryDocDescription").and_then(|v| v.as_array());
    let items_arr = recent.get("items").and_then(|v| v.as_array());
    let (Some(forms), Some(dates), Some(accs), Some(docs)) = (forms, dates, accs, docs) else {
        return Vec::new();
    };

    let cik_trimmed = cik_padded.trim_start_matches('0');
    let cik_path = if cik_trimmed.is_empty() { "0" } else { cik_trimmed };
    let mut out = Vec::new();
    for i in 0..forms.len() {
        let form = forms.get(i).and_then(|v| v.as_str()).unwrap_or("").trim();
        let keep = matches!(
            form,
            "10-K" | "10-Q" | "8-K" | "20-F" | "6-K" | "DEF 14A" | "S-1" | "4"
        );
        if !keep {
            continue;
        }
        let filed_date = dates.get(i).and_then(|v| v.as_str()).unwrap_or("").to_string();
        let report_date = reports
            .and_then(|a| a.get(i))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let acc_raw = accs.get(i).and_then(|v| v.as_str()).unwrap_or("");
        let acc_clean = acc_raw.replace('-', "");
        let doc = docs.get(i).and_then(|v| v.as_str()).unwrap_or("");
        let desc = descs
            .and_then(|a| a.get(i))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let item_codes: Vec<String> = items_arr
            .and_then(|a| a.get(i))
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let (item_summary, mut impact_level) = if form == "8-K" {
            describe_sec_8k_items(&item_codes)
        } else if matches!(form, "10-K" | "10-Q" | "20-F") {
            (String::new(), "MEDIUM")
        } else {
            (String::new(), "LOW")
        };

        let filing_url = if !acc_clean.is_empty() && !doc.is_empty() {
            format!(
                "https://www.sec.gov/Archives/edgar/data/{}/{}/{}",
                cik_path, acc_clean, doc
            )
        } else {
            format!("https://www.sec.gov/edgar/browse/?CIK={}", cik_padded)
        };
        let label = if form == "8-K" && !item_summary.is_empty() {
            format!("8-K 重大公告：{}", item_summary)
        } else if !desc.is_empty() {
            desc
        } else {
            match form {
                "10-K" => "年度财务报告 (Annual Report)".to_string(),
                "10-Q" => "季度财务报告 (Quarterly Report)".to_string(),
                "8-K" => "重大事件临时公告 (Current Report)".to_string(),
                "20-F" => "海外发行人年报 (Foreign Annual Report)".to_string(),
                "6-K" => "海外发行人临时公告".to_string(),
                "DEF 14A" => "股东大会委托书与高管薪酬".to_string(),
                "4" => "内部人增减持申报 (Form 4)".to_string(),
                _ => form.to_string(),
            }
        };
        if form == "8-K" && item_summary.is_empty() && impact_level == "LOW" {
            impact_level = "LOW";
        }
        out.push(CompanyFilingItem {
            form: form.to_string(),
            filed_date,
            report_date,
            description: label,
            url: filing_url,
            source: "SEC EDGAR".to_string(),
            items: item_codes,
            item_summary,
            insider_signal: String::new(),
            insider_detail: String::new(),
            impact_level: impact_level.to_string(),
        });
        if out.len() >= 14 {
            break;
        }
    }
    out
}

static SEC_HIGHLIGHTS_CACHE: OnceLock<Mutex<Option<(Instant, String, Vec<serde_json::Value>)>>> = OnceLock::new();

/// 拉取资产宇宙重点标的近 21 天内的 A 级结构化 SEC 信号（8-K 关键条款 / Form 4 高管真买 P-code），按用户资产宇宙优先级顺序扫描（最多 12 只正股）。
pub(crate) fn fetch_universe_sec_highlights_blocking(tickers: &[String]) -> Vec<serde_json::Value> {
    let mut focus: Vec<String> = Vec::new();
    for raw in tickers {
        let s = raw.trim().to_ascii_uppercase();
        if s.is_empty()
            || s.len() > 6
            || matches!(s.as_str(), "SPY" | "QQQ" | "IWM" | "DIA" | "MAGS" | "DRAM")
            || focus.contains(&s)
        {
            continue;
        }
        focus.push(s);
        if focus.len() >= 12 {
            break;
        }
    }
    if focus.is_empty() {
        return Vec::new();
    }
    let cache_key = focus.join(",");
    let cache = SEC_HIGHLIGHTS_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((ts, key, cached)) = guard.as_ref() {
            if *key == cache_key && ts.elapsed() < Duration::from_secs(1200) {
                return cached.clone();
            }
        }
    }

    let cutoff_date = format_unix_date(now_unix_secs() - 21 * 86_400);
    let mut items = Vec::new();
    std::thread::scope(|s| {
        let handles: Vec<_> = focus
            .iter()
            .map(|tk| {
                let tk_c = tk.clone();
                let cut_c = cutoff_date.clone();
                s.spawn(move || -> Vec<serde_json::Value> {
                    let filings = fetch_sec_filings(&tk_c);
                    let mut local = Vec::new();
                    for fl in filings {
                        if fl.filed_date < cut_c {
                            continue;
                        }
                        if fl.form == "8-K" && fl.impact_level == "HIGH" && !fl.item_summary.is_empty() {
                            local.push(serde_json::json!({
                                "title": format!("${} SEC 8-K 关键条款披露：{}", tk_c, fl.item_summary),
                                "link": fl.url,
                                "pubDate": format!("{}T16:00:00Z", fl.filed_date),
                                "summary": format!("SEC EDGAR 官方 8-K（Items: {}）申报日 {}，属于 A 级高冲击官方监管事件。", fl.items.join(", "), fl.filed_date),
                                "source": "SEC EDGAR 8-K 结构化",
                                "cat": "公司财报",
                                "secSignalTag": format!("8-K {}", fl.items.join("/")),
                            }));
                        } else if fl.form == "4" && fl.insider_signal == "HIGH_CONVICTION_BUY" {
                            local.push(serde_json::json!({
                                "title": format!("${} 高管真金白银增持 (Form 4 P-Code)：{}", tk_c, fl.insider_detail),
                                "link": fl.url,
                                "pubDate": format!("{}T16:00:00Z", fl.filed_date),
                                "summary": format!("SEC Form 4 XML 结构化解析确认公开市场买入（Transaction Code = P，非期权行权）。{}", fl.insider_detail),
                                "source": "SEC EDGAR Form 4 真买",
                                "cat": "产业链动态",
                                "secSignalTag": "Form 4 真买 (P-Code)",
                            }));
                        }
                    }
                    local
                })
            })
            .collect();
        for h in handles {
            if let Ok(v) = h.join() {
                items.extend(v);
            }
        }
    });

    if let Ok(mut guard) = cache.lock() {
        *guard = Some((Instant::now(), cache_key, items.clone()));
    }
    items
}

fn fetch_company_dossier_blocking(raw_ticker: String, force_refresh: bool) -> CompanyDossierResult {
    let tk = sanitize_ticker(&raw_ticker);
    if tk.is_empty() {
        return CompanyDossierResult {
            ok: false,
            note: "无效股票代码".to_string(),
            ..Default::default()
        };
    }

    let now_epoch = now_unix_secs().max(0) as u64;
    let cache = DOSSIER_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if !force_refresh {
        if let Ok(guard) = cache.lock() {
            if let Some(entry) = guard.get(&tk) {
                let age = now_epoch.saturating_sub(entry.fetched_epoch_sec);
                if age < DOSSIER_FRESH_SECS && entry.fetched.elapsed() < Duration::from_secs(DOSSIER_FRESH_SECS) {
                    return entry.data.clone();
                }
                if age < DOSSIER_MAX_STALE_SECS && entry.data.ok {
                    let cached_data = entry.data.clone();
                    drop(guard);
                    spawn_background_dossier_refresh(tk);
                    return cached_data;
                }
            }
        }
        // 重启后首次点击：直接从本地磁盘持久化缓存秒读，超 2 小时则后台静默保鲜
        if let Some(disk_path) = dossier_disk_path(&tk) {
            if let Some(persisted) = load_dossier_from_disk(&disk_path) {
                let age = now_epoch.saturating_sub(persisted.fetched_epoch_sec);
                if age < DOSSIER_MAX_STALE_SECS && persisted.data.ok {
                    if let Ok(mut guard) = cache.lock() {
                        guard.insert(
                            tk.clone(),
                            CachedDossier {
                                fetched: Instant::now(),
                                fetched_epoch_sec: persisted.fetched_epoch_sec,
                                data: persisted.data.clone(),
                            },
                        );
                    }
                    if age >= DOSSIER_FRESH_SECS {
                        spawn_background_dossier_refresh(tk);
                    }
                    return persisted.data;
                }
            }
        }
    }

    fetch_company_dossier_network(&tk)
}

fn fetch_company_dossier_network(tk: &str) -> CompanyDossierResult {
    let tk = tk.to_string();
    let cache = DOSSIER_CACHE.get_or_init(|| Mutex::new(HashMap::new()));

    let token = crate::dpapi_get("finnhub").trim().to_string();
    let hdr_opt = if token.is_empty() {
        None
    } else {
        Some(format!("X-Finnhub-Token: {}", token))
    };
    let ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) FCOS/0.2";

    let mut fundamentals = CompanyFundamentals::default();
    let mut recommendations = Vec::new();
    let mut earnings = Vec::new();
    let mut next_earnings_date = String::new();
    let mut news = Vec::new();
    let mut any_hit = false;

    if let Some(ref hdr) = hdr_opt {
        // 1. Profile2
        if let Some(p) = curl_get_json(
            &format!("https://finnhub.io/api/v1/stock/profile2?symbol={}", tk),
            Some(hdr),
            ua,
        ) {
            if let Some(name) = p.get("name").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                any_hit = true;
                fundamentals.name = name.trim().to_string();
                fundamentals.country = p.get("country").and_then(|v| v.as_str()).unwrap_or("").to_string();
                fundamentals.industry = p.get("finnhubIndustry").and_then(|v| v.as_str()).unwrap_or("").to_string();
                fundamentals.exchange = p.get("exchange").and_then(|v| v.as_str()).unwrap_or("").to_string();
                fundamentals.ipo = p.get("ipo").and_then(|v| v.as_str()).unwrap_or("").to_string();
                fundamentals.weburl = p.get("weburl").and_then(|v| v.as_str()).unwrap_or("").to_string();
                fundamentals.market_cap_musd = json_f64(&p, "marketCapitalization");
                fundamentals.shares_outstanding_m = json_f64(&p, "shareOutstanding");
            }
        }

        // 2. Basic Financials & Dividends
        if let Some(m_root) = curl_get_json(
            &format!("https://finnhub.io/api/v1/stock/metric?symbol={}&metric=all", tk),
            Some(hdr),
            ua,
        ) {
            if let Some(m) = m_root.get("metric") {
                if m.as_object().map(|o| !o.is_empty()).unwrap_or(false) {
                    any_hit = true;
                    fundamentals.pe_ttm = json_f64(m, "peTTM").or_else(|| json_f64(m, "peBasicExclExtraTTM"));
                    fundamentals.pb_annual = json_f64(m, "pbQuarterly").or_else(|| json_f64(m, "pbAnnual"));
                    fundamentals.ps_ttm = json_f64(m, "psTTM").or_else(|| json_f64(m, "psAnnual"));
                    fundamentals.gross_margin_ttm = json_f64(m, "grossMarginTTM").or_else(|| json_f64(m, "grossMarginAnnual"));
                    fundamentals.net_margin_ttm = json_f64(m, "netProfitMarginTTM").or_else(|| json_f64(m, "netProfitMarginAnnual"));
                    fundamentals.roe_ttm = json_f64(m, "roeTTM").or_else(|| json_f64(m, "roeRfy"));
                    fundamentals.revenue_growth_yoy = json_f64(m, "revenueGrowthTTMYoy").or_else(|| json_f64(m, "revenueGrowthQuarterlyYoy"));
                    fundamentals.eps_growth_yoy = json_f64(m, "epsGrowthTTMYoy").or_else(|| json_f64(m, "epsGrowthQuarterlyYoy"));
                    fundamentals.week52_high = json_f64(m, "52WeekHigh");
                    fundamentals.week52_low = json_f64(m, "52WeekLow");
                    fundamentals.beta = json_f64(m, "beta");
                    fundamentals.dividend_yield_pct = json_f64(m, "dividendYieldIndicatedAnnual")
                        .or_else(|| json_f64(m, "currentDividendYieldTTM"));
                    fundamentals.dividend_per_share_annual = json_f64(m, "dividendPerShareAnnual")
                        .or_else(|| json_f64(m, "dividendPerShareTTM"));
                    fundamentals.payout_ratio_ttm = json_f64(m, "payoutRatioTTM")
                        .or_else(|| json_f64(m, "payoutRatioAnnual"));
                    fundamentals.dividend_growth_5y = json_f64(m, "dividendGrowthRate5Y");
                }
            }
        }

        // 3. Wall Street Recommendation Trends
        if let Some(recs) = curl_get_json(
            &format!("https://finnhub.io/api/v1/stock/recommendation?symbol={}", tk),
            Some(hdr),
            ua,
        ) {
            if let Some(arr) = recs.as_array() {
                for r in arr.iter().take(3) {
                    recommendations.push(AnalystRecommendationPeriod {
                        period: r.get("period").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                        strong_buy: r.get("strongBuy").and_then(|v| v.as_i64()).unwrap_or(0),
                        buy: r.get("buy").and_then(|v| v.as_i64()).unwrap_or(0),
                        hold: r.get("hold").and_then(|v| v.as_i64()).unwrap_or(0),
                        sell: r.get("sell").and_then(|v| v.as_i64()).unwrap_or(0),
                        strong_sell: r.get("strongSell").and_then(|v| v.as_i64()).unwrap_or(0),
                    });
                }
                if !recommendations.is_empty() {
                    any_hit = true;
                }
            }
        }

        // 4. Historical Earnings Surprises + Upcoming Earnings Date
        if let Some(earns) = curl_get_json(
            &format!("https://finnhub.io/api/v1/stock/earnings?symbol={}&limit=4", tk),
            Some(hdr),
            ua,
        ) {
            if let Some(arr) = earns.as_array() {
                for e in arr.iter().take(4) {
                    earnings.push(CompanyEarningsItem {
                        period: e.get("period").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                        actual: json_f64(e, "actual"),
                        estimate: json_f64(e, "estimate"),
                        surprise_pct: json_f64(e, "surprisePercent"),
                    });
                }
            }
        }
        let now_ts = now_unix_secs();
        let from_news = format_unix_date(now_ts - 30 * 86_400);
        let to_today = format_unix_date(now_ts);
        let to_future = format_unix_date(now_ts + 100 * 86_400);
        if let Some(cal) = curl_get_json(
            &format!(
                "https://finnhub.io/api/v1/calendar/earnings?from={}&to={}&symbol={}",
                to_today, to_future, tk
            ),
            Some(hdr),
            ua,
        ) {
            if let Some(arr) = cal.get("earningsCalendar").and_then(|v| v.as_array()) {
                if let Some(first) = arr.first() {
                    next_earnings_date = first
                        .get("date")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                }
            }
        }

        // 5. Company News & Analyst Rating Actions (last 30 days)
        if let Some(news_arr) = curl_get_json(
            &format!(
                "https://finnhub.io/api/v1/company-news?symbol={}&from={}&to={}",
                tk, from_news, to_today
            ),
            Some(hdr),
            ua,
        ) {
            if let Some(arr) = news_arr.as_array() {
                for n in arr.iter().take(24) {
                    let headline = n.get("headline").and_then(|v| v.as_str()).unwrap_or("").trim();
                    if headline.is_empty() {
                        continue;
                    }
                    let summary = n.get("summary").and_then(|v| v.as_str()).unwrap_or("").trim();
                    let source = n.get("source").and_then(|v| v.as_str()).unwrap_or("").trim();
                    let url = n.get("url").and_then(|v| v.as_str()).unwrap_or("").trim();
                    let dt = n.get("datetime").and_then(|v| v.as_i64()).unwrap_or(0);
                    let (is_analyst_report, institution) = classify_analyst_news(headline, summary);
                    news.push(CompanyNewsItem {
                        headline: headline.to_string(),
                        summary: summary.chars().take(260).collect(),
                        source: source.to_string(),
                        url: url.to_string(),
                        datetime: format_unix_date(dt),
                        is_analyst_report,
                        institution,
                    });
                }
                if !news.is_empty() {
                    any_hit = true;
                }
            }
        }
    }

    // 6. Official SEC EDGAR Filings (10-K / 10-Q / 8-K / Form 4)
    let filings = fetch_sec_filings(&tk);
    if !filings.is_empty() {
        any_hit = true;
    }

    let result = CompanyDossierResult {
        ok: any_hit,
        ticker: tk.clone(),
        fetched_at: format_unix_datetime_utc(now_unix_secs()),
        fundamentals,
        recommendations,
        earnings,
        next_earnings_date,
        filings,
        news,
        note: if hdr_opt.is_none() {
            "未配置 Finnhub API Key，仅加载 SEC EDGAR 官方财报；请在治理中心保险库配置 Finnhub Key 以获取财务指标、股息与华尔街评级。".to_string()
        } else if !any_hit {
            "暂未检索到该标的的公开财务或申报档案（可能为 ETF 或刚上市标的）。".to_string()
        } else {
            String::new()
        },
    };

    let fetched_epoch = now_unix_secs().max(0) as u64;
    if result.ok {
        if let Some(disk_path) = dossier_disk_path(&tk) {
            save_dossier_to_disk(
                &disk_path,
                &PersistedDossierFile {
                    fetched_epoch_sec: fetched_epoch,
                    data: result.clone(),
                },
            );
        }
    }

    if let Ok(mut guard) = cache.lock() {
        guard.insert(
            tk,
            CachedDossier {
                fetched: Instant::now(),
                fetched_epoch_sec: fetched_epoch,
                data: result.clone(),
            },
        );
    }
    result
}

#[tauri::command]
pub async fn fetch_company_dossier(
    ticker: String,
    force_refresh: Option<bool>,
) -> CompanyDossierResult {
    let force = force_refresh.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || fetch_company_dossier_blocking(ticker, force))
        .await
        .unwrap_or_else(|_| CompanyDossierResult {
            ok: false,
            note: "后台拉取企业档案异常".to_string(),
            ..Default::default()
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_ssrf_and_curl_config_injection() {
        assert!(is_allowed_dossier_url("https://finnhub.io/api/v1/stock/metric?symbol=AAPL&metric=all"));
        assert!(is_allowed_dossier_url("https://data.sec.gov/submissions/CIK0000320193.json"));
        assert!(is_allowed_dossier_url("https://www.sec.gov/files/company_tickers.json"));
        assert!(!is_allowed_dossier_url("http://finnhub.io/api/v1/stock/metric?symbol=AAPL"));
        assert!(!is_allowed_dossier_url("https://127.0.0.1:8730/v1/status"));
        assert!(!is_allowed_dossier_url("https://finnhub.io@evil.example/api"));
        assert!(sanitize_curl_config_value("X-Finnhub-Token: ok_token_123").is_some());
        assert!(sanitize_curl_config_value("X-Finnhub-Token: bad\"\noutput = \"C:/pwn").is_none());
    }

    #[test]
    fn classifies_wall_street_analyst_research_news() {
        let (rep, inst) = classify_analyst_news(
            "Goldman Sachs raises NVDA price target to $185 on Blackwell demand",
            "Maintains Buy rating.",
        );
        assert!(rep);
        assert_eq!(inst, "Goldman Sachs");

        let (rep2, inst2) = classify_analyst_news(
            "Company opens new logistics hub in Texas",
            "Expected to hire 300 workers.",
        );
        assert!(!rep2);
        assert!(inst2.is_empty());
    }

    #[test]
    fn parses_sec_edgar_recent_filings() {
        let sample = serde_json::json!({
            "filings": {
                "recent": {
                    "form": ["10-K", "8-K", "UPLOAD", "10-Q"],
                    "filingDate": ["2026-10-30", "2026-10-15", "2026-09-01", "2026-08-01"],
                    "reportDate": ["2026-09-30", "2026-10-14", "", "2026-06-30"],
                    "accessionNumber": ["0000320193-26-000101", "0000320193-26-000099", "0000320193-26-000080", "0000320193-26-000077"],
                    "primaryDocument": ["aapl-20260930.htm", "d8k.htm", "ignore.pdf", "aapl-20260630.htm"],
                    "primaryDocDescription": ["10-K", "Current Report", "", "10-Q"],
                    "items": [[], ["2.02", "5.02", "9.01"], [], []]
                }
            }
        });
        let list = parse_sec_submissions_filings(&sample, "0000320193");
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].form, "10-K");
        assert_eq!(list[1].impact_level, "HIGH");
        assert!(list[1].item_summary.contains("2.02"));
        assert!(list[1].item_summary.contains("5.02"));
        assert_eq!(
            list[0].url,
            "https://www.sec.gov/Archives/edgar/data/320193/000032019326000101/aapl-20260930.htm"
        );
    }

    #[test]
    fn parses_form4_p_code_buy_and_10b5_1_sell() {
        let buy_xml = r#"<ownershipDocument>
            <reportingOwner><reportingOwnerId><rptOwnerName>Jensen Huang</rptOwnerName></reportingOwnerId>
            <reportingOwnerRelationship><officerTitle>CEO</officerTitle></reportingOwnerRelationship></reportingOwner>
            <aff10b5One>0</aff10b5One>
            <nonDerivativeTable><nonDerivativeTransaction>
                <transactionCoding><transactionCode>P</transactionCode></transactionCoding>
                <transactionAmounts><transactionShares><value>10000</value></transactionShares>
                <transactionPricePerShare><value>135.50</value></transactionPricePerShare></transactionAmounts>
            </nonDerivativeTransaction></nonDerivativeTable></ownershipDocument>"#;
        let (sig, detail, imp) = parse_form4_xml(buy_xml);
        assert_eq!(sig, "HIGH_CONVICTION_BUY");
        assert_eq!(imp, "HIGH");
        assert!(detail.contains("10000"));

        let plan_xml = r#"<ownershipDocument>
            <reportingOwner><reportingOwnerId><rptOwnerName>Exec A</rptOwnerName></reportingOwnerId></reportingOwner>
            <aff10b5One>1</aff10b5One>
            <nonDerivativeTable><nonDerivativeTransaction>
                <transactionCoding><transactionCode>S</transactionCode></transactionCoding>
                <transactionAmounts><transactionShares><value>5000</value></transactionShares>
                <transactionPricePerShare><value>100.00</value></transactionPricePerShare></transactionAmounts>
            </nonDerivativeTransaction></nonDerivativeTable></ownershipDocument>"#;
        let (sig2, _, imp2) = parse_form4_xml(plan_xml);
        assert_eq!(sig2, "PLAN_10B5_1");
        assert_eq!(imp2, "LOW");
    }
}
