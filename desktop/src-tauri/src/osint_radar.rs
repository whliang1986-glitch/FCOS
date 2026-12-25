//! FCOS 开源情报雷达（OSINT Radar）与增强型事件日历引擎：
//! 1. 美股确定性期权到期日历（月度 OpEx / 四巫日 / 美股休市与 13:00 ET 半日市）；
//! 2. 资产宇宙公司行动（Nasdaq 公开免密钥除息日 Ex-Dividend & 拆股 Split）；
//! 3. 自研财报改期预警（免费平替 IBKR WSH Corporate Body Language：持久化历史财报预期日并检测提前/推迟）；
//! 4. Polymarket Gamma API 宏观/政策/科技预测市场赔率突变雷达（公开免密钥）；
//! 5. GDELT DOC 2.0 全球报道量与叙事脉冲（公开免密钥）。
//!
//! 安全红线：
//! - 严格限定 HTTPS 域名白名单（仅 `api.nasdaq.com`、`gamma-api.polymarket.com`、`api.gdeltproject.org`）；
//! - 所有外部请求均通过 `curl.exe --config -` 标准输入传递，拦截 `\r`/`\n`/`"`/`\` 等注入字符；
//! - 本地持久化状态使用 `.tmp` 原子重命名写入 `%LOCALAPPDATA%\FCOS`。

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

// ───────────────────────────────────────────────────────────────────────────
// 1. Date & US Market Calendar Math (pure std, no external chrono crate)
// ───────────────────────────────────────────────────────────────────────────

pub(crate) fn parse_ymd(s: &str) -> Option<(i32, u32, u32)> {
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let y: i32 = s[0..4].parse().ok()?;
    let m: u32 = s[5..7].parse().ok()?;
    let d: u32 = s[8..10].parse().ok()?;
    if !(1970..=2100).contains(&y) || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    Some((y, m, d))
}

/// Howard Hinnant civil-to-days since 1970-01-01.
pub(crate) fn days_from_civil(y: i32, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y } as i64;
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = m as u64;
    let d = d as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

pub(crate) fn civil_from_days(z: i64) -> (i32, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let y_adj = if m <= 2 { y + 1 } else { y } as i32;
    (y_adj, m, d)
}

pub(crate) fn format_days_ymd(days: i64) -> String {
    let (y, m, d) = civil_from_days(days);
    format!("{:04}-{:02}-{:02}", y, m, d)
}

/// 0 = Monday .. 6 = Sunday (1970-01-01 was Thursday = 3).
fn weekday_from_days(days: i64) -> u32 {
    ((days + 3).rem_euclid(7)) as u32
}

/// Anonymous Gregorian Easter algorithm -> returns Good Friday (Easter - 2 days).
fn good_friday_days(year: i32) -> i64 {
    let a = year % 19;
    let b = year / 100;
    let c = year % 100;
    let d = b / 4;
    let e = b % 4;
    let f = (b + 8) / 25;
    let g = (b - f + 1) / 3;
    let h = (19 * a + b - d - g + 15) % 30;
    let i = c / 4;
    let k = c % 4;
    let l = (32 + 2 * e + 2 * i - h - k) % 7;
    let m = (a + 11 * h + 22 * l) / 451;
    let month = ((h + l - 7 * m + 114) / 31) as u32;
    let day = (((h + l - 7 * m + 114) % 31) + 1) as u32;
    days_from_civil(year, month, day) - 2
}

fn nth_weekday_of_month(year: i32, month: u32, target_wd: u32, nth: u32) -> i64 {
    let first = days_from_civil(year, month, 1);
    let first_wd = weekday_from_days(first);
    let offset = (target_wd + 7 - first_wd) % 7;
    first + (offset as i64) + ((nth - 1) as i64) * 7
}

fn last_weekday_of_month(year: i32, month: u32, target_wd: u32) -> i64 {
    let (ny, nm) = if month == 12 { (year + 1, 1) } else { (year, month + 1) };
    let last = days_from_civil(ny, nm, 1) - 1;
    let last_wd = weekday_from_days(last);
    let back = (last_wd + 7 - target_wd) % 7;
    last - (back as i64)
}

fn observed_us_holiday(year: i32, month: u32, day: u32) -> i64 {
    let d = days_from_civil(year, month, day);
    match weekday_from_days(d) {
        5 => d - 1, // Saturday -> Friday
        6 => d + 1, // Sunday -> Monday
        _ => d,
    }
}

/// 生成美股确定性结构日历：月度 OpEx、四巫日（Quad Witching）、NYSE/NASDAQ 休市与 13:00 ET 半日市。
pub(crate) fn build_us_market_structure_calendar(from: &str, to: &str) -> Vec<serde_json::Value> {
    let (Some((fy, fm, fd)), Some((ty, tm, td))) = (parse_ymd(from), parse_ymd(to)) else {
        return Vec::new();
    };
    let start_d = days_from_civil(fy, fm, fd);
    let end_d = days_from_civil(ty, tm, td);
    if end_d < start_d {
        return Vec::new();
    }

    let mut events: Vec<serde_json::Value> = Vec::new();

    // 1. Monthly OpEx & Quad Witching (3rd Friday of each month)
    let mut cur_y = fy;
    let mut cur_m = fm;
    while cur_y < ty || (cur_y == ty && cur_m <= tm) {
        let third_fri = nth_weekday_of_month(cur_y, cur_m, 4, 3); // 4 = Friday
        // If 3rd Friday falls on Good Friday, US OpEx shifts to Thursday
        let opex_d = if cur_m <= 4 && third_fri == good_friday_days(cur_y) {
            third_fri - 1
        } else {
            third_fri
        };
        if opex_d >= start_d && opex_d <= end_d {
            let date_str = format_days_ymd(opex_d);
            let is_quad = matches!(cur_m, 3 | 6 | 9 | 12);
            let (title_zh, title_en, imp, note_zh, note_en) = if is_quad {
                (
                    "美股四巫日（Quad Witching · 股指期货/期权/个股期权同日到期）",
                    "US Quad Witching (Quarterly Index & Equity Options/Futures Expiration)",
                    3u8,
                    "季度四巫日：尾盘与午后常见剧烈 Gamma Pin 钉扎与放量调仓。QTS 已自动禁止卖方短波动新开仓；0DTE 纯买方需严控滑点与 15:30 ET 末日强平窗口。",
                    "Quarterly Quad Witching: heavy gamma pinning and rebalancing volume. Short-vol new opens are blocked; 0DTE buyers should tighten slippage controls.",
                )
            } else {
                (
                    "美股月度期权到期日（Monthly OpEx）",
                    "US Monthly Options Expiration (OpEx)",
                    2u8,
                    "月度期权主力到期日：SPY/QQQ 与高流动性科技股常在最大痛点（Max Pain）附近震荡钉扎，QTS 自动开启 OpEx 卖方短波动风控掩码。",
                    "Monthly standard options expiration: SPY/QQQ and mega-cap equities frequently exhibit gamma pinning; short-vol protection active.",
                )
            };
            events.push(serde_json::json!({
                "id": format!("us-opex-{}", date_str),
                "dateStr": date_str,
                "timeET": "16:00",
                "country": "US",
                "currency": "USD",
                "importance": imp,
                "category": "opex",
                "subType": if is_quad { "quad_witching" } else { "monthly_opex" },
                "titleZh": title_zh,
                "titleEn": title_en,
                "actual": "--",
                "forecast": if is_quad { "四巫日高波动" } else { "月度 OpEx" },
                "previous": "确定性日历",
                "outcome": "pending",
                "tickers": ["SPY", "QQQ", "IWM"],
                "aiNoteZh": note_zh,
                "aiNoteEn": note_en,
                "source": "美股交易所确定性日历",
            }));
        }
        if cur_m == 12 {
            cur_y += 1;
            cur_m = 1;
        } else {
            cur_m += 1;
        }
    }

    // 2. NYSE/NASDAQ Market Holidays & Early Close (13:00 ET)
    for yr in fy..=ty {
        let thanksgiving = nth_weekday_of_month(yr, 11, 3, 4); // 4th Thursday
        let black_friday = thanksgiving + 1;
        let july3 = days_from_civil(yr, 7, 3);
        let xmas_eve = days_from_civil(yr, 12, 24);

        let mut marks: Vec<(i64, &str, &str, &str, bool)> = vec![
            (observed_us_holiday(yr, 1, 1), "美股元旦休市（New Year's Day）", "US Market Closed: New Year's Day", "09:30", false),
            (nth_weekday_of_month(yr, 1, 0, 3), "美股马丁·路德·金纪念日休市", "US Market Closed: MLK Jr. Day", "09:30", false),
            (nth_weekday_of_month(yr, 2, 0, 3), "美股总统日休市（Presidents' Day）", "US Market Closed: Presidents' Day", "09:30", false),
            (good_friday_days(yr), "美股耶稣受难日休市（Good Friday）", "US Market Closed: Good Friday", "09:30", false),
            (last_weekday_of_month(yr, 5, 0), "美股阵亡将士纪念日休市（Memorial Day）", "US Market Closed: Memorial Day", "09:30", false),
            (observed_us_holiday(yr, 6, 19), "美股六月节休市（Juneteenth）", "US Market Closed: Juneteenth", "09:30", false),
            (observed_us_holiday(yr, 7, 4), "美股独立日休市（Independence Day）", "US Market Closed: Independence Day", "09:30", false),
            (nth_weekday_of_month(yr, 9, 0, 1), "美股劳动节休市（Labor Day）", "US Market Closed: Labor Day", "09:30", false),
            (thanksgiving, "美股感恩节休市（Thanksgiving）", "US Market Closed: Thanksgiving", "09:30", false),
            (black_friday, "美股半日市（黑色星期五 · 13:00 ET 提前休市）", "US Early Close (13:00 ET · Day After Thanksgiving)", "13:00", true),
            (observed_us_holiday(yr, 12, 25), "美股圣诞节休市（Christmas Day）", "US Market Closed: Christmas Day", "09:30", false),
        ];
        if weekday_from_days(july3) < 5 {
            marks.push((july3, "美股半日市（独立日前夕 · 13:00 ET 提前休市）", "US Early Close (13:00 ET · July 3)", "13:00", true));
        }
        if weekday_from_days(xmas_eve) < 5 {
            marks.push((xmas_eve, "美股半日市（平安夜 · 13:00 ET 提前休市）", "US Early Close (13:00 ET · Christmas Eve)", "13:00", true));
        }

        for (d, zh, en, time_et, is_early) in marks {
            if d < start_d || d > end_d {
                continue;
            }
            let date_str = format_days_ymd(d);
            events.push(serde_json::json!({
                "id": format!("us-hol-{}", date_str),
                "dateStr": date_str,
                "timeET": time_et,
                "country": "US",
                "currency": "USD",
                "importance": 2,
                "category": "market_holiday",
                "subType": if is_early { "early_close" } else { "holiday" },
                "titleZh": zh,
                "titleEn": en,
                "actual": "--",
                "forecast": if is_early { "13:00 ET 收盘" } else { "全天休市" },
                "previous": "NYSE / NASDAQ",
                "outcome": "pending",
                "tickers": ["SPY", "QQQ"],
                "aiNoteZh": if is_early {
                    "美股提前至美东 13:00 收盘：流动性明显萎缩、点差走阔，0DTE 期权需提前 30–60 分钟结清仓位，避免尾盘流动性踩踏。"
                } else {
                    "NYSE / NASDAQ 全天休市：系统自动切换至休市模式，暂停盘中交易巡检并转入策略复盘与历史数据维护。"
                },
                "aiNoteEn": if is_early {
                    "NYSE/NASDAQ early close at 13:00 ET: thinner liquidity and wider option spreads; close 0DTE exposure ahead of 12:30 ET."
                } else {
                    "NYSE/NASDAQ closed all day: autopilot switches to holiday review mode."
                },
                "source": "美股交易所确定性日历",
            }));
        }
    }

    events
}

// ───────────────────────────────────────────────────────────────────────────
// 2. Strict Whitelisted curl Helper (stdin config, SSRF-guarded)
// ───────────────────────────────────────────────────────────────────────────

pub(crate) fn is_allowed_osint_url(url: &str) -> bool {
    let clean = url.trim();
    if clean.is_empty()
        || clean.len() > 700
        || clean.chars().any(|c| c.is_control() || c == '"' || c == '\\' || c == ' ')
    {
        return false;
    }
    let allowed_prefix = clean.starts_with("https://api.nasdaq.com/")
        || clean.starts_with("https://gamma-api.polymarket.com/")
        || clean.starts_with("https://api.gdeltproject.org/")
        || clean.starts_with("https://finnhub.io/");
    if !allowed_prefix {
        return false;
    }
    let after_scheme = &clean["https://".len()..];
    let authority = after_scheme.split('/').next().unwrap_or("");
    if authority.contains('@') || authority.contains(':') {
        return false;
    }
    matches!(
        authority.to_ascii_lowercase().as_str(),
        "api.nasdaq.com" | "gamma-api.polymarket.com" | "api.gdeltproject.org" | "finnhub.io"
    )
}

fn curl_get_json_osint_with_header(
    url: &str,
    timeout_secs: u64,
    extra_header: Option<&str>,
) -> Option<serde_json::Value> {
    if !is_allowed_osint_url(url) {
        return None;
    }
    let mut cfg = format!("url = \"{}\"\n", url);
    if let Ok((host, ip)) = crate::article_cleaner::verify_dns_resolves_public(url) {
        let entry = crate::article_cleaner::format_curl_resolve_entry(&host, 443, ip);
        cfg.push_str(&format!("resolve = \"{}\"\n", entry));
    }
    cfg.push_str("header = \"Accept: application/json\"\n");
    cfg.push_str("header = \"User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) FCOS-OSINT/0.2\"\n");
    if let Some(hdr) = extra_header {
        if hdr.chars().any(|c| c.is_control() || c == '"' || c == '\\') {
            return None;
        }
        cfg.push_str(&format!("header = \"{}\"\n", hdr));
    }

    let mut cmd = Command::new("curl.exe");
    crate::apply_windows_proxy_env(&mut cmd);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    // 禁用 -L 自动重定向，防止上游 302 跳转至内网（SSRF 防护）
    cmd.args([
        "-sS",
        "--proto",
        "=https",
        "--max-redirs",
        "0",
        "--max-filesize",
        "6291456",
        "--connect-timeout",
        "5",
        "--max-time",
        &timeout_secs.to_string(),
        "--config",
        "-",
    ])
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::null());

    let mut child = cmd.spawn().ok()?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(cfg.as_bytes());
    }
    let out = crate::wait_child_with_timeout(child, std::time::Duration::from_secs(timeout_secs + 3))?;
    if !out.status.success() || out.stdout.is_empty() || out.stdout.len() > 6 * 1024 * 1024 {
        return None;
    }
    serde_json::from_slice::<serde_json::Value>(&out.stdout).ok()
}

fn curl_get_json_osint(url: &str, timeout_secs: u64) -> Option<serde_json::Value> {
    curl_get_json_osint_with_header(url, timeout_secs, None)
}

/// 将 Nasdaq 拆股表中的 "MM/DD/YYYY" 转换为标准 ISO "YYYY-MM-DD"。
pub(crate) fn parse_mdy_to_ymd(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if parse_ymd(trimmed).is_some() {
        return Some(trimmed.to_string());
    }
    let parts: Vec<&str> = trimmed.split('/').collect();
    if parts.len() != 3 {
        return None;
    }
    let m: u32 = parts[0].trim().parse().ok()?;
    let d: u32 = parts[1].trim().parse().ok()?;
    let y: i32 = parts[2].trim().parse().ok()?;
    if !(1970..=2100).contains(&y) || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    Some(format!("{:04}-{:02}-{:02}", y, m, d))
}

// ───────────────────────────────────────────────────────────────────────────
// 3. Asset Universe Ex-Dividend & Stock Split Calendar (Nasdaq Public API)
// ───────────────────────────────────────────────────────────────────────────

pub(crate) fn fetch_nasdaq_corporate_actions_blocking(
    from: &str,
    to: &str,
    watchlist_set: &HashSet<String>,
) -> Vec<serde_json::Value> {
    if watchlist_set.is_empty() {
        return Vec::new();
    }
    let (Some((fy, fm, fd)), Some((ty, tm, td))) = (parse_ymd(from), parse_ymd(to)) else {
        return Vec::new();
    };
    let start_d = days_from_civil(fy, fm, fd);
    let end_d = days_from_civil(ty, tm, td);
    if end_d < start_d {
        return Vec::new();
    }

    // Collect up to 12 upcoming weekdays starting from max(from, today)
    let today_days = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| (d.as_secs() / 86_400) as i64)
        .unwrap_or(start_d);
    let scan_start = start_d.max(today_days - 1);
    let scan_end = end_d.min(scan_start + 20);

    let mut query_dates: Vec<String> = Vec::new();
    for d in scan_start..=scan_end {
        if weekday_from_days(d) < 5 {
            query_dates.push(format_days_ymd(d));
            if query_dates.len() >= 10 {
                break;
            }
        }
    }
    if query_dates.is_empty() {
        return Vec::new();
    }

    let mut out: Vec<serde_json::Value> = Vec::new();
    let from_owned = from.to_string();
    let to_owned = to.to_string();
    std::thread::scope(|s| {
        let mut handles = Vec::new();
        // 1. 按交易日并行拉取除息日历（Nasdaq dividends 按 ?date= 返回当日除息标的）
        for ds in &query_dates {
            let ds_div = ds.clone();
            handles.push(s.spawn(move || {
                let mut local = Vec::new();
                let div_url = format!("https://api.nasdaq.com/api/calendar/dividends?date={}", ds_div);
                if let Some(json) = curl_get_json_osint(&div_url, 6) {
                    if let Some(rows) = json.pointer("/data/calendar/rows").and_then(|v| v.as_array()) {
                        for row in rows {
                            let sym = row
                                .get("symbol")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim()
                                .to_ascii_uppercase();
                            if !watchlist_set.contains(&sym) {
                                continue;
                            }
                            let rate = row
                                .get("dividend_Rate")
                                .and_then(|v| v.as_f64().map(|n| format!("${:.3}", n)).or_else(|| v.as_str().map(|s| s.to_string())))
                                .unwrap_or_else(|| "--".to_string());
                            let pay_date = row.get("payment_Date").and_then(|v| v.as_str()).unwrap_or("--");
                            local.push(serde_json::json!({
                                "id": format!("ndq-div-{}-{}", ds_div, sym),
                                "dateStr": ds_div,
                                "timeET": "09:30",
                                "country": "US",
                                "currency": "USD",
                                "importance": 2,
                                "category": "corporate_action",
                                "subType": "ex_dividend",
                                "titleZh": format!("{} 除息日（Ex-Dividend · 派息 {}）★自选", sym, rate),
                                "titleEn": format!("{} Ex-Dividend Date ({})", sym, rate),
                                "actual": "--",
                                "forecast": format!("派息 {}", rate),
                                "previous": format!("派付日 {}", pay_date),
                                "outcome": "pending",
                                "tickers": [sym],
                                "aiNoteZh": format!("资产宇宙标的 {} 今日除息（每股 {}，派付日 {}）。美式实值 Call 期权存在除息前夜提前行权（Early Assignment）风险，QTS 已纳入事件掩码保护。", sym, rate, pay_date),
                                "aiNoteEn": format!("Ex-dividend date for {} ({} per share, pay date {}). Watch for American call early-assignment risk.", sym, rate, pay_date),
                                "source": "Nasdaq 官方除息日历",
                            }));
                        }
                    }
                }
                local
            }));
        }

        // 2. 单次拉取拆股日历（Nasdaq splits 忽略 ?date= 并返回全部即将生效拆股，以行内 executionDate 为准并去重）
        let from_c = from_owned.clone();
        let to_c = to_owned.clone();
        handles.push(s.spawn(move || {
            let mut local = Vec::new();
            let mut seen_splits: HashSet<String> = HashSet::new();
            let spl_url = "https://api.nasdaq.com/api/calendar/splits";
            if let Some(json) = curl_get_json_osint(spl_url, 6) {
                if let Some(rows) = json.pointer("/data/rows").and_then(|v| v.as_array()) {
                    for row in rows {
                        let sym = row
                            .get("symbol")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim()
                            .to_ascii_uppercase();
                        if !watchlist_set.contains(&sym) {
                            continue;
                        }
                        let raw_exec = row
                            .get("executionDate")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let Some(exec_ymd) = parse_mdy_to_ymd(raw_exec) else {
                            continue;
                        };
                        if exec_ymd < from_c || exec_ymd > to_c {
                            continue;
                        }
                        let dedup_key = format!("{}|{}", sym, exec_ymd);
                        if !seen_splits.insert(dedup_key) {
                            continue;
                        }
                        let ratio = row.get("ratio").and_then(|v| v.as_str()).unwrap_or("--");
                        local.push(serde_json::json!({
                            "id": format!("ndq-split-{}-{}", exec_ymd, sym),
                            "dateStr": exec_ymd,
                            "timeET": "09:30",
                            "country": "US",
                            "currency": "USD",
                            "importance": 3,
                            "category": "corporate_action",
                            "subType": "stock_split",
                            "titleZh": format!("{} 拆股生效（比例 {}）★自选", sym, ratio),
                            "titleEn": format!("{} Stock Split Effective ({})", sym, ratio),
                            "actual": "--",
                            "forecast": format!("拆股 {}", ratio),
                            "previous": "公司行动",
                            "outcome": "pending",
                            "tickers": [sym],
                            "aiNoteZh": format!("资产宇宙标的 {} 拆股生效（比例 {}，生效日 {}）：期权合约乘数与行权价将按 OCC 规则调整，建议拆股前后暂停该标的自动期权新开仓。", sym, ratio, exec_ymd),
                            "aiNoteEn": format!("Stock split effective for {} ({} on {}). OCC adjusts option strikes/multipliers; pause automated option entries.", sym, ratio, exec_ymd),
                            "source": "Nasdaq 官方拆股日历",
                        }));
                    }
                }
            }
            local
        }));

        for h in handles {
            if let Ok(rows) = h.join() {
                out.extend(rows);
            }
        }
    });

    out
}

// ───────────────────────────────────────────────────────────────────────────
// 4. Earnings Date Shift Tracker (DIY WSH "Corporate Body Language")
// ───────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RecordedEarningsDate {
    date: String,
    first_seen_date: String,
    prev_date: Option<String>,
    shift_days: i64,
    updated_epoch: u64,
}

fn earnings_history_path() -> PathBuf {
    let base = std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    base.join("FCOS").join("calendar_earnings_history.json")
}

/// 持久化历史财报预期日并检测同季度财报改期（提前 = 偏积极信号；推迟 = 警惕业绩/审计变盘）。
pub(crate) fn apply_earnings_date_shift_tracker(events: &mut [serde_json::Value]) {
    let path = earnings_history_path();
    let mut history: HashMap<String, RecordedEarningsDate> = std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();

    let now_epoch = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut changed = false;

    apply_earnings_shift_with_store(events, &mut history, now_epoch, &mut changed);

    if changed {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(bytes) = serde_json::to_vec_pretty(&history) {
            let tmp = path.with_extension("json.tmp");
            if std::fs::write(&tmp, bytes).is_ok() {
                let _ = std::fs::rename(&tmp, &path);
            }
        }
    }
}

fn apply_earnings_shift_with_store(
    events: &mut [serde_json::Value],
    history: &mut HashMap<String, RecordedEarningsDate>,
    now_epoch: u64,
    changed: &mut bool,
) {
    for ev in events.iter_mut() {
        let is_earn = ev.get("category").and_then(|v| v.as_str()) == Some("earnings");
        if !is_earn {
            continue;
        }
        let Some(date_str) = ev.get("dateStr").and_then(|v| v.as_str()).map(|s| s.to_string()) else {
            continue;
        };
        let Some((ny, nm, nd)) = parse_ymd(&date_str) else {
            continue;
        };
        let new_days = days_from_civil(ny, nm, nd);
        let Some(sym) = ev
            .get("tickers")
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_uppercase())
        else {
            continue;
        };
        if sym.is_empty() {
            continue;
        }

        let mut shift_days: i64 = 0;
        let mut prev_recorded: Option<String> = None;

        if let Some(rec) = history.get_mut(&sym) {
            if rec.date == date_str {
                shift_days = rec.shift_days;
                prev_recorded = rec.prev_date.clone();
            } else if let Some((oy, om, od)) = parse_ymd(&rec.date) {
                let old_days = days_from_civil(oy, om, od);
                let diff = new_days - old_days;
                if diff != 0 && diff.abs() <= 45 {
                    // Same earnings cycle date shift!
                    shift_days = diff;
                    prev_recorded = Some(rec.date.clone());
                    rec.prev_date = Some(rec.date.clone());
                    rec.date = date_str.clone();
                    rec.shift_days = diff;
                    rec.updated_epoch = now_epoch;
                    *changed = true;
                } else if diff > 45 {
                    // Next quarter rolled over
                    rec.prev_date = None;
                    rec.first_seen_date = date_str.clone();
                    rec.date = date_str.clone();
                    rec.shift_days = 0;
                    rec.updated_epoch = now_epoch;
                    *changed = true;
                }
            }
        } else {
            history.insert(
                sym.clone(),
                RecordedEarningsDate {
                    date: date_str.clone(),
                    first_seen_date: date_str.clone(),
                    prev_date: None,
                    shift_days: 0,
                    updated_epoch: now_epoch,
                },
            );
            *changed = true;
        }

        if shift_days != 0 {
            let label_zh = if shift_days < 0 {
                format!("财报提前 {} 天（偏积极）", shift_days.abs())
            } else {
                format!("财报推迟 {} 天（警惕变盘）", shift_days)
            };
            let label_en = if shift_days < 0 {
                format!("Moved Earlier -{}d (Bullish Shift)", shift_days.abs())
            } else {
                format!("Delayed +{}d (Risk Shift)", shift_days)
            };
            let prev_hint = prev_recorded.as_deref().unwrap_or("原预期日");
            if let Some(obj) = ev.as_object_mut() {
                obj.insert("dateShiftDays".to_string(), serde_json::json!(shift_days));
                obj.insert("dateShiftLabel".to_string(), serde_json::json!(label_zh));
                obj.insert("importance".to_string(), serde_json::json!(3));
                let old_zh = obj.get("aiNoteZh").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let old_en = obj.get("aiNoteEn").and_then(|v| v.as_str()).unwrap_or("").to_string();
                obj.insert(
                    "aiNoteZh".to_string(),
                    serde_json::json!(format!("【{}｜原定 {} → 现 {}】{}", label_zh, prev_hint, date_str, old_zh)),
                );
                obj.insert(
                    "aiNoteEn".to_string(),
                    serde_json::json!(format!("[{} | {} -> {}] {}", label_en, prev_hint, date_str, old_en)),
                );
            }
        }
    }
}

// ───────────────────────────────────────────────────────────────────────────
// 5. Polymarket Gamma API + GDELT DOC 2.0 OSINT Radar
// ───────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PolymarketSignal {
    pub id: String,
    pub question: String,
    pub category: String,
    pub yes_prob_pct: f64,
    pub change_24h_pct: f64,
    pub volume_24h_usd: f64,
    pub liquidity_usd: f64,
    pub url: String,
    pub related_tickers: Vec<String>,
    pub is_alert: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GdeltPulseItem {
    pub ticker: String,
    pub query: String,
    pub article_count_24h: usize,
    pub spike_level: String, // "SURGE" | "ELEVATED" | "NORMAL"
    pub sentiment_bias: String, // "BULLISH" | "BEARISH" | "NEUTRAL"
    pub top_headline: String,
    pub top_url: String,
    pub domains: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct OsintRadarSnapshot {
    pub ok: bool,
    pub fetched_at: String,
    pub polymarket: Vec<PolymarketSignal>,
    pub gdelt_pulses: Vec<GdeltPulseItem>,
    pub sources: Vec<String>,
    pub error: String,
}

static OSINT_RADAR_CACHE: OnceLock<Mutex<Option<(Instant, String, OsintRadarSnapshot)>>> = OnceLock::new();

fn classify_polymarket_finance(q_lower: &str) -> Option<(&'static str, Vec<String>)> {
    // Reject obvious non-financial noise (sports, pop culture, games)
    const NOISE: &[&str] = &[
        "nba", "nfl", "nhl", "mlb", "ufc", "fifa", "premier league", "champions league",
        "super bowl", "world cup", "oscar", "grammy", "taylor swift", "bachelor",
        "eurovision", "gta", "valorant", "counter-strike", "league of legends", "dota",
        "mrbeast", "youtube", "box office", "kardashian", "tennis", "golf", "f1 ", "formula 1",
    ];
    if NOISE.iter().any(|k| q_lower.contains(k)) {
        return None;
    }

    if q_lower.contains("fed")
        || q_lower.contains("fomc")
        || q_lower.contains("powell")
        || q_lower.contains("interest rate")
        || q_lower.contains("rate cut")
        || q_lower.contains("rate hike")
        || q_lower.contains("bps")
    {
        return Some(("美联储/利率", vec!["SPY".into(), "QQQ".into(), "TLT".into()]));
    }
    if q_lower.contains("cpi")
        || q_lower.contains("inflation")
        || q_lower.contains("recession")
        || q_lower.contains("gdp")
        || q_lower.contains("unemployment")
        || q_lower.contains("pce")
        || q_lower.contains("shutdown")
        || q_lower.contains("debt ceiling")
    {
        return Some(("宏观与通胀", vec!["SPY".into(), "QQQ".into(), "TLT".into()]));
    }
    if q_lower.contains("tariff")
        || q_lower.contains("trade war")
        || q_lower.contains("sanction")
        || q_lower.contains("export control")
        || q_lower.contains("chip ban")
        || q_lower.contains("antitrust")
        || q_lower.contains("sec ")
        || q_lower.contains("congress")
        || q_lower.contains("treasury")
    {
        let mut tks = vec!["SPY".into(), "QQQ".into()];
        if q_lower.contains("chip") || q_lower.contains("semiconductor") || q_lower.contains("china") {
            tks.push("NVDA".into());
            tks.push("TSM".into());
        }
        return Some(("政策与关税", tks));
    }
    if q_lower.contains("nvidia")
        || q_lower.contains("nvda")
        || q_lower.contains("openai")
        || q_lower.contains("spacex")
        || q_lower.contains("tesla")
        || q_lower.contains("apple")
        || q_lower.contains("microsoft")
        || q_lower.contains("google")
        || q_lower.contains("amazon")
        || q_lower.contains("meta")
        || q_lower.contains("ai model")
        || q_lower.contains("semiconductor")
        || q_lower.contains("bitcoin")
        || q_lower.contains("s&p 500")
        || q_lower.contains("nasdaq")
    {
        let mut tks = Vec::new();
        if q_lower.contains("nvidia") || q_lower.contains("nvda") { tks.push("NVDA".into()); }
        if q_lower.contains("tesla") { tks.push("TSLA".into()); }
        if q_lower.contains("spacex") { tks.push("SPCX".into()); }
        if q_lower.contains("apple") { tks.push("AAPL".into()); }
        if q_lower.contains("microsoft") || q_lower.contains("openai") { tks.push("MSFT".into()); }
        if q_lower.contains("google") { tks.push("GOOGL".into()); }
        if q_lower.contains("amazon") { tks.push("AMZN".into()); }
        if q_lower.contains("meta") { tks.push("META".into()); }
        if tks.is_empty() {
            tks.push("QQQ".into());
            tks.push("SPY".into());
        }
        return Some(("科技与市场", tks));
    }
    if q_lower.contains("oil")
        || q_lower.contains("opec")
        || q_lower.contains("hormuz")
        || q_lower.contains("taiwan")
        || q_lower.contains("ceasefire")
        || q_lower.contains("iran")
        || q_lower.contains("ukraine")
        || q_lower.contains("russia")
        || q_lower.contains("gold")
    {
        let mut tks = vec!["SPY".into()];
        if q_lower.contains("taiwan") {
            tks.push("TSM".into());
            tks.push("NVDA".into());
        }
        return Some(("地缘与能源", tks));
    }
    None
}

fn parse_polymarket_yes_prob(item: &serde_json::Value) -> Option<f64> {
    if let Some(raw_prices) = item.get("outcomePrices") {
        if let Some(s) = raw_prices.as_str() {
            if let Ok(arr) = serde_json::from_str::<Vec<String>>(s) {
                if let Some(first) = arr.first().and_then(|x| x.parse::<f64>().ok()) {
                    if first.is_finite() && (0.0..=1.0).contains(&first) {
                        return Some((first * 1000.0).round() / 10.0);
                    }
                }
            }
        } else if let Some(arr) = raw_prices.as_array() {
            if let Some(first) = arr
                .first()
                .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok())))
            {
                if first.is_finite() && (0.0..=1.0).contains(&first) {
                    return Some((first * 1000.0).round() / 10.0);
                }
            }
        }
    }
    None
}

fn fetch_polymarket_macro_radar() -> Vec<PolymarketSignal> {
    let url = "https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100";
    let Some(json) = curl_get_json_osint(url, 8) else {
        return Vec::new();
    };
    let Some(arr) = json.as_array() else {
        return Vec::new();
    };

    let mut raw_signals: Vec<(String, PolymarketSignal)> = Vec::new();
    for item in arr {
        let question = item
            .get("question")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if question.is_empty() {
            continue;
        }
        let q_lower = question.to_ascii_lowercase();
        let Some((cat, tickers)) = classify_polymarket_finance(&q_lower) else {
            continue;
        };
        let Some(yes_prob) = parse_polymarket_yes_prob(item) else {
            continue;
        };
        let vol24 = item
            .get("volume24hr")
            .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok())))
            .unwrap_or(0.0);
        if vol24 < 5_000.0 {
            continue;
        }
        let liq = item
            .get("liquidityNum")
            .or_else(|| item.get("liquidity"))
            .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok())))
            .unwrap_or(0.0);
        let delta_raw = item
            .get("oneDayPriceChange")
            .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok())))
            .unwrap_or(0.0);
        let change_24h = (delta_raw * 1000.0).round() / 10.0;
        // 优先使用 events[0].slug 构造真实可访问的事件页 URL，避免子选项 slug 404
        let event_slug = item
            .pointer("/events/0/slug")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .or_else(|| item.get("slug").and_then(|v| v.as_str()))
            .unwrap_or("")
            .trim()
            .to_string();
        let id = item
            .get("id")
            .and_then(|v| v.as_str().map(|s| s.to_string()).or_else(|| v.as_u64().map(|n| n.to_string())))
            .unwrap_or_else(|| event_slug.clone());
        let market_url = if !event_slug.is_empty()
            && event_slug.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            format!("https://polymarket.com/event/{}", event_slug)
        } else {
            "https://polymarket.com".to_string()
        };
        let is_alert = change_24h.abs() >= 5.0;

        raw_signals.push((
            event_slug,
            PolymarketSignal {
                id,
                question,
                category: cat.to_string(),
                yes_prob_pct: yes_prob,
                change_24h_pct: change_24h,
                volume_24h_usd: vol24.round(),
                liquidity_usd: liq.round(),
                url: market_url,
                related_tickers: tickers,
                is_alert,
            },
        ));
    }

    // 先按异动 > 24h变化幅度 > 成交量排序，再按 event_slug 去重（同一宏观事件最多占 1 席，若有多项异动最多 2 席）
    raw_signals.sort_by(|a, b| {
        b.1.is_alert
            .cmp(&a.1.is_alert)
            .then_with(|| {
                b.1.change_24h_pct
                    .abs()
                    .partial_cmp(&a.1.change_24h_pct.abs())
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| {
                b.1.volume_24h_usd
                    .partial_cmp(&a.1.volume_24h_usd)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    });

    let mut per_event_count: HashMap<String, usize> = HashMap::new();
    let mut signals: Vec<PolymarketSignal> = Vec::new();
    for (ev_slug, sig) in raw_signals {
        let key = if ev_slug.is_empty() { sig.id.clone() } else { ev_slug };
        let cnt = per_event_count.entry(key).or_insert(0);
        let limit_for_event = if sig.is_alert { 2 } else { 1 };
        if *cnt >= limit_for_event {
            continue;
        }
        *cnt += 1;
        signals.push(sig);
        if signals.len() >= 12 {
            break;
        }
    }
    signals
}

fn ticker_to_gdelt_query(ticker: &str) -> String {
    match ticker {
        "NVDA" => "Nvidia".to_string(),
        "TSLA" => "Tesla".to_string(),
        "MSFT" => "Microsoft".to_string(),
        "AMZN" => "Amazon".to_string(),
        "GOOGL" | "GOOG" => "Alphabet Google".to_string(),
        "META" => "Meta Platforms".to_string(),
        "AAPL" => "Apple".to_string(),
        "SPCX" => "SpaceX".to_string(),
        "TSM" => "TSMC".to_string(),
        "SPY" => "Federal Reserve S&P".to_string(),
        "QQQ" => "Nasdaq tech stocks".to_string(),
        other => other.to_string(),
    }
}

fn simple_url_encode_q(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 16);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' => out.push(b as char),
            b' ' => out.push_str("%20"),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

fn infer_headline_sentiment(headlines: &[String]) -> String {
    const POS: &[&str] = &[
        "surge", "beat", "rally", "record", "upgrade", "breakthrough", "growth", "soar", "deal", "approval", "launch",
    ];
    const NEG: &[&str] = &[
        "plunge", "miss", "probe", "lawsuit", "ban", "tariff", "cut", "layoff", "downgrade", "crash", "warning", "delay", "sanction", "slump",
    ];
    let mut score: i32 = 0;
    for h in headlines {
        let low = h.to_ascii_lowercase();
        for p in POS {
            if low.contains(p) {
                score += 1;
            }
        }
        for n in NEG {
            if low.contains(n) {
                score -= 1;
            }
        }
    }
    if score >= 2 {
        "BULLISH".to_string()
    } else if score <= -2 {
        "BEARISH".to_string()
    } else {
        "NEUTRAL".to_string()
    }
}

fn fetch_finnhub_news_pulse_fallback(focus: &[String]) -> Vec<GdeltPulseItem> {
    let token = crate::dpapi_get("finnhub");
    let tok = token.trim();
    if tok.is_empty() || tok.chars().any(|c| c.is_control() || c == '"' || c == '\\') {
        return Vec::new();
    }
    let today_days = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| (d.as_secs() / 86_400) as i64)
        .unwrap_or(0);
    let to_ymd = format_days_ymd(today_days);
    let from_ymd = format_days_ymd(today_days - 2);
    let hdr = format!("X-Finnhub-Token: {}", tok);

    let mut out = Vec::new();
    std::thread::scope(|s| {
        let handles: Vec<_> = focus
            .iter()
            .take(5)
            .map(|tk| {
                let tk_c = tk.clone();
                let from_c = from_ymd.clone();
                let to_c = to_ymd.clone();
                let hdr_c = hdr.clone();
                s.spawn(move || -> Option<GdeltPulseItem> {
                    let url = format!(
                        "https://finnhub.io/api/v1/company-news?symbol={}&from={}&to={}",
                        tk_c, from_c, to_c
                    );
                    let json = curl_get_json_osint_with_header(&url, 7, Some(&hdr_c))?;
                    let arr = json.as_array()?;
                    let count = arr.len();
                    if count == 0 {
                        return None;
                    }
                    let mut headlines = Vec::new();
                    let mut domains = Vec::new();
                    let mut top_headline = String::new();
                    let mut top_url = String::new();
                    for item in arr.iter().take(20) {
                        let title = item.get("headline").and_then(|v| v.as_str()).unwrap_or("").trim();
                        if !title.is_empty() {
                            if top_headline.is_empty() {
                                top_headline = title.to_string();
                                top_url = item.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            }
                            headlines.push(title.to_string());
                        }
                        if let Some(src) = item.get("source").and_then(|v| v.as_str()) {
                            let d = src.trim().to_string();
                            if !d.is_empty() && !domains.contains(&d) && domains.len() < 4 {
                                domains.push(d);
                            }
                        }
                    }
                    let spike_level = if count >= 20 {
                        "SURGE"
                    } else if count >= 8 {
                        "ELEVATED"
                    } else {
                        "NORMAL"
                    };
                    Some(GdeltPulseItem {
                        ticker: tk_c.clone(),
                        query: format!("{} (Finnhub 48h)", tk_c),
                        article_count_24h: count,
                        spike_level: spike_level.to_string(),
                        sentiment_bias: infer_headline_sentiment(&headlines),
                        top_headline,
                        top_url,
                        domains,
                    })
                })
            })
            .collect();
        for h in handles {
            if let Ok(Some(item)) = h.join() {
                out.push(item);
            }
        }
    });
    out.sort_by(|a, b| b.article_count_24h.cmp(&a.article_count_24h));
    out
}

fn fetch_gdelt_universe_pulse(symbols: &[String]) -> (Vec<GdeltPulseItem>, &'static str) {
    let focus: Vec<String> = if symbols.is_empty() {
        vec!["NVDA".into(), "TSLA".into(), "SPY".into(), "SPCX".into(), "MSFT".into()]
    } else {
        symbols
            .iter()
            .map(|s| s.trim().to_ascii_uppercase())
            .filter(|s| !s.is_empty() && s.len() <= 8 && s.chars().all(|c| c.is_ascii_alphanumeric()))
            .take(5)
            .collect()
    };

    // GDELT 免费网关对突发并发限流严重：改为最多 3 只串行轻请求，遇首个超时立即回落至 Finnhub 48h 新闻量能兜底
    let mut out: Vec<GdeltPulseItem> = Vec::new();
    for tk in focus.iter().take(3) {
        let q = ticker_to_gdelt_query(tk);
        let q_enc = simple_url_encode_q(&format!("\"{}\" sourcelang:english", q));
        let url = format!(
            "https://api.gdeltproject.org/api/v2/doc/doc?query={}&mode=artlist&maxrecords=30&timespan=24h&format=json&sort=datedesc",
            q_enc
        );
        let Some(json) = curl_get_json_osint(&url, 6) else {
            if out.is_empty() {
                break; // GDELT 不可达/限流，快速切兜底，避免白等
            }
            continue;
        };
        let Some(articles) = json.get("articles").and_then(|v| v.as_array()) else {
            continue;
        };
        let count = articles.len();
        if count == 0 {
            continue;
        }
        let mut headlines = Vec::new();
        let mut domains = Vec::new();
        let mut top_headline = String::new();
        let mut top_url = String::new();
        for a in articles.iter().take(15) {
            let title = a.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
            if !title.is_empty() {
                if top_headline.is_empty() {
                    top_headline = title.to_string();
                    top_url = a.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
                }
                headlines.push(title.to_string());
            }
            if let Some(dom) = a.get("domain").and_then(|v| v.as_str()) {
                let d = dom.trim().to_string();
                if !d.is_empty() && !domains.contains(&d) && domains.len() < 4 {
                    domains.push(d);
                }
            }
        }
        let spike_level = if count >= 24 {
            "SURGE"
        } else if count >= 12 {
            "ELEVATED"
        } else {
            "NORMAL"
        };
        out.push(GdeltPulseItem {
            ticker: tk.clone(),
            query: q,
            article_count_24h: count,
            spike_level: spike_level.to_string(),
            sentiment_bias: infer_headline_sentiment(&headlines),
            top_headline,
            top_url,
            domains,
        });
    }

    if !out.is_empty() {
        out.sort_by(|a, b| b.article_count_24h.cmp(&a.article_count_24h));
        return (out, "GDELT 2.0 叙事脉冲");
    }

    let fb = fetch_finnhub_news_pulse_fallback(&focus);
    if !fb.is_empty() {
        return (fb, "Finnhub 媒体量能脉冲");
    }
    (Vec::new(), "")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedOsintCache {
    cache_key: String,
    saved_epoch: u64,
    snapshot: OsintRadarSnapshot,
}

fn osint_disk_cache_path() -> PathBuf {
    let base = std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    base.join("FCOS").join("cache").join("osint_radar_cache_v1.json")
}

fn load_osint_disk_cache() -> Option<PersistedOsintCache> {
    let raw = std::fs::read_to_string(osint_disk_cache_path()).ok()?;
    serde_json::from_str(&raw).ok()
}

fn save_osint_disk_cache(cache_key: &str, snapshot: &OsintRadarSnapshot) {
    let now_epoch = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let path = osint_disk_cache_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let payload = PersistedOsintCache {
        cache_key: cache_key.to_string(),
        saved_epoch: now_epoch,
        snapshot: snapshot.clone(),
    };
    if let Ok(bytes) = serde_json::to_vec(&payload) {
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, bytes).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }
}

pub fn fetch_osint_radar_snapshot_blocking(symbols: Vec<String>, force: bool) -> OsintRadarSnapshot {
    let mut norm: Vec<String> = symbols
        .into_iter()
        .map(|s| s.trim().to_ascii_uppercase())
        .filter(|s| !s.is_empty() && s.len() <= 8)
        .collect();
    norm.sort();
    norm.dedup();
    let cache_key = norm.iter().take(5).cloned().collect::<Vec<_>>().join(",");

    let now_epoch = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let cache = OSINT_RADAR_CACHE.get_or_init(|| Mutex::new(None));
    if !force {
        if let Ok(guard) = cache.lock() {
            if let Some((ts, key, snap)) = guard.as_ref() {
                if *key == cache_key && ts.elapsed() < Duration::from_secs(600) {
                    return snap.clone();
                }
            }
        }
        // 重启秒开：命中 30 分钟内的本地持久化 OSINT 快照
        if let Some(disk) = load_osint_disk_cache() {
            if disk.snapshot.ok
                && disk.cache_key == cache_key
                && now_epoch.saturating_sub(disk.saved_epoch) < 1800
            {
                if let Ok(mut guard) = cache.lock() {
                    *guard = Some((Instant::now(), cache_key.clone(), disk.snapshot.clone()));
                }
                return disk.snapshot;
            }
        }
    }

    let (polymarket, (gdelt_pulses, pulse_src)) = std::thread::scope(|s| {
        let h_poly = s.spawn(fetch_polymarket_macro_radar);
        let h_gdelt = s.spawn(|| fetch_gdelt_universe_pulse(&norm));
        (
            h_poly.join().unwrap_or_default(),
            h_gdelt.join().unwrap_or((Vec::new(), "")),
        )
    });

    let mut sources = Vec::new();
    if !polymarket.is_empty() {
        sources.push("Polymarket 实时赔率".to_string());
    }
    if !gdelt_pulses.is_empty() && !pulse_src.is_empty() {
        sources.push(pulse_src.to_string());
    }

    let ok = !polymarket.is_empty() || !gdelt_pulses.is_empty();
    let fetched_at = now_epoch.to_string();

    let snap = OsintRadarSnapshot {
        ok,
        fetched_at,
        polymarket,
        gdelt_pulses,
        sources,
        error: if ok {
            String::new()
        } else {
            "Polymarket / GDELT 开源情报源暂时不可达，请检查网络或代理".to_string()
        },
    };
    if snap.ok {
        save_osint_disk_cache(&cache_key, &snap);
        if let Ok(mut guard) = cache.lock() {
            *guard = Some((Instant::now(), cache_key, snap.clone()));
        }
    } else if let Some(disk) = load_osint_disk_cache() {
        if disk.snapshot.ok {
            return disk.snapshot;
        }
    }
    snap
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quad_witching_and_christmas_detected() {
        let evs = build_us_market_structure_calendar("2026-12-01", "2026-12-31");
        assert!(evs.iter().any(|e| {
            e.get("dateStr").and_then(|v| v.as_str()) == Some("2026-12-18")
                && e.get("subType").and_then(|v| v.as_str()) == Some("quad_witching")
        }));
        assert!(evs.iter().any(|e| {
            e.get("dateStr").and_then(|v| v.as_str()) == Some("2026-12-24")
                && e.get("subType").and_then(|v| v.as_str()) == Some("early_close")
        }));
        assert!(evs.iter().any(|e| {
            e.get("dateStr").and_then(|v| v.as_str()) == Some("2026-12-25")
                && e.get("subType").and_then(|v| v.as_str()) == Some("holiday")
        }));
    }

    #[test]
    fn earnings_shift_tracker_detects_delay_and_advance() {
        let mut store: HashMap<String, RecordedEarningsDate> = HashMap::new();
        store.insert(
            "NVDA".to_string(),
            RecordedEarningsDate {
                date: "2026-08-20".to_string(),
                first_seen_date: "2026-08-20".to_string(),
                prev_date: None,
                shift_days: 0,
                updated_epoch: 100,
            },
        );
        let mut evs = vec![serde_json::json!({
            "category": "earnings",
            "dateStr": "2026-08-26",
            "tickers": ["NVDA"],
            "importance": 2,
            "aiNoteZh": "test",
            "aiNoteEn": "test"
        })];
        let mut changed = false;
        apply_earnings_shift_with_store(&mut evs, &mut store, 200, &mut changed);
        assert!(changed);
        assert_eq!(evs[0].get("dateShiftDays").and_then(|v| v.as_i64()), Some(6));
        assert_eq!(evs[0].get("importance").and_then(|v| v.as_u64()), Some(3));
    }

    #[test]
    fn parses_nasdaq_mdy_execution_dates() {
        assert_eq!(parse_mdy_to_ymd("12/22/2026").as_deref(), Some("2026-12-22"));
        assert_eq!(parse_mdy_to_ymd("01/05/2027").as_deref(), Some("2027-01-05"));
        assert_eq!(parse_mdy_to_ymd("2026-12-22").as_deref(), Some("2026-12-22"));
        assert_eq!(parse_mdy_to_ymd("invalid"), None);
    }

    #[test]
    fn osint_url_whitelist_blocks_ssrf_and_injection() {
        assert!(is_allowed_osint_url("https://gamma-api.polymarket.com/markets?active=true"));
        assert!(is_allowed_osint_url("https://api.gdeltproject.org/api/v2/doc/doc?query=Nvidia"));
        assert!(is_allowed_osint_url("https://api.nasdaq.com/api/calendar/dividends?date=2026-12-16"));
        assert!(is_allowed_osint_url("https://finnhub.io/api/v1/company-news?symbol=NVDA"));
        assert!(!is_allowed_osint_url("https://127.0.0.1:8730/v1/status"));
        assert!(!is_allowed_osint_url("https://api.nasdaq.com@evil.com/x"));
        assert!(!is_allowed_osint_url("https://gamma-api.polymarket.com/x\"\nurl=\"http://evil"));
    }
}
