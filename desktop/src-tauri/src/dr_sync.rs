//! FCOS × QTS 统一内嵌数据中心、无凭据迁移包与第三方容灾（Obsidian / Notion）原生 Rust 引擎。
//!
//! 安全边界（零新增 Cargo 依赖）：
//! 1. 数据目录固定落于 `%LOCALAPPDATA%\FCOS-Data`（与程序安装目录物理隔离，升级软件零影响）；
//! 2. 迁移包强制黑名单过滤（严禁包含任何 DPAPI 密钥、API Key、Notion Token、QTS `api.db`、`.env`）；
//! 3. Notion Token 绝不通过命令行参数传递，统一经 `curl.exe --config -` 标准输入传入，防进程列表泄露；
//! 4. 所有写入 Obsidian Markdown 与 Notion 云端的正文均经过本地敏感凭据模式脱敏。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{OnceLock, RwLock};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

static NOTION_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

fn sha256_bytes_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = data.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[4 * i],
                chunk[4 * i + 1],
                chunk[4 * i + 2],
                chunk[4 * i + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }
    let mut out = String::with_capacity(64);
    for v in h {
        out.push_str(&format!("{v:08x}"));
    }
    out
}

fn sha256_file_hex(path: &Path) -> Option<String> {
    fs::read(path).ok().map(|b| sha256_bytes_hex(&b))
}

fn is_valid_sqlite_file(path: &Path) -> bool {
    let Ok(mut fh) = fs::File::open(path) else {
        return false;
    };
    let mut hdr = [0u8; 16];
    if fh.read_exact(&mut hdr).is_err() {
        return false;
    }
    &hdr == b"SQLite format 3\0"
}

fn precheck_zip_archive_safe(zip_file: &Path) -> Result<(), String> {
    // 解压前通过 .NET ZipFile 只读预检：严防 Zip Slip（../ 绝对路径）、Zip Bomb 与敏感凭据条目
    let ps_script = r#"
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [System.IO.Compression.ZipFile]::OpenRead($env:FCOS_IN_ZIP)
try {
    if ($z.Entries.Count -gt 500) { Write-Error "ZIP_TOO_MANY_ENTRIES"; exit 2 }
    [int64]$total = 0
    foreach ($e in $z.Entries) {
        $n = $e.FullName -replace '\\','/'
        if ($n.StartsWith('/') -or $n -match '^[A-Za-z]:' -or ($n -split '/' -contains '..')) {
            Write-Error "ZIP_SLIP:$n"; exit 3
        }
        $total += [int64]$e.Length
        if ($total -gt 536870912) { Write-Error "ZIP_BOMB"; exit 4 }
        Write-Output $n
    }
} finally { $z.Dispose() }
"#;
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", ps_script])
        .env("FCOS_IN_ZIP", zip_file)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd
        .output()
        .map_err(|e| format!("预检压缩包失败: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!("安全拦截：迁移包未通过 Zip Slip / Zip Bomb 预检（{err}）"));
    }
    let names = String::from_utf8_lossy(&out.stdout);
    for line in names.lines() {
        let entry = line.trim();
        if entry.is_empty() || entry.ends_with('/') {
            continue;
        }
        if entry != "manifest.json" && is_forbidden_credential_rel(entry) {
            return Err(format!("安全拦截：迁移包包含禁止携带的凭据条目 {entry}"));
        }
    }
    Ok(())
}

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const NOTION_API_BASE: &str = "https://api.notion.com/v1";
const NOTION_API_VERSION: &str = "2022-06-28";

pub fn unified_data_root() -> PathBuf {
    if let Ok(custom) = std::env::var("FCOS_DATA_DIR") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom.trim());
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            return PathBuf::from(local).join("FCOS-Data");
        }
    }
    if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        if !home.trim().is_empty() {
            return PathBuf::from(home).join(".fcos-data");
        }
    }
    PathBuf::from(".").join("FCOS-Data")
}

fn bridge_root_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("FCOS_BRIDGE_DIR") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom.trim());
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            return PathBuf::from(local).join("FCOS-QTS-Bridge");
        }
    }
    PathBuf::from(".").join("FCOS-QTS-Bridge")
}

fn discover_qts_meta_roots() -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut candidates = Vec::new();
    if let Ok(home) = std::env::var("USERPROFILE") {
        if !home.trim().is_empty() {
            let qts_repo = PathBuf::from(&home).join("Desktop").join("量化自动交易系统");
            // 优先匹配 QTS processes.toml 真实数据根目录 data/
            candidates.push(qts_repo.join("data"));
            candidates.push(qts_repo.join("runtime"));
            candidates.push(qts_repo.join("meta"));
            candidates.push(qts_repo.join("var"));
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            candidates.push(PathBuf::from(&local).join("QTS"));
            candidates.push(PathBuf::from(&local).join("QuantTradingSystem"));
        }
    }
    for c in candidates {
        if c.is_dir() && !out.contains(&c) {
            out.push(c);
        }
    }
    out
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn now_iso_utc() -> String {
    // 简明 UTC 时间戳（无需 chrono crate）
    let secs = now_unix_secs() as i64;
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    let h = rem / 3600;
    let m = (rem % 3600) / 60;
    let s = rem % 60;
    // Howard Hinnant civil_from_days
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let yr = if mo <= 2 { y + 1 } else { y };
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z", yr, mo, d, h, m, s)
}

pub fn redact_secrets_in_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    let prefixes = ["sk-ant-", "sk-", "ntn_", "secret_", "Bearer "];
    while !rest.is_empty() {
        let mut earliest: Option<(usize, &str)> = None;
        for p in prefixes {
            if let Some(idx) = rest.find(p) {
                match earliest {
                    None => earliest = Some((idx, p)),
                    Some((eidx, _)) if idx < eidx => earliest = Some((idx, p)),
                    _ => {}
                }
            }
        }
        if let Some((idx, pref)) = earliest {
            out.push_str(&rest[..idx]);
            let after = &rest[idx + pref.len()..];
            let tok_len = after
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-' || *c == '.')
                .map(|c| c.len_utf8())
                .sum::<usize>();
            if tok_len >= 12 {
                out.push_str("[REDACTED_SECRET]");
                rest = &after[tok_len..];
            } else {
                out.push_str(pref);
                rest = after;
            }
        } else {
            out.push_str(rest);
            break;
        }
    }
    out
}

fn is_forbidden_credential_rel(rel: &str) -> bool {
    let low = rel.replace('\\', "/").trim().to_lowercase();
    if low.is_empty() {
        return true;
    }
    let patterns = [
        ".env",
        "secret",
        "dpapi",
        "vault.bin",
        "api.db",
        "token",
        "credential",
        ".key",
        ".pem",
        ".pfx",
        ".p12",
    ];
    patterns.iter().any(|p| low.contains(p))
}

fn atomic_write_bytes(path: &Path, data: &[u8]) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err("安全拦截：拒绝覆盖符号链接目标文件".to_string());
        }
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
        if let Ok(pmeta) = fs::symlink_metadata(parent) {
            if pmeta.file_type().is_symlink() {
                return Err("安全拦截：拒绝向符号链接目录写入文件".to_string());
            }
        }
    }
    let tmp = path.with_extension(format!(
        "{}.tmp",
        path.extension().and_then(|s| s.to_str()).unwrap_or("dat")
    ));
    if let Ok(tmeta) = fs::symlink_metadata(&tmp) {
        if tmeta.file_type().is_symlink() {
            return Err("安全拦截：临时目标路径为符号链接".to_string());
        }
    }
    let mut fh = fs::File::create(&tmp).map_err(|e| format!("创建临时文件失败: {e}"))?;
    fh.write_all(data).map_err(|e| format!("写入失败: {e}"))?;
    let _ = fh.sync_all();
    drop(fh);
    fs::rename(&tmp, path).map_err(|e| format!("原子落盘失败: {e}"))
}

fn validate_local_migration_path(raw: &str, must_exist: bool) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("迁移路径不能为空".to_string());
    }
    let norm = trimmed.replace('/', "\\");
    let low = norm.to_lowercase();
    if norm.starts_with("\\\\") || norm.starts_with("//") {
        return Err("安全拦截：禁止使用网络共享 UNC 路径（\\\\host\\share）进行迁移导入导出".to_string());
    }
    if norm.contains("..")
        || low.contains("\\windows\\")
        || low.ends_with("\\windows")
        || low.contains("\\program files")
        || low.contains("\\secrets")
        || (low.len() <= 3 && low.ends_with(":\\"))
    {
        return Err("安全拦截：禁止在系统目录、盘符根目录、密钥目录或含 .. 的路径读写迁移包".to_string());
    }
    let pb = PathBuf::from(trimmed);
    if must_exist {
        let meta = fs::symlink_metadata(&pb).map_err(|_| "找不到指定的迁移包 .zip 文件".to_string())?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err("安全拦截：迁移包必须为本地普通 .zip 文件，禁止符号链接".to_string());
        }
    }
    Ok(pb)
}

fn safe_slug(raw: &str, fallback: &str) -> String {
    let mut s: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    while s.contains("__") {
        s = s.replace("__", "_");
    }
    let trimmed = s.trim_matches(['_', '-']);
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.chars().take(64).collect()
    }
}

fn yaml_quote(s: &str) -> String {
    let clean = redact_secrets_in_text(s)
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\r', " ")
        .replace('\n', " ");
    format!("\"{}\"", clean.trim())
}

fn count_lines_in_file(path: &Path) -> usize {
    fs::read_to_string(path)
        .map(|s| s.lines().filter(|l| !l.trim().is_empty()).count())
        .unwrap_or(0)
}

fn collect_qts_business_dbs() -> Vec<(String, PathBuf)> {
    let allowed_dbs = [
        "ledger.db",
        "ledger.sqlite",
        "ledger.sqlite3",
        "meta.db",
        "alerts.db",
        "watchlist.db",
        "trading_list.db",
        "experiments.db",
        "strategies.db",
        "approvals.db",
        "factors.db",
        "quant_store.db",
    ];
    let mut seen_rels = HashSet::new();
    let mut found = Vec::new();
    for root in discover_qts_meta_roots() {
        let mut stack = vec![root.clone()];
        while let Some(dir) = stack.pop() {
            if let Ok(entries) = fs::read_dir(&dir) {
                for ent in entries.flatten() {
                    let p = ent.path();
                    if p.is_dir() {
                        let name = p
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or("")
                            .to_lowercase();
                        if name != ".git"
                            && name != "node_modules"
                            && name != ".venv"
                            && name != "lake"
                            && name != "run"
                        {
                            stack.push(p);
                        }
                    } else if p.is_file() {
                        let fname = p
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or("")
                            .to_lowercase();
                        let Ok(rel_p) = p.strip_prefix(&root) else {
                            continue;
                        };
                        let rel_str = rel_p.to_string_lossy().replace('\\', "/");
                        if is_forbidden_credential_rel(&rel_str) {
                            continue;
                        }
                        let in_gates = rel_str
                            .split('/')
                            .any(|seg| seg.eq_ignore_ascii_case("gates"));
                        let keep = allowed_dbs.contains(&fname.as_str())
                            || fname == "market_sync.json"
                            || in_gates;
                        if keep && seen_rels.insert(rel_str.to_lowercase()) {
                            found.push((rel_str, p));
                        }
                    }
                }
            }
        }
    }
    found
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiTerminalTurnInput {
    pub turn_id: String,
    #[serde(default = "default_session_id")]
    pub session_id: String,
    #[serde(default = "default_source")]
    pub source: String,
    pub role: String,
    #[serde(default)]
    pub engine: String,
    pub content: String,
    #[serde(default)]
    pub actions: Vec<String>,
    #[serde(default)]
    pub created_at_utc: String,
}

fn default_session_id() -> String {
    "default".to_string()
}

fn default_source() -> String {
    "cockpit".to_string()
}

#[derive(Debug, Clone, Serialize)]
pub struct DataCenterInfo {
    pub ok: bool,
    pub data_root: String,
    pub db_backend: String,
    pub fcos_core_sqlite_exists: bool,
    pub fcos_core_sqlite_bytes: u64,
    pub ai_turns_persisted: usize,
    pub qts_dbs_found: Vec<String>,
    pub bridge_outbox_files: usize,
    pub default_obsidian_dr_dir: String,
    pub upgrade_isolated: bool,
}

#[tauri::command]
pub fn data_center_get_info() -> DataCenterInfo {
    let root = unified_data_root();
    let _ = fs::create_dir_all(&root);
    let core_db = root.join("fcos_core.sqlite");
    let core_meta = fs::metadata(&core_db).ok();
    let ai_log = root.join("ai_terminal").join("conversations.jsonl");
    let qts_dbs: Vec<String> = collect_qts_business_dbs()
        .into_iter()
        .map(|(n, _)| n)
        .collect();
    let outbox_dir = bridge_root_dir().join("outbox");
    let bridge_files = fs::read_dir(&outbox_dir)
        .map(|rd| {
            rd.flatten()
                .filter(|e| {
                    e.path()
                        .extension()
                        .and_then(|s| s.to_str())
                        .map(|s| s.eq_ignore_ascii_case("jsonl"))
                        .unwrap_or(false)
                })
                .count()
        })
        .unwrap_or(0);
    let backend = std::env::var("FCOS_DB_BACKEND")
        .ok()
        .filter(|s| s.eq_ignore_ascii_case("postgresql"))
        .map(|_| "postgresql".to_string())
        .unwrap_or_else(|| "sqlite".to_string());
    DataCenterInfo {
        ok: true,
        data_root: root.to_string_lossy().to_string(),
        db_backend: backend,
        fcos_core_sqlite_exists: core_meta.is_some(),
        fcos_core_sqlite_bytes: core_meta.map(|m| m.len()).unwrap_or(0),
        ai_turns_persisted: count_lines_in_file(&ai_log),
        qts_dbs_found: qts_dbs,
        bridge_outbox_files: bridge_files,
        default_obsidian_dr_dir: root
            .join("obsidian_dr_vault")
            .to_string_lossy()
            .to_string(),
        upgrade_isolated: true,
    }
}

#[tauri::command]
pub fn ai_log_append_turn(turn: AiTerminalTurnInput) -> Result<usize, String> {
    let root = unified_data_root().join("ai_terminal");
    fs::create_dir_all(&root).map_err(|e| format!("创建 AI 会话目录失败: {e}"))?;
    let log_file = root.join("conversations.jsonl");

    // 幂等去重：检查末尾是否存在同 turn_id
    if let Ok(existing) = fs::read_to_string(&log_file) {
        for line in existing.lines().rev().take(80) {
            if let Ok(v) = serde_json::from_str::<Value>(line) {
                if v.get("turn_id").and_then(|x| x.as_str()) == Some(turn.turn_id.as_str()) {
                    return Ok(existing.lines().filter(|l| !l.trim().is_empty()).count());
                }
            }
        }
    }

    let created = if turn.created_at_utc.trim().is_empty() {
        now_iso_utc()
    } else {
        turn.created_at_utc.clone()
    };
    let sanitized = AiTerminalTurnInput {
        turn_id: turn.turn_id,
        session_id: turn.session_id,
        source: turn.source,
        role: turn.role,
        engine: turn.engine,
        content: redact_secrets_in_text(&turn.content),
        actions: turn
            .actions
            .iter()
            .map(|a| redact_secrets_in_text(a))
            .collect(),
        created_at_utc: created,
    };
    let line = serde_json::to_string(&sanitized).map_err(|e| e.to_string())?;
    let mut fh = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_file)
        .map_err(|e| format!("打开 AI 对话日志失败: {e}"))?;
    writeln!(fh, "{line}").map_err(|e| format!("追加 AI 对话失败: {e}"))?;
    let _ = fh.sync_all();
    Ok(count_lines_in_file(&log_file))
}

#[tauri::command]
pub fn ai_log_load_history(limit: Option<usize>) -> Vec<AiTerminalTurnInput> {
    let max_n = limit.unwrap_or(200).clamp(1, 5000);
    let log_file = unified_data_root()
        .join("ai_terminal")
        .join("conversations.jsonl");
    let Ok(raw) = fs::read_to_string(&log_file) else {
        return Vec::new();
    };
    let mut all: Vec<AiTerminalTurnInput> = raw
        .lines()
        .filter_map(|l| serde_json::from_str::<AiTerminalTurnInput>(l).ok())
        .collect();
    if all.len() > max_n {
        all = all.split_off(all.len() - max_n);
    }
    all
}

#[derive(Debug, Clone, Serialize)]
pub struct NativeMigrationResult {
    pub ok: bool,
    pub bundle_path: String,
    pub bundle_bytes: u64,
    pub files_included: usize,
    pub ai_turns_included: usize,
    pub qts_dbs_included: usize,
    pub bridge_files_included: usize,
    pub credentials_excluded: bool,
    pub workspace_snapshot_json: String,
    pub message: String,
    pub error: String,
}

#[tauri::command]
pub fn migration_export_bundle_native(
    workspace_snapshot_json: Option<String>,
    output_path: Option<String>,
) -> NativeMigrationResult {
    let root = unified_data_root();
    let migrations_dir = root.join("migrations");
    if let Err(e) = fs::create_dir_all(&migrations_dir) {
        return NativeMigrationResult {
            ok: false,
            bundle_path: String::new(),
            bundle_bytes: 0,
            files_included: 0,
            ai_turns_included: 0,
            qts_dbs_included: 0,
            bridge_files_included: 0,
            credentials_excluded: true,
            workspace_snapshot_json: String::new(),
            message: String::new(),
            error: format!("创建迁移输出目录失败: {e}"),
        };
    }

    let stamp = now_iso_utc()
        .replace(['-', ':'], "")
        .replace('T', "_")
        .replace('Z', "");
    let target_zip = match output_path
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        Some(raw) => {
            let mut pb = match validate_local_migration_path(&raw, false) {
                Ok(p) => p,
                Err(err) => {
                    return NativeMigrationResult {
                        ok: false,
                        bundle_path: raw,
                        bundle_bytes: 0,
                        files_included: 0,
                        ai_turns_included: 0,
                        qts_dbs_included: 0,
                        bridge_files_included: 0,
                        credentials_excluded: true,
                        workspace_snapshot_json: String::new(),
                        message: String::new(),
                        error: err,
                    };
                }
            };
            if pb
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| !e.eq_ignore_ascii_case("zip"))
                .unwrap_or(true)
            {
                pb.set_extension("zip");
            }
            pb
        }
        None => migrations_dir.join(format!("fcos-migration-{stamp}.zip")),
    };

    let stage = migrations_dir.join(format!(".stage_{}", now_unix_secs()));
    let _ = fs::remove_dir_all(&stage);
    if let Err(e) = fs::create_dir_all(&stage) {
        return NativeMigrationResult {
            ok: false,
            bundle_path: String::new(),
            bundle_bytes: 0,
            files_included: 0,
            ai_turns_included: 0,
            qts_dbs_included: 0,
            bridge_files_included: 0,
            credentials_excluded: true,
            workspace_snapshot_json: String::new(),
            message: String::new(),
            error: format!("创建暂存目录失败: {e}"),
        };
    }

    let mut files_included = 0usize;
    let mut ai_turns = 0usize;
    let mut qts_dbs = 0usize;
    let mut bridge_files = 0usize;

    // 1. FCOS 内嵌 SQLite 主库（若存在）
    let core_db = root.join("fcos_core.sqlite");
    if core_db.is_file() {
        let dst = stage.join("fcos_core").join("fcos_core.sqlite");
        if let Some(p) = dst.parent() {
            let _ = fs::create_dir_all(p);
        }
        if fs::copy(&core_db, &dst).is_ok() {
            files_included += 1;
        }
    }

    // 2. AI 终端全量对话日志 + SQLite
    let ai_jsonl = root.join("ai_terminal").join("conversations.jsonl");
    if ai_jsonl.is_file() {
        ai_turns = count_lines_in_file(&ai_jsonl);
        let dst = stage.join("ai_terminal").join("conversations.jsonl");
        if let Some(p) = dst.parent() {
            let _ = fs::create_dir_all(p);
        }
        if fs::copy(&ai_jsonl, &dst).is_ok() {
            files_included += 1;
        }
    }
    let ai_sqlite = root.join("ai_terminal.sqlite");
    if ai_sqlite.is_file() {
        let dst = stage.join("ai_terminal").join("ai_terminal.sqlite");
        if let Some(p) = dst.parent() {
            let _ = fs::create_dir_all(p);
        }
        if fs::copy(&ai_sqlite, &dst).is_ok() {
            files_included += 1;
        }
    }

    // 3. QTS 业务内嵌 SQLite（严格排除 api.db 等敏感凭据库）
    for (fname, src) in collect_qts_business_dbs() {
        if is_forbidden_credential_rel(&fname) {
            continue;
        }
        let dst = stage.join("qts_embedded").join(&fname);
        if let Some(p) = dst.parent() {
            let _ = fs::create_dir_all(p);
        }
        if fs::copy(&src, &dst).is_ok() {
            qts_dbs += 1;
            files_included += 1;
        }
    }

    // 4. FCOS-QTS 桥接 Outbox 历史信封
    let outbox_dir = bridge_root_dir().join("outbox");
    if let Ok(rd) = fs::read_dir(&outbox_dir) {
        for ent in rd.flatten() {
            let p = ent.path();
            if p.is_file()
                && p.extension()
                    .and_then(|s| s.to_str())
                    .map(|s| s.eq_ignore_ascii_case("jsonl"))
                    .unwrap_or(false)
            {
                let dst = stage.join("bridge_outbox").join(ent.file_name());
                if let Some(par) = dst.parent() {
                    let _ = fs::create_dir_all(par);
                }
                if fs::copy(&p, &dst).is_ok() {
                    bridge_files += 1;
                    files_included += 1;
                }
            }
        }
    }

    // 5. 桌面端工作区非敏感快照（强制二次脱敏）
    if let Some(ws_raw) = workspace_snapshot_json.filter(|s| !s.trim().is_empty()) {
        let safe_ws = redact_secrets_in_text(&ws_raw);
        let dst = stage
            .join("desktop_workspace")
            .join("workspace_snapshot.json");
        if atomic_write_bytes(&dst, safe_ws.as_bytes()).is_ok() {
            files_included += 1;
        }
    }

    // 6. 计算暂存区逐文件 SHA-256 并写入 manifest.json（声明 credentials_excluded = true）
    let mut file_hashes: HashMap<String, String> = HashMap::new();
    let mut hash_stack = vec![stage.clone()];
    while let Some(dir) = hash_stack.pop() {
        if let Ok(rd) = fs::read_dir(&dir) {
            for ent in rd.flatten() {
                let p = ent.path();
                if p.is_dir() {
                    hash_stack.push(p);
                } else if p.is_file() {
                    if let Ok(rel) = p.strip_prefix(&stage) {
                        let rel_s = rel.to_string_lossy().replace('\\', "/");
                        if rel_s != "manifest.json" {
                            if let Some(h) = sha256_file_hex(&p) {
                                file_hashes.insert(rel_s, h);
                            }
                        }
                    }
                }
            }
        }
    }
    let manifest = json!({
        "schema_version": "2.0",
        "app_version": "0.2.0",
        "created_at_utc": now_iso_utc(),
        "credentials_excluded": true,
        "files_included": files_included,
        "ai_turns_count": ai_turns,
        "qts_dbs_count": qts_dbs,
        "bridge_files_count": bridge_files,
        "file_hashes": file_hashes,
        "new_device_notice": "本迁移包严禁包含任何 API Key、Notion Token、DPAPI 密钥或券商凭据；换机恢复后需重新录入。"
    });
    let _ = atomic_write_bytes(
        &stage.join("manifest.json"),
        serde_json::to_string_pretty(&manifest)
            .unwrap_or_default()
            .as_bytes(),
    );

    if let Some(par) = target_zip.parent() {
        let _ = fs::create_dir_all(par);
    }
    let _ = fs::remove_file(&target_zip);

    let mut cmd = Command::new("powershell");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Compress-Archive -Path (Join-Path $env:FCOS_STAGE_DIR '*') -DestinationPath $env:FCOS_OUT_ZIP -Force",
    ])
    .env("FCOS_STAGE_DIR", &stage)
    .env("FCOS_OUT_ZIP", &target_zip)
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let zip_ok = cmd
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    let _ = fs::remove_dir_all(&stage);

    if !zip_ok || !target_zip.is_file() {
        return NativeMigrationResult {
            ok: false,
            bundle_path: target_zip.to_string_lossy().to_string(),
            bundle_bytes: 0,
            files_included,
            ai_turns_included: ai_turns,
            qts_dbs_included: qts_dbs,
            bridge_files_included: bridge_files,
            credentials_excluded: true,
            workspace_snapshot_json: String::new(),
            message: String::new(),
            error: "压缩生成迁移包失败，请检查目标目录写入权限".to_string(),
        };
    }

    let bytes = fs::metadata(&target_zip).map(|m| m.len()).unwrap_or(0);
    NativeMigrationResult {
        ok: true,
        bundle_path: target_zip.to_string_lossy().to_string(),
        bundle_bytes: bytes,
        files_included,
        ai_turns_included: ai_turns,
        qts_dbs_included: qts_dbs,
        bridge_files_included: bridge_files,
        credentials_excluded: true,
        workspace_snapshot_json: String::new(),
        message: format!(
            "已导出无凭据全量迁移包（含 {files_included} 个文件 / {ai_turns} 条 AI 对话 / {qts_dbs} 个 QTS 业务库）"
        ),
        error: String::new(),
    }
}

#[tauri::command]
pub fn migration_import_bundle_native(bundle_path: String) -> NativeMigrationResult {
    let zip_file = match validate_local_migration_path(&bundle_path, true) {
        Ok(p) => p,
        Err(err) => {
            return NativeMigrationResult {
                ok: false,
                bundle_path,
                bundle_bytes: 0,
                files_included: 0,
                ai_turns_included: 0,
                qts_dbs_included: 0,
                bridge_files_included: 0,
                credentials_excluded: true,
                workspace_snapshot_json: String::new(),
                message: String::new(),
                error: err,
            };
        }
    };

    // 解压前强制执行 Zip Slip / Zip Bomb / 敏感凭据条目预检
    if let Err(err) = precheck_zip_archive_safe(&zip_file) {
        return NativeMigrationResult {
            ok: false,
            bundle_path,
            bundle_bytes: 0,
            files_included: 0,
            ai_turns_included: 0,
            qts_dbs_included: 0,
            bridge_files_included: 0,
            credentials_excluded: true,
            workspace_snapshot_json: String::new(),
            message: String::new(),
            error: err,
        };
    }

    let root = unified_data_root();
    let stage = root
        .join("migrations")
        .join(format!(
            ".import_{}_{}",
            std::process::id(),
            NOTION_TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
    let _ = fs::remove_dir_all(&stage);
    let _ = fs::create_dir_all(&stage);

    let mut cmd = Command::new("powershell");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Expand-Archive -LiteralPath $env:FCOS_IN_ZIP -DestinationPath $env:FCOS_STAGE_DIR -Force",
    ])
    .env("FCOS_IN_ZIP", &zip_file)
    .env("FCOS_STAGE_DIR", &stage)
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    if !cmd.status().map(|s| s.success()).unwrap_or(false) {
        let _ = fs::remove_dir_all(&stage);
        return NativeMigrationResult {
            ok: false,
            bundle_path,
            bundle_bytes: 0,
            files_included: 0,
            ai_turns_included: 0,
            qts_dbs_included: 0,
            bridge_files_included: 0,
            credentials_excluded: true,
            workspace_snapshot_json: String::new(),
            message: String::new(),
            error: "解压迁移包失败，文件可能已损坏".to_string(),
        };
    }

    // 校验 manifest.json 与零凭据安全红线
    if !stage.join("manifest.json").is_file() {
        let _ = fs::remove_dir_all(&stage);
        return NativeMigrationResult {
            ok: false,
            bundle_path,
            bundle_bytes: 0,
            files_included: 0,
            ai_turns_included: 0,
            qts_dbs_included: 0,
            bridge_files_included: 0,
            credentials_excluded: true,
            workspace_snapshot_json: String::new(),
            message: String::new(),
            error: "迁移包缺少 manifest.json，拒绝导入".to_string(),
        };
    }

    // 严格扫描解压目录：严禁任何符号链接/重解析点与禁止携带的凭据文件
    let mut forbidden_hit: Option<String> = None;
    let mut symlink_hit: Option<String> = None;
    let mut stack = vec![stage.clone()];
    while let Some(dir) = stack.pop() {
        if let Ok(rd) = fs::read_dir(&dir) {
            for ent in rd.flatten() {
                let p = ent.path();
                if let Ok(md) = fs::symlink_metadata(&p) {
                    if md.file_type().is_symlink() {
                        symlink_hit = Some(
                            p.strip_prefix(&stage)
                                .map(|r| r.to_string_lossy().to_string())
                                .unwrap_or_else(|_| p.to_string_lossy().to_string()),
                        );
                        break;
                    }
                    if md.is_dir() {
                        stack.push(p);
                    } else if let Ok(rel) = p.strip_prefix(&stage) {
                        let rel_s = rel.to_string_lossy().to_string();
                        if rel_s != "manifest.json" && is_forbidden_credential_rel(&rel_s) {
                            forbidden_hit = Some(rel_s);
                            break;
                        }
                    }
                }
            }
        }
        if forbidden_hit.is_some() || symlink_hit.is_some() {
            break;
        }
    }
    if let Some(sym) = symlink_hit {
        let _ = fs::remove_dir_all(&stage);
        return NativeMigrationResult {
            ok: false,
            bundle_path,
            bundle_bytes: 0,
            files_included: 0,
            ai_turns_included: 0,
            qts_dbs_included: 0,
            bridge_files_included: 0,
            credentials_excluded: true,
            workspace_snapshot_json: String::new(),
            message: String::new(),
            error: format!("安全拦截：迁移包包含非法符号链接 {sym}"),
        };
    }
    if let Some(bad) = forbidden_hit {
        let _ = fs::remove_dir_all(&stage);
        return NativeMigrationResult {
            ok: false,
            bundle_path,
            bundle_bytes: 0,
            files_included: 0,
            ai_turns_included: 0,
            qts_dbs_included: 0,
            bridge_files_included: 0,
            credentials_excluded: true,
            workspace_snapshot_json: String::new(),
            message: String::new(),
            error: format!("安全拦截：迁移包包含禁止携带的凭据文件 {bad}"),
        };
    }

    // 若 manifest.json 携带 file_hashes，逐文件强校验路径边界 + SHA-256（防路径穿越/UNC泄露/篡改）
    let canon_stage = fs::canonicalize(&stage).unwrap_or_else(|_| stage.clone());
    if let Ok(m_raw) = fs::read_to_string(stage.join("manifest.json")) {
        if let Ok(m_val) = serde_json::from_str::<Value>(&m_raw) {
            if let Some(hash_map) = m_val.get("file_hashes").and_then(|v| v.as_object()) {
                for (rel_k, exp_v) in hash_map {
                    let Some(exp_hex) = exp_v.as_str() else {
                        continue;
                    };
                    let safe_rel = match validate_safe_manifest_rel_path(rel_k) {
                        Ok(p) => p,
                        Err(err_msg) => {
                            let _ = fs::remove_dir_all(&stage);
                            return NativeMigrationResult {
                                ok: false,
                                bundle_path,
                                bundle_bytes: 0,
                                files_included: 0,
                                ai_turns_included: 0,
                                qts_dbs_included: 0,
                                bridge_files_included: 0,
                                credentials_excluded: true,
                                workspace_snapshot_json: String::new(),
                                message: String::new(),
                                error: format!("安全拦截：{err_msg}"),
                            };
                        }
                    };
                    let fpath = stage.join(&safe_rel);
                    let within_stage = fs::symlink_metadata(&fpath)
                        .map(|md| !md.file_type().is_symlink())
                        .unwrap_or(false)
                        && fs::canonicalize(&fpath)
                            .map(|c| c.starts_with(&canon_stage))
                            .unwrap_or(false);
                    if !within_stage {
                        let _ = fs::remove_dir_all(&stage);
                        return NativeMigrationResult {
                            ok: false,
                            bundle_path,
                            bundle_bytes: 0,
                            files_included: 0,
                            ai_turns_included: 0,
                            qts_dbs_included: 0,
                            bridge_files_included: 0,
                            credentials_excluded: true,
                            workspace_snapshot_json: String::new(),
                            message: String::new(),
                            error: format!("安全拦截：迁移清单条目越界或缺失 {rel_k}"),
                        };
                    }
                    let actual = sha256_file_hex(&fpath).unwrap_or_default();
                    if actual != exp_hex {
                        let _ = fs::remove_dir_all(&stage);
                        return NativeMigrationResult {
                            ok: false,
                            bundle_path,
                            bundle_bytes: 0,
                            files_included: 0,
                            ai_turns_included: 0,
                            qts_dbs_included: 0,
                            bridge_files_included: 0,
                            credentials_excluded: true,
                            workspace_snapshot_json: String::new(),
                            message: String::new(),
                            error: format!("完整性校验失败（SHA-256 不匹配）：{rel_k}"),
                        };
                    }
                }
            }
        }
    }

    let mut restored_files = 0usize;
    let mut ai_turns = 0usize;
    let mut qts_dbs = 0usize;
    let mut bridge_files = 0usize;

    let core_src = stage.join("fcos_core").join("fcos_core.sqlite");
    if core_src.is_file() {
        if !is_valid_sqlite_file(&core_src) {
            let _ = fs::remove_dir_all(&stage);
            return NativeMigrationResult {
                ok: false,
                bundle_path,
                bundle_bytes: 0,
                files_included: 0,
                ai_turns_included: 0,
                qts_dbs_included: 0,
                bridge_files_included: 0,
                credentials_excluded: true,
                workspace_snapshot_json: String::new(),
                message: String::new(),
                error: "安全拦截：fcos_core.sqlite 文件头非法，非有效 SQLite 数据库".to_string(),
            };
        }
        if fs::copy(&core_src, root.join("fcos_core.sqlite")).is_ok() {
            restored_files += 1;
        }
    }

    let ai_src = stage.join("ai_terminal").join("conversations.jsonl");
    if ai_src.is_file() {
        ai_turns = count_lines_in_file(&ai_src);
        let dst = root.join("ai_terminal").join("conversations.jsonl");
        if let Some(p) = dst.parent() {
            let _ = fs::create_dir_all(p);
        }
        if fs::copy(&ai_src, &dst).is_ok() {
            restored_files += 1;
        }
    }
    let ai_db_src = stage.join("ai_terminal").join("ai_terminal.sqlite");
    if ai_db_src.is_file()
        && is_valid_sqlite_file(&ai_db_src)
        && fs::copy(&ai_db_src, root.join("ai_terminal.sqlite")).is_ok()
    {
        restored_files += 1;
    }

    let qts_stage = stage.join("qts_embedded");
    if qts_stage.is_dir() {
        let qts_restore = root.join("restored_qts");
        let _ = fs::create_dir_all(&qts_restore);
        let mut qts_stack = vec![qts_stage.clone()];
        while let Some(dir) = qts_stack.pop() {
            if let Ok(rd) = fs::read_dir(&dir) {
                for ent in rd.flatten() {
                    let p = ent.path();
                    if p.is_dir() {
                        qts_stack.push(p);
                    } else if p.is_file() {
                        let is_db_ext = p
                            .extension()
                            .and_then(|e| e.to_str())
                            .map(|e| e.eq_ignore_ascii_case("db") || e.to_lowercase().starts_with("sqlite"))
                            .unwrap_or(false);
                        if is_db_ext && !is_valid_sqlite_file(&p) {
                            continue;
                        }
                        if let Ok(rel) = p.strip_prefix(&qts_stage) {
                            let dst = qts_restore.join(rel);
                            if let Some(par) = dst.parent() {
                                let _ = fs::create_dir_all(par);
                            }
                            if fs::copy(&p, &dst).is_ok() {
                                qts_dbs += 1;
                                restored_files += 1;
                            }
                        }
                    }
                }
            }
        }
    }

    let b_stage = stage.join("bridge_outbox");
    if b_stage.is_dir() {
        let outbox_dst = bridge_root_dir().join("outbox");
        let _ = fs::create_dir_all(&outbox_dst);
        if let Ok(rd) = fs::read_dir(&b_stage) {
            for ent in rd.flatten() {
                let p = ent.path();
                if p.is_file() && fs::copy(&p, outbox_dst.join(ent.file_name())).is_ok() {
                    bridge_files += 1;
                    restored_files += 1;
                }
            }
        }
    }

    let ws_json = fs::read_to_string(
        stage
            .join("desktop_workspace")
            .join("workspace_snapshot.json"),
    )
    .map(|s| redact_secrets_in_text(&s))
    .unwrap_or_default();

    let _ = fs::remove_dir_all(&stage);
    NativeMigrationResult {
        ok: true,
        bundle_path,
        bundle_bytes: fs::metadata(&zip_file).map(|m| m.len()).unwrap_or(0),
        files_included: restored_files,
        ai_turns_included: ai_turns,
        qts_dbs_included: qts_dbs,
        bridge_files_included: bridge_files,
        credentials_excluded: true,
        workspace_snapshot_json: ws_json,
        message: format!(
            "恢复完成（{restored_files} 个数据文件 / {ai_turns} 条 AI 对话 / {qts_dbs} 个 QTS 库）。请在新设备重新录入 API Key 与 Notion Token。"
        ),
        error: String::new(),
    }
}

// ---------------------------------------------------------------------------
// Obsidian 5-Folder Standardized Disaster Recovery Engine
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct DrTradeInput {
    pub record_id: String,
    pub symbol: String,
    pub side: String,
    pub quantity: String,
    pub price: String,
    pub status: String,
    pub account_mode: String,
    pub strategy: String,
    pub executed_at: String,
    #[serde(default)]
    pub notes: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DrIntelInput {
    pub event_id: String,
    pub title: String,
    pub tier: String,
    pub category: String,
    #[serde(default)]
    pub tickers: Vec<String>,
    pub verified: bool,
    pub observed_at: String,
    pub summary: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DrPredictionInput {
    pub prediction_key: String,
    pub symbol: String,
    pub direction: String,
    pub probability: f64,
    pub horizon_days: i64,
    pub status: String,
    pub hit_status: String,
    pub observed_at: String,
    pub thesis: String,
    #[serde(default)]
    pub review_note: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DrFullSyncPayload {
    #[serde(default)]
    pub trades: Vec<DrTradeInput>,
    #[serde(default)]
    pub intel: Vec<DrIntelInput>,
    #[serde(default)]
    pub predictions: Vec<DrPredictionInput>,
    #[serde(default)]
    pub ai_turns: Vec<AiTerminalTurnInput>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DrObsidianNativeResult {
    pub ok: bool,
    pub vault_dir: String,
    pub files_written: usize,
    pub total_md_files: usize,
    pub detail: String,
    pub error: String,
}

fn validate_safe_manifest_rel_path(rel: &str) -> Result<PathBuf, String> {
    let trimmed = rel.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || trimmed.contains(':')
        || trimmed.contains("\\\\")
        || trimmed.chars().any(|c| c.is_control() || c == '\0')
    {
        return Err(format!("非法迁移清单路径：{rel}"));
    }
    let normalized = trimmed.replace('\\', "/");
    let mut out = PathBuf::new();
    for seg in normalized.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(format!("迁移清单包含非法路径段：{rel}"));
        }
        out.push(seg);
    }
    if out.is_absolute() || out.as_os_str().is_empty() {
        return Err(format!("非法迁移清单路径：{rel}"));
    }
    Ok(out)
}

fn resolve_obsidian_dir(custom_dir: Option<String>) -> Result<PathBuf, String> {
    let raw = custom_dir.unwrap_or_default().trim().to_string();
    if raw.is_empty() {
        return Ok(unified_data_root().join("obsidian_dr_vault"));
    }
    if raw.chars().any(|c| c.is_control() || c == '\0') {
        return Err("Obsidian 容灾目录包含非法控制字符".to_string());
    }
    // 禁止 UNC 网络路径（防 Windows SMB NTLM 哈希泄露）
    if raw.starts_with("\\\\") || raw.starts_with("//") {
        return Err("安全拦截：不允许将 Obsidian 容灾目录指向 UNC 网络共享路径".to_string());
    }
    let dir = PathBuf::from(&raw);
    if dir
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("安全拦截：Obsidian 容灾目录不允许包含 '..' 上级目录跳转".to_string());
    }
    let norm = raw.replace('/', "\\").to_lowercase();
    let trimmed_norm = norm.trim_end_matches('\\');
    // 禁止指向磁盘根目录（如 C: 或 C:\）
    if trimmed_norm.len() <= 2 && trimmed_norm.ends_with(':') {
        return Err("安全拦截：不允许将 Obsidian 容灾目录直接指向磁盘根目录".to_string());
    }
    let blocked_tokens = [
        "\\secrets",
        "\\windows",
        "\\program files",
        "\\program files (x86)",
        "\\programdata",
        "\\appdata\\roaming",
        "\\appdata\\local\\fcos\\",
        "\\appdata\\local\\fcos",
        "system32",
        "syswow64",
    ];
    if blocked_tokens.iter().any(|tok| {
        if *tok == "\\appdata\\local\\fcos" {
            trimmed_norm.ends_with(tok)
        } else {
            norm.contains(tok)
        }
    }) || norm.ends_with("\\secrets")
        || norm.contains("fcos_credentials.dpapi")
    {
        return Err("不允许将 Obsidian 容灾目录指向系统、AppData 或密钥隔离目录".to_string());
    }
    Ok(dir)
}

fn ensure_obsidian_dr_structure(dir: &Path) -> Result<usize, String> {
    let folders = [
        "01_Trades_Executions",
        "02_Market_Intel_SCIIE",
        "03_Predictions_Reviews",
        "04_AI_Terminal_Logs",
        "05_Disaster_Manifest",
    ];
    for f in folders {
        fs::create_dir_all(dir.join(f)).map_err(|e| format!("创建目录 {f} 失败: {e}"))?;
    }
    let guide = r#"---
title: "FCOS × QTS 第三方容灾库标准数据结构说明"
schema_version: "2.0"
credentials_included: false
---

# FCOS × QTS Obsidian 容灾库标准格式

本目录由 FCOS 容灾备份引擎自动维护，与本机 DPAPI 密钥库物理隔离，**严禁保存任何 API Key、Notion Token 或券商凭据**。

- `01_Trades_Executions/`：交易与执行台账（RecordID / Symbol / Side / Quantity / Price / Status / AccountMode / ExecutedAt）
- `02_Market_Intel_SCIIE/`：核验情报与 SCIIE 传导记录（EventID / Tier / Category / Tickers / Verified / ObservedAt）
- `03_Predictions_Reviews/`：预测记录与结算复盘（PredictionKey / Symbol / Direction / Probability / HitStatus / Thesis）
- `04_AI_Terminal_Logs/`：与 AI 终端的完整沟通与行动归档（TurnID / SessionID / Source / Role / Engine / Content）
- `05_Disaster_Manifest/`：Schema 规范与连通性验收清单
"#;
    atomic_write_bytes(
        &dir.join("05_Disaster_Manifest").join("_SCHEMA_GUIDE.md"),
        guide.as_bytes(),
    )?;
    let manifest = json!({
        "schema_version": "2.0",
        "provider": "obsidian",
        "updated_at_utc": now_iso_utc(),
        "credentials_excluded": true,
        "folders": folders,
    });
    atomic_write_bytes(
        &dir.join("05_Disaster_Manifest").join("dr_manifest.json"),
        serde_json::to_string_pretty(&manifest)
            .unwrap_or_default()
            .as_bytes(),
    )?;
    Ok(1)
}

fn count_md_files(dir: &Path) -> usize {
    const MAX_DEPTH: usize = 6;
    let mut total = 0usize;
    let mut stack = vec![(dir.to_path_buf(), 0usize)];
    while let Some((d, depth)) = stack.pop() {
        if depth > MAX_DEPTH {
            continue;
        }
        if let Ok(rd) = fs::read_dir(&d) {
            for ent in rd.flatten() {
                let p = ent.path();
                let Ok(meta) = fs::symlink_metadata(&p) else {
                    continue;
                };
                if meta.file_type().is_symlink() {
                    continue;
                }
                if meta.is_dir() {
                    if depth < MAX_DEPTH {
                        stack.push((p, depth + 1));
                    }
                } else if meta.is_file()
                    && p.extension()
                        .and_then(|s| s.to_str())
                        .map(|s| s.eq_ignore_ascii_case("md"))
                        .unwrap_or(false)
                {
                    total += 1;
                }
            }
        }
    }
    total
}

#[tauri::command]
pub fn dr_obsidian_init_and_test(vault_dir: Option<String>) -> DrObsidianNativeResult {
    let dir = match resolve_obsidian_dir(vault_dir) {
        Ok(d) => d,
        Err(e) => {
            return DrObsidianNativeResult {
                ok: false,
                vault_dir: String::new(),
                files_written: 0,
                total_md_files: 0,
                detail: String::new(),
                error: e,
            };
        }
    };
    if let Err(e) = ensure_obsidian_dr_structure(&dir) {
        return DrObsidianNativeResult {
            ok: false,
            vault_dir: dir.to_string_lossy().to_string(),
            files_written: 0,
            total_md_files: 0,
            detail: String::new(),
            error: e,
        };
    }
    let stamp = now_iso_utc();
    let probe = dir
        .join("05_Disaster_Manifest")
        .join("_dr_connectivity_test.md");
    let body = format!(
        "---\ntype: dr_selftest\nchecked_at_utc: \"{stamp}\"\nstatus: ok\n---\n\n# FCOS Obsidian 容灾连通性测试通过\n\n- 校验时间（UTC）：`{stamp}`\n"
    );
    if let Err(e) = atomic_write_bytes(&probe, body.as_bytes()) {
        return DrObsidianNativeResult {
            ok: false,
            vault_dir: dir.to_string_lossy().to_string(),
            files_written: 0,
            total_md_files: 0,
            detail: String::new(),
            error: e,
        };
    }
    let read_ok = fs::read_to_string(&probe)
        .map(|s| s.contains("type: dr_selftest"))
        .unwrap_or(false);
    let total = count_md_files(&dir);
    DrObsidianNativeResult {
        ok: read_ok,
        vault_dir: dir.to_string_lossy().to_string(),
        files_written: if read_ok { 2 } else { 0 },
        total_md_files: total,
        detail: format!("Obsidian 5 大标准目录初始化并读写回检成功（共 {total} 篇 Markdown）"),
        error: if read_ok {
            String::new()
        } else {
            "回读测试文件失败".to_string()
        },
    }
}

#[tauri::command]
pub fn dr_obsidian_sync_full(
    vault_dir: Option<String>,
    payload: DrFullSyncPayload,
) -> DrObsidianNativeResult {
    let dir = match resolve_obsidian_dir(vault_dir) {
        Ok(d) => d,
        Err(e) => {
            return DrObsidianNativeResult {
                ok: false,
                vault_dir: String::new(),
                files_written: 0,
                total_md_files: 0,
                detail: String::new(),
                error: e,
            };
        }
    };
    if let Err(e) = ensure_obsidian_dr_structure(&dir) {
        return DrObsidianNativeResult {
            ok: false,
            vault_dir: dir.to_string_lossy().to_string(),
            files_written: 0,
            total_md_files: 0,
            detail: String::new(),
            error: e,
        };
    }

    let mut written = 0usize;

    for (idx, tr) in payload.trades.iter().enumerate() {
        let slug = safe_slug(&tr.record_id, &format!("trade_{idx}"));
        let day: String = tr.executed_at.chars().take(10).collect();
        let sym = tr.symbol.trim().to_uppercase();
        let md = format!(
            "---\ntype: trade_execution\nrecord_id: {}\nsymbol: {}\nside: {}\nquantity: {}\nprice: {}\nstatus: {}\naccount_mode: {}\nexecuted_at: {}\n---\n\n# 交易执行：[[{sym}]] ({})\n\n- 策略：`{}`\n- 备注：{}\n",
            yaml_quote(&tr.record_id),
            yaml_quote(&sym),
            yaml_quote(&tr.side),
            yaml_quote(&tr.quantity),
            yaml_quote(&tr.price),
            yaml_quote(&tr.status),
            yaml_quote(&tr.account_mode),
            yaml_quote(&tr.executed_at),
            tr.side,
            redact_secrets_in_text(&tr.strategy),
            redact_secrets_in_text(&tr.notes),
        );
        let target = dir
            .join("01_Trades_Executions")
            .join(format!("{}_{}.md", safe_slug(&day, "date"), slug));
        if atomic_write_bytes(&target, md.as_bytes()).is_ok() {
            written += 1;
        }
    }

    for (idx, ev) in payload.intel.iter().enumerate() {
        let slug = safe_slug(&ev.event_id, &format!("intel_{idx}"));
        let day: String = ev.observed_at.chars().take(10).collect();
        let links = ev
            .tickers
            .iter()
            .filter(|t| !t.trim().is_empty())
            .map(|t| format!("[[{}]]", t.trim().to_uppercase()))
            .collect::<Vec<_>>()
            .join(" ");
        let md = format!(
            "---\ntype: intel_sciie\nevent_id: {}\ntier: {}\ncategory: {}\nverified: {}\nobserved_at: {}\n---\n\n# {}\n\n- 关联标的：{}\n- 摘要：{}\n",
            yaml_quote(&ev.event_id),
            yaml_quote(&ev.tier),
            yaml_quote(&ev.category),
            ev.verified,
            yaml_quote(&ev.observed_at),
            redact_secrets_in_text(&ev.title),
            if links.is_empty() { "—" } else { &links },
            redact_secrets_in_text(&ev.summary),
        );
        let target = dir
            .join("02_Market_Intel_SCIIE")
            .join(format!("{}_{}.md", safe_slug(&day, "date"), slug));
        if atomic_write_bytes(&target, md.as_bytes()).is_ok() {
            written += 1;
        }
    }

    for (idx, pr) in payload.predictions.iter().enumerate() {
        let slug = safe_slug(&pr.prediction_key, &format!("pred_{idx}"));
        let day: String = pr.observed_at.chars().take(10).collect();
        let sym = pr.symbol.trim().to_uppercase();
        let md = format!(
            "---\ntype: prediction_review\nprediction_key: {}\nsymbol: {}\ndirection: {}\nprobability: {:.4}\nhorizon_days: {}\nstatus: {}\nhit_status: {}\nobserved_at: {}\n---\n\n# 预测与复盘：[[{sym}]] ({})\n\n## 推演逻辑\n{}\n\n## 复盘结论\n{}\n",
            yaml_quote(&pr.prediction_key),
            yaml_quote(&sym),
            yaml_quote(&pr.direction),
            pr.probability,
            pr.horizon_days,
            yaml_quote(&pr.status),
            yaml_quote(&pr.hit_status),
            yaml_quote(&pr.observed_at),
            pr.direction,
            redact_secrets_in_text(&pr.thesis),
            redact_secrets_in_text(&pr.review_note),
        );
        let target = dir
            .join("03_Predictions_Reviews")
            .join(format!("{}_{}.md", safe_slug(&day, "date"), slug));
        if atomic_write_bytes(&target, md.as_bytes()).is_ok() {
            written += 1;
        }
    }

    // 合并磁盘持久化的全量 AI 对话与前端传入的近期对话
    let mut all_turns = ai_log_load_history(Some(5000));
    let mut seen_ids: HashSet<String> = all_turns.iter().map(|t| t.turn_id.clone()).collect();
    for t in payload.ai_turns {
        if seen_ids.insert(t.turn_id.clone()) {
            all_turns.push(t);
        }
    }
    let mut by_day: HashMap<String, Vec<AiTerminalTurnInput>> = HashMap::new();
    for t in all_turns {
        let day: String = if t.created_at_utc.len() >= 10 {
            t.created_at_utc.chars().take(10).collect()
        } else {
            now_iso_utc().chars().take(10).collect()
        };
        by_day.entry(day).or_default().push(t);
    }
    for (day, turns) in by_day {
        let mut md = format!(
            "---\ntype: ai_terminal_log\ndate: {}\nturns_count: {}\n---\n\n# AI 终端沟通归档（{day}）\n\n",
            yaml_quote(&day),
            turns.len()
        );
        for t in turns {
            let who = if t.role == "user" {
                "用户".to_string()
            } else if !t.engine.is_empty() {
                format!("AI ({})", t.engine)
            } else {
                format!("AI ({})", t.source)
            };
            md.push_str(&format!(
                "## [{}] {who} (`{}`)\n{}\n\n",
                t.created_at_utc,
                t.turn_id,
                redact_secrets_in_text(&t.content)
            ));
        }
        let target = dir
            .join("04_AI_Terminal_Logs")
            .join(format!("ai_log_{}.md", safe_slug(&day, "log")));
        if atomic_write_bytes(&target, md.as_bytes()).is_ok() {
            written += 1;
        }
    }

    let total = count_md_files(&dir);
    DrObsidianNativeResult {
        ok: true,
        vault_dir: dir.to_string_lossy().to_string(),
        files_written: written,
        total_md_files: total,
        detail: format!("已同步 {written} 篇标准化 Markdown 容灾档案（总计 {total} 篇）"),
        error: String::new(),
    }
}

// ---------------------------------------------------------------------------
// Notion Official API Native DR Engine (Token via curl --config - stdin)
// ---------------------------------------------------------------------------

fn extract_notion_page_id(raw: &str) -> String {
    let hex_only: String = raw
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .collect();
    if hex_only.len() < 32 {
        return String::new();
    }
    let tail = &hex_only[hex_only.len() - 32..].to_lowercase();
    format!(
        "{}-{}-{}-{}-{}",
        &tail[0..8],
        &tail[8..12],
        &tail[12..16],
        &tail[16..20],
        &tail[20..32]
    )
}

fn is_safe_notion_token(tok: &str) -> bool {
    !tok.is_empty()
        && tok.len() <= 256
        && tok
            .chars()
            .all(|c| c.is_ascii_graphic() && c != '"' && c != '\\')
}

fn is_safe_notion_path(path: &str) -> bool {
    if path == "/pages" || path == "/databases" {
        return true;
    }
    let rest = if let Some(r) = path.strip_prefix("/pages/") {
        r
    } else if let Some(r) = path.strip_prefix("/databases/") {
        r
    } else {
        return false;
    };
    rest.len() == 36
        && rest
            .chars()
            .all(|c| c.is_ascii_hexdigit() || c == '-')
}

fn resolve_notion_dr_token(input: Option<String>) -> Result<String, String> {
    let candidate = input.unwrap_or_default().trim().to_string();
    // 若前端未传或传入了零明文掩码（••••xxxx），一律直接从本机 DPAPI 保险库读取真实 Token
    if candidate.is_empty() || candidate.contains('•') || candidate.starts_with("***") {
        let stored = crate::dpapi_get("notion_dr_token").trim().to_string();
        if stored.is_empty() {
            return Err("尚未在 DPAPI 保险库中保存 Notion Integration Token".to_string());
        }
        return Ok(stored);
    }
    Ok(candidate)
}

fn notion_api_call(
    method: &str,
    path: &str,
    token: &str,
    body_json: Option<&Value>,
) -> Result<(u16, Value), String> {
    let tok = token.trim();
    if !is_safe_notion_token(tok) {
        return Err("Notion Integration Token 格式非法（禁止含空白、引号或控制字符）".to_string());
    }
    if method != "GET" && method != "POST" {
        return Err(format!("不支持的 Notion HTTP 方法: {method}"));
    }
    if !is_safe_notion_path(path) {
        return Err(format!("安全拦截：非法的 Notion API 路径 {path}"));
    }
    let url = format!("{NOTION_API_BASE}{path}");
    let mut cfg = format!(
        "url = \"{url}\"\nrequest = \"{method}\"\nheader = \"Authorization: Bearer {tok}\"\nheader = \"Notion-Version: {NOTION_API_VERSION}\"\nheader = \"Content-Type: application/json\"\n"
    );
    let tmp_body = if let Some(v) = body_json {
        let seq = NOTION_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let p = unified_data_root().join(format!(".notion_req_{}_{}.json", std::process::id(), seq));
        let bytes = serde_json::to_vec(v).map_err(|e| e.to_string())?;
        atomic_write_bytes(&p, &bytes)?;
        let ps = p.to_string_lossy().replace('\\', "/");
        if ps.contains('"') || ps.contains('\n') || ps.contains('\r') {
            let _ = fs::remove_file(&p);
            return Err("安全拦截：临时目录路径包含非法字符".to_string());
        }
        cfg.push_str(&format!("data-binary = \"@{ps}\"\n"));
        Some(p)
    } else {
        None
    };

    let mut cmd = Command::new("curl.exe");
    cmd.args([
        "-sS",
        "--proto",
        "=https",
        "--max-redirs",
        "0",
        "--max-filesize",
        "4194304",
        "--max-time",
        "20",
        "--write-out",
        "\n%{http_code}",
        "--config",
        "-",
    ])
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    crate::apply_windows_proxy_env(&mut cmd);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 curl.exe 失败: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(cfg.as_bytes());
    }
    let output = crate::wait_child_with_timeout(child, Duration::from_secs(25));
    if let Some(p) = tmp_body {
        let _ = fs::remove_file(p);
    }
    let out = output.ok_or_else(|| "连接 Notion API 超时，请检查本机网络或代理设置".to_string())?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let mut lines: Vec<&str> = stdout.lines().collect();
    let status_code = lines
        .pop()
        .and_then(|s| s.trim().parse::<u16>().ok())
        .unwrap_or(0);
    let body_str = lines.join("\n");
    let parsed: Value = serde_json::from_str(&body_str).unwrap_or_else(|_| json!({"raw": body_str}));
    if status_code == 0 {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!("无法访问 Notion API: {err}"));
    }
    Ok((status_code, parsed))
}

#[derive(Debug, Clone, Serialize)]
pub struct NotionProvisionNativeResult {
    pub ok: bool,
    pub parent_page_id: String,
    pub database_ids: HashMap<String, String>,
    pub detail: String,
    pub error: String,
}

#[tauri::command]
pub fn dr_notion_provision_databases(
    notion_token: Option<String>,
    parent_page_input: String,
) -> NotionProvisionNativeResult {
    let notion_token = match resolve_notion_dr_token(notion_token) {
        Ok(t) => t,
        Err(e) => {
            return NotionProvisionNativeResult {
                ok: false,
                parent_page_id: String::new(),
                database_ids: HashMap::new(),
                detail: String::new(),
                error: e,
            };
        }
    };
    let parent_id = extract_notion_page_id(&parent_page_input);
    if parent_id.is_empty() {
        return NotionProvisionNativeResult {
            ok: false,
            parent_page_id: String::new(),
            database_ids: HashMap::new(),
            detail: String::new(),
            error: "无法从输入中解析出 32 位 Notion 父页面 ID，请粘贴完整页面链接或 ID".to_string(),
        };
    }

    match notion_api_call("GET", &format!("/pages/{parent_id}"), &notion_token, None) {
        Ok((code, body)) if code >= 400 => {
            let msg = body
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("请确认已在该页面右上角 Connections 授权本 Integration");
            return NotionProvisionNativeResult {
                ok: false,
                parent_page_id: parent_id,
                database_ids: HashMap::new(),
                detail: String::new(),
                error: format!("父页面访问被拒绝（HTTP {code}）：{msg}"),
            };
        }
        Err(e) => {
            return NotionProvisionNativeResult {
                ok: false,
                parent_page_id: parent_id,
                database_ids: HashMap::new(),
                detail: String::new(),
                error: e,
            };
        }
        Ok(_) => {}
    }

    let parent = json!({"type": "page_id", "page_id": parent_id});
    let specs: Vec<(&str, Value)> = vec![
        (
            "trades_executions",
            json!({
                "parent": parent,
                "title": [{"type": "text", "text": {"content": "FCOS_Trades_And_Executions"}}],
                "properties": {
                    "RecordID": {"title": {}},
                    "Symbol": {"rich_text": {}},
                    "Side": {"select": {"options": [{"name": "BUY"}, {"name": "SELL"}]}},
                    "Quantity": {"number": {"format": "number"}},
                    "Price": {"number": {"format": "number"}},
                    "Status": {"select": {}},
                    "AccountMode": {"select": {"options": [{"name": "PAPER"}, {"name": "LIVE"}]}},
                    "Strategy": {"rich_text": {}},
                    "ExecutedAt": {"date": {}},
                    "Notes": {"rich_text": {}}
                }
            }),
        ),
        (
            "intel_sciie",
            json!({
                "parent": parent,
                "title": [{"type": "text", "text": {"content": "FCOS_Intel_And_SCIIE"}}],
                "properties": {
                    "Title": {"title": {}},
                    "EventID": {"rich_text": {}},
                    "Tier": {"select": {"options": [{"name": "S1"}, {"name": "S2"}, {"name": "S3"}]}},
                    "Category": {"select": {}},
                    "Tickers": {"multi_select": {}},
                    "Verified": {"checkbox": {}},
                    "ObservedAt": {"date": {}},
                    "Summary": {"rich_text": {}}
                }
            }),
        ),
        (
            "predictions_reviews",
            json!({
                "parent": parent,
                "title": [{"type": "text", "text": {"content": "FCOS_Predictions_And_Reviews"}}],
                "properties": {
                    "PredictionKey": {"title": {}},
                    "Symbol": {"rich_text": {}},
                    "Direction": {"select": {"options": [{"name": "up"}, {"name": "down"}]}},
                    "Probability": {"number": {"format": "percent"}},
                    "HorizonDays": {"number": {"format": "number"}},
                    "Status": {"select": {}},
                    "HitStatus": {"select": {}},
                    "ObservedAt": {"date": {}},
                    "Thesis": {"rich_text": {}}
                }
            }),
        ),
        (
            "ai_terminal_logs",
            json!({
                "parent": parent,
                "title": [{"type": "text", "text": {"content": "FCOS_AI_Terminal_Logs"}}],
                "properties": {
                    "TurnID": {"title": {}},
                    "SessionID": {"rich_text": {}},
                    "Source": {"select": {}},
                    "Role": {"select": {"options": [{"name": "user"}, {"name": "assistant"}]}},
                    "Engine": {"rich_text": {}},
                    "CreatedAt": {"date": {}},
                    "Actions": {"rich_text": {}},
                    "Content": {"rich_text": {}}
                }
            }),
        ),
    ];

    let mut db_ids = HashMap::new();
    for (key, body) in specs {
        match notion_api_call("POST", "/databases", &notion_token, Some(&body)) {
            Ok((code, resp)) if code < 400 => {
                if let Some(id) = resp.get("id").and_then(|v| v.as_str()) {
                    db_ids.insert(key.to_string(), id.to_string());
                } else {
                    return NotionProvisionNativeResult {
                        ok: false,
                        parent_page_id: parent_id,
                        database_ids: db_ids,
                        detail: String::new(),
                        error: format!("创建 {key} 成功但未返回 database_id"),
                    };
                }
            }
            Ok((code, resp)) => {
                let msg = resp.get("message").and_then(|v| v.as_str()).unwrap_or("");
                return NotionProvisionNativeResult {
                    ok: false,
                    parent_page_id: parent_id,
                    database_ids: db_ids,
                    detail: String::new(),
                    error: format!("创建 {key} 失败（HTTP {code}）：{msg}"),
                };
            }
            Err(e) => {
                return NotionProvisionNativeResult {
                    ok: false,
                    parent_page_id: parent_id,
                    database_ids: db_ids,
                    detail: String::new(),
                    error: e,
                };
            }
        }
    }

    NotionProvisionNativeResult {
        ok: true,
        parent_page_id: parent_id,
        database_ids: db_ids,
        detail: "已在 Notion 父页面下自动创建全部 4 张标准容灾数据库".to_string(),
        error: String::new(),
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct NotionSyncNativeResult {
    pub ok: bool,
    pub pages_created: usize,
    pub pages_skipped: usize,
    pub detail: String,
    pub error: String,
}

#[tauri::command]
pub fn dr_notion_selftest(
    notion_token: Option<String>,
    parent_page_input: String,
    database_ids: HashMap<String, String>,
) -> NotionSyncNativeResult {
    let notion_token = match resolve_notion_dr_token(notion_token) {
        Ok(t) => t,
        Err(e) => {
            return NotionSyncNativeResult {
                ok: false,
                pages_created: 0,
                pages_skipped: 0,
                detail: String::new(),
                error: e,
            };
        }
    };
    let parent_id = extract_notion_page_id(&parent_page_input);
    if parent_id.is_empty() {
        return NotionSyncNativeResult {
            ok: false,
            pages_created: 0,
            pages_skipped: 0,
            detail: String::new(),
            error: "父页面 ID 格式无效".to_string(),
        };
    }
    match notion_api_call("GET", &format!("/pages/{parent_id}"), &notion_token, None) {
        Ok((code, body)) if code >= 400 => {
            let msg = body.get("message").and_then(|v| v.as_str()).unwrap_or("");
            return NotionSyncNativeResult {
                ok: false,
                pages_created: 0,
                pages_skipped: 0,
                detail: String::new(),
                error: format!("父页面连通校验失败（HTTP {code}）：{msg}"),
            };
        }
        Err(e) => {
            return NotionSyncNativeResult {
                ok: false,
                pages_created: 0,
                pages_skipped: 0,
                detail: String::new(),
                error: e,
            };
        }
        Ok(_) => {}
    }

    let mut ok_dbs = 0usize;
    for (k, id) in &database_ids {
        if id.trim().is_empty() {
            continue;
        }
        let norm_db_id = extract_notion_page_id(id);
        if norm_db_id.is_empty() {
            return NotionSyncNativeResult {
                ok: false,
                pages_created: 0,
                pages_skipped: 0,
                detail: String::new(),
                error: format!("容灾表 {k} 的 database_id 格式非法（必须为 32 位 UUID）"),
            };
        }
        match notion_api_call("GET", &format!("/databases/{norm_db_id}"), &notion_token, None) {
            Ok((code, _)) if code < 400 => ok_dbs += 1,
            Ok((code, body)) => {
                let msg = body.get("message").and_then(|v| v.as_str()).unwrap_or("");
                return NotionSyncNativeResult {
                    ok: false,
                    pages_created: 0,
                    pages_skipped: 0,
                    detail: String::new(),
                    error: format!("容灾表 {k} 校验失败（HTTP {code}）：{msg}"),
                };
            }
            Err(e) => {
                return NotionSyncNativeResult {
                    ok: false,
                    pages_created: 0,
                    pages_skipped: 0,
                    detail: String::new(),
                    error: e,
                };
            }
        }
    }

    NotionSyncNativeResult {
        ok: true,
        pages_created: 0,
        pages_skipped: 0,
        detail: format!("Notion Token、父页面及 {ok_dbs} 张容灾数据库均连通正常"),
        error: String::new(),
    }
}

fn notion_rt(val: &str) -> Value {
    let clean: String = redact_secrets_in_text(val).chars().take(1900).collect();
    if clean.is_empty() {
        json!([])
    } else {
        json!([{"type": "text", "text": {"content": clean}}])
    }
}

#[tauri::command]
pub fn dr_notion_sync_incremental(
    notion_token: Option<String>,
    database_ids: HashMap<String, String>,
    payload: DrFullSyncPayload,
) -> NotionSyncNativeResult {
    let notion_token = match resolve_notion_dr_token(notion_token) {
        Ok(t) => t,
        Err(e) => {
            return NotionSyncNativeResult {
                ok: false,
                pages_created: 0,
                pages_skipped: 0,
                detail: String::new(),
                error: e,
            };
        }
    };
    let cursor_file = unified_data_root().join("notion_dr_cursor.json");
    let mut synced: HashSet<String> = fs::read_to_string(&cursor_file)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("synced_ids").cloned())
        .and_then(|v| serde_json::from_value::<Vec<String>>(v).ok())
        .unwrap_or_default()
        .into_iter()
        .collect();

    let mut created = 0usize;
    let mut skipped = 0usize;
    let mut errors: Vec<String> = Vec::new();

    let mut push_row = |dedup_key: String, db_key: &str, props: Value| {
        let Some(raw_db_id) = database_ids.get(db_key).map(|s| s.trim()).filter(|s| !s.is_empty()) else {
            return;
        };
        let db_id = extract_notion_page_id(raw_db_id);
        if db_id.is_empty() {
            errors.push(format!("{db_key}: 非法 database_id 格式"));
            return;
        }
        if synced.contains(&dedup_key) {
            skipped += 1;
            return;
        }
        let body = json!({
            "parent": {"database_id": db_id},
            "properties": props
        });
        match notion_api_call("POST", "/pages", &notion_token, Some(&body)) {
            Ok((code, _)) if code < 400 => {
                synced.insert(dedup_key);
                created += 1;
            }
            Ok((code, resp)) => {
                let msg = resp.get("message").and_then(|v| v.as_str()).unwrap_or("");
                errors.push(format!("{db_key} HTTP {code}: {msg}"));
            }
            Err(e) => errors.push(e),
        }
    };

    for tr in payload.trades.iter().take(60) {
        let qty = tr.quantity.parse::<f64>().unwrap_or(0.0);
        let px = tr.price.parse::<f64>().unwrap_or(0.0);
        let dt = if tr.executed_at.trim().is_empty() {
            now_iso_utc()
        } else {
            tr.executed_at.clone()
        };
        push_row(
            format!("trade:{}", tr.record_id),
            "trades_executions",
            json!({
                "RecordID": {"title": notion_rt(&tr.record_id)},
                "Symbol": {"rich_text": notion_rt(&tr.symbol)},
                "Side": {"select": {"name": if tr.side.is_empty() { "BUY" } else { &tr.side }}},
                "Quantity": {"number": qty},
                "Price": {"number": px},
                "Status": {"select": {"name": if tr.status.is_empty() { "FILLED" } else { &tr.status }}},
                "AccountMode": {"select": {"name": if tr.account_mode.is_empty() { "PAPER" } else { &tr.account_mode }}},
                "Strategy": {"rich_text": notion_rt(&tr.strategy)},
                "ExecutedAt": {"date": {"start": dt}},
                "Notes": {"rich_text": notion_rt(&tr.notes)}
            }),
        );
    }

    for ev in payload.intel.iter().take(60) {
        let dt = if ev.observed_at.trim().is_empty() {
            now_iso_utc()
        } else {
            ev.observed_at.clone()
        };
        let multi: Vec<Value> = ev
            .tickers
            .iter()
            .filter(|t| !t.trim().is_empty())
            .take(8)
            .map(|t| json!({"name": t.trim().to_uppercase()}))
            .collect();
        push_row(
            format!("intel:{}", ev.event_id),
            "intel_sciie",
            json!({
                "Title": {"title": notion_rt(&ev.title)},
                "EventID": {"rich_text": notion_rt(&ev.event_id)},
                "Tier": {"select": {"name": if ev.tier.is_empty() { "S2" } else { &ev.tier }}},
                "Category": {"select": {"name": if ev.category.is_empty() { "产业链" } else { &ev.category }}},
                "Tickers": {"multi_select": multi},
                "Verified": {"checkbox": ev.verified},
                "ObservedAt": {"date": {"start": dt}},
                "Summary": {"rich_text": notion_rt(&ev.summary)}
            }),
        );
    }

    for pr in payload.predictions.iter().take(60) {
        let dt = if pr.observed_at.trim().is_empty() {
            now_iso_utc()
        } else {
            pr.observed_at.clone()
        };
        push_row(
            format!("pred:{}", pr.prediction_key),
            "predictions_reviews",
            json!({
                "PredictionKey": {"title": notion_rt(&pr.prediction_key)},
                "Symbol": {"rich_text": notion_rt(&pr.symbol)},
                "Direction": {"select": {"name": if pr.direction == "down" { "down" } else { "up" }}},
                "Probability": {"number": pr.probability},
                "HorizonDays": {"number": pr.horizon_days},
                "Status": {"select": {"name": if pr.status.is_empty() { "active" } else { &pr.status }}},
                "HitStatus": {"select": {"name": if pr.hit_status.is_empty() { "pending" } else { &pr.hit_status }}},
                "ObservedAt": {"date": {"start": dt}},
                "Thesis": {"rich_text": notion_rt(&pr.thesis)}
            }),
        );
    }

    let mut all_turns = ai_log_load_history(Some(100));
    let mut seen_t: HashSet<String> = all_turns.iter().map(|t| t.turn_id.clone()).collect();
    for t in payload.ai_turns {
        if seen_t.insert(t.turn_id.clone()) {
            all_turns.push(t);
        }
    }
    for t in all_turns.iter().take(80) {
        let dt = if t.created_at_utc.trim().is_empty() {
            now_iso_utc()
        } else {
            t.created_at_utc.clone()
        };
        push_row(
            format!("ai:{}", t.turn_id),
            "ai_terminal_logs",
            json!({
                "TurnID": {"title": notion_rt(&t.turn_id)},
                "SessionID": {"rich_text": notion_rt(&t.session_id)},
                "Source": {"select": {"name": if t.source.is_empty() { "cockpit" } else { &t.source }}},
                "Role": {"select": {"name": if t.role == "user" { "user" } else { "assistant" }}},
                "Engine": {"rich_text": notion_rt(&t.engine)},
                "CreatedAt": {"date": {"start": dt}},
                "Actions": {"rich_text": notion_rt(&t.actions.join(", "))},
                "Content": {"rich_text": notion_rt(&t.content)}
            }),
        );
    }

    let mut sorted_ids: Vec<String> = synced.into_iter().collect();
    sorted_ids.sort();
    let _ = atomic_write_bytes(
        &cursor_file,
        serde_json::to_string_pretty(&json!({
            "updated_at_utc": now_iso_utc(),
            "synced_ids": sorted_ids
        }))
        .unwrap_or_default()
        .as_bytes(),
    );

    NotionSyncNativeResult {
        ok: errors.is_empty(),
        pages_created: created,
        pages_skipped: skipped,
        detail: format!("Notion 增量容灾同步完成：新增 {created} 条，幂等跳过 {skipped} 条"),
        error: errors.into_iter().take(3).collect::<Vec<_>>().join("；"),
    }
}

// ============================================================================
// 5. 原生 .zip 文件选择弹窗 & Rust 后台常驻增量容灾守护线程（免疫窗口最小化节流）
// ============================================================================

#[tauri::command]
pub async fn pick_migration_zip_dialog() -> Option<String> {
    tauri::async_runtime::spawn_blocking(|| {
        #[cfg(target_os = "windows")]
        {
            let ps = r#"
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = '选择 FCOS × QTS 无凭据全量迁移包 (.zip)'
$dlg.Filter = 'FCOS Migration Bundle (*.zip)|*.zip'
$dlg.Multiselect = $false
$dlg.CheckFileExists = $true
if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    Write-Output $dlg.FileName
}
"#;
            let mut cmd = Command::new("powershell.exe");
            cmd.args(["-NoProfile", "-STA", "-Command", ps])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            cmd.creation_flags(CREATE_NO_WINDOW);
            if let Ok(out) = cmd.output() {
                if out.status.success() {
                    let picked = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !picked.is_empty() && picked.to_ascii_lowercase().ends_with(".zip") {
                        return Some(picked);
                    }
                }
            }
            None
        }
        #[cfg(not(target_os = "windows"))]
        {
            None
        }
    })
    .await
    .ok()
    .flatten()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct DrDaemonConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub auto_sync_enabled: bool,
    #[serde(default)]
    pub provider: String, // "none" | "obsidian" | "notion" | "both"
    #[serde(default)]
    pub obsidian_vault_dir: String,
    #[serde(default)]
    pub obsidian_verified: bool,
    #[serde(default)]
    pub notion_verified: bool,
    #[serde(default)]
    pub notion_database_ids: HashMap<String, String>,
    #[serde(default)]
    pub interval_secs: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct DrDaemonStatus {
    pub active: bool,
    pub provider: String,
    pub interval_secs: u64,
    pub total_runs: u64,
    pub last_sync_utc: String,
    pub last_summary: String,
    pub last_error: String,
}

static DR_DAEMON_STATUS: OnceLock<RwLock<DrDaemonStatus>> = OnceLock::new();

fn dr_daemon_config_path() -> PathBuf {
    unified_data_root().join("dr_daemon_config.json")
}

fn load_dr_daemon_config() -> DrDaemonConfig {
    fs::read_to_string(dr_daemon_config_path())
        .ok()
        .and_then(|s| serde_json::from_str::<DrDaemonConfig>(&s).ok())
        .unwrap_or_default()
}

fn dr_daemon_status_store() -> &'static RwLock<DrDaemonStatus> {
    DR_DAEMON_STATUS.get_or_init(|| {
        let cfg = load_dr_daemon_config();
        let active = cfg.enabled
            && cfg.auto_sync_enabled
            && cfg.provider != "none"
            && !cfg.provider.is_empty();
        RwLock::new(DrDaemonStatus {
            active,
            provider: cfg.provider,
            interval_secs: cfg.interval_secs.clamp(300, 86400),
            total_runs: 0,
            last_sync_utc: String::new(),
            last_summary: if active {
                "Rust 后台容灾守护已就绪（托盘常驻自动增量备份）".to_string()
            } else {
                "第三方容灾未启用（可选）".to_string()
            },
            last_error: String::new(),
        })
    })
}

fn build_disk_dr_payload() -> DrFullSyncPayload {
    let mut intel: Vec<DrIntelInput> = Vec::new();
    let outbox_dir = crate::bridge::get_bridge_root_dir().join("outbox");
    if let Ok(entries) = fs::read_dir(&outbox_dir) {
        let mut files: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|x| x.to_str()) == Some("jsonl"))
            .collect();
        files.sort();
        files.reverse();
        for f in files.into_iter().take(2) {
            if let Ok(raw) = fs::read_to_string(&f) {
                for line in raw.lines().rev().take(40) {
                    if let Ok(v) = serde_json::from_str::<Value>(line) {
                        if v.get("channel").and_then(|x| x.as_str()) != Some("intel_event") {
                            continue;
                        }
                        if let Some(p) = v.get("payload") {
                            let event_id = v
                                .get("envelope_id")
                                .and_then(|x| x.as_str())
                                .unwrap_or("")
                                .to_string();
                            let title = p
                                .get("title")
                                .and_then(|x| x.as_str())
                                .unwrap_or("")
                                .to_string();
                            if event_id.is_empty() || title.is_empty() {
                                continue;
                            }
                            let tickers = p
                                .get("mentioned_symbols")
                                .and_then(|x| x.as_array())
                                .map(|arr| {
                                    arr.iter()
                                        .filter_map(|t| t.as_str().map(|s| s.to_string()))
                                        .collect::<Vec<_>>()
                                })
                                .unwrap_or_default();
                            intel.push(DrIntelInput {
                                event_id,
                                title,
                                tier: p
                                    .get("tier")
                                    .and_then(|x| x.as_str())
                                    .unwrap_or("S2")
                                    .to_string(),
                                category: p
                                    .get("fcos_category")
                                    .and_then(|x| x.as_str())
                                    .unwrap_or("产业链")
                                    .to_string(),
                                tickers,
                                verified: p
                                    .get("ai_verified")
                                    .and_then(|x| x.as_bool())
                                    .unwrap_or(false),
                                observed_at: p
                                    .get("observed_at_utc")
                                    .and_then(|x| x.as_str())
                                    .unwrap_or("")
                                    .to_string(),
                                summary: p
                                    .get("summary")
                                    .and_then(|x| x.as_str())
                                    .unwrap_or("")
                                    .to_string(),
                            });
                        }
                    }
                }
            }
        }
    }
    DrFullSyncPayload {
        trades: Vec::new(),
        intel,
        predictions: Vec::new(),
        ai_turns: ai_log_load_history(Some(120)),
    }
}

fn run_dr_background_cycle_once() {
    let cfg = load_dr_daemon_config();
    let active = cfg.enabled
        && cfg.auto_sync_enabled
        && (cfg.provider == "obsidian" || cfg.provider == "notion" || cfg.provider == "both");
    if !active {
        if let Ok(mut st) = dr_daemon_status_store().write() {
            st.active = false;
            st.provider = cfg.provider;
        }
        return;
    }
    let payload = build_disk_dr_payload();
    let mut parts: Vec<String> = Vec::new();
    let mut errs: Vec<String> = Vec::new();

    if (cfg.provider == "obsidian" || cfg.provider == "both")
        && cfg.obsidian_verified
        && !cfg.obsidian_vault_dir.trim().is_empty()
    {
        let ob = dr_obsidian_sync_full(Some(cfg.obsidian_vault_dir.clone()), payload.clone());
        if ob.ok {
            parts.push(ob.detail);
        } else if !ob.error.is_empty() {
            errs.push(format!("Obsidian: {}", ob.error));
        }
    }

    if (cfg.provider == "notion" || cfg.provider == "both")
        && cfg.notion_verified
        && !cfg.notion_database_ids.is_empty()
    {
        let tok = crate::dpapi_get("notion_dr_token").trim().to_string();
        if !tok.is_empty() {
            let nt = dr_notion_sync_incremental(Some(tok), cfg.notion_database_ids.clone(), payload);
            if nt.ok {
                parts.push(nt.detail);
            } else if !nt.error.is_empty() {
                errs.push(format!("Notion: {}", nt.error));
            }
        }
    }

    if !parts.is_empty() || !errs.is_empty() {
        if let Ok(mut st) = dr_daemon_status_store().write() {
            st.active = true;
            st.provider = cfg.provider;
            st.interval_secs = cfg.interval_secs.clamp(300, 86400);
            st.total_runs = st.total_runs.saturating_add(1);
            st.last_sync_utc = now_iso_utc();
            st.last_summary = if parts.is_empty() {
                "后台容灾同步遇到异常".to_string()
            } else {
                parts.join("；")
            };
            st.last_error = errs.join("；");
        }
    }
}

#[tauri::command]
pub async fn dr_sync_config_set(mut config: DrDaemonConfig) -> DrDaemonStatus {
    tauri::async_runtime::spawn_blocking(move || {
        config.interval_secs = if config.interval_secs == 0 {
            900
        } else {
            config.interval_secs.clamp(300, 86400)
        };
        if let Ok(bytes) = serde_json::to_vec_pretty(&config) {
            let _ = atomic_write_bytes(&dr_daemon_config_path(), &bytes);
        }
        let active = config.enabled
            && config.auto_sync_enabled
            && (config.provider == "obsidian"
                || config.provider == "notion"
                || config.provider == "both");
        if let Ok(mut st) = dr_daemon_status_store().write() {
            st.active = active;
            st.provider = config.provider.clone();
            st.interval_secs = config.interval_secs;
            if active && st.last_sync_utc.is_empty() {
                st.last_summary = "Rust 后台常驻容灾守护已激活（托盘最小化仍持续备份）".to_string();
            } else if !active {
                st.last_summary = "后台自动容灾同步已暂停".to_string();
            }
            return st.clone();
        }
        DrDaemonStatus::default()
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
pub async fn dr_background_status() -> DrDaemonStatus {
    tauri::async_runtime::spawn_blocking(|| {
        dr_daemon_status_store()
            .read()
            .map(|s| s.clone())
            .unwrap_or_default()
    })
    .await
    .unwrap_or_default()
}

pub fn start_dr_background_daemon() {
    thread::spawn(|| {
        // 冷启动避开前 45 秒集中 I/O
        thread::sleep(Duration::from_secs(45));
        let mut elapsed: u64 = 900;
        loop {
            if crate::bridge::is_shutting_down() {
                break;
            }
            let cfg = load_dr_daemon_config();
            let interval = if cfg.interval_secs == 0 {
                900
            } else {
                cfg.interval_secs.clamp(300, 86400)
            };
            if elapsed >= interval {
                elapsed = 0;
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(
                    run_dr_background_cycle_once,
                ));
            }
            thread::sleep(Duration::from_secs(30));
            elapsed = elapsed.saturating_add(30);
        }
    });
}

// ============================================================================
// 密码保护一键数据清零（Windows DPAPI 盐值迭代哈希 + 防爆破锁定 + 自动备份）
// ============================================================================

const DPAPI_RESET_PWD_KEY: &str = "fcos_factory_reset_pwd_v1";
const DPAPI_RESET_LOCKOUT_KEY: &str = "fcos_factory_reset_lockout_v1";
const RESET_MAX_FAILURES: u32 = 5;
const RESET_LOCKOUT_SECS: u64 = 300;
const RESET_HASH_ROUNDS: usize = 120_000;
const RESET_LEGACY_HASH_ROUNDS: usize = 25_000;

static RESET_LOCKOUT: OnceLock<std::sync::Mutex<(u32, u64)>> = OnceLock::new();
static RESET_SALT_SEQ: AtomicU64 = AtomicU64::new(1);

fn load_persisted_reset_lockout() -> (u32, u64) {
    let raw = crate::dpapi_get(DPAPI_RESET_LOCKOUT_KEY);
    let mut parts = raw.trim().split(':');
    let fails = parts
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    let until = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    (fails, until)
}

fn persist_reset_lockout(fails: u32, locked_until: u64) {
    let payload = format!("{fails}:{locked_until}");
    let _ = crate::dpapi_set(DPAPI_RESET_LOCKOUT_KEY, &payload);
}

fn reset_lockout_store() -> &'static std::sync::Mutex<(u32, u64)> {
    RESET_LOCKOUT.get_or_init(|| std::sync::Mutex::new(load_persisted_reset_lockout()))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn generate_reset_salt_hex(password: &str) -> String {
    let now_ns = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = RESET_SALT_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let seed = format!(
        "fcos-reset-salt|{}|{}|{}|{:p}|{}",
        now_ns,
        seq,
        pid,
        password.as_ptr(),
        password.len()
    );
    sha256_bytes_hex(seed.as_bytes())[..32].to_string()
}

fn hash_reset_password_rounds(salt_hex: &str, password: &str, rounds: usize) -> String {
    let mut digest = sha256_bytes_hex(format!("fcos-reset-v1:{salt_hex}:{password}").as_bytes());
    for i in 0..rounds {
        let round_in = format!("{digest}:{salt_hex}:{i}");
        digest = sha256_bytes_hex(round_in.as_bytes());
    }
    digest
}

fn hash_reset_password(salt_hex: &str, password: &str) -> String {
    hash_reset_password_rounds(salt_hex, password, RESET_HASH_ROUNDS)
}

fn verify_stored_reset_password(stored: &str, candidate: &str) -> bool {
    let parts: Vec<&str> = stored.trim().split(':').collect();
    if parts.len() == 4 && parts[0] == "v2" && !parts[2].is_empty() && parts[3].len() == 64 {
        let Ok(rounds) = parts[1].parse::<usize>() else {
            return false;
        };
        if !(RESET_LEGACY_HASH_ROUNDS..=500_000).contains(&rounds) {
            return false;
        }
        let computed = hash_reset_password_rounds(parts[2], candidate, rounds);
        return constant_time_eq(computed.as_bytes(), parts[3].as_bytes());
    }
    if parts.len() == 3 && parts[0] == "v1" && !parts[1].is_empty() && parts[2].len() == 64 {
        let computed = hash_reset_password_rounds(parts[1], candidate, RESET_LEGACY_HASH_ROUNDS);
        return constant_time_eq(computed.as_bytes(), parts[2].as_bytes());
    }
    false
}

#[derive(Debug, Clone, Serialize)]
pub struct ResetPasswordStatus {
    pub configured: bool,
    pub failed_attempts: u32,
    pub locked_remaining_secs: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ResetActionResult {
    pub ok: bool,
    pub message: String,
    pub error: String,
    pub locked_remaining_secs: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct FactoryResetResult {
    pub ok: bool,
    pub backup_path: String,
    pub files_deleted: usize,
    pub credentials_cleared: usize,
    pub message: String,
    pub error: String,
    pub locked_remaining_secs: u64,
}

#[tauri::command]
pub async fn reset_password_status() -> ResetPasswordStatus {
    tauri::async_runtime::spawn_blocking(|| {
        let configured = !crate::dpapi_get(DPAPI_RESET_PWD_KEY).trim().is_empty();
        let now = now_unix_secs();
        let (fails, locked_until) = reset_lockout_store()
            .lock()
            .map(|g| *g)
            .unwrap_or((0, 0));
        let remaining = locked_until.saturating_sub(now);
        ResetPasswordStatus {
            configured,
            failed_attempts: if remaining == 0 && locked_until > 0 { 0 } else { fails },
            locked_remaining_secs: remaining,
        }
    })
    .await
    .unwrap_or(ResetPasswordStatus {
        configured: false,
        failed_attempts: 0,
        locked_remaining_secs: 0,
    })
}

#[tauri::command]
pub async fn reset_password_set(
    current_password: Option<String>,
    new_password: String,
) -> ResetActionResult {
    tauri::async_runtime::spawn_blocking(move || {
        let new_pwd = new_password.trim();
        if new_pwd.chars().count() < 6 {
            return ResetActionResult {
                ok: false,
                message: String::new(),
                error: "清零保护密码长度至少需要 6 位字符".to_string(),
                locked_remaining_secs: 0,
            };
        }
        if new_pwd.len() > 128 {
            return ResetActionResult {
                ok: false,
                message: String::new(),
                error: "清零保护密码长度不能超过 128 字节".to_string(),
                locked_remaining_secs: 0,
            };
        }

        let now = now_unix_secs();
        if let Ok(mut g) = reset_lockout_store().lock() {
            if g.1 > now {
                let rem = g.1 - now;
                return ResetActionResult {
                    ok: false,
                    message: String::new(),
                    error: format!("密码错误次数过多，已安全锁定，请 {rem} 秒后再试"),
                    locked_remaining_secs: rem,
                };
            }
            if g.1 > 0 && g.1 <= now {
                g.0 = 0;
                g.1 = 0;
                persist_reset_lockout(0, 0);
            }
        }

        let existing = crate::dpapi_get(DPAPI_RESET_PWD_KEY);
        if !existing.trim().is_empty() {
            let cur = current_password.unwrap_or_default();
            if !verify_stored_reset_password(&existing, cur.trim()) {
                let mut rem = 0u64;
                if let Ok(mut g) = reset_lockout_store().lock() {
                    g.0 = g.0.saturating_add(1);
                    if g.0 >= RESET_MAX_FAILURES {
                        g.1 = now + RESET_LOCKOUT_SECS;
                        rem = RESET_LOCKOUT_SECS;
                    }
                    persist_reset_lockout(g.0, g.1);
                }
                return ResetActionResult {
                    ok: false,
                    message: String::new(),
                    error: if rem > 0 {
                        format!("当前密码错误已达 {RESET_MAX_FAILURES} 次，已锁定 {rem} 秒")
                    } else {
                        "当前清零密码验证失败，请核对后重试".to_string()
                    },
                    locked_remaining_secs: rem,
                };
            }
        }

        let salt = generate_reset_salt_hex(new_pwd);
        let hash = hash_reset_password(&salt, new_pwd);
        let payload = format!("v2:{RESET_HASH_ROUNDS}:{salt}:{hash}");
        if !crate::dpapi_set(DPAPI_RESET_PWD_KEY, &payload) {
            return ResetActionResult {
                ok: false,
                message: String::new(),
                error: "写入本机 DPAPI 安全保险库失败".to_string(),
                locked_remaining_secs: 0,
            };
        }
        if let Ok(mut g) = reset_lockout_store().lock() {
            g.0 = 0;
            g.1 = 0;
            persist_reset_lockout(0, 0);
        }
        ResetActionResult {
            ok: true,
            message: if existing.trim().is_empty() {
                "清零保护密码已加密写入本机 Windows DPAPI 保险库".to_string()
            } else {
                "清零保护密码已更新并重新加密保存".to_string()
            },
            error: String::new(),
            locked_remaining_secs: 0,
        }
    })
    .await
    .unwrap_or(ResetActionResult {
        ok: false,
        message: String::new(),
        error: "后台任务执行异常".to_string(),
        locked_remaining_secs: 0,
    })
}

fn remove_file_and_sqlite_sidecars(path: &Path) -> usize {
    let mut removed = 0usize;
    let suffixes = ["", "-wal", "-shm", "-journal"];
    let raw = path.to_string_lossy().to_string();
    for suf in suffixes {
        let candidate = PathBuf::from(format!("{raw}{suf}"));
        if candidate.is_file() && fs::remove_file(&candidate).is_ok() {
            removed += 1;
        }
    }
    removed
}

fn clear_dir_contents(dir: &Path) -> usize {
    let mut removed = 0usize;
    if !dir.is_dir() {
        return 0;
    }
    if let Ok(entries) = fs::read_dir(dir) {
        for ent in entries.flatten() {
            let p = ent.path();
            if p.is_dir() {
                removed += clear_dir_contents(&p);
                let _ = fs::remove_dir(&p);
            } else if p.is_file() && fs::remove_file(&p).is_ok() {
                removed += 1;
            }
        }
    }
    removed
}

fn wipe_qts_runtime_data(include_credentials: bool) -> usize {
    let mut removed = 0usize;
    let business_dbs = [
        "ledger.db",
        "ledger.sqlite",
        "ledger.sqlite3",
        "meta.db",
        "alerts.db",
        "watchlist.db",
        "trading_list.db",
        "experiments.db",
        "strategies.db",
        "approvals.db",
        "factors.db",
        "quant_store.db",
    ];
    let json_files = ["mars_forward_sim.json", "market_sync.json"];

    for root in discover_qts_meta_roots() {
        let mut stack = vec![root];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for ent in entries.flatten() {
                let p = ent.path();
                if p.is_dir() {
                    let name = p
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("")
                        .to_lowercase();
                    if name == "gates" {
                        removed += clear_dir_contents(&p);
                    } else if name != ".git"
                        && name != "node_modules"
                        && name != ".venv"
                        && name != "lake"
                        && name != "run"
                    {
                        stack.push(p);
                    }
                } else if p.is_file() {
                    let fname = p
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("")
                        .to_lowercase();
                    if business_dbs.contains(&fname.as_str()) {
                        removed += remove_file_and_sqlite_sidecars(&p);
                    } else if json_files.contains(&fname.as_str()) {
                        if fs::remove_file(&p).is_ok() {
                            removed += 1;
                        }
                    } else if include_credentials && fname == "api.db" {
                        removed += remove_file_and_sqlite_sidecars(&p);
                    }
                }
            }
        }
    }
    removed
}

#[tauri::command]
pub async fn factory_reset_all_data(
    password: String,
    include_credentials: bool,
    export_backup_first: bool,
    workspace_snapshot_json: Option<String>,
) -> FactoryResetResult {
    tauri::async_runtime::spawn_blocking(move || {
        let now = now_unix_secs();
        if let Ok(mut g) = reset_lockout_store().lock() {
            if g.1 > now {
                let rem = g.1 - now;
                return FactoryResetResult {
                    ok: false,
                    backup_path: String::new(),
                    files_deleted: 0,
                    credentials_cleared: 0,
                    message: String::new(),
                    error: format!("清零密码错误次数过多，已锁定，请 {rem} 秒后再试"),
                    locked_remaining_secs: rem,
                };
            }
            if g.1 > 0 && g.1 <= now {
                g.0 = 0;
                g.1 = 0;
                persist_reset_lockout(0, 0);
            }
        }

        let stored = crate::dpapi_get(DPAPI_RESET_PWD_KEY);
        if stored.trim().is_empty() {
            return FactoryResetResult {
                ok: false,
                backup_path: String::new(),
                files_deleted: 0,
                credentials_cleared: 0,
                message: String::new(),
                error: "尚未设置清零保护密码，请先设置密码后再执行清零".to_string(),
                locked_remaining_secs: 0,
            };
        }

        if !verify_stored_reset_password(&stored, password.trim()) {
            let mut rem = 0u64;
            if let Ok(mut g) = reset_lockout_store().lock() {
                g.0 = g.0.saturating_add(1);
                if g.0 >= RESET_MAX_FAILURES {
                    g.1 = now + RESET_LOCKOUT_SECS;
                    rem = RESET_LOCKOUT_SECS;
                }
                persist_reset_lockout(g.0, g.1);
            }
            return FactoryResetResult {
                ok: false,
                backup_path: String::new(),
                files_deleted: 0,
                credentials_cleared: 0,
                message: String::new(),
                error: if rem > 0 {
                    format!("清零密码连续错误 {RESET_MAX_FAILURES} 次，已安全锁定 {rem} 秒")
                } else {
                    "清零密码错误，已拦截清零操作".to_string()
                },
                locked_remaining_secs: rem,
            };
        }

        // 密码通过，重置错误计数并持久化
        if let Ok(mut g) = reset_lockout_store().lock() {
            g.0 = 0;
            g.1 = 0;
            persist_reset_lockout(0, 0);
        }

        // 1. 可选：清零前先导出应急备份到桌面（避免落入即将清空的 FCOS-Data）
        let mut backup_path = String::new();
        if export_backup_first {
            let stamp = now_iso_utc()
                .replace(['-', ':'], "")
                .replace('T', "_")
                .replace('Z', "");
            let desktop_target = std::env::var("USERPROFILE")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .map(|home| {
                    PathBuf::from(home)
                        .join("Desktop")
                        .join(format!("FCOS-pre-reset-backup-{stamp}.zip"))
                })
                .filter(|p| p.parent().map(|d| d.is_dir()).unwrap_or(false))
                .map(|p| p.to_string_lossy().to_string());
            let export_res = migration_export_bundle_native(workspace_snapshot_json, desktop_target);
            if !export_res.ok {
                return FactoryResetResult {
                    ok: false,
                    backup_path: String::new(),
                    files_deleted: 0,
                    credentials_cleared: 0,
                    message: String::new(),
                    error: format!("清零前应急备份失败，已中止清零：{}", export_res.error),
                    locked_remaining_secs: 0,
                };
            }
            backup_path = export_res.bundle_path;
        }

        // 2. 暂停所有托管 QTS 守护进程并释放 SQLite 文件句柄
        crate::bridge::pause_managed_daemons_for_reset(include_credentials);
        thread::sleep(Duration::from_millis(450));

        let mut files_deleted = 0usize;

        // 3. 清理 %LOCALAPPDATA%\FCOS-Data（保留目录本身，清零全部数据文件）
        let data_root = unified_data_root();
        files_deleted += clear_dir_contents(&data_root);

        // 4. 清理 %LOCALAPPDATA%\FCOS\workspace 与 logs（严禁碰 secrets/）
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            if !local.trim().is_empty() {
                let fcos_dir = PathBuf::from(&local).join("FCOS");
                files_deleted += clear_dir_contents(&fcos_dir.join("workspace"));
                files_deleted += clear_dir_contents(&fcos_dir.join("logs"));
            }
        }

        // 5. 清理 FCOS-QTS-Bridge\outbox
        files_deleted += clear_dir_contents(&bridge_root_dir().join("outbox"));

        // 6. 清理 QTS 业务内嵌 SQLite 与仿真记录，并立即重建干净的 0 记录 PAPER 空账本
        //    （严格保持 apid 只读边界，防止清零后刷新出现“账本不可读 / 状态不可信”）
        files_deleted += wipe_qts_runtime_data(include_credentials);
        crate::bridge::bootstrap_clean_paper_ledger_if_found();

        // 7. 彻底恢复出厂模式：同时清空 DPAPI 中的用户密钥与服务凭据（保留清零保护密码）
        let credentials_cleared = if include_credentials {
            crate::dpapi_wipe_user_credentials_preserving_reset_pwd()
        } else {
            0
        };

        // 8. 重置后台容灾状态内存
        if let Ok(mut st) = dr_daemon_status_store().write() {
            *st = DrDaemonStatus::default();
        }

        let summary = if include_credentials {
            format!(
                "已完成彻底恢复出厂：清理 {files_deleted} 个数据文件，清空 {credentials_cleared} 项密钥凭据（保留清零保护密码）"
            )
        } else {
            format!(
                "已完成业务数据清零：清理 {files_deleted} 个数据文件（已保留 API Key 与 CLI 授权登录）"
            )
        };

        FactoryResetResult {
            ok: true,
            backup_path,
            files_deleted,
            credentials_cleared,
            message: summary,
            error: String::new(),
            locked_remaining_secs: 0,
        }
    })
    .await
    .unwrap_or(FactoryResetResult {
        ok: false,
        backup_path: String::new(),
        files_deleted: 0,
        credentials_cleared: 0,
        message: String::new(),
        error: "数据清零执行异常".to_string(),
        locked_remaining_secs: 0,
    })
}

#[cfg(test)]
mod security_tests {
    use super::*;

    #[test]
    fn manifest_rel_path_blocks_traversal_absolute_and_unc() {
        assert!(validate_safe_manifest_rel_path("fcos_core/fcos_core.sqlite").is_ok());
        assert!(validate_safe_manifest_rel_path("qts_dbs/meta.db").is_ok());
        assert!(validate_safe_manifest_rel_path("../secrets/fcos_credentials.dpapi.json").is_err());
        assert!(validate_safe_manifest_rel_path("C:\\Windows\\System32\\cmd.exe").is_err());
        assert!(validate_safe_manifest_rel_path("\\\\attacker\\share\\probe").is_err());
        assert!(validate_safe_manifest_rel_path("/etc/passwd").is_err());
        assert!(validate_safe_manifest_rel_path("a/../b").is_err());
    }

    #[test]
    fn obsidian_dir_blocks_unc_traversal_and_system_roots() {
        assert!(resolve_obsidian_dir(Some("\\\\evil-smb\\share\\vault".to_string())).is_err());
        assert!(resolve_obsidian_dir(Some("D:\\Obsidian\\..\\Windows".to_string())).is_err());
        assert!(resolve_obsidian_dir(Some("C:/Windows/System32".to_string())).is_err());
        assert!(resolve_obsidian_dir(Some("C:\\Program Files\\FCOS".to_string())).is_err());
        assert!(resolve_obsidian_dir(Some("C:\\".to_string())).is_err());
        assert!(resolve_obsidian_dir(Some("C:\\Users\\alice\\AppData\\Local\\FCOS\\secrets".to_string())).is_err());
        assert!(resolve_obsidian_dir(Some("D:\\MyObsidian\\FCOS_DR".to_string())).is_ok());
    }

    #[test]
    fn reset_password_supports_v2_and_legacy_v1() {
        let salt = "0123456789abcdef0123456789abcdef";
        let v2_hash = hash_reset_password_rounds(salt, "StrongPwd#2026", 30_000);
        let v2_stored = format!("v2:30000:{salt}:{v2_hash}");
        assert!(verify_stored_reset_password(&v2_stored, "StrongPwd#2026"));
        assert!(!verify_stored_reset_password(&v2_stored, "WrongPwd"));

        let v1_hash = hash_reset_password_rounds(salt, "LegacyPwd123", RESET_LEGACY_HASH_ROUNDS);
        let v1_stored = format!("v1:{salt}:{v1_hash}");
        assert!(verify_stored_reset_password(&v1_stored, "LegacyPwd123"));
        assert!(!verify_stored_reset_password(&v1_stored, "WrongPwd"));
    }
}
