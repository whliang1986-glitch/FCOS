//! 动态 ETF 实时成分股拉取与本地持久化缓存（零静态写死成分股表）。
//!
//! 设计原则：
//! 1. 不在代码中硬编码任何 ETF 成分股清单，防止季度/不定期再平衡后过时；
//! 2. 多源实时拉取（均走严格 HTTPS 白名单 + 4 MiB 上限）：
//!    - Finnhub `/api/v1/etf/holdings`（若用户已配置 DPAPI Finnhub Key 且权限支持）；
//!    - StockAnalysis 公开 ETF 实时持仓页（无 API Key 限制，覆盖主流宽基/行业/主题 ETF）；
//!    - Yahoo Finance `quoteSummary?modules=topHoldings` 兜底；
//! 3. 本地缓存（7 天 TTL），遇指数/ETF 调仓公告或用户手动刷新时传 `force_refresh = true` 立即强制更新。

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

static CACHE_MUTEX: Mutex<()> = Mutex::new(());
static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const CACHE_TTL_SECS: u64 = 7 * 24 * 3600;
const MAX_HTTP_BYTES: usize = 4 * 1024 * 1024;
const MAX_HOLDINGS_PER_ETF: usize = 550;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct EtfHoldingItem {
    pub symbol: String,
    pub name: String,
    pub weight_pct: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EtfHoldingsResult {
    pub ok: bool,
    pub etf_ticker: String,
    pub holdings: Vec<EtfHoldingItem>,
    pub source: String,
    pub as_of: String,
    pub cached: bool,
    pub fetched_epoch_sec: u64,
    pub message: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct HoldingsCacheFile {
    entries: HashMap<String, EtfHoldingsResult>,
}

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn epoch_to_utc_date(secs: u64) -> String {
    // 简易 civil-from-days（Howard Hinnant 算法），避免额外依赖 chrono
    let days = (secs / 86_400) as i64 + 719_468;
    let era = if days >= 0 { days } else { days - 146_096 } / 146_097;
    let doe = (days - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{:04}-{:02}-{:02}", year, m, d)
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

fn is_valid_us_holding_symbol(sym: &str, etf_ticker: &str) -> bool {
    if sym.is_empty() || sym.len() > 7 || sym == etf_ticker {
        return false;
    }
    if !sym.chars().next().map(|c| c.is_ascii_alphabetic()).unwrap_or(false) {
        return false;
    }
    sym.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '.' || c == '-')
}

fn default_cache_path() -> Option<PathBuf> {
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        let trimmed = local_app.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed).join("FCOS-Desktop").join("etf_holdings_cache.json"));
        }
    }
    std::env::var("USERPROFILE")
        .ok()
        .map(|p| PathBuf::from(p).join(".fcos_desktop").join("etf_holdings_cache.json"))
}

fn load_cache_from_path(path: &Path) -> HoldingsCacheFile {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<HoldingsCacheFile>(&s).ok())
        .unwrap_or_default()
}

fn save_cache_to_path(path: &Path, cache: &HoldingsCacheFile) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string_pretty(cache) {
        let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let tmp = path.with_file_name(format!(
            "etf_holdings_cache.{}.{}.tmp",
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

fn is_allowed_etf_url(url: &str) -> bool {
    url.starts_with("https://finnhub.io/")
        || url.starts_with("https://stockanalysis.com/etf/")
        || url.starts_with("https://query1.finance.yahoo.com/v10/finance/quoteSummary/")
}

fn sanitize_curl_config_line(raw: &str) -> Option<String> {
    if raw.contains('\r') || raw.contains('\n') || raw.contains('"') || raw.contains('\\') {
        return None;
    }
    let clean: String = raw
        .trim()
        .chars()
        .filter(|c| c.is_ascii() && !c.is_ascii_control())
        .collect();
    if clean.is_empty() {
        None
    } else {
        Some(clean)
    }
}

fn curl_get_text(url: &str, extra_header: Option<&str>) -> Option<String> {
    if !is_allowed_etf_url(url) {
        return None;
    }
    let safe_url = sanitize_curl_config_line(url)?;
    let mut cfg = format!("url = \"{}\"\n", safe_url);
    if let Some(hdr) = extra_header {
        let safe_hdr = sanitize_curl_config_line(hdr)?;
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
        "5",
        "--max-time",
        "10",
        "-H",
        "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 FCOS/0.2",
        "-H",
        "Accept: application/json, text/html;q=0.9",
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
    let out = crate::wait_child_with_timeout(child, std::time::Duration::from_secs(13))?;
    if !out.status.success() || out.stdout.is_empty() || out.stdout.len() > MAX_HTTP_BYTES {
        return None;
    }
    String::from_utf8(out.stdout).ok()
}

pub fn parse_finnhub_holdings_json(raw: &str, etf_ticker: &str) -> Vec<EtfHoldingItem> {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Vec::new();
    };
    let Some(arr) = val.get("holdings").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in arr {
        let raw_sym = item.get("symbol").and_then(|v| v.as_str()).unwrap_or("");
        let sym = sanitize_ticker(raw_sym);
        if !is_valid_us_holding_symbol(&sym, etf_ticker) || !seen.insert(sym.clone()) {
            continue;
        }
        let name = item
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .chars()
            .take(64)
            .collect::<String>();
        let weight = item
            .get("percent")
            .and_then(|v| v.as_f64())
            .filter(|w| w.is_finite() && *w >= 0.0)
            .unwrap_or(0.0);
        out.push(EtfHoldingItem {
            symbol: sym,
            name,
            weight_pct: (weight * 100.0).round() / 100.0,
        });
        if out.len() >= MAX_HOLDINGS_PER_ETF {
            break;
        }
    }
    out
}

pub fn parse_yahoo_top_holdings_json(raw: &str, etf_ticker: &str) -> Vec<EtfHoldingItem> {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Vec::new();
    };
    let Some(arr) = val
        .get("quoteSummary")
        .and_then(|v| v.get("result"))
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .and_then(|r| r.get("topHoldings"))
        .and_then(|t| t.get("holdings"))
        .and_then(|h| h.as_array())
    else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in arr {
        let raw_sym = item.get("symbol").and_then(|v| v.as_str()).unwrap_or("");
        let sym = sanitize_ticker(raw_sym);
        if !is_valid_us_holding_symbol(&sym, etf_ticker) || !seen.insert(sym.clone()) {
            continue;
        }
        let name = item
            .get("holdingName")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .chars()
            .take(64)
            .collect::<String>();
        let pct = item
            .get("holdingPercent")
            .and_then(|v| v.get("raw"))
            .and_then(|v| v.as_f64())
            .map(|r| r * 100.0)
            .filter(|w| w.is_finite() && *w >= 0.0)
            .unwrap_or(0.0);
        out.push(EtfHoldingItem {
            symbol: sym,
            name,
            weight_pct: (pct * 100.0).round() / 100.0,
        });
    }
    out
}

fn extract_js_string_field(obj_slice: &str, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(idx) = obj_slice.find(key) {
            let rest = &obj_slice[idx + key.len()..];
            if let Some(end_q) = rest.find('"') {
                let raw = rest[..end_q].trim();
                if !raw.is_empty() {
                    return Some(raw.chars().take(64).collect());
                }
            }
        }
    }
    None
}

fn parse_pct_from_str(raw: &str) -> Option<f64> {
    let cleaned = raw.trim().trim_end_matches('%').replace(',', "");
    let v: f64 = cleaned.parse().ok()?;
    if v.is_finite() && v > 0.0 && v <= 100.0 {
        Some((v * 100.0).round() / 100.0)
    } else {
        None
    }
}

fn extract_first_pct_in_slice(slice: &str) -> Option<f64> {
    let bytes = slice.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            // Walk backward over digits and at most one decimal dot
            let mut start = i;
            let mut dots = 0u8;
            while start > 0 {
                let b = bytes[start - 1];
                if b.is_ascii_digit() {
                    start -= 1;
                } else if b == b'.' && dots == 0 {
                    dots += 1;
                    start -= 1;
                } else {
                    break;
                }
            }
            if start < i {
                // Reject negative sign (e.g. price change "-1.25%") or '+' change column
                let prev_char = if start > 0 { Some(bytes[start - 1]) } else { None };
                if prev_char != Some(b'-') && prev_char != Some(b'+') {
                    if let Some(v) = parse_pct_from_str(&slice[start..i]) {
                        return Some(v);
                    }
                }
            }
        }
        i += 1;
    }
    None
}

/// 从 StockAnalysis 实时 ETF 持仓页 HTML/内嵌 Svelte 数据中安全提取成分股代码、名称与持仓权重百分比。
pub fn parse_stockanalysis_holdings_html(html: &str, etf_ticker: &str) -> Vec<EtfHoldingItem> {
    let mut index_by_sym: HashMap<String, usize> = HashMap::new();
    let mut out: Vec<EtfHoldingItem> = Vec::new();

    // 1. 优先解析 Svelte / JS 数据块（如 {no:1,s:"$NVDA",n:"NVIDIA Corporation",as:"8.72%"} 或 JSON 键）
    for s_needle in ["s:\"$", "\"s\":\"$"] {
        let mut cursor = 0usize;
        while cursor < html.len() && out.len() < MAX_HOLDINGS_PER_ETF {
            let Some(rel_idx) = html[cursor..].find(s_needle) else {
                break;
            };
            let start = cursor + rel_idx + s_needle.len();
            cursor = start;
            let Some(end_q) = html[start..].find('"') else {
                break;
            };
            if end_q > 0 && end_q <= 10 {
                let sym = sanitize_ticker(&html[start..start + end_q]);
                if is_valid_us_holding_symbol(&sym, etf_ticker) {
                    let obj_end_rel = html[start..]
                        .find('}')
                        .map(|p| p.min(320))
                        .unwrap_or_else(|| (html.len() - start).min(320));
                    let obj_slice = &html[start..start + obj_end_rel];
                    let name = extract_js_string_field(obj_slice, &["n:\"", "\"n\":\"", "name:\"", "\"name\":\""])
                        .unwrap_or_default();
                    let weight = extract_js_string_field(
                        obj_slice,
                        &["as:\"", "\"as\":\"", "weight:\"", "\"weight\":\"", "pct:\"", "\"pct\":\""],
                    )
                    .and_then(|s| parse_pct_from_str(&s))
                    .unwrap_or(0.0);

                    if let Some(&idx) = index_by_sym.get(&sym) {
                        if out[idx].weight_pct <= 0.0 && weight > 0.0 {
                            out[idx].weight_pct = weight;
                        }
                        if out[idx].name.is_empty() && !name.is_empty() {
                            out[idx].name = name;
                        }
                    } else {
                        let idx = out.len();
                        index_by_sym.insert(sym.clone(), idx);
                        out.push(EtfHoldingItem {
                            symbol: sym,
                            name,
                            weight_pct: weight,
                        });
                    }
                }
            }
        }
    }

    // 2. 补充解析 HTML 持仓表链接：<tr>...href="/stocks/aapl/"...<td>8.72%</td>...</tr>
    let needle = "/stocks/";
    let bytes = html.as_bytes();
    let mut cursor = 0usize;
    while cursor < html.len() {
        let Some(rel_idx) = html[cursor..].find(needle) else {
            break;
        };
        let start = cursor + rel_idx + needle.len();
        cursor = start;
        let mut end = start;
        while end < bytes.len() && end - start < 10 {
            let b = bytes[end];
            if b.is_ascii_alphanumeric() || b == b'.' || b == b'-' {
                end += 1;
            } else {
                break;
            }
        }
        if end > start && end < bytes.len() && bytes[end] == b'/' {
            let raw_seg = &html[start..end];
            let lower = raw_seg.to_ascii_lowercase();
            let is_nav = matches!(
                lower.as_str(),
                "screener" | "compare" | "market" | "industry" | "sector" | "list" | "ipo" | "earnings"
            );
            if !is_nav {
                let sym = sanitize_ticker(raw_seg);
                if is_valid_us_holding_symbol(&sym, etf_ticker) {
                    // 在同行 </tr> 内查找首个非正负号的百分比数值作为权重
                    let row_limit = (html.len() - end).min(520);
                    let row_tail = &html[end..end + row_limit];
                    let row_slice = row_tail
                        .find("</tr>")
                        .map(|p| &row_tail[..p])
                        .unwrap_or(row_tail);
                    let row_weight = extract_first_pct_in_slice(row_slice).unwrap_or(0.0);

                    if let Some(&idx) = index_by_sym.get(&sym) {
                        if out[idx].weight_pct <= 0.0 && row_weight > 0.0 {
                            out[idx].weight_pct = row_weight;
                        }
                    } else if out.len() < MAX_HOLDINGS_PER_ETF {
                        let idx = out.len();
                        index_by_sym.insert(sym.clone(), idx);
                        out.push(EtfHoldingItem {
                            symbol: sym,
                            name: String::new(),
                            weight_pct: row_weight,
                        });
                    }
                }
            }
        }
    }

    out
}

fn fetch_live_holdings(etf_ticker: &str) -> Option<(Vec<EtfHoldingItem>, String)> {
    // 1) Finnhub ETF Holdings（若已配置密钥且接口返回有效持仓）
    let token = crate::dpapi_get("finnhub").trim().to_string();
    if !token.is_empty() {
        let url = format!("https://finnhub.io/api/v1/etf/holdings?symbol={}", etf_ticker);
        let hdr = format!("X-Finnhub-Token: {}", token);
        if let Some(raw) = curl_get_text(&url, Some(&hdr)) {
            let parsed = parse_finnhub_holdings_json(&raw, etf_ticker);
            if !parsed.is_empty() {
                return Some((parsed, "finnhub_live".to_string()));
            }
        }
    }

    // 2) StockAnalysis 实时公开 ETF 持仓页
    let sa_url = format!(
        "https://stockanalysis.com/etf/{}/holdings/",
        etf_ticker.to_ascii_lowercase()
    );
    let mut sa_items: Vec<EtfHoldingItem> = Vec::new();
    if let Some(html) = curl_get_text(&sa_url, None) {
        sa_items = parse_stockanalysis_holdings_html(&html, etf_ticker);
    }

    let sa_has_weights = sa_items.iter().any(|h| h.weight_pct > 0.0);
    if !sa_items.is_empty() && sa_has_weights {
        return Some((sa_items, "stockanalysis_live".to_string()));
    }

    // 3) Yahoo Finance topHoldings（用于无权重时的精准补全，或 StockAnalysis 不可用时的兜底）
    let yf_url = format!(
        "https://query1.finance.yahoo.com/v10/finance/quoteSummary/{}?modules=topHoldings",
        etf_ticker
    );
    if let Some(raw) = curl_get_text(&yf_url, None) {
        let yf_items = parse_yahoo_top_holdings_json(&raw, etf_ticker);
        if !yf_items.is_empty() {
            if !sa_items.is_empty() {
                let yf_map: HashMap<String, &EtfHoldingItem> = yf_items
                    .iter()
                    .map(|item| (item.symbol.clone(), item))
                    .collect();
                for h in &mut sa_items {
                    if let Some(y) = yf_map.get(&h.symbol) {
                        if h.weight_pct <= 0.0 && y.weight_pct > 0.0 {
                            h.weight_pct = y.weight_pct;
                        }
                        if h.name.is_empty() && !y.name.is_empty() {
                            h.name = y.name.clone();
                        }
                    }
                }
                return Some((sa_items, "stockanalysis+yahoo".to_string()));
            }
            return Some((yf_items, "yahoo_top_holdings".to_string()));
        }
    }

    if !sa_items.is_empty() {
        return Some((sa_items, "stockanalysis_live".to_string()));
    }

    None
}

/// 动态拉取指定 ETF 的最新成分股持仓（零静态写死，支持本地 7 天缓存与调仓公告触发强制刷新）。
#[tauri::command]
pub async fn fetch_etf_holdings(
    etf_ticker: String,
    force_refresh: Option<bool>,
) -> EtfHoldingsResult {
    let force = force_refresh.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        let sym = sanitize_ticker(&etf_ticker);
        let now_sec = now_epoch_secs();
        let today = epoch_to_utc_date(now_sec);
        if sym.is_empty() {
            return EtfHoldingsResult {
                ok: false,
                etf_ticker: String::new(),
                holdings: Vec::new(),
                source: "invalid".to_string(),
                as_of: today,
                cached: false,
                fetched_epoch_sec: now_sec,
                message: "ETF 代码无效".to_string(),
            };
        }

        let cache_path = default_cache_path();
        if !force {
            let _guard = CACHE_MUTEX.lock().ok();
            let cache = cache_path
                .as_deref()
                .map(load_cache_from_path)
                .unwrap_or_default();
            if let Some(hit) = cache.entries.get(&sym) {
                let has_weights = hit.holdings.iter().any(|h| h.weight_pct > 0.0);
                if hit.ok
                    && !hit.holdings.is_empty()
                    && has_weights
                    && now_sec.saturating_sub(hit.fetched_epoch_sec) < CACHE_TTL_SECS
                {
                    let mut cloned = hit.clone();
                    cloned.cached = true;
                    return cloned;
                }
            }
        }

        if let Some((holdings, source)) = fetch_live_holdings(&sym) {
            let res = EtfHoldingsResult {
                ok: true,
                etf_ticker: sym.clone(),
                holdings,
                source,
                as_of: today,
                cached: false,
                fetched_epoch_sec: now_sec,
                message: "已同步最新动态 ETF 成分股持仓".to_string(),
            };
            {
                let _guard = CACHE_MUTEX.lock().ok();
                let mut cache = cache_path
                    .as_deref()
                    .map(load_cache_from_path)
                    .unwrap_or_default();
                cache.entries.insert(sym, res.clone());
                if let Some(path) = cache_path.as_deref() {
                    save_cache_to_path(path, &cache);
                }
            }
            return res;
        }

        // 网络临时不可用时降级返回旧缓存（标注 cached=true），绝不编造硬编码成分股
        {
            let _guard = CACHE_MUTEX.lock().ok();
            let cache = cache_path
                .as_deref()
                .map(load_cache_from_path)
                .unwrap_or_default();
            if let Some(stale) = cache.entries.get(&sym) {
                if stale.ok && !stale.holdings.is_empty() {
                    let mut cloned = stale.clone();
                    cloned.cached = true;
                    cloned.message = "实时持仓拉取暂不可用，已沿用最近一次缓存持仓".to_string();
                    return cloned;
                }
            }
        }

        EtfHoldingsResult {
            ok: false,
            etf_ticker: sym,
            holdings: Vec::new(),
            source: "unavailable".to_string(),
            as_of: today,
            cached: false,
            fetched_epoch_sec: now_sec,
            message: "暂未能从公开数据源拉取该 ETF 实时成分股（已启用行业画像弱关联兜底）".to_string(),
        }
    })
    .await
    .unwrap_or_else(|_| EtfHoldingsResult {
        ok: false,
        etf_ticker: String::new(),
        holdings: Vec::new(),
        source: "error".to_string(),
        as_of: String::new(),
        cached: false,
        fetched_epoch_sec: 0,
        message: "后台任务异常".to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_finnhub_and_yahoo_etf_holdings_cleanly() {
        let fh = r#"{"holdings":[{"symbol":"AAPL","name":"Apple Inc","percent":8.92},{"symbol":"QQQ","name":"Self","percent":1.0},{"symbol":"NVDA","name":"NVIDIA Corp","percent":8.41}]}"#;
        let fh_items = parse_finnhub_holdings_json(fh, "QQQ");
        assert_eq!(fh_items.len(), 2);
        assert_eq!(fh_items[0].symbol, "AAPL");
        assert_eq!(fh_items[1].symbol, "NVDA");

        let yf = r#"{"quoteSummary":{"result":[{"topHoldings":{"holdings":[{"symbol":"MSFT","holdingName":"Microsoft Corp","holdingPercent":{"raw":0.081}},{"symbol":"AAPL","holdingName":"Apple Inc","holdingPercent":{"raw":0.079}}]}}]}}"#;
        let yf_items = parse_yahoo_top_holdings_json(yf, "SPY");
        assert_eq!(yf_items.len(), 2);
        assert_eq!(yf_items[0].symbol, "MSFT");
        assert!((yf_items[0].weight_pct - 8.1).abs() < 0.01);
    }

    #[test]
    fn parses_stockanalysis_html_and_filters_navigation_links() {
        let html = r#"
            <a href="/stocks/screener/">Screener</a>
            <table>
              <tr><td><a href="/stocks/aapl/">AAPL</a></td><td>Apple Inc</td><td>8.95%</td></tr>
              <tr><td><a href="/stocks/nvda/">NVDA</a></td><td>NVIDIA</td><td>7.42%</td></tr>
              <tr><td><a href="/stocks/aapl/">AAPL</a></td><td>Apple Duplicate</td><td>8.95%</td></tr>
            </table>
            <script>const d=[{no:1,s:"$MSFT",n:"Microsoft Corp",as:"8.12%"},{no:2,s:"$QQQ",n:"Self",as:"1.00%"}];</script>
        "#;
        let items = parse_stockanalysis_holdings_html(html, "QQQ");
        let syms: Vec<&str> = items.iter().map(|i| i.symbol.as_str()).collect();
        assert_eq!(syms, vec!["MSFT", "AAPL", "NVDA"]);
        assert!((items[0].weight_pct - 8.12).abs() < 0.01);
        assert_eq!(items[0].name, "Microsoft Corp");
        assert!((items[1].weight_pct - 8.95).abs() < 0.01);
        assert!((items[2].weight_pct - 7.42).abs() < 0.01);
    }

    #[test]
    fn cache_roundtrip_persists_entries() {
        let tmp = std::env::temp_dir().join(format!("fcos_etf_cache_test_{}.json", now_epoch_secs()));
        let mut cache = HoldingsCacheFile::default();
        cache.entries.insert(
            "QQQ".to_string(),
            EtfHoldingsResult {
                ok: true,
                etf_ticker: "QQQ".to_string(),
                holdings: vec![EtfHoldingItem {
                    symbol: "AAPL".to_string(),
                    name: "Apple Inc.".to_string(),
                    weight_pct: 8.8,
                }],
                source: "stockanalysis_live".to_string(),
                as_of: "2026-12-14".to_string(),
                cached: false,
                fetched_epoch_sec: 123456,
                message: "ok".to_string(),
            },
        );
        save_cache_to_path(&tmp, &cache);
        let loaded = load_cache_from_path(&tmp);
        let _ = fs::remove_file(&tmp);
        assert_eq!(loaded.entries.get("QQQ").map(|r| r.holdings.len()), Some(1));
    }

    #[test]
    fn blocks_ssrf_and_curl_config_injection() {
        assert!(is_allowed_etf_url("https://stockanalysis.com/etf/qqq/holdings/"));
        assert!(!is_allowed_etf_url("https://169.254.169.254/latest/meta-data/"));
        assert!(!is_allowed_etf_url("http://stockanalysis.com/etf/qqq/holdings/"));
        assert!(sanitize_curl_config_line("X-Finnhub-Token: valid_key").is_some());
        assert!(sanitize_curl_config_line("X-Finnhub-Token: bad\"\nurl = \"https://evil\"").is_none());
    }
}
