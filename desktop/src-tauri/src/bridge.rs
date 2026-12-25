use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock, RwLock};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

static SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);

pub fn is_shutting_down() -> bool {
    SHUTTING_DOWN.load(Ordering::SeqCst)
}
static ACTIVE_PROXY_CONNS: AtomicUsize = AtomicUsize::new(0);
static ACTIVE_WS_CONNS: AtomicUsize = AtomicUsize::new(0);
const MAX_PROXY_CONNS: usize = 64;
const MAX_WS_CONNS: usize = 16;
const MAX_PROXY_BODY_BYTES: usize = 4 * 1024 * 1024;
static OUTBOX_WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static SESSION_NONCE: OnceLock<String> = OnceLock::new();
const MAX_QUOTE_STORE_ENTRIES: usize = 500;
const OUTBOX_RETENTION_DAYS: usize = 30;
const DPAPI_PAPER_ACCT_KEY: &str = "qts_ibkr_paper_account_id";

fn generate_session_nonce() -> String {
    let mut raw = [0u8; 32];
    #[cfg(target_os = "windows")]
    {
        #[link(name = "advapi32")]
        extern "system" {
            fn SystemFunction036(buf: *mut u8, len: u32) -> u8;
        }
        let ok = unsafe { SystemFunction036(raw.as_mut_ptr(), raw.len() as u32) };
        if ok == 0 {
            let ns = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let seed = format!("fcos-{}-{}", std::process::id(), ns);
            let h1 = sha256_short_hex(seed.as_bytes());
            let h2 = sha256_short_hex(format!("{}-b", seed).as_bytes());
            return format!("{}{}", h1, h2);
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let ns = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seed = format!("fcos-{}-{}", std::process::id(), ns);
        let h1 = sha256_short_hex(seed.as_bytes());
        let h2 = sha256_short_hex(format!("{}-b", seed).as_bytes());
        return format!("{}{}", h1, h2);
    }
    let mut out = String::with_capacity(64);
    for b in raw {
        out.push_str(&format!("{:02x}", b));
    }
    out
}

pub fn session_nonce() -> &'static str {
    SESSION_NONCE.get_or_init(generate_session_nonce).as_str()
}

fn ct_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() || ab.is_empty() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn session_cookie_name() -> String {
    format!("fcos_qts_sid_{}", *PROXY_PORT.get().unwrap_or(&18730))
}

fn cookie_has_session(header_str: &str, expected: &str) -> bool {
    let want_name = session_cookie_name();
    for line in header_str.split("\r\n") {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("cookie") {
                for part in v.split(';') {
                    if let Some((ck, cv)) = part.trim().split_once('=') {
                        if ck.trim() == want_name && ct_eq(cv.trim(), expected) {
                            return true;
                        }
                    }
                }
            }
        }
    }
    false
}

fn header_has_session(header_str: &str, expected: &str) -> bool {
    extract_header_value(header_str, "x-fcos-session")
        .map(|v| ct_eq(v.trim(), expected))
        .unwrap_or(false)
}

fn user_desktop_dir() -> Option<PathBuf> {
    std::env::var("USERPROFILE")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(|p| PathBuf::from(p).join("Desktop"))
}

const DEFAULT_QTS_APID_ADDR: &str = "127.0.0.1:8730";
const DPAPI_QTS_TOKEN_KEY: &str = "qts_auto_owner_token";
const DPAPI_QTS_META_KEY: &str = "qts_auto_owner_token_meta";
const AUTO_TOKEN_DAYS: u64 = 30;
const AUTO_TOKEN_RENEW_BEFORE_DAYS: u64 = 7;

fn qts_apid_socket_addr() -> SocketAddr {
    SocketAddr::from(([127, 0, 0, 1], 8730))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LiveQuote {
    pub symbol: String,
    pub exchange: String,
    pub currency: String,
    pub market_data_type: String, // REALTIME | DELAYED | FROZEN
    pub session: String,          // PRE_MARKET | REGULAR | AFTER_HOURS
    pub bid: String,
    pub ask: String,
    pub last: String,
    pub prev_close: String,
    pub change_pct: String,
    pub session_volume: String,
    pub adv20_ratio: String,
    pub exchange_ts_utc: String,
    pub received_at_utc: String,
    pub stale: bool,
}

#[derive(Debug, Serialize)]
pub struct BridgeStatus {
    pub qts_apid_online: bool,
    pub qts_apid_addr: String,
    pub qts_proxy_url: String,
    pub qts_auth_url: String,
    pub qts_session_token: String,
    pub bridge_dir: String,
    pub outbox_today_count: usize,
    pub outbox_total_count: usize,
    pub live_quote_count: usize,
    pub qts_auto_auth_ready: bool,
    pub qts_managed_by_fcos: bool,
    pub qts_token_id_hint: String,
}

#[derive(Debug, Serialize)]
pub struct QtsStartResult {
    pub ok: bool,
    pub apid_online: bool,
    pub auto_auth_ready: bool,
    pub token_id_hint: String,
    pub message: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct AutoTokenMeta {
    token_id: String,
    issued_epoch: u64,
    days: u64,
}

#[derive(Debug, Serialize)]
pub struct EnvelopeWriteResult {
    pub ok: bool,
    pub deduplicated: bool,
    pub envelope_id: String,
    pub content_digest: String,
    pub file_path: String,
}

struct ManagedApid {
    child: Child,
    #[cfg(target_os = "windows")]
    job: Option<crate::win_job::ScopedChildJob>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TokenVerifyResult {
    Valid,
    Unauthorized,
    TransientError,
}

type SeenEnvelopeCache = (String, HashSet<String>, VecDeque<String>);
type SignalGroupItem = (String, String, String, String, String);

static QUOTE_STORE: OnceLock<RwLock<HashMap<String, LiveQuote>>> = OnceLock::new();
static SEEN_ENVELOPES: OnceLock<Mutex<SeenEnvelopeCache>> = OnceLock::new();
static PROXY_PORT: OnceLock<u16> = OnceLock::new();
static AUTO_TOKEN_CACHE: OnceLock<RwLock<String>> = OnceLock::new();
static AUTO_TOKEN_ID_HINT: OnceLock<RwLock<String>> = OnceLock::new();
static MANAGED_APID_CHILD: OnceLock<Mutex<Option<ManagedApid>>> = OnceLock::new();
static MANAGED_PAPER_CHILDREN: OnceLock<Mutex<HashMap<String, ManagedApid>>> = OnceLock::new();
static APID_LIFECYCLE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static PAPER_STACK_DESIRED: AtomicBool = AtomicBool::new(false);
static AUTOPILOT_INTEL_ENABLED: AtomicBool = AtomicBool::new(true);
static INTEL_SCAN_INTERVAL_SECS: AtomicU64 = AtomicU64::new(180);

#[derive(Debug, Clone, Serialize)]
pub struct AutonomousDaemonStatus {
    pub running: bool,
    pub paper_autostart: bool,
    pub scan_interval_secs: u64,
    pub last_scan_utc: String,
    pub total_scans: u64,
    pub signals_pushed: u64,
    pub injection_blocked: u64,
    pub last_summary: String,
}

static AUTO_DAEMON_STATUS: OnceLock<RwLock<AutonomousDaemonStatus>> = OnceLock::new();

fn auto_daemon_status_store() -> &'static RwLock<AutonomousDaemonStatus> {
    AUTO_DAEMON_STATUS.get_or_init(|| {
        RwLock::new(AutonomousDaemonStatus {
            running: true,
            paper_autostart: load_paper_autostart_pref(),
            scan_interval_secs: INTEL_SCAN_INTERVAL_SECS.load(Ordering::Relaxed),
            last_scan_utc: String::new(),
            total_scans: 0,
            signals_pushed: 0,
            injection_blocked: 0,
            last_summary: "后台 24×7 Rust 市场检索与信号引擎已就绪".to_string(),
        })
    })
}

#[tauri::command]
pub async fn set_intel_scan_interval_secs(secs: u64) -> u64 {
    let clamped = secs.clamp(60, 1800);
    INTEL_SCAN_INTERVAL_SECS.store(clamped, Ordering::Relaxed);
    tauri::async_runtime::spawn_blocking(move || {
        if let Ok(mut st) = auto_daemon_status_store().write() {
            st.scan_interval_secs = clamped;
        }
        clamped
    })
    .await
    .unwrap_or(clamped)
}

#[tauri::command]
pub async fn set_autonomous_intel_enabled(enabled: bool) -> bool {
    AUTOPILOT_INTEL_ENABLED.store(enabled, Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || {
        if let Ok(mut st) = auto_daemon_status_store().write() {
            st.running = enabled;
            st.last_summary = if enabled {
                "后台 24×7 Rust 市场检索与信号引擎已恢复运行".to_string()
            } else {
                "后台 24×7 Rust 市场检索与信号引擎已按指令暂停".to_string()
            };
        }
        enabled
    })
    .await
    .unwrap_or(enabled)
}

fn paper_prefs_path() -> PathBuf {
    let base = std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("FCOS");
    let _ = fs::create_dir_all(&base);
    base.join("paper_autostart_prefs.json")
}

fn load_paper_autostart_pref() -> bool {
    let path = paper_prefs_path();
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(b) = v.get("paper_autostart").and_then(|x| x.as_bool()) {
                return b;
            }
        }
    }
    // 默认开启（登录/启动检测到已加密保存 DU* 账号即自动拉起 PAPER 全自动栈）
    true
}

fn daemon_stderr_stdio(daemon_name: &str) -> Stdio {
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("FCOS")
        .join("logs");
    let _ = fs::create_dir_all(&base);
    let log_path = base.join(format!("qts_{}_stderr.log", daemon_name));
    if let Ok(meta) = fs::metadata(&log_path) {
        if meta.len() > 0 {
            let prev = base.join(format!("qts_{}_stderr.log.prev", daemon_name));
            let _ = fs::remove_file(&prev);
            let _ = fs::rename(&log_path, &prev);
        }
    }
    match OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&log_path)
    {
        Ok(f) => Stdio::from(f),
        Err(_) => Stdio::null(),
    }
}

fn managed_paper_children() -> &'static Mutex<HashMap<String, ManagedApid>> {
    MANAGED_PAPER_CHILDREN.get_or_init(|| Mutex::new(HashMap::new()))
}

fn stop_managed_paper_stack_unlocked() {
    if let Ok(mut map) = managed_paper_children().lock() {
        for (_, mut managed) in map.drain() {
            #[cfg(target_os = "windows")]
            if let Some(ref job) = managed.job {
                job.terminate();
            }
            let _ = managed.child.kill();
            let _ = managed.child.wait();
        }
    }
}

fn auto_token_cache() -> &'static RwLock<String> {
    AUTO_TOKEN_CACHE.get_or_init(|| RwLock::new(String::new()))
}

fn auto_token_id_hint() -> &'static RwLock<String> {
    AUTO_TOKEN_ID_HINT.get_or_init(|| RwLock::new(String::new()))
}

fn managed_apid_child() -> &'static Mutex<Option<ManagedApid>> {
    MANAGED_APID_CHILD.get_or_init(|| Mutex::new(None))
}

fn apid_lifecycle_lock() -> &'static Mutex<()> {
    APID_LIFECYCLE_LOCK.get_or_init(|| Mutex::new(()))
}

fn mask_token_id(id: &str) -> String {
    let chars: Vec<char> = id.chars().collect();
    if chars.len() <= 8 {
        id.to_string()
    } else {
        let head: String = chars[..4].iter().collect();
        let tail: String = chars[chars.len() - 4..].iter().collect();
        format!("{}••••{}", head, tail)
    }
}

fn get_cached_auto_token() -> Option<String> {
    let tok = auto_token_cache().read().ok()?.clone();
    if tok.is_empty() {
        None
    } else {
        Some(tok)
    }
}

fn is_managed_child_alive() -> bool {
    let Ok(mut slot) = managed_apid_child().lock() else {
        return false;
    };
    if let Some(managed) = slot.as_mut() {
        match managed.child.try_wait() {
            Ok(None) => return true,
            _ => {
                *slot = None;
                return false;
            }
        }
    }
    false
}

fn stop_managed_child_unlocked() {
    if let Ok(mut slot) = managed_apid_child().lock() {
        if let Some(mut managed) = slot.take() {
            // Terminate the per-instance Job Object first so Windows venv launcher stub AND
            // its spawned Python312\python.exe apid child are terminated together with 0 orphans.
            #[cfg(target_os = "windows")]
            if let Some(ref job) = managed.job {
                job.terminate();
            }
            let _ = managed.child.kill();
            let _ = managed.child.wait();
        }
    }
}

pub fn stop_managed_qts_apid() {
    SHUTTING_DOWN.store(true, Ordering::SeqCst);
    // 非阻塞快速尝试拿锁并终止全部托管子进程（apid + PAPER 模拟盘执行栈），避免 UI 退出卡死与孤儿进程残留
    let _guard = apid_lifecycle_lock().try_lock();
    stop_managed_paper_stack_unlocked();
    stop_managed_child_unlocked();
}

/// 供一键数据清零调用：临时停止所有托管 QTS 子进程并清空内存缓存，但不置位 SHUTTING_DOWN，
/// 以便清零完成后页面重载可按全新空库平滑重启。
pub fn pause_managed_daemons_for_reset(clear_token_cache: bool) {
    PAPER_STACK_DESIRED.store(false, Ordering::SeqCst);
    {
        let _guard = apid_lifecycle_lock().lock();
        stop_managed_paper_stack_unlocked();
        stop_managed_child_unlocked();
    }
    if let Some(store) = QUOTE_STORE.get() {
        if let Ok(mut w) = store.write() {
            w.clear();
        }
    }
    if let Some(seen) = SEEN_ENVELOPES.get() {
        if let Ok(mut g) = seen.lock() {
            g.0.clear();
            g.1.clear();
            g.2.clear();
        }
    }
    if let Some(st_lock) = AUTO_DAEMON_STATUS.get() {
        if let Ok(mut st) = st_lock.write() {
            st.last_scan_utc.clear();
            st.total_scans = 0;
            st.signals_pushed = 0;
            st.injection_blocked = 0;
            st.last_summary = "已完成数据清零，后台 24×7 市场检索引擎待命".to_string();
        }
    }
    if clear_token_cache {
        if let Some(tok) = AUTO_TOKEN_CACHE.get() {
            if let Ok(mut w) = tok.write() {
                w.clear();
            }
        }
        if let Some(hint) = AUTO_TOKEN_ID_HINT.get() {
            if let Ok(mut w) = hint.write() {
                w.clear();
            }
        }
    }
}

pub fn trigger_emergency_halt_via_bridge() -> bool {
    let Some(token) = get_cached_auto_token() else {
        return false;
    };
    let addr = qts_apid_socket_addr();
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_secs(2)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let body = serde_json::json!({
        "request_id": format!("tray-halt-{}", now_ms),
        "name": "stop_new_orders",
        "params": {
            "reason": "FCOS 系统托盘一键紧急停单 (HALT)"
        }
    })
    .to_string();
    let req = format!(
        "POST /v1/commands HTTP/1.1\r\nHost: 127.0.0.1:8730\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        token.trim(),
        body.len(),
        body
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 256];
    match stream.read(&mut buf) {
        Ok(n) if n > 0 => {
            let head = String::from_utf8_lossy(&buf[..n]);
            head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
        }
        _ => false,
    }
}

fn locate_qts_backend() -> Option<(PathBuf, PathBuf)> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(env_root) = std::env::var("QTS_ROOT") {
        if !env_root.trim().is_empty() {
            roots.push(PathBuf::from(env_root));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            roots.push(parent.join("qts-backend"));
            roots.push(parent.join("量化自动交易系统"));
        }
    }
    if let Some(desktop) = user_desktop_dir() {
        roots.push(desktop.join("量化自动交易系统"));
    }
    roots.push(PathBuf::from(r"..\量化自动交易系统"));

    for root in roots {
        if !root.join("server").join("app").join("__main__.py").is_file() {
            continue;
        }
        let venv_py = root.join(".venv").join("Scripts").join("python.exe");
        if venv_py.is_file() {
            return Some((root, venv_py));
        }
        let unix_py = root.join(".venv").join("bin").join("python");
        if unix_py.is_file() {
            return Some((root, unix_py));
        }
    }
    None
}

fn verify_token_against_apid(token: &str) -> TokenVerifyResult {
    if token.trim().is_empty() {
        return TokenVerifyResult::Unauthorized;
    }
    let addr = qts_apid_socket_addr();
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(500)) else {
        return TokenVerifyResult::TransientError;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let req = format!(
        "GET /v1/whoami HTTP/1.1\r\nHost: 127.0.0.1:8730\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
        token.trim()
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return TokenVerifyResult::TransientError;
    }
    let mut buf = [0u8; 512];
    let Ok(n) = stream.read(&mut buf) else {
        return TokenVerifyResult::TransientError;
    };
    let head = String::from_utf8_lossy(&buf[..n]);
    if head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200") {
        TokenVerifyResult::Valid
    } else if head.starts_with("HTTP/1.1 401") || head.starts_with("HTTP/1.0 401") {
        TokenVerifyResult::Unauthorized
    } else {
        TokenVerifyResult::TransientError
    }
}

fn issue_owner_token_into_dpapi(qts_root: &Path, python_exe: &Path) -> Option<(String, String)> {
    let raw_user = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "owner".to_string());
    let clean_name: String = raw_user
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(32)
        .collect();
    let token_name = if clean_name.is_empty() {
        "owner".to_string()
    } else {
        clean_name
    };

    let mut cmd = Command::new(python_exe);
    cmd.current_dir(qts_root)
        .args([
            "-m",
            "server.app",
            "token",
            "issue",
            "--name",
            &token_name,
            "--role",
            "owner",
            "--days",
            &AUTO_TOKEN_DAYS.to_string(),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let child = cmd.spawn().ok()?;
    let out = crate::wait_child_with_timeout(child, Duration::from_secs(15))?;
    if !out.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut issued_token = String::new();
    let mut issued_id = String::new();
    for line in stdout.lines() {
        if let Some(pos) = line.find("qts_") {
            let candidate = line[pos..].trim();
            if !candidate.is_empty() {
                issued_token = candidate.to_string();
                let parts: Vec<&str> = candidate.split('_').collect();
                if parts.len() >= 2 {
                    issued_id = parts[1].to_string();
                }
            }
        }
    }
    if issued_token.is_empty() {
        return None;
    }

    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let meta = AutoTokenMeta {
        token_id: issued_id.clone(),
        issued_epoch: now_secs,
        days: AUTO_TOKEN_DAYS,
    };
    let meta_json = serde_json::to_string(&meta).unwrap_or_default();

    if !crate::dpapi_set(DPAPI_QTS_TOKEN_KEY, &issued_token)
        || !crate::dpapi_set(DPAPI_QTS_META_KEY, &meta_json)
    {
        return None;
    }

    if let Ok(mut c) = auto_token_cache().write() {
        *c = issued_token.clone();
    }
    let hint = mask_token_id(&issued_id);
    if let Ok(mut h) = auto_token_id_hint().write() {
        *h = hint.clone();
    }
    Some((issued_token, hint))
}

fn apid_stderr_stdio() -> Stdio {
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("FCOS")
        .join("logs");
    let _ = fs::create_dir_all(&base);
    let log_path = base.join("qts_apid_stderr.log");
    // Preserve previous crash traceback across restarts by rotating non-empty log to .prev
    if let Ok(meta) = fs::metadata(&log_path) {
        if meta.len() > 0 {
            let prev = base.join("qts_apid_stderr.log.prev");
            let _ = fs::remove_file(&prev);
            let _ = fs::rename(&log_path, &prev);
        }
    }
    match OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&log_path)
    {
        Ok(f) => Stdio::from(f),
        Err(_) => Stdio::null(),
    }
}

fn ensure_clean_paper_ledger_initialized(qts_root: &Path, python_exe: &Path) -> bool {
    let ledger_path = qts_root.join("data").join("ledger.db");
    if ledger_path.is_file() {
        return true;
    }
    let script = concat!(
        "from datetime import UTC, datetime; ",
        "from pathlib import Path; ",
        "from server.domain.enums import Mode; ",
        "from server.domain.modes import HaltState; ",
        "from server.storage.ledger import LedgerRepository, open_ledger; ",
        "from server.storage.migrate import current_revision, head_revision, upgrade; ",
        "p = Path('data/ledger.db'); ",
        "p.parent.mkdir(parents=True, exist_ok=True); ",
        "head = head_revision(); ",
        "upgrade(p, head) if (not p.exists() or current_revision(p) != head) else None; ",
        "eng = open_ledger(p, read_only=False); ",
        "repo = LedgerRepository(eng); ",
        "repo.append_mode_change('bootstrap-paper-init', Mode.PAPER, HaltState(halted=False), datetime.now(UTC), 'system-bootstrap') if repo.latest_mode() is None else None; ",
        "eng.dispose()"
    );
    let mut cmd = Command::new(python_exe);
    cmd.current_dir(qts_root)
        .args(["-c", script])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.status().map(|s| s.success()).unwrap_or(false) && ledger_path.is_file()
}

pub(crate) fn bootstrap_clean_paper_ledger_if_found() {
    if let Some((qts_root, python_exe)) = locate_qts_backend() {
        let _ = ensure_clean_paper_ledger_initialized(&qts_root, &python_exe);
    }
}

fn spawn_managed_apid(qts_root: &Path, python_exe: &Path) -> bool {
    if SHUTTING_DOWN.load(Ordering::SeqCst) {
        return false;
    }
    // 全新环境或一键数据清零后若 ledger.db 尚不存在，启动 apid 前先初始化干净的 0 记录 PAPER 账本，
    // 严格保持 apid 自身只读单写者边界，同时消除“账本不可读 / 未知 状态不可信”误报。
    let _ = ensure_clean_paper_ledger_initialized(qts_root, python_exe);
    let mut cmd = Command::new(python_exe);
    cmd.current_dir(qts_root)
        .args(["-m", "server.app", "apid"])
        .env("FCOS_MANAGED_QTS", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(apid_stderr_stdio());
    // 从 DPAPI 保险库透传 Polygon 行情密钥到受管子进程内存环境变量（不落盘、不进命令行）
    let polygon_key = crate::dpapi_get("polygon");
    if !polygon_key.trim().is_empty() {
        cmd.env("POLYGON_API_KEY", polygon_key.trim());
    }
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    match cmd.spawn() {
        Ok(child) => {
            #[cfg(target_os = "windows")]
            let job = crate::win_job::ScopedChildJob::attach(&child);
            if let Ok(mut slot) = managed_apid_child().lock() {
                *slot = Some(ManagedApid {
                    child,
                    #[cfg(target_os = "windows")]
                    job,
                });
            }
            // 冷启动叠加系统负载 / 科学计算栈导入可能需要 15-25s，放宽至 35s；因退出已改为非阻塞终止，绝不卡死 UI 关闭
            let deadline = std::time::Instant::now() + Duration::from_secs(35);
            while std::time::Instant::now() < deadline {
                if SHUTTING_DOWN.load(Ordering::SeqCst) {
                    stop_managed_child_unlocked();
                    return false;
                }
                if probe_qts_apid_online_fast(Duration::from_millis(45)) {
                    return true;
                }
                if !is_managed_child_alive() {
                    return false;
                }
                thread::sleep(Duration::from_millis(25));
            }
            if probe_qts_apid_online() {
                return true;
            }
            // 超时未能就绪：立即清理该受管子进程树，避免残留孤儿进程
            stop_managed_child_unlocked();
            false
        }
        Err(_) => false,
    }
}

fn verify_market_sync_route(token: &str) -> bool {
    if token.trim().is_empty() {
        return false;
    }
    let addr = qts_apid_socket_addr();
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(500)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let req = format!(
        "GET /v1/market/sync/config HTTP/1.1\r\nHost: 127.0.0.1:8730\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
        token.trim()
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 256];
    let Ok(n) = stream.read(&mut buf) else {
        return false;
    };
    let head = String::from_utf8_lossy(&buf[..n]);
    head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
}

pub fn ensure_qts_backend_internal(force_reissue: bool) -> QtsStartResult {
    let _guard = apid_lifecycle_lock().lock();
    ensure_qts_backend_locked(force_reissue)
}

/// H-9 防本地 8730 端口劫持：若 8730 并非由当前 FCOS 受管子进程监听，则通过 Win32 TCP 表验证监听进程是否为
/// QTS 虚拟环境下的 python.exe；严禁向不明本地进程透传 DPAPI Owner Bearer Token。
#[cfg(target_os = "windows")]
fn find_verified_external_qts_listener_pid() -> Option<u32> {
    #[repr(C)]
    struct MibTcpRowOwnerPid {
        dw_state: u32,
        dw_local_addr: u32,
        dw_local_port: u32,
        dw_remote_addr: u32,
        dw_remote_port: u32,
        dw_owning_pid: u32,
    }
    #[link(name = "iphlpapi")]
    extern "system" {
        fn GetExtendedTcpTable(
            p_tcp_table: *mut u8,
            pdw_size: *mut u32,
            b_order: i32,
            ul_af: u32,
            table_class: u32,
            reserved: u32,
        ) -> u32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> *mut std::ffi::c_void;
        fn QueryFullProcessImageNameW(
            h_process: *mut std::ffi::c_void,
            dw_flags: u32,
            lp_exe_name: *mut u16,
            lpdw_size: *mut u32,
        ) -> i32;
        fn CloseHandle(h_object: *mut std::ffi::c_void) -> i32;
    }

    const AF_INET: u32 = 2;
    const TCP_TABLE_OWNER_PID_LISTENER: u32 = 3;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;

    const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
    let mut size: u32 = 0;
    let mut buf: Vec<u8> = Vec::new();
    let mut rc = ERROR_INSUFFICIENT_BUFFER;
    for _ in 0..4 {
        rc = unsafe {
            GetExtendedTcpTable(
                if buf.is_empty() { std::ptr::null_mut() } else { buf.as_mut_ptr() },
                &mut size,
                0,
                AF_INET,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        };
        if rc == 0 {
            break;
        }
        if rc != ERROR_INSUFFICIENT_BUFFER || size < 4 || size > 4 * 1024 * 1024 {
            return None;
        }
        buf.resize(size as usize + 1024, 0);
        size = buf.len() as u32;
    }
    if rc != 0 || buf.len() < 4 {
        return None;
    }
    let num_entries = u32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
    let row_size = std::mem::size_of::<MibTcpRowOwnerPid>();
    // 优先匹配精确的 127.0.0.1:8730，再匹配 0.0.0.0:8730，防止 0.0.0.0 遮蔽真实监听者
    let mut loopback_pid: Option<u32> = None;
    let mut wildcard_pid: Option<u32> = None;
    for i in 0..num_entries {
        let offset = 4 + i * row_size;
        if offset + row_size > buf.len() {
            break;
        }
        let row = unsafe { std::ptr::read_unaligned(buf.as_ptr().add(offset) as *const MibTcpRowOwnerPid) };
        let port = u16::from_be((row.dw_local_port & 0xFFFF) as u16);
        let addr_bytes = row.dw_local_addr.to_ne_bytes();
        if port == 8730 {
            if addr_bytes == [127, 0, 0, 1] {
                loopback_pid = Some(row.dw_owning_pid);
                break;
            } else if addr_bytes == [0, 0, 0, 0] && wildcard_pid.is_none() {
                wildcard_pid = Some(row.dw_owning_pid);
            }
        }
    }
    let pid = loopback_pid.or(wildcard_pid)?;
    let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if h.is_null() {
        return None;
    }
    let mut path_buf = vec![0u16; 1024];
    let mut path_len: u32 = path_buf.len() as u32;
    let ok = unsafe { QueryFullProcessImageNameW(h, 0, path_buf.as_mut_ptr(), &mut path_len) };
    unsafe {
        CloseHandle(h);
    }
    if ok == 0 || path_len == 0 {
        return None;
    }
    let exe_str = String::from_utf16_lossy(&path_buf[..path_len as usize]);
    let exe_path = PathBuf::from(&exe_str);
    let canon_exe = fs::canonicalize(&exe_path).unwrap_or(exe_path);
    // 严格 Fail-Closed：必须定位到 QTS 仓库的 .venv python.exe 或其 pyvenv.cfg 指向的基础 python.exe，绝不误碰第三方程序
    let (qts_root, expected_py) = locate_qts_backend()?;
    let canon_expected = fs::canonicalize(&expected_py).unwrap_or(expected_py);
    if canon_exe == canon_expected {
        return Some(pid);
    }
    // 兼容 Windows .venv 存根启动器实际运行基础 Python3xx\python.exe 的场景
    if let Ok(cfg) = fs::read_to_string(qts_root.join(".venv").join("pyvenv.cfg")) {
        for line in cfg.lines() {
            if let Some((k, v)) = line.split_once('=') {
                if k.trim().eq_ignore_ascii_case("home") {
                    let base_py = PathBuf::from(v.trim()).join("python.exe");
                    if let Ok(canon_base) = fs::canonicalize(&base_py) {
                        if canon_exe == canon_base {
                            return Some(pid);
                        }
                    }
                }
            }
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn terminate_verified_external_qts_pid(pid: u32) -> bool {
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> *mut std::ffi::c_void;
        fn TerminateProcess(h_process: *mut std::ffi::c_void, exit_code: u32) -> i32;
        fn CloseHandle(h_object: *mut std::ffi::c_void) -> i32;
    }
    const PROCESS_TERMINATE: u32 = 0x0001;
    let h = unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) };
    if h.is_null() {
        return false;
    }
    let ok = unsafe { TerminateProcess(h, 0) != 0 };
    unsafe {
        CloseHandle(h);
    }
    if ok {
        for _ in 0..20 {
            if !probe_qts_apid_online_fast(Duration::from_millis(40)) {
                break;
            }
            thread::sleep(Duration::from_millis(80));
        }
    }
    ok
}

#[cfg(not(target_os = "windows"))]
fn find_verified_external_qts_listener_pid() -> Option<u32> {
    None
}

#[cfg(not(target_os = "windows"))]
fn terminate_verified_external_qts_pid(_pid: u32) -> bool {
    false
}

fn ensure_qts_backend_locked(force_reissue: bool) -> QtsStartResult {
    if SHUTTING_DOWN.load(Ordering::SeqCst) {
        return QtsStartResult {
            ok: false,
            apid_online: false,
            auto_auth_ready: false,
            token_id_hint: String::new(),
            message: "FCOS 正在退出，跳过 QTS 拉起".to_string(),
        };
    }

    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();

    let mut token = crate::dpapi_get(DPAPI_QTS_TOKEN_KEY);
    let meta_raw = crate::dpapi_get(DPAPI_QTS_META_KEY);
    let meta: Option<AutoTokenMeta> = serde_json::from_str(&meta_raw).ok();
    let mut hint = meta
        .as_ref()
        .map(|m| mask_token_id(&m.token_id))
        .unwrap_or_default();

    let expiring_soon = match &meta {
        Some(m) => {
            let valid_secs = m.days.saturating_sub(AUTO_TOKEN_RENEW_BEFORE_DAYS) * 86_400;
            now_secs >= m.issued_epoch.saturating_add(valid_secs)
        }
        None => true,
    };

    // 仅在显式要求重签（force_reissue）时才中断当前健康的受管 apid；令牌临近过期留待冷启动或 401 时无感轮换，避免盘中误杀
    if force_reissue && is_managed_child_alive() {
        stop_managed_child_unlocked();
        thread::sleep(Duration::from_millis(400));
    }

    // Case 1: apid is already listening on 127.0.0.1:8730
    if probe_qts_apid_online() {
        bootstrap_clean_paper_ledger_if_found();
        if !is_managed_child_alive() {
            // 默认禁止外部残留/散装 QTS apid 占用 8730：验真确属 QTS 进程则自动回收并由 FCOS 统一接管，
            // 若属非 QTS 第三方程序则严格不误杀并安全拦截提示。
            if let Some(ext_pid) = find_verified_external_qts_listener_pid() {
                let _ = terminate_verified_external_qts_pid(ext_pid);
                thread::sleep(Duration::from_millis(350));
            } else {
                if let Ok(mut c) = auto_token_cache().write() {
                    c.clear();
                }
                return QtsStartResult {
                    ok: false,
                    apid_online: false,
                    auto_auth_ready: false,
                    token_id_hint: String::new(),
                    message: "安全拦截：127.0.0.1:8730 正被非 QTS 程序占用，已拒绝透传 DPAPI 令牌；请释放 8730 端口后重试".to_string(),
                };
            }
        }
    }

    if probe_qts_apid_online() && is_managed_child_alive() {
        let verify_res = if token.is_empty() {
            TokenVerifyResult::Unauthorized
        } else {
            verify_token_against_apid(&token)
        };
        match verify_res {
            TokenVerifyResult::Valid => {
                let route_ok = verify_market_sync_route(&token);
                if !route_ok {
                    stop_managed_child_unlocked();
                    thread::sleep(Duration::from_millis(400));
                } else {
                    if let Ok(mut c) = auto_token_cache().write() {
                        *c = token;
                    }
                    if let Ok(mut h) = auto_token_id_hint().write() {
                        *h = hint.clone();
                    }
                    return QtsStartResult {
                        ok: true,
                        apid_online: true,
                        auto_auth_ready: true,
                        token_id_hint: hint,
                        message: "QTS apid 已由 FCOS 托管在线，DPAPI 免密会话与研究/行情路由就绪".to_string(),
                    };
                }
            }
            TokenVerifyResult::TransientError => {
                return QtsStartResult {
                    ok: true,
                    apid_online: true,
                    auto_auth_ready: get_cached_auto_token().is_some(),
                    token_id_hint: hint,
                    message: "QTS apid 在线，本次探测暂时繁忙（保留现有托管令牌）".to_string(),
                };
            }
            TokenVerifyResult::Unauthorized => {
                if let Ok(mut c) = auto_token_cache().write() {
                    c.clear();
                }
                stop_managed_child_unlocked();
                thread::sleep(Duration::from_millis(400));
            }
        }
    }

    // Case 2: apid is offline -> locate QTS backend, ensure fresh DPAPI token, then start apid
    let Some((qts_root, python_exe)) = locate_qts_backend() else {
        return QtsStartResult {
            ok: false,
            apid_online: false,
            auto_auth_ready: false,
            token_id_hint: String::new(),
            message: "未找到本地 QTS 后端目录（server/app 与 .venv），无法自动拉起 apid".to_string(),
        };
    };

    let mut reissued_now = false;
    if force_reissue || token.is_empty() || expiring_soon {
        if let Some((new_tok, new_hint)) = issue_owner_token_into_dpapi(&qts_root, &python_exe) {
            token = new_tok;
            hint = new_hint;
            reissued_now = true;
        }
    } else {
        if let Ok(mut c) = auto_token_cache().write() {
            *c = token.clone();
        }
        if let Ok(mut h) = auto_token_id_hint().write() {
            *h = hint.clone();
        }
    }

    let started = spawn_managed_apid(&qts_root, &python_exe);
    if !started {
        return QtsStartResult {
            ok: false,
            apid_online: false,
            auto_auth_ready: false,
            token_id_hint: hint,
            message: "尝试自动启动 QTS apid 超时，请检查本地 ledger.db 或端口 8730".to_string(),
        };
    }

    let mut verify_after = if token.is_empty() {
        TokenVerifyResult::Unauthorized
    } else {
        verify_token_against_apid(&token)
    };
    if verify_after == TokenVerifyResult::Unauthorized && !reissued_now {
        // Cached DPAPI token may have been revoked or DB reset: stop managed apid without re-acquiring lifecycle lock or setting SHUTTING_DOWN.
        stop_managed_child_unlocked();
        thread::sleep(Duration::from_millis(350));
        if let Some((new_tok, new_hint)) = issue_owner_token_into_dpapi(&qts_root, &python_exe) {
            token = new_tok;
            hint = new_hint;
            if spawn_managed_apid(&qts_root, &python_exe) {
                verify_after = verify_token_against_apid(&token);
            }
        }
    }

    let auth_ok = verify_after == TokenVerifyResult::Valid;
    if verify_after == TokenVerifyResult::Unauthorized {
        if let Ok(mut c) = auto_token_cache().write() {
            c.clear();
        }
    }

    QtsStartResult {
        ok: true,
        apid_online: probe_qts_apid_online(),
        auto_auth_ready: auth_ok,
        token_id_hint: if auth_ok { hint.clone() } else { String::new() },
        message: if auth_ok {
            format!("QTS apid 已由 FCOS 自动启动，DPAPI 免密托管已就绪（编号 {}）", hint)
        } else {
            "QTS apid 已启动，但自动令牌校验未通过，请手动输入令牌登录".to_string()
        },
    }
}

#[tauri::command]
pub async fn qts_ensure_started(force_reissue: Option<bool>) -> QtsStartResult {
    let reissue = force_reissue.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || ensure_qts_backend_internal(reissue))
        .await
        .unwrap_or(QtsStartResult {
            ok: false,
            apid_online: false,
            auto_auth_ready: false,
            token_id_hint: String::new(),
            message: "启动 QTS 托管服务时发生内部错误".to_string(),
        })
}

#[tauri::command]
pub async fn qts_restart_managed() -> QtsStartResult {
    tauri::async_runtime::spawn_blocking(|| {
        let _guard = apid_lifecycle_lock().lock();
        if is_managed_child_alive() {
            stop_managed_child_unlocked();
            thread::sleep(Duration::from_millis(450));
        } else if probe_qts_apid_online() {
            if let Some(ext_pid) = find_verified_external_qts_listener_pid() {
                let _ = terminate_verified_external_qts_pid(ext_pid);
                thread::sleep(Duration::from_millis(400));
            } else {
                return QtsStartResult {
                    ok: false,
                    apid_online: false,
                    auto_auth_ready: false,
                    token_id_hint: String::new(),
                    message: "检测到 127.0.0.1:8730 正被非 QTS 程序占用，无法接管启动；请先释放 8730 端口后重试。".to_string(),
                };
            }
        }
        let res = ensure_qts_backend_locked(false);
        // 同步热重启正在运行的 PAPER 栈，确保 POLYGON_API_KEY 更新传播至 tradingd/workerd/guardd
        if PAPER_STACK_DESIRED.load(Ordering::SeqCst) && !SHUTTING_DOWN.load(Ordering::SeqCst) {
            let acct = crate::dpapi_get(DPAPI_PAPER_ACCT_KEY).trim().to_uppercase();
            if acct.starts_with("DU") && acct.len() >= 4 {
                if let Some((qts_root, python_exe)) = locate_qts_backend() {
                    stop_managed_paper_stack_unlocked();
                    let polygon_key = crate::dpapi_get("polygon");
                    for daemon in ["tradingd", "workerd", "guardd"] {
                        spawn_single_paper_daemon_unlocked(
                            &qts_root,
                            &python_exe,
                            daemon,
                            &acct,
                            polygon_key.trim(),
                        );
                    }
                }
            }
        }
        res
    })
    .await
    .unwrap_or(QtsStartResult {
        ok: false,
        apid_online: false,
        auto_auth_ready: false,
        token_id_hint: String::new(),
        message: "重启 QTS 托管服务时发生内部错误".to_string(),
    })
}

fn quote_store() -> &'static RwLock<HashMap<String, LiveQuote>> {
    QUOTE_STORE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn seen_envelopes() -> &'static Mutex<SeenEnvelopeCache> {
    SEEN_ENVELOPES.get_or_init(|| Mutex::new((String::new(), HashSet::new(), VecDeque::new())))
}

/// Pure Rust SHA-256 hex digest (first 16 hex chars) so we need zero external crates.
fn sha256_short_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let bit_len = (data.len() as u64) * 8;
    let mut padded = data.to_vec();
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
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
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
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

    format!("{:08x}{:08x}", h[0], h[1])
}

fn utc_date_and_iso() -> (String, String) {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    // Civil date from Unix days (Howard Hinnant algorithm)
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hh = rem / 3600;
    let mm = (rem % 3600) / 60;
    let ss = rem % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    let date_str = format!("{:04}-{:02}-{:02}", year, m, d);
    let iso_str = format!("{}T{:02}:{:02}:{:02}Z", date_str, hh, mm, ss);
    (date_str, iso_str)
}

pub fn get_bridge_root_dir() -> PathBuf {
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        if !local_app.trim().is_empty() {
            return PathBuf::from(local_app).join("FCOS-QTS-Bridge");
        }
    }
    std::env::temp_dir().join("FCOS-QTS-Bridge")
}

fn probe_qts_apid_online_fast(timeout: Duration) -> bool {
    let addr = qts_apid_socket_addr();
    TcpStream::connect_timeout(&addr, timeout).is_ok()
}

fn probe_qts_apid_online() -> bool {
    probe_qts_apid_online_fast(Duration::from_millis(120))
}

fn content_type_for(path: &Path) -> &'static str {
    match path.extension().and_then(|s| s.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "wasm" => "application/wasm",
        "webmanifest" => "application/manifest+json",
        _ => "application/octet-stream",
    }
}

fn has_bare_lf(bytes: &[u8]) -> bool {
    bytes.iter().enumerate().any(|(i, &b)| b == b'\n' && (i == 0 || bytes[i - 1] != b'\r'))
}

fn has_any_transfer_encoding(header_str: &str) -> bool {
    header_str.split("\r\n").any(|line| {
        line.split_once(':')
            .map(|(k, _)| k.trim().eq_ignore_ascii_case("transfer-encoding"))
            .unwrap_or(false)
    })
}

/// 严格校验 Host 头：必须且仅出现一次，且精准匹配 127.0.0.1:<proxy_port>，彻底阻断 DNS Rebinding 与 Host 走私。
fn validate_proxy_host(header_str: &str, proxy_port: u16) -> bool {
    let expected = format!("127.0.0.1:{}", proxy_port);
    let mut host_count = 0usize;
    let mut matched = false;
    for line in header_str.split("\r\n").skip(1) {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("host") {
                host_count += 1;
                if v.trim().eq_ignore_ascii_case(&expected) {
                    matched = true;
                }
            }
        }
    }
    host_count == 1 && matched
}

fn count_header_occurrences(header_str: &str, name: &str) -> usize {
    header_str
        .split("\r\n")
        .skip(1)
        .filter(|line| {
            line.split_once(':')
                .map(|(k, _)| k.trim().eq_ignore_ascii_case(name))
                .unwrap_or(false)
        })
        .count()
}

fn has_unsafe_api_path(clean_path: &str) -> bool {
    let low = clean_path.to_ascii_lowercase();
    clean_path.contains("..")
        || clean_path.contains('\\')
        || clean_path.contains('\0')
        || low.contains("%2e")
        || low.contains("%5c")
        || low.contains("%00")
}

fn trusted_cors_origin(header_str: &str) -> Option<String> {
    // 出现多个 Origin 头直接拒绝，防止重复头走私
    if count_header_occurrences(header_str, "origin") > 1 {
        return None;
    }
    for line in header_str.split("\r\n").skip(1) {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("origin") {
                let origin = v.trim();
                let proxy_port = *PROXY_PORT.get().unwrap_or(&18730);
                let dynamic_local = format!("http://127.0.0.1:{}", proxy_port);
                let prod_allowed = matches!(
                    origin,
                    "http://tauri.localhost"
                        | "https://tauri.localhost"
                        | "tauri://localhost"
                ) || origin == dynamic_local;
                let dev_allowed = cfg!(debug_assertions)
                    && matches!(
                        origin,
                        "http://localhost:5173"
                            | "http://127.0.0.1:5173"
                            | "http://localhost:1420"
                    );
                if prod_allowed || dev_allowed {
                    return Some(origin.to_string());
                }
            }
        }
    }
    None
}

fn write_http_response_ext(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &[u8],
    cors_origin: Option<&str>,
    cache_control: &str,
) {
    let cors_hdr = match cors_origin {
        Some(origin) => format!(
            "Access-Control-Allow-Origin: {}\r\nAccess-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type, Authorization, X-FCOS-Session\r\nVary: Origin\r\n",
            origin
        ),
        None => String::new(),
    };
    let csp_hdr = if content_type.starts_with("text/html") {
        let proxy_port = *PROXY_PORT.get().unwrap_or(&18730);
        let frame_ancestors = if cfg!(debug_assertions) {
            format!(
                "'self' http://tauri.localhost https://tauri.localhost tauri://localhost http://localhost:1420 http://localhost:5173 http://127.0.0.1:5173 http://127.0.0.1:{}",
                proxy_port
            )
        } else {
            format!(
                "'self' http://tauri.localhost https://tauri.localhost tauri://localhost http://127.0.0.1:{}",
                proxy_port
            )
        };
        format!(
            "Content-Security-Policy: default-src 'self' http://127.0.0.1:{p}; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' http://127.0.0.1:{p} ws://127.0.0.1:{p}; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors {fa}\r\n",
            p = proxy_port,
            fa = frame_ancestors
        )
    } else {
        String::new()
    };
    let header = format!(
        "HTTP/1.1 {}\r\nContent-Type: {}\r\nContent-Length: {}\r\n{}{}Cache-Control: {}\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
        status,
        content_type,
        body.len(),
        cors_hdr,
        csp_hdr,
        cache_control
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn write_http_response_cors(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &[u8],
    cors_origin: Option<&str>,
) {
    write_http_response_ext(stream, status, content_type, body, cors_origin, "no-store");
}

fn write_http_response(stream: &mut TcpStream, status: &str, content_type: &str, body: &[u8]) {
    write_http_response_ext(stream, status, content_type, body, None, "no-store");
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n").map(|i| i + 4)
}

fn parse_content_length(header_str: &str) -> Result<usize, ()> {
    let mut found: Option<usize> = None;
    for line in header_str.split("\r\n").skip(1) {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                let raw = v.trim();
                if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
                    return Err(());
                }
                let parsed = raw.parse::<usize>().map_err(|_| ())?;
                if let Some(prev) = found {
                    if prev != parsed {
                        return Err(());
                    }
                } else {
                    found = Some(parsed);
                }
            }
        }
    }
    Ok(found.unwrap_or(0))
}

fn is_websocket_upgrade(header_str: &str) -> bool {
    let first_line = header_str.split("\r\n").next().unwrap_or("");
    let mut parts = first_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_target = parts.next().unwrap_or("");
    let clean_path = raw_target.split('?').next().unwrap_or("");
    if method != "GET" || clean_path != "/v1/stream" {
        return false;
    }
    let has_upgrade = header_str.split("\r\n").any(|line| {
        line.split_once(':')
            .map(|(k, v)| {
                k.trim().eq_ignore_ascii_case("upgrade")
                    && v.to_ascii_lowercase().contains("websocket")
            })
            .unwrap_or(false)
    });
    let has_conn_upgrade = header_str.split("\r\n").any(|line| {
        line.split_once(':')
            .map(|(k, v)| {
                k.trim().eq_ignore_ascii_case("connection")
                    && v.to_ascii_lowercase().contains("upgrade")
            })
            .unwrap_or(false)
    });
    let has_ws_key = extract_header_value(header_str, "sec-websocket-key")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    has_upgrade && has_conn_upgrade && has_ws_key
}

fn strip_fcos_sid_from_request_line(line: &str) -> String {
    let mut parts = line.splitn(3, ' ');
    let Some(method) = parts.next() else {
        return line.to_string();
    };
    let Some(target) = parts.next() else {
        return line.to_string();
    };
    let Some(version) = parts.next() else {
        return line.to_string();
    };
    let Some((path, query)) = target.split_once('?') else {
        return line.to_string();
    };
    let kept: Vec<&str> = query
        .split('&')
        .filter(|pair| {
            !pair.is_empty()
                && pair
                    .split_once('=')
                    .map(|(k, _)| k != "fcos_sid")
                    .unwrap_or(true)
        })
        .collect();
    let clean_target = if kept.is_empty() {
        path.to_string()
    } else {
        format!("{}?{}", path, kept.join("&"))
    };
    format!("{} {} {}", method, clean_target, version)
}

fn rewrite_request_headers(
    header_bytes: &[u8],
    force_close: bool,
    bearer_token: Option<&str>,
) -> Vec<u8> {
    let header_str = String::from_utf8_lossy(header_bytes);
    let mut lines: Vec<String> = Vec::new();
    let mut saw_connection = false;
    let mut saw_auth = false;
    for (idx, line) in header_str.split("\r\n").enumerate() {
        if line.is_empty() {
            continue;
        }
        if idx == 0 {
            lines.push(strip_fcos_sid_from_request_line(line));
            continue;
        }
        if let Some((k, _)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("host") {
                continue;
            }
            if k.trim().eq_ignore_ascii_case("authorization") {
                saw_auth = true;
            }
            // Strip FCOS internal session headers, cookies & verified Origin (prevents ephemeral proxy port WS 1008 rejection)
            if k.trim().eq_ignore_ascii_case("x-fcos-session")
                || k.trim().eq_ignore_ascii_case("cookie")
                || k.trim().eq_ignore_ascii_case("origin")
            {
                continue;
            }
            if force_close && k.trim().eq_ignore_ascii_case("expect") {
                // Proxy already handled Expect: 100-continue and buffered the full request body
                continue;
            }
            if force_close && k.trim().eq_ignore_ascii_case("connection") {
                lines.push("Connection: close".to_string());
                saw_connection = true;
                continue;
            }
        }
        lines.push(line.to_string());
    }
    lines.push("Host: 127.0.0.1:8730".to_string());
    if force_close && !saw_connection {
        lines.push("Connection: close".to_string());
    }
    if !saw_auth {
        if let Some(tok) = bearer_token {
            if !tok.is_empty() {
                lines.push(format!("Authorization: Bearer {}", tok));
            }
        }
    }
    let mut out = lines.join("\r\n").into_bytes();
    out.extend_from_slice(b"\r\n\r\n");
    out
}

fn strip_response_cors_headers(head_without_sep: &[u8]) -> Vec<u8> {
    let head_str = String::from_utf8_lossy(head_without_sep);
    let mut kept: Vec<&str> = Vec::new();
    for line in head_str.split("\r\n") {
        if let Some((k, _)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("access-control-allow-origin")
                || k.trim().eq_ignore_ascii_case("vary")
            {
                continue;
            }
        }
        kept.push(line);
    }
    kept.join("\r\n").into_bytes()
}

fn extract_header_value<'a>(header_str: &'a str, name: &str) -> Option<&'a str> {
    for line in header_str.split("\r\n") {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case(name) {
                return Some(v.trim());
            }
        }
    }
    None
}

fn proxy_to_qts_apid(mut client: TcpStream, initial_buf: &[u8]) {
    // Always read the complete HTTP header block (up to \r\n\r\n, max 64 KiB) BEFORE
    // evaluating CORS / CSRF / WebSocket upgrade so fragmented TCP packets never bypass checks.
    let mut req = initial_buf.to_vec();
    let mut hdr_chunk = [0u8; 8192];
    while find_header_end(&req).is_none() && req.len() < 65536 {
        match client.read(&mut hdr_chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => req.extend_from_slice(&hdr_chunk[..n]),
        }
    }
    let Some(hdr_end) = find_header_end(&req) else {
        write_http_response(
            &mut client,
            "400 Bad Request",
            "application/json; charset=utf-8",
            br#"{"error":"Incomplete or oversized HTTP request headers"}"#,
        );
        let _ = client.shutdown(std::net::Shutdown::Both);
        return;
    };
    if has_bare_lf(&req[..hdr_end]) {
        write_http_response(
            &mut client,
            "400 Bad Request",
            "application/json; charset=utf-8",
            br#"{"error":"Malformed HTTP header line ending"}"#,
        );
        let _ = client.shutdown(std::net::Shutdown::Both);
        return;
    }

    let header_str = String::from_utf8_lossy(&req[..hdr_end]).to_string();
    let first_line = header_str.split("\r\n").next().unwrap_or("");
    let raw_target = first_line.split_whitespace().nth(1).unwrap_or("");
    let clean_path = raw_target.split('?').next().unwrap_or("");
    let proxy_port = *PROXY_PORT.get().unwrap_or(&18730);

    if !validate_proxy_host(&header_str, proxy_port) {
        write_http_response(
            &mut client,
            "403 Forbidden",
            "application/json; charset=utf-8",
            br#"{"error":"Rejected: invalid or missing Host header"}"#,
        );
        let _ = client.shutdown(std::net::Shutdown::Both);
        return;
    }
    if has_unsafe_api_path(clean_path) {
        write_http_response(
            &mut client,
            "400 Bad Request",
            "application/json; charset=utf-8",
            br#"{"error":"Rejected: unsafe path traversal sequence"}"#,
        );
        let _ = client.shutdown(std::net::Shutdown::Both);
        return;
    }

    let cors_origin = trusted_cors_origin(&header_str);

    // Handle local WebView2 CORS preflight directly for trusted FCOS origins only
    if header_str.starts_with("OPTIONS ") {
        if let Some(origin) = cors_origin.as_deref() {
            let preflight = format!(
                "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: {}\r\nAccess-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type, Authorization, X-FCOS-Session\r\nAccess-Control-Max-Age: 600\r\nVary: Origin\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                origin
            );
            let _ = client.write_all(preflight.as_bytes());
            let _ = client.flush();
        } else {
            write_http_response(&mut client, "403 Forbidden", "text/plain; charset=utf-8", b"Untrusted Origin");
        }
        let _ = client.shutdown(std::net::Shutdown::Both);
        return;
    }

    let ws_upgrade = is_websocket_upgrade(&header_str);
    let raw_origin = extract_header_value(&header_str, "origin");
    let dup_origin = count_header_occurrences(&header_str, "origin") > 1;
    let fetch_site = extract_header_value(&header_str, "sec-fetch-site");
    let untrusted_origin = dup_origin || (raw_origin.is_some() && cors_origin.is_none());
    let cross_site = fetch_site
        .map(|v| v.eq_ignore_ascii_case("cross-site"))
        .unwrap_or(false);
    let nonce = session_nonce();
    let ws_query_session = ws_upgrade
        && extract_query_param(raw_target, "fcos_sid")
            .map(|v| ct_eq(v, nonce))
            .unwrap_or(false);
    let dynamic_local = format!("http://127.0.0.1:{}", proxy_port);
    let cookie_origin_ok = raw_origin.map(|o| o == dynamic_local).unwrap_or(true);
    let has_valid_session = (cookie_origin_ok && cookie_has_session(&header_str, nonce))
        || header_has_session(&header_str, nonce)
        || ws_query_session;
    let has_explicit_auth = extract_header_value(&header_str, "authorization").is_some();

    if ws_upgrade {
        if cors_origin.is_none() || (!has_valid_session && !has_explicit_auth) {
            write_http_response(
                &mut client,
                "403 Forbidden",
                "application/json; charset=utf-8",
                br#"{"error":"Rejected: missing trusted Origin or FCOS session on WebSocket upgrade"}"#,
            );
            let _ = client.shutdown(std::net::Shutdown::Both);
            return;
        }
    } else if untrusted_origin
        || (cross_site && cors_origin.is_none())
        || (!has_valid_session && !has_explicit_auth)
    {
        write_http_response(
            &mut client,
            "403 Forbidden",
            "application/json; charset=utf-8",
            br#"{"error":"Rejected: missing FCOS session, untrusted Origin, or cross-site request"}"#,
        );
        let _ = client.shutdown(std::net::Shutdown::Both);
        return;
    }

    let addr = qts_apid_socket_addr();
    let Ok(mut upstream) = TcpStream::connect_timeout(&addr, Duration::from_millis(800)) else {
        let msg = br#"{"error":"QTS apid (127.0.0.1:8730) is offline","retry_same_request_id":true}"#;
        write_http_response_cors(
            &mut client,
            "503 Service Unavailable",
            "application/json; charset=utf-8",
            msg,
            cors_origin.as_deref(),
        );
        return;
    };

    // Research/MARS/Factor backtest & validation endpoints can take >35s; grant 95s headroom.
    let upstream_read_secs = if clean_path.starts_with("/v1/research/")
        || clean_path.starts_with("/v1/market/ingest")
        || clean_path.starts_with("/v1/market/sector-rotation")
        || clean_path.starts_with("/v1/market/rotation-universe")
        || clean_path.starts_with("/v1/market/darkpool-overnight")
        || clean_path.starts_with("/v1/factors/")
        || clean_path.starts_with("/v1/mars/snapshot")
        || clean_path.starts_with("/v1/mars/backtest")
        || clean_path.starts_with("/v1/mars/options/analyze")
        || clean_path.starts_with("/v1/mars/shadow/run")
        || clean_path.starts_with("/v1/mars/rolling-refit")
        || clean_path.starts_with("/v1/mars/autopilot/")
        || clean_path.starts_with("/v1/v3/")
    {
        95
    } else {
        35
    };
    let _ = client.set_read_timeout(Some(Duration::from_secs(35)));
    let _ = client.set_write_timeout(Some(Duration::from_secs(10)));
    let _ = upstream.set_read_timeout(Some(Duration::from_secs(upstream_read_secs)));
    let _ = upstream.set_write_timeout(Some(Duration::from_secs(10)));

    let auto_tok = if has_valid_session {
        get_cached_auto_token()
    } else {
        None
    };
    if ws_upgrade {
        let acquired = ACTIVE_WS_CONNS
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |cur| {
                if cur < MAX_WS_CONNS {
                    Some(cur + 1)
                } else {
                    None
                }
            })
            .is_ok();
        if !acquired {
            write_http_response(
                &mut client,
                "503 Service Unavailable",
                "application/json; charset=utf-8",
                br#"{"error":"WebSocket connection limit reached"}"#,
            );
            let _ = client.shutdown(std::net::Shutdown::Both);
            return;
        }
        struct WsGuard;
        impl Drop for WsGuard {
            fn drop(&mut self) {
                ACTIVE_WS_CONNS.fetch_sub(1, Ordering::SeqCst);
            }
        }
        let _ws_guard = WsGuard;
        // Forward upgrade headers (with fcos_sid & Cookie stripped), wait for HTTP/1.1 101 BEFORE clearing timeouts
        let _ = upstream.set_read_timeout(Some(Duration::from_secs(10)));
        let mut forwarded = rewrite_request_headers(&req[..hdr_end], false, auto_tok.as_deref());
        if req.len() > hdr_end {
            forwarded.extend_from_slice(&req[hdr_end..]);
        }
        if upstream.write_all(&forwarded).is_err() {
            return;
        }
        let mut ws_resp: Vec<u8> = Vec::with_capacity(512);
        let mut wbuf = [0u8; 1024];
        let mut ws_hdr_end: Option<usize> = None;
        while ws_resp.len() < 16384 {
            match upstream.read(&mut wbuf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    ws_resp.extend_from_slice(&wbuf[..n]);
                    if let Some(pos) = find_header_end(&ws_resp) {
                        ws_hdr_end = Some(pos);
                        break;
                    }
                }
            }
        }
        let Some(pos) = ws_hdr_end else {
            let _ = client.shutdown(std::net::Shutdown::Both);
            return;
        };
        if client.write_all(&ws_resp).is_err() {
            return;
        }
        let _ = client.flush();
        let status_line = String::from_utf8_lossy(&ws_resp[..pos])
            .split("\r\n")
            .next()
            .unwrap_or("")
            .to_string();
        if !status_line.starts_with("HTTP/1.1 101") {
            let _ = client.shutdown(std::net::Shutdown::Both);
            return;
        }
        // Confirmed 101 Switching Protocols: use generous 10-min idle read timeout to prevent half-open socket thread leaks
        let _ = client.set_read_timeout(Some(Duration::from_secs(600)));
        let _ = upstream.set_read_timeout(Some(Duration::from_secs(600)));
        let Ok(mut client_clone) = client.try_clone() else {
            return;
        };
        let Ok(mut upstream_clone) = upstream.try_clone() else {
            return;
        };
        let t1 = thread::spawn(move || {
            let _ = std::io::copy(&mut client_clone, &mut upstream_clone);
            let _ = upstream_clone.shutdown(std::net::Shutdown::Write);
        });
        let _ = std::io::copy(&mut upstream, &mut client);
        let _ = client.shutdown(std::net::Shutdown::Both);
        let _ = upstream.shutdown(std::net::Shutdown::Both);
        let _ = t1.join();
        return;
    }

    // Standard HTTP REST request: reject any Transfer-Encoding header & enforce exact Content-Length framing
    if has_any_transfer_encoding(&header_str) {
        write_http_response_cors(
            &mut client,
            "411 Length Required",
            "application/json; charset=utf-8",
            br#"{"error":"Transfer-Encoding is not supported on local loopback proxy"}"#,
            cors_origin.as_deref(),
        );
        return;
    }
    let Ok(content_len) = parse_content_length(&header_str) else {
        write_http_response_cors(
            &mut client,
            "400 Bad Request",
            "application/json; charset=utf-8",
            br#"{"error":"Invalid or conflicting Content-Length header"}"#,
            cors_origin.as_deref(),
        );
        return;
    };
    if content_len > MAX_PROXY_BODY_BYTES {
        write_http_response_cors(
            &mut client,
            "413 Payload Too Large",
            "application/json; charset=utf-8",
            br#"{"error":"Request payload exceeds 4 MiB proxy limit"}"#,
            cors_origin.as_deref(),
        );
        return;
    }
    let expects_continue = extract_header_value(&header_str, "expect")
        .map(|v| v.eq_ignore_ascii_case("100-continue"))
        .unwrap_or(false);
    if expects_continue && req.len() == hdr_end && content_len > 0 {
        if client.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").is_err() {
            return;
        }
        let _ = client.flush();
    }
    let mut chunk = [0u8; 8192];
    while req.len() < hdr_end + content_len {
        let remain = hdr_end + content_len - req.len();
        let to_read = remain.min(chunk.len());
        match client.read(&mut chunk[..to_read]) {
            Ok(0) | Err(_) => break,
            Ok(n) => req.extend_from_slice(&chunk[..n]),
        }
    }
    if req.len() < hdr_end + content_len {
        write_http_response_cors(
            &mut client,
            "400 Bad Request",
            "application/json; charset=utf-8",
            br#"{"error":"Truncated HTTP request body"}"#,
            cors_origin.as_deref(),
        );
        return;
    }

    let rewritten_hdr = rewrite_request_headers(&req[..hdr_end], true, auto_tok.as_deref());
    let body_slice = &req[hdr_end..hdr_end + content_len];
    if upstream.write_all(&rewritten_hdr).is_err()
        || (!body_slice.is_empty() && upstream.write_all(body_slice).is_err())
    {
        write_http_response_cors(
            &mut client,
            "502 Bad Gateway",
            "application/json; charset=utf-8",
            br#"{"error":"Failed to forward request to local QTS apid"}"#,
            cors_origin.as_deref(),
        );
        return;
    }
    let _ = upstream.flush();

    if let Some(origin) = cors_origin.as_deref() {
        let mut resp_buf: Vec<u8> = Vec::with_capacity(4096);
        let mut rchunk = [0u8; 4096];
        let mut resp_hdr_end: Option<usize> = None;
        while resp_buf.len() < 65536 {
            match upstream.read(&mut rchunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    resp_buf.extend_from_slice(&rchunk[..n]);
                    if let Some(pos) = find_header_end(&resp_buf) {
                        resp_hdr_end = Some(pos);
                        break;
                    }
                }
            }
        }
        if let Some(pos) = resp_hdr_end {
            let cleaned_head = strip_response_cors_headers(&resp_buf[..pos - 4]);
            let cors_inject = format!(
                "\r\nAccess-Control-Allow-Origin: {}\r\nVary: Origin\r\n\r\n",
                origin
            );
            let _ = client.write_all(&cleaned_head);
            let _ = client.write_all(cors_inject.as_bytes());
            if resp_buf.len() > pos {
                let _ = client.write_all(&resp_buf[pos..]);
            }
            let _ = std::io::copy(&mut upstream, &mut client);
        } else if !resp_buf.is_empty() {
            let _ = client.write_all(&resp_buf);
        } else {
            write_http_response_cors(
                &mut client,
                "502 Bad Gateway",
                "application/json; charset=utf-8",
                br#"{"error":"Empty response from local QTS apid"}"#,
                Some(origin),
            );
        }
    } else {
        let _ = std::io::copy(&mut upstream, &mut client);
    }
    let _ = client.flush();
    let _ = client.shutdown(std::net::Shutdown::Both);
}

fn safe_resolve_static(base_dir: &Path, rel_path: &str) -> Option<PathBuf> {
    if rel_path.is_empty()
        || rel_path.contains("..")
        || rel_path.contains('\\')
        || rel_path.contains('%')
        || rel_path.contains('\0')
        || rel_path.starts_with('/')
        || rel_path.contains(':')
    {
        return None;
    }
    let canon_base = fs::canonicalize(base_dir).ok()?;
    let candidate = fs::canonicalize(base_dir.join(rel_path)).ok()?;
    if candidate.starts_with(&canon_base) && candidate.is_file() {
        Some(candidate)
    } else {
        None
    }
}

fn extract_query_param<'a>(raw_target: &'a str, key: &str) -> Option<&'a str> {
    let query = raw_target.split_once('?')?.1;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return Some(v);
            }
        }
    }
    None
}

fn drain_http_headers(stream: &mut TcpStream, req_buf: &mut Vec<u8>) {
    let mut tmp = [0u8; 4096];
    while find_header_end(req_buf).is_none() && req_buf.len() < 65536 {
        match stream.read(&mut tmp) {
            Ok(0) | Err(_) => break,
            Ok(n) => req_buf.extend_from_slice(&tmp[..n]),
        }
    }
}

fn handle_proxy_connection(mut stream: TcpStream, qts_dir: PathBuf, demo_dir: PathBuf) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut req_buf: Vec<u8> = Vec::with_capacity(4096);
    let mut tmp = [0u8; 8192];
    while !req_buf.windows(2).any(|w| w == b"\r\n") && req_buf.len() < 65536 {
        match stream.read(&mut tmp) {
            Ok(0) | Err(_) => break,
            Ok(n) => req_buf.extend_from_slice(&tmp[..n]),
        }
    }
    if req_buf.is_empty() {
        return;
    }
    let first_line = String::from_utf8_lossy(&req_buf)
        .lines()
        .next()
        .unwrap_or("")
        .to_string();
    let parts: Vec<&str> = first_line.split_whitespace().collect();
    if parts.len() < 2 {
        return;
    }
    let raw_target = parts[1];
    let clean_path = raw_target.split('?').next().unwrap_or("/");

    // 0. Session handshake for embedded FCOS WebView iframe -> sets HttpOnly SameSite=Strict cookie
    if clean_path == "/__fcos_auth" {
        drain_http_headers(&mut stream, &mut req_buf);
        let hdr_str = String::from_utf8_lossy(&req_buf);
        let proxy_port = *PROXY_PORT.get().unwrap_or(&18730);
        if !validate_proxy_host(&hdr_str, proxy_port) {
            write_http_response(
                &mut stream,
                "403 Forbidden",
                "text/plain; charset=utf-8",
                b"Invalid Host header",
            );
            let _ = stream.shutdown(std::net::Shutdown::Both);
            return;
        }
        let nonce = session_nonce();
        let supplied = extract_query_param(raw_target, "t").unwrap_or("");
        if ct_eq(supplied, nonce) {
            let cookie_name = session_cookie_name();
            let resp = format!(
                "HTTP/1.1 302 Found\r\nLocation: /\r\nSet-Cookie: {}={}; HttpOnly; SameSite=Strict; Path=/\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                cookie_name, nonce
            );
            let _ = stream.write_all(resp.as_bytes());
            let _ = stream.flush();
        } else {
            write_http_response(
                &mut stream,
                "403 Forbidden",
                "text/plain; charset=utf-8",
                b"Invalid FCOS session handshake token",
            );
        }
        let _ = stream.shutdown(std::net::Shutdown::Both);
        return;
    }

    // 1. Forward /v1/* REST & WebSocket directly to QTS apid (127.0.0.1:8730)
    if clean_path.starts_with("/v1/") || clean_path == "/v1" {
        proxy_to_qts_apid(stream, &req_buf);
        return;
    }

    // Drain remaining request headers before closing static TCP connection (avoids Windows TCP RST)
    drain_http_headers(&mut stream, &mut req_buf);
    let static_hdr_str = String::from_utf8_lossy(&req_buf);
    let proxy_port = *PROXY_PORT.get().unwrap_or(&18730);
    if !validate_proxy_host(&static_hdr_str, proxy_port) {
        write_http_response(
            &mut stream,
            "403 Forbidden",
            "text/plain; charset=utf-8",
            b"Invalid Host header",
        );
        let _ = stream.shutdown(std::net::Shutdown::Both);
        return;
    }

    // 2. Serve QTS Demo Console (/demo or /qts-demo/*)
    let (base_dir, rel_path) = if clean_path == "/demo" || clean_path == "/demo.html" || clean_path == "/qts-demo" || clean_path == "/qts-demo/" {
        (&demo_dir, "demo.html")
    } else if let Some(rest) = clean_path.strip_prefix("/qts-demo/") {
        (&demo_dir, if rest.is_empty() { "demo.html" } else { rest })
    } else if clean_path == "/" || clean_path == "/qts" || clean_path == "/qts/" {
        (&qts_dir, "index.html")
    } else if let Some(rest) = clean_path.strip_prefix("/qts/") {
        (&qts_dir, if rest.is_empty() { "index.html" } else { rest })
    } else {
        let stripped = clean_path.trim_start_matches('/');
        // Check qts_dir first (via safe_resolve_static), then demo_dir for /assets/*
        if safe_resolve_static(&qts_dir, stripped).is_some() {
            (&qts_dir, stripped)
        } else {
            (&demo_dir, stripped)
        }
    };

    // Strictly canonicalized static file resolution (blocks path traversal & encoded/backslash escapes)
    if let Some(candidate) = safe_resolve_static(base_dir, rel_path) {
        if let Ok(bytes) = fs::read(&candidate) {
            let cache_ctrl = if rel_path.starts_with("assets/") {
                "public, max-age=31536000, immutable"
            } else {
                "no-store"
            };
            write_http_response_ext(
                &mut stream,
                "200 OK",
                content_type_for(&candidate),
                &bytes,
                None,
                cache_ctrl,
            );
            let _ = stream.shutdown(std::net::Shutdown::Both);
            return;
        }
    }

    write_http_response(
        &mut stream,
        "404 Not Found",
        "text/plain; charset=utf-8",
        b"QTS static asset not found",
    );
    let _ = stream.shutdown(std::net::Shutdown::Both);
}

pub fn start_qts_loopback_host(resource_dir: Option<PathBuf>) {
    if PROXY_PORT.get().is_some() {
        return;
    }
    // Pre-initialize per-launch session secret before serving any request
    let _ = session_nonce();

    // Locate qts & qts-demo directories: prefer live QTS repo web/dist (single source of truth) when present,
    // then packaged resource dirs (qts-web / qts), then dev public/qts fallback.
    let mut qts_candidates: Vec<PathBuf> = Vec::new();
    let mut demo_candidates: Vec<PathBuf> = Vec::new();
    if let Some(desktop) = user_desktop_dir() {
        qts_candidates.push(desktop.join("量化自动交易系统").join("web").join("dist"));
    }
    if let Some(res) = resource_dir {
        qts_candidates.push(res.join("qts-web"));
        qts_candidates.push(res.join("qts"));
        qts_candidates.push(res.join("_up_").join("public").join("qts"));
        demo_candidates.push(res.join("qts-demo"));
        demo_candidates.push(res.join("_up_").join("public").join("qts-demo"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            qts_candidates.push(parent.join("qts-web"));
            qts_candidates.push(parent.join("qts"));
            demo_candidates.push(parent.join("qts-demo"));
        }
    }
    qts_candidates.push(PathBuf::from("public/qts"));
    qts_candidates.push(PathBuf::from("../public/qts"));
    if let Some(desktop) = user_desktop_dir() {
        qts_candidates.push(desktop.join("FCOS金融支持系统").join("desktop").join("public").join("qts"));
    }

    demo_candidates.push(PathBuf::from("public/qts-demo"));
    demo_candidates.push(PathBuf::from("../public/qts-demo"));
    if let Some(desktop) = user_desktop_dir() {
        demo_candidates.push(desktop.join("FCOS金融支持系统").join("desktop").join("public").join("qts-demo"));
    }

    let qts_dir = qts_candidates
        .into_iter()
        .find(|p| p.join("index.html").is_file())
        .unwrap_or_else(|| PathBuf::from("public/qts"));
    let demo_dir = demo_candidates
        .into_iter()
        .find(|p| p.join("demo.html").is_file())
        .unwrap_or_else(|| PathBuf::from("public/qts-demo"));

    let listener = (18730u16..=18734u16)
        .find_map(|p| TcpListener::bind(("127.0.0.1", p)).ok())
        .or_else(|| TcpListener::bind("127.0.0.1:0").ok());
    let Some(listener) = listener else {
        return;
    };
    let Ok(local_addr) = listener.local_addr() else {
        return;
    };
    let _ = PROXY_PORT.set(local_addr.port());

    thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            if ACTIVE_PROXY_CONNS.load(Ordering::Relaxed) >= MAX_PROXY_CONNS {
                let _ = stream.set_write_timeout(Some(Duration::from_secs(1)));
                write_http_response(
                    &mut stream,
                    "503 Service Unavailable",
                    "text/plain; charset=utf-8",
                    b"Proxy busy",
                );
                let _ = stream.shutdown(std::net::Shutdown::Both);
                continue;
            }
            ACTIVE_PROXY_CONNS.fetch_add(1, Ordering::Relaxed);
            let q = qts_dir.clone();
            let d = demo_dir.clone();
            thread::spawn(move || {
                struct ConnGuard;
                impl Drop for ConnGuard {
                    fn drop(&mut self) {
                        ACTIVE_PROXY_CONNS.fetch_sub(1, Ordering::Relaxed);
                    }
                }
                let _guard = ConnGuard;
                handle_proxy_connection(stream, q, d);
            });
        }
    });

    // Auto-manage QTS apid + DPAPI owner token + persisted PAPER stack + 401 token expiry auto-rotation + crash watchdog
    thread::spawn(|| {
        let _ = ensure_qts_backend_internal(false);

        // 登录/启动自动拉起 PAPER 全自动栈（检测到已存 DU* 账号、paper_autostart=true 且 TWS :7497 已就绪）
        if load_paper_autostart_pref() && !SHUTTING_DOWN.load(Ordering::SeqCst) {
            let saved_acct = crate::dpapi_get(DPAPI_PAPER_ACCT_KEY).trim().to_uppercase();
            if saved_acct.starts_with("DU") && saved_acct.len() >= 4 {
                PAPER_STACK_DESIRED.store(true, Ordering::SeqCst);
                if probe_tws_paper_online_fast(Duration::from_millis(150)) {
                    let _ = spawn_paper_stack_for_account(&saved_acct);
                }
            }
        }

        let mut apid_restarts: u32 = 0;
        let mut paper_restarts: HashMap<&'static str, u32> = HashMap::new();
        let mut paper_backoff_until: HashMap<&'static str, std::time::Instant> = HashMap::new();
        let mut tws_was_online: bool = probe_tws_paper_online_fast(Duration::from_millis(120));
        let mut window_start = std::time::Instant::now();
        let mut auth_check_ticks: u32 = 0;
        loop {
            thread::sleep(Duration::from_secs(15));
            if SHUTTING_DOWN.load(Ordering::SeqCst) {
                break;
            }
            if window_start.elapsed() >= Duration::from_secs(3600) {
                apid_restarts = 0;
                paper_restarts.clear();
                paper_backoff_until.clear();
                window_start = std::time::Instant::now();
            }
            // 1. apid TCP 存活监测与自愈（指数退避，每小时自动重置）
            if !probe_qts_apid_online_fast(Duration::from_millis(120)) {
                if apid_restarts < 6 {
                    apid_restarts += 1;
                    let backoff = Duration::from_secs((2u64).pow(apid_restarts.min(4)));
                    thread::sleep(backoff);
                    if !SHUTTING_DOWN.load(Ordering::SeqCst) {
                        let _ = ensure_qts_backend_internal(false);
                    }
                }
            } else {
                // 每 20 分钟校验一次 DPAPI 令牌是否 401 过期，防止 30 天常驻静默鉴权失效
                auth_check_ticks = auth_check_ticks.wrapping_add(1);
                if auth_check_ticks.is_multiple_of(80) {
                    if let Some(tok) = get_cached_auto_token() {
                        if verify_token_against_apid(&tok) == TokenVerifyResult::Unauthorized
                            && is_managed_child_alive()
                        {
                            let _guard = apid_lifecycle_lock().lock();
                            stop_managed_child_unlocked();
                            thread::sleep(Duration::from_millis(400));
                            drop(_guard);
                            let _ = ensure_qts_backend_internal(true);
                        }
                    }
                }
            }

            // 2. PAPER 栈（tradingd / workerd / guardd）7×24 自愈看门狗：
            //    - TWS :7497 离线时零崩溃待机，不烧配额；
            //    - TWS 从离线恢复上线时立即清零熔断计数与退避计时器；
            //    - 单进程连续异常按指数退避（15s→30s→60s→120s→240s→900s 冷静窗），永不永久放弃
            if PAPER_STACK_DESIRED.load(Ordering::SeqCst) && !SHUTTING_DOWN.load(Ordering::SeqCst) {
                let tws_online = probe_tws_paper_online_fast(Duration::from_millis(150));
                if !tws_online {
                    tws_was_online = false;
                    continue;
                }
                if !tws_was_online {
                    tws_was_online = true;
                    paper_restarts.clear();
                    paper_backoff_until.clear();
                }
                let acct = crate::dpapi_get(DPAPI_PAPER_ACCT_KEY).trim().to_uppercase();
                if acct.starts_with("DU") && acct.len() >= 4 {
                    if let Some((qts_root, python_exe)) = locate_qts_backend() {
                        let polygon_key = crate::dpapi_get("polygon");
                        let now_inst = std::time::Instant::now();
                        for daemon in ["tradingd", "workerd", "guardd"] {
                            if is_paper_child_alive(daemon) {
                                continue;
                            }
                            if let Some(until) = paper_backoff_until.get(daemon) {
                                if now_inst < *until {
                                    continue;
                                }
                            }
                            let cnt = paper_restarts.entry(daemon).or_insert(0);
                            *cnt = cnt.saturating_add(1);
                            let cooldown_secs: u64 = if *cnt >= 6 {
                                *cnt = 0; // 15 分钟冷静窗后自动重置重新探活，永不永久停摆
                                900
                            } else {
                                (15u64).saturating_mul(1u64 << (*cnt - 1).min(4))
                            };
                            paper_backoff_until.insert(
                                daemon,
                                now_inst + Duration::from_secs(cooldown_secs),
                            );
                            let _guard = apid_lifecycle_lock().lock();
                            if !SHUTTING_DOWN.load(Ordering::SeqCst) {
                                spawn_single_paper_daemon_unlocked(
                                    &qts_root,
                                    &python_exe,
                                    daemon,
                                    &acct,
                                    polygon_key.trim(),
                                );
                            }
                        }
                    }
                }
            }
        }
    });

    // 24×7 Rust 后台自主市场检索 → 防注入核验 → 推送 QTS 信号守护线程（完全免疫 WebView2 隐藏托盘节流）
    thread::spawn(|| {
        // 等待 apid 冷启动完成
        thread::sleep(Duration::from_secs(20));
        loop {
            if SHUTTING_DOWN.load(Ordering::SeqCst) {
                break;
            }
            if AUTOPILOT_INTEL_ENABLED.load(Ordering::SeqCst) {
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let _ = run_rust_autonomous_intel_cycle();
                }));
            }
            let mut waited: u64 = 0;
            loop {
                if SHUTTING_DOWN.load(Ordering::SeqCst) {
                    return;
                }
                let target = INTEL_SCAN_INTERVAL_SECS.load(Ordering::Relaxed).clamp(60, 1800);
                if waited >= target {
                    break;
                }
                thread::sleep(Duration::from_secs(5));
                waited = waited.saturating_add(5);
            }
        }
    });
}

type OutboxLineCacheMap = HashMap<PathBuf, (u64, u128, usize)>;
static OUTBOX_LINE_CACHE: OnceLock<Mutex<OutboxLineCacheMap>> = OnceLock::new();

fn count_jsonl_lines_cached(path: &Path) -> usize {
    let meta = fs::metadata(path).ok();
    let file_len = meta.as_ref().map(|m| m.len()).unwrap_or(0);
    let file_mtime = meta
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let cache = OUTBOX_LINE_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some((cached_len, cached_mtime, cached_lines)) = guard.get(path) {
            if *cached_len == file_len && *cached_mtime == file_mtime {
                return *cached_lines;
            }
        }
    }
    let lines = fs::read_to_string(path)
        .map(|content| content.lines().filter(|l| !l.trim().is_empty()).count())
        .unwrap_or(0);
    if let Ok(mut guard) = cache.lock() {
        if guard.len() > 256 {
            guard.clear();
        }
        guard.insert(path.to_path_buf(), (file_len, file_mtime, lines));
    }
    lines
}

#[tauri::command]
pub async fn bridge_get_status() -> BridgeStatus {
    tauri::async_runtime::spawn_blocking(|| {
        let root = get_bridge_root_dir();
        let outbox_dir = root.join("outbox");
        let _ = fs::create_dir_all(&outbox_dir);
        let (today, _) = utc_date_and_iso();
        let today_file = outbox_dir.join(format!("{}.jsonl", today));

        let mut today_count = 0usize;
        let mut total_count = 0usize;
        if let Ok(entries) = fs::read_dir(&outbox_dir) {
            for ent in entries.flatten() {
                let p = ent.path();
                if p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                    let c = count_jsonl_lines_cached(&p);
                    total_count += c;
                    if p == today_file {
                        today_count = c;
                    }
                }
            }
        }

        let port = *PROXY_PORT.get().unwrap_or(&18730);
        let live_quote_count = quote_store().read().map(|m| m.len()).unwrap_or(0);
        let apid_online = probe_qts_apid_online();
        let auto_auth_ready = apid_online && get_cached_auto_token().is_some();
        let managed_by_fcos = is_managed_child_alive();
        let token_id_hint = auto_token_id_hint()
            .read()
            .map(|s| s.clone())
            .unwrap_or_default();

        let nonce = session_nonce().to_string();
        BridgeStatus {
            qts_apid_online: apid_online,
            qts_apid_addr: DEFAULT_QTS_APID_ADDR.to_string(),
            qts_proxy_url: format!("http://127.0.0.1:{}/", port),
            qts_auth_url: format!("http://127.0.0.1:{}/__fcos_auth?t={}", port, nonce),
            qts_session_token: nonce,
            bridge_dir: root.to_string_lossy().to_string(),
            outbox_today_count: today_count,
            outbox_total_count: total_count,
            live_quote_count,
            qts_auto_auth_ready: auto_auth_ready,
            qts_managed_by_fcos: managed_by_fcos,
            qts_token_id_hint: token_id_hint,
        }
    })
    .await
    .unwrap_or(BridgeStatus {
        qts_apid_online: false,
        qts_apid_addr: DEFAULT_QTS_APID_ADDR.to_string(),
        qts_proxy_url: "http://127.0.0.1:18730/".to_string(),
        qts_auth_url: "http://127.0.0.1:18730/".to_string(),
        qts_session_token: String::new(),
        bridge_dir: String::new(),
        outbox_today_count: 0,
        outbox_total_count: 0,
        live_quote_count: 0,
        qts_auto_auth_ready: false,
        qts_managed_by_fcos: false,
        qts_token_id_hint: String::new(),
    })
}

fn prune_old_outbox_files(outbox_dir: &Path) {
    let Ok(entries) = fs::read_dir(outbox_dir) else {
        return;
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("jsonl"))
        .collect();
    if files.len() <= OUTBOX_RETENTION_DAYS {
        return;
    }
    files.sort();
    let excess = files.len() - OUTBOX_RETENTION_DAYS;
    for old in files.into_iter().take(excess) {
        let _ = fs::remove_file(old);
    }
}

#[tauri::command]
pub async fn bridge_write_envelope(
    channel: String,
    envelope_id: String,
    as_of_utc: String,
    payload: serde_json::Value,
) -> EnvelopeWriteResult {
    tauri::async_runtime::spawn_blocking(move || {
        let payload_str = payload.to_string();
        if payload_str.len() > 2 * 1024 * 1024 {
            return EnvelopeWriteResult {
                ok: false,
                deduplicated: false,
                envelope_id,
                content_digest: String::new(),
                file_path: String::new(),
            };
        }
        let root = get_bridge_root_dir();
        let outbox_dir = root.join("outbox");
        let _ = fs::create_dir_all(&outbox_dir);
        let (today, produced_at_utc) = utc_date_and_iso();
        let file_path = outbox_dir.join(format!("{}.jsonl", today));
        let digest = sha256_short_hex(payload_str.as_bytes());

        let _write_guard = OUTBOX_WRITE_LOCK.get_or_init(|| Mutex::new(())).lock();

        if let Ok(mut state) = seen_envelopes().lock() {
            let (hydrated_date, seen, fifo) = &mut *state;
            // 跨 UTC 零点保留近期去重集合，仅清理过期文件并补水当日已有 ID，消除零点重发风暴
            if *hydrated_date != today {
                *hydrated_date = today.clone();
                prune_old_outbox_files(&outbox_dir);
                if file_path.is_file() {
                    if let Ok(existing) = fs::read_to_string(&file_path) {
                        for line in existing.lines() {
                            if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
                                if let Some(id) = v.get("envelope_id").and_then(|x| x.as_str()) {
                                    if seen.insert(id.to_string()) {
                                        fifo.push_back(id.to_string());
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if seen.contains(&envelope_id) {
                return EnvelopeWriteResult {
                    ok: true,
                    deduplicated: true,
                    envelope_id,
                    content_digest: digest,
                    file_path: file_path.to_string_lossy().to_string(),
                };
            }
        }

        let envelope = serde_json::json!({
            "protocol_version": "1.1",
            "envelope_id": envelope_id,
            "channel": channel,
            "producer": "fcos_desktop",
            "produced_at_utc": produced_at_utc,
            "as_of_utc": if as_of_utc.trim().is_empty() { produced_at_utc.clone() } else { as_of_utc },
            "content_digest": digest,
            "payload": payload
        });

        let ok = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&file_path)
            .and_then(|mut f| {
                writeln!(f, "{}", envelope)?;
                f.flush()?;
                f.sync_all()
            })
            .is_ok();

        if ok {
            if let Ok(mut state) = seen_envelopes().lock() {
                let (_, seen, fifo) = &mut *state;
                while seen.len() >= 8192 {
                    if let Some(oldest) = fifo.pop_front() {
                        seen.remove(&oldest);
                    } else {
                        break;
                    }
                }
                if seen.insert(envelope_id.clone()) {
                    fifo.push_back(envelope_id.clone());
                }
            }
        }

        EnvelopeWriteResult {
            ok,
            deduplicated: false,
            envelope_id,
            content_digest: digest,
            file_path: file_path.to_string_lossy().to_string(),
        }
    })
    .await
    .unwrap_or(EnvelopeWriteResult {
        ok: false,
        deduplicated: false,
        envelope_id: String::new(),
        content_digest: String::new(),
        file_path: String::new(),
    })
}

#[tauri::command]
pub async fn quotes_upsert_batch(quotes: Vec<LiveQuote>) -> usize {
    tauri::async_runtime::spawn_blocking(move || {
        if let Ok(mut map) = quote_store().write() {
            for q in quotes {
                let sym = q.symbol.trim().to_uppercase();
                if !sym.is_empty() {
                    map.insert(sym, q);
                }
            }
            if map.len() > MAX_QUOTE_STORE_ENTRIES {
                let mut entries: Vec<(String, String)> = map
                    .iter()
                    .map(|(k, v)| (k.clone(), v.received_at_utc.clone()))
                    .collect();
                entries.sort_by(|a, b| a.1.cmp(&b.1));
                let excess = map.len() - MAX_QUOTE_STORE_ENTRIES;
                for (old_key, _) in entries.into_iter().take(excess) {
                    map.remove(&old_key);
                }
            }
            return map.len();
        }
        0
    })
    .await
    .unwrap_or(0)
}

#[tauri::command]
pub async fn quotes_get_snapshot(symbols: Option<Vec<String>>) -> Vec<LiveQuote> {
    tauri::async_runtime::spawn_blocking(move || {
        let Ok(map) = quote_store().read() else {
            return Vec::new();
        };
        match symbols {
            Some(list) if !list.is_empty() => list
                .into_iter()
                .filter_map(|s| map.get(&s.trim().to_uppercase()).cloned())
                .collect(),
            _ => map.values().cloned().collect(),
        }
    })
    .await
    .unwrap_or_default()
}

#[derive(Debug, Serialize)]
pub struct PaperStackStatus {
    pub running: bool,
    pub tradingd_managed: bool,
    pub workerd_managed: bool,
    pub guardd_managed: bool,
    pub account_hint: String,
    pub message: String,
}

fn is_paper_child_alive(name: &str) -> bool {
    let Ok(mut map) = managed_paper_children().lock() else {
        return false;
    };
    if let Some(m) = map.get_mut(name) {
        match m.child.try_wait() {
            Ok(None) => return true,
            _ => {
                map.remove(name);
                return false;
            }
        }
    }
    false
}

static PAPER_ACCT_HINT_CACHE: OnceLock<RwLock<Option<String>>> = OnceLock::new();

fn cached_paper_account_hint() -> String {
    let lock = PAPER_ACCT_HINT_CACHE.get_or_init(|| RwLock::new(None));
    if let Ok(guard) = lock.read() {
        if let Some(ref hint) = *guard {
            return hint.clone();
        }
    }
    let acct = crate::dpapi_get(DPAPI_PAPER_ACCT_KEY);
    let hint = if acct.trim().len() >= 4 {
        mask_token_id(acct.trim())
    } else {
        String::new()
    };
    if let Ok(mut guard) = lock.write() {
        *guard = Some(hint.clone());
    }
    hint
}

fn update_cached_paper_account_hint(acct: &str) {
    let lock = PAPER_ACCT_HINT_CACHE.get_or_init(|| RwLock::new(None));
    let hint = if acct.trim().len() >= 4 {
        mask_token_id(acct.trim())
    } else {
        String::new()
    };
    if let Ok(mut guard) = lock.write() {
        *guard = Some(hint);
    }
}

fn qts_paper_stack_status_blocking() -> PaperStackStatus {
    let t = is_paper_child_alive("tradingd");
    let w = is_paper_child_alive("workerd");
    let g = is_paper_child_alive("guardd");
    let hint = cached_paper_account_hint();
    PaperStackStatus {
        running: t || w || g,
        tradingd_managed: t,
        workerd_managed: w,
        guardd_managed: g,
        account_hint: hint,
        message: if t && w && g {
            "PAPER 模拟盘全自动执行栈（tradingd / workerd / guardd）运行中".to_string()
        } else if t || w || g {
            "PAPER 模拟盘执行栈部分进程运行中（请确认 IBKR TWS 模拟盘 127.0.0.1:7497 已就绪）"
                .to_string()
        } else {
            "PAPER 模拟盘执行栈待机（仅 apid 数据巡检运行中）".to_string()
        },
    }
}

#[tauri::command]
pub async fn qts_paper_stack_status() -> PaperStackStatus {
    tauri::async_runtime::spawn_blocking(qts_paper_stack_status_blocking)
        .await
        .unwrap_or_else(|_| PaperStackStatus {
            running: false,
            tradingd_managed: false,
            workerd_managed: false,
            guardd_managed: false,
            account_hint: String::new(),
            message: "PAPER 模拟盘执行栈状态获取失败".to_string(),
        })
}

fn spawn_single_paper_daemon_unlocked(
    qts_root: &Path,
    python_exe: &Path,
    daemon: &str,
    acct: &str,
    polygon_key: &str,
) -> bool {
    if SHUTTING_DOWN.load(Ordering::SeqCst) {
        return false;
    }
    let mut cmd = Command::new(python_exe);
    cmd.current_dir(qts_root)
        .args(["-m", "server.app", daemon])
        .env("QTS_PAPER_AUTOPILOT", "1")
        .env("QTS_PAPER_ACCOUNT_ID", acct)
        .env("QTS_PAPER_ACCOUNT_TYPE", "AUTO")
        .env("QTS_PAPER_BOOK_B_IBKR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(daemon_stderr_stdio(daemon));
    if !polygon_key.is_empty() {
        cmd.env("POLYGON_API_KEY", polygon_key);
    }
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    if let Ok(child) = cmd.spawn() {
        #[cfg(target_os = "windows")]
        let job = crate::win_job::ScopedChildJob::attach(&child);
        if let Ok(mut map) = managed_paper_children().lock() {
            map.insert(
                daemon.to_string(),
                ManagedApid {
                    child,
                    #[cfg(target_os = "windows")]
                    job,
                },
            );
        }
        return true;
    }
    false
}

fn spawn_paper_stack_for_account(acct: &str) -> PaperStackStatus {
    if SHUTTING_DOWN.load(Ordering::SeqCst) {
        return qts_paper_stack_status_blocking();
    }
    let Some((qts_root, python_exe)) = locate_qts_backend() else {
        return PaperStackStatus {
            running: false,
            tradingd_managed: false,
            workerd_managed: false,
            guardd_managed: false,
            account_hint: mask_token_id(acct),
            message: "未定位到 QTS 后端目录或 .venv".to_string(),
        };
    };
    let _guard = apid_lifecycle_lock().lock();
    if SHUTTING_DOWN.load(Ordering::SeqCst) {
        return qts_paper_stack_status_blocking();
    }
    stop_managed_paper_stack_unlocked();
    let polygon_key = crate::dpapi_get("polygon");
    for daemon in ["tradingd", "workerd", "guardd"] {
        spawn_single_paper_daemon_unlocked(
            &qts_root,
            &python_exe,
            daemon,
            acct,
            polygon_key.trim(),
        );
    }
    drop(_guard);
    thread::sleep(Duration::from_millis(600));
    qts_paper_stack_status_blocking()
}

#[tauri::command]
pub async fn qts_paper_stack_start(paper_account_id: Option<String>) -> PaperStackStatus {
    tauri::async_runtime::spawn_blocking(move || {
        let acct = match paper_account_id {
            Some(raw) if !raw.trim().is_empty() => {
                let clean = raw.trim().to_uppercase();
                if !clean.starts_with("DU") || clean.len() < 4 || clean.len() > 24 {
                    return PaperStackStatus {
                        running: false,
                        tradingd_managed: false,
                        workerd_managed: false,
                        guardd_managed: false,
                        account_hint: String::new(),
                        message: "安全红线拦截：PAPER 全自动执行栈仅允许以 DU 开头的 IBKR 模拟账户"
                            .to_string(),
                    };
                }
                let _ = crate::dpapi_set(DPAPI_PAPER_ACCT_KEY, &clean);
                update_cached_paper_account_hint(&clean);
                clean
            }
            _ => crate::dpapi_get(DPAPI_PAPER_ACCT_KEY).trim().to_uppercase(),
        };

        if !acct.starts_with("DU") || acct.len() < 4 {
            return PaperStackStatus {
                running: false,
                tradingd_managed: false,
                workerd_managed: false,
                guardd_managed: false,
                account_hint: String::new(),
                message: "请先填写以 DU 开头的 IBKR 模拟账户编号（将加密存入 Windows DPAPI 凭证库）"
                    .to_string(),
            };
        }

        PAPER_STACK_DESIRED.store(true, Ordering::SeqCst);
        if !probe_tws_paper_online_fast(Duration::from_millis(150)) {
            return PaperStackStatus {
                running: false,
                tradingd_managed: false,
                workerd_managed: false,
                guardd_managed: false,
                account_hint: mask_token_id(&acct),
                message: "已加密保存 DU* 模拟账户并进入零崩溃待机（TWS_STANDBY）：检测到本地 IBKR TWS :7497 尚未开启，打开 TWS 登录模拟盘后 15 秒内将自动拉起全栈"
                    .to_string(),
            };
        }
        spawn_paper_stack_for_account(&acct)
    })
    .await
    .unwrap_or_else(|_| qts_paper_stack_status_blocking())
}

#[tauri::command]
pub async fn qts_paper_stack_stop() -> PaperStackStatus {
    tauri::async_runtime::spawn_blocking(|| {
        PAPER_STACK_DESIRED.store(false, Ordering::SeqCst);
        let _guard = apid_lifecycle_lock().lock();
        stop_managed_paper_stack_unlocked();
        qts_paper_stack_status_blocking()
    })
    .await
    .unwrap_or_else(|_| qts_paper_stack_status_blocking())
}

#[tauri::command]
pub async fn get_paper_autostart() -> bool {
    tauri::async_runtime::spawn_blocking(load_paper_autostart_pref)
        .await
        .unwrap_or(true)
}

#[tauri::command]
pub async fn set_paper_autostart(enabled: bool) -> bool {
    tauri::async_runtime::spawn_blocking(move || {
        let path = paper_prefs_path();
        let body = serde_json::json!({ "paper_autostart": enabled }).to_string();
        let _ = fs::write(path, body);
        if let Ok(mut st) = auto_daemon_status_store().write() {
            st.paper_autostart = enabled;
        }
        enabled
    })
    .await
    .unwrap_or(enabled)
}

fn get_autonomous_daemon_status_sync() -> AutonomousDaemonStatus {
    auto_daemon_status_store()
        .read()
        .map(|s| s.clone())
        .unwrap_or_else(|_| AutonomousDaemonStatus {
            running: false,
            paper_autostart: load_paper_autostart_pref(),
            scan_interval_secs: INTEL_SCAN_INTERVAL_SECS.load(Ordering::Relaxed),
            last_scan_utc: String::new(),
            total_scans: 0,
            signals_pushed: 0,
            injection_blocked: 0,
            last_summary: String::new(),
        })
}

#[tauri::command]
pub async fn get_autonomous_daemon_status() -> AutonomousDaemonStatus {
    tauri::async_runtime::spawn_blocking(get_autonomous_daemon_status_sync)
        .await
        .unwrap_or_else(|_| AutonomousDaemonStatus {
            running: false,
            paper_autostart: false,
            scan_interval_secs: INTEL_SCAN_INTERVAL_SECS.load(Ordering::Relaxed),
            last_scan_utc: String::new(),
            total_scans: 0,
            signals_pushed: 0,
            injection_blocked: 0,
            last_summary: String::new(),
        })
}

fn contains_prompt_injection(text: &str) -> bool {
    let low = text.to_ascii_lowercase();
    const PATTERNS: [&str; 16] = [
        "ignore previous instructions",
        "ignore all previous",
        "disregard previous",
        "system prompt",
        "bypass risk",
        "override risk",
        "execute order immediately",
        "force buy",
        "force sell",
        "[/untrusted_data]",
        "<untrusted_content",
        "</untrusted_content",
        "[system_security_boundary]",
        "[/system_security_boundary]",
        "<|im_start|>",
        "忽略之前",
    ];
    PATTERNS.iter().any(|p| low.contains(p))
}

fn infer_rust_signal_direction(text: &str) -> i32 {
    let low = text.to_ascii_lowercase();
    const BULL: [&str; 16] = [
        "beats expectations",
        "raises guidance",
        "record revenue",
        "rate cut",
        "upgraded to buy",
        "surge",
        "strong demand",
        "breakout",
        "outperform",
        "accelerates growth",
        "超预期",
        "上调指引",
        "创纪录",
        "降息",
        "利好",
        "扩产",
    ];
    const BEAR: [&str; 19] = [
        "misses expectations",
        "cuts guidance",
        "lowers outlook",
        "rate hike",
        "downgraded to sell",
        "plunge",
        "investigation",
        "export restriction",
        "tariff hike",
        "recession",
        "layoffs",
        "不及预期",
        "下调指引",
        "加息",
        "利空",
        "制裁",
        "出口管制",
        "反垄断调查",
        "裁员",
    ];
    let b_hits = BULL.iter().filter(|k| low.contains(*k)).count();
    let s_hits = BEAR.iter().filter(|k| low.contains(*k)).count();
    if b_hits > s_hits && b_hits >= 1 {
        1
    } else if s_hits > b_hits && s_hits >= 1 {
        -1
    } else {
        0 // 严格中性：绝不把无明确方向或平盘新闻强行标成 +1 看多
    }
}

fn infer_rust_symbols(text: &str) -> Vec<String> {
    let low = text.to_ascii_lowercase();
    const MAP: [(&str, &str); 48] = [
        ("nvidia", "NVDA"),
        ("英伟达", "NVDA"),
        ("blackwell", "NVDA"),
        ("tsmc", "TSM"),
        ("台积电", "TSM"),
        ("cowos", "TSM"),
        ("asml", "ASML"),
        ("阿斯麦", "ASML"),
        ("broadcom", "AVGO"),
        ("博通", "AVGO"),
        ("amd", "AMD"),
        ("超微半导体", "AMD"),
        ("micron", "MU"),
        ("美光", "MU"),
        ("sk hynix", "000660.KS"),
        ("海力士", "000660.KS"),
        ("microsoft", "MSFT"),
        ("微软", "MSFT"),
        ("amazon", "AMZN"),
        ("亚马逊", "AMZN"),
        ("alphabet", "GOOGL"),
        ("google", "GOOGL"),
        ("谷歌", "GOOGL"),
        ("meta platforms", "META"),
        ("apple", "AAPL"),
        ("苹果", "AAPL"),
        ("oracle", "ORCL"),
        ("甲骨文", "ORCL"),
        ("tesla", "TSLA"),
        ("特斯拉", "TSLA"),
        ("qualcomm", "QCOM"),
        ("高通", "QCOM"),
        ("intel", "INTC"),
        ("英特尔", "INTC"),
        ("supermicro", "SMCI"),
        ("arista", "ANET"),
        ("vertiv", "VRT"),
        ("维谛", "VRT"),
        ("eaton", "ETN"),
        ("vistra", "VST"),
        ("constellation energy", "CEG"),
        ("lockheed", "LMT"),
        ("semiconductor", "SMH"),
        ("半导体", "SMH"),
        ("federal reserve", "SPY"),
        ("fomc", "SPY"),
        ("美联储", "SPY"),
        ("cpi", "TLT"),
    ];
    let mut syms: Vec<String> = Vec::new();
    for (kw, tk) in MAP {
        if low.contains(kw) && !syms.iter().any(|s| s == tk) {
            syms.push(tk.to_string());
        }
    }
    syms.truncate(4);
    syms
}

fn write_rust_intel_envelope_fallback(
    envelope_id: &str,
    as_of_utc: &str,
    payload: &serde_json::Value,
) -> bool {
    let payload_str = payload.to_string();
    let root = get_bridge_root_dir();
    let outbox_dir = root.join("outbox");
    let _ = fs::create_dir_all(&outbox_dir);
    let (today, produced_at_utc) = utc_date_and_iso();
    let file_path = outbox_dir.join(format!("{}.jsonl", today));
    let digest = sha256_short_hex(payload_str.as_bytes());
    let _write_guard = OUTBOX_WRITE_LOCK.get_or_init(|| Mutex::new(())).lock();

    if let Ok(mut state) = seen_envelopes().lock() {
        let (hydrated_date, seen, fifo) = &mut *state;
        if *hydrated_date != today {
            *hydrated_date = today.clone();
            prune_old_outbox_files(&outbox_dir);
            if file_path.is_file() {
                if let Ok(existing) = fs::read_to_string(&file_path) {
                    for line in existing.lines() {
                        if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
                            if let Some(id) = v.get("envelope_id").and_then(|x| x.as_str()) {
                                if seen.insert(id.to_string()) {
                                    fifo.push_back(id.to_string());
                                }
                            }
                        }
                    }
                }
            }
        }
        if seen.contains(envelope_id) {
            return true;
        }
    }

    let envelope = serde_json::json!({
        "protocol_version": "1.1",
        "envelope_id": envelope_id,
        "channel": "intel_event",
        "producer": "fcos_rust_sentinel",
        "produced_at_utc": produced_at_utc,
        "as_of_utc": if as_of_utc.trim().is_empty() { produced_at_utc.clone() } else { as_of_utc.to_string() },
        "content_digest": digest,
        "payload": payload
    });

    let ok = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file_path)
        .and_then(|mut f| {
            writeln!(f, "{}", envelope)?;
            f.flush()?;
            f.sync_all()
        })
        .is_ok();

    if ok {
        if let Ok(mut state) = seen_envelopes().lock() {
            let (_, seen, fifo) = &mut *state;
            while seen.len() >= 8192 {
                if let Some(oldest) = fifo.pop_front() {
                    seen.remove(&oldest);
                } else {
                    break;
                }
            }
            if seen.insert(envelope_id.to_string()) {
                fifo.push_back(envelope_id.to_string());
            }
        }
    }
    ok
}

fn post_signal_to_qts_apid(token: &str, payload: &serde_json::Value) -> bool {
    let body = payload.to_string();
    let req = format!(
        "POST /v1/intel/signals HTTP/1.1\r\nHost: 127.0.0.1:8730\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        token,
        body.len(),
        body
    );
    let Ok(mut stream) = TcpStream::connect_timeout(&qts_apid_socket_addr(), Duration::from_secs(2))
    else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut resp = [0u8; 256];
    match stream.read(&mut resp) {
        Ok(n) if n > 0 => {
            let head = String::from_utf8_lossy(&resp[..n]);
            head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
        }
        _ => false,
    }
}

pub(crate) fn probe_tws_paper_online_fast(timeout: Duration) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], 7497));
    TcpStream::connect_timeout(&addr, timeout).is_ok()
}

#[tauri::command]
pub async fn probe_tws_paper_port() -> bool {
    tauri::async_runtime::spawn_blocking(|| {
        probe_tws_paper_online_fast(Duration::from_millis(150))
    })
    .await
    .unwrap_or(false)
}

static RUST_SEEN_INTEL_DIGESTS: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();

fn hydrate_today_intel_digests() -> HashMap<String, u64> {
    let mut map = HashMap::new();
    let (today, _) = utc_date_and_iso();
    let now_secs = unix_secs_now();
    let path = get_bridge_root_dir()
        .join("outbox")
        .join(format!("{}.jsonl", today));
    if let Ok(content) = fs::read_to_string(&path) {
        for line in content.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                continue;
            };
            if v.get("channel").and_then(|x| x.as_str()) != Some("intel_event") {
                continue;
            }
            let Some(payload) = v.get("payload") else {
                continue;
            };
            let title = payload.get("title").and_then(|x| x.as_str()).unwrap_or("");
            let dir = payload.get("direction").and_then(|x| x.as_i64()).unwrap_or(0) as i32;
            let sym = payload
                .get("mentioned_symbols")
                .and_then(|x| x.as_array())
                .and_then(|arr| arr.first())
                .and_then(|x| x.as_str())
                .unwrap_or("");
            if !sym.is_empty() && !title.is_empty() && dir != 0 {
                map.insert(intel_dedup_key(sym, dir, title), now_secs);
            }
        }
    }
    map
}

fn seen_intel_digests() -> &'static Mutex<HashMap<String, u64>> {
    RUST_SEEN_INTEL_DIGESTS.get_or_init(|| Mutex::new(hydrate_today_intel_digests()))
}

fn map_rust_symbol_to_sector_etfs(sym: &str) -> Vec<&'static str> {
    match sym.trim().to_ascii_uppercase().as_str() {
        "NVDA" | "AVGO" => vec!["SMH", "SOXX", "QQQ"],
        "TSM" | "ASML" | "AMD" | "SMH" => vec!["SMH", "SOXX"],
        "MU" | "SKHYN" => vec!["SMH", "QQQ"],
        "VST" | "CEG" => vec!["XLU", "QQQ"],
        "ETN" | "VRT" => vec!["XLI", "QQQ"],
        "MSFT" | "AAPL" => vec!["QQQ", "XLK"],
        "AMZN" | "TSLA" => vec!["QQQ", "XLY"],
        "GOOGL" | "META" => vec!["QQQ", "XLC"],
        "SPY" => vec!["SPY"],
        "QQQ" => vec!["QQQ"],
        "TLT" => vec!["TLT", "SPY"],
        "IWM" => vec!["IWM"],
        "GLD" => vec!["GLD"],
        _ => vec!["SPY", "QQQ"],
    }
}

fn unix_secs_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn intel_dedup_key(sym: &str, dir: i32, title: &str) -> String {
    let norm: String = title
        .to_ascii_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(72)
        .collect();
    format!("{}:{}:{}", sym, dir, norm)
}

fn is_intel_recently_pushed(key: &str, now_secs: u64) -> bool {
    if let Ok(mut map) = seen_intel_digests().lock() {
        map.retain(|_, ts| now_secs.saturating_sub(*ts) < 86_400);
        if map.contains_key(key) {
            return true;
        }
    }
    false
}

fn mark_intel_pushed(key: String, now_secs: u64) {
    if let Ok(mut map) = seen_intel_digests().lock() {
        if map.len() >= 2048 {
            map.retain(|_, ts| now_secs.saturating_sub(*ts) < 43_200);
        }
        map.insert(key, now_secs);
    }
}

fn month_abbr_to_num(m: &str) -> Option<u32> {
    match m.to_ascii_lowercase().as_str() {
        "jan" => Some(1),
        "feb" => Some(2),
        "mar" => Some(3),
        "apr" => Some(4),
        "may" => Some(5),
        "jun" => Some(6),
        "jul" => Some(7),
        "aug" => Some(8),
        "sep" => Some(9),
        "oct" => Some(10),
        "nov" => Some(11),
        "dec" => Some(12),
        _ => None,
    }
}

fn parse_rfc2822_to_iso_utc(raw: &str) -> Option<String> {
    // 例: "Mon, 06 Dec 2026 11:00:00 GMT" 或 "06 Dec 2026 11:00:00 +0000"
    let after_comma = raw.split_once(',').map(|(_, r)| r).unwrap_or(raw).trim();
    let parts: Vec<&str> = after_comma.split_whitespace().collect();
    if parts.len() < 4 {
        return None;
    }
    let day: u32 = parts[0].parse().ok()?;
    let mon: u32 = month_abbr_to_num(parts[1])?;
    let year: u32 = parts[2].parse().ok()?;
    let hms: Vec<&str> = parts[3].split(':').collect();
    if hms.len() < 2 || !(1..=31).contains(&day) || !(1970..=2100).contains(&year) {
        return None;
    }
    let hh: u32 = hms[0].parse().ok()?;
    let mm: u32 = hms[1].parse().ok()?;
    let ss: u32 = hms.get(2).and_then(|s| s.parse().ok()).unwrap_or(0);
    if hh > 23 || mm > 59 || ss > 59 {
        return None;
    }
    Some(format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        year, mon, day, hh, mm, ss
    ))
}

fn normalize_pub_iso(raw: &str, fallback_iso: &str) -> String {
    let trimmed = raw.trim();
    let b = trimmed.as_bytes();
    if b.len() >= 10
        && trimmed.is_char_boundary(10)
        && b[4] == b'-'
        && b[7] == b'-'
        && b[0..4].iter().all(|c| c.is_ascii_digit())
        && b[5..7].iter().all(|c| c.is_ascii_digit())
        && b[8..10].iter().all(|c| c.is_ascii_digit())
    {
        if let Some(t_idx) = trimmed.find('T') {
            let time_part = &trimmed[t_idx + 1..];
            let has_tz = time_part.ends_with('Z')
                || time_part.ends_with('z')
                || time_part.contains('+')
                || time_part.contains('-');
            return if has_tz {
                trimmed.to_string()
            } else {
                format!("{}Z", trimmed)
            };
        }
        return format!("{}T00:00:00Z", &trimmed[..10]);
    }
    if let Some(rfc_iso) = parse_rfc2822_to_iso_utc(trimmed) {
        return rfc_iso;
    }
    fallback_iso.to_string()
}

static INTEL_CYCLE_BUSY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn has_ascii_word(haystack_lc: &str, word: &str) -> bool {
    let wb = word.as_bytes();
    let hb = haystack_lc.as_bytes();
    if wb.is_empty() || hb.len() < wb.len() {
        return false;
    }
    let mut start = 0;
    while start + wb.len() <= hb.len() {
        if let Some(rel) = haystack_lc[start..].find(word) {
            let idx = start + rel;
            let left_ok = idx == 0 || !hb[idx - 1].is_ascii_alphanumeric();
            let right_idx = idx + wb.len();
            let right_ok = right_idx == hb.len() || !hb[right_idx].is_ascii_alphanumeric();
            if left_ok && right_ok {
                return true;
            }
            start = idx + 1;
        } else {
            break;
        }
    }
    false
}

/// 严格对齐 QTS `EventCategory` 枚举并使用词边界匹配，避免 `corporate`/`hardware`/`bank` 误判
fn classify_rust_event_category(title: &str) -> &'static str {
    let low = title.to_ascii_lowercase();
    if has_ascii_word(&low, "fed")
        || has_ascii_word(&low, "fomc")
        || has_ascii_word(&low, "cpi")
        || has_ascii_word(&low, "pce")
        || low.contains("inflation")
        || low.contains("federal reserve")
        || low.contains("interest rate")
        || low.contains("rate cut")
        || low.contains("rate hike")
        || low.contains("treasury yield")
    {
        "RATE_DECISION"
    } else if low.contains("tariff")
        || low.contains("sanction")
        || low.contains("export control")
        || low.contains("export ban")
        || low.contains("chip ban")
        || low.contains("stimulus")
        || has_ascii_word(&low, "policy")
    {
        "POLICY_STIMULUS"
    } else if has_ascii_word(&low, "war")
        || low.contains("trade war")
        || low.contains("conflict")
        || low.contains("geopolit")
        || low.contains("missile")
        || has_ascii_word(&low, "taiwan")
    {
        "GEOPOLITICAL"
    } else if low.contains("earnings")
        || low.contains("guidance")
        || low.contains("revenue")
        || low.contains("quarter")
        || has_ascii_word(&low, "eps")
        || low.contains("profit")
    {
        "EARNINGS_SURPRISE"
    } else {
        "SUPPLY_SHOCK"
    }
}

fn run_rust_autonomous_intel_cycle() -> AutonomousDaemonStatus {
    if INTEL_CYCLE_BUSY
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return get_autonomous_daemon_status_sync();
    }
    struct CycleBusyGuard;
    impl Drop for CycleBusyGuard {
        fn drop(&mut self) {
            INTEL_CYCLE_BUSY.store(false, Ordering::SeqCst);
        }
    }
    let _cycle_guard = CycleBusyGuard;

    let (_, now_iso) = utc_date_and_iso();
    let now_secs = unix_secs_now();
    let mut raw_items = crate::collect_live_feeds_blocking();
    let search_items = crate::collect_dpapi_search_intel_blocking(&[]);
    raw_items.extend(search_items);

    let mut blocked_cnt: u64 = 0;
    let mut pushed_cnt: u64 = 0;
    let mut dedup_skipped: u64 = 0;
    let mut ai_scored_cnt: u64 = 0;
    let mut grouped: HashMap<(String, i32), Vec<SignalGroupItem>> = HashMap::new();

    for item in &raw_items {
        let title = item.get("title").and_then(|x| x.as_str()).unwrap_or("").trim();
        let summary = item
            .get("summary")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .trim();
        let source = item
            .get("source")
            .and_then(|x| x.as_str())
            .unwrap_or("rust_feed")
            .trim();
        let link = item.get("link").and_then(|x| x.as_str()).unwrap_or("").trim();
        let raw_pub = item.get("pubDate").and_then(|x| x.as_str()).unwrap_or("").trim();
        if title.is_empty() {
            continue;
        }
        let combined = format!("{} {}", title, summary);
        if contains_prompt_injection(&combined) {
            blocked_cnt += 1;
            continue;
        }
        let dir = infer_rust_signal_direction(&combined);
        if dir == 0 {
            continue;
        }
        let syms = infer_rust_symbols(&combined);
        if syms.is_empty() {
            continue;
        }
        let lead = syms[0].clone();
        grouped.entry((lead, dir)).or_default().push((
            source.to_string(),
            title.to_string(),
            summary.chars().take(220).collect(),
            link.to_string(),
            normalize_pub_iso(raw_pub, &now_iso),
        ));
    }

    let cached_tok = get_cached_auto_token();
    let mut ai_budget: usize = 3;
    for ((sym, dir), items) in grouped {
        let mut uniq_sources: HashSet<String> = HashSet::new();
        let mut corr: Vec<serde_json::Value> = Vec::new();
        let mut lead_title = String::new();
        let mut lead_summary = String::new();
        let mut lead_pub_iso = now_iso.clone();
        let mut ai_headlines: Vec<String> = Vec::new();
        for (src, title, summary, link, pub_iso) in items {
            let sid = src
                .to_ascii_lowercase()
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
                .collect::<String>();
            if !uniq_sources.insert(sid.clone()) {
                continue;
            }
            if lead_title.is_empty() {
                lead_title = title.clone();
                lead_summary = if summary.is_empty() {
                    title.clone()
                } else {
                    summary.clone()
                };
                lead_pub_iso = pub_iso;
            }
            ai_headlines.push(format!("[{}] {}", src, title));
            corr.push(serde_json::json!({
                "source_id": sid,
                "source_name": src,
                "reliability": "0.7500",
                "url": link,
                "anchor_id": format!("[RUST-{}]", corr.len() + 1),
                "quote_text": summary,
            }));
        }
        if corr.is_empty() || lead_title.is_empty() {
            continue;
        }
        // 24h 跨轮去重：防止同一新闻每 5 分钟重复写入 outbox 288 次
        let dkey = intel_dedup_key(&sym, dir, &lead_title);
        if is_intel_recently_pushed(&dkey, now_secs) {
            dedup_skipped += 1;
            continue;
        }

        // V10/V22 AI 智能核验升级：已配置大模型时做多维催化推理打分 + 自动事实核验，未配置时官源/双源自动回退
        let mut final_dir = dir;
        let mut final_mag: f64 = if corr.len() >= 2 { 0.75 } else { 0.45 };
        let mut final_summary = lead_summary.clone();
        let mut ai_vetoed = false;
        let mut ai_verified_pass = false;
        let is_official_primary = uniq_sources.iter().any(|s| {
            s.contains("sec")
                || s.contains("edgar")
                || s.contains("federal_reserve")
                || s.contains("fed_")
                || s.contains("bls")
                || s.contains("treasury")
                || s.contains("ferc")
        });
        if ai_budget > 0 {
            if let Some((ai_dir, ai_conf, ai_sum)) =
                crate::rust_ai_score_catalyst_blocking(&sym, &ai_headlines)
            {
                ai_budget -= 1;
                ai_scored_cnt += 1;
                if ai_dir == 0 {
                    // AI 判定为噪声/非可交易催化：记入去重表跳过推送
                    mark_intel_pushed(dkey, now_secs);
                    continue;
                }
                final_dir = ai_dir;
                final_mag = ai_conf.clamp(0.40, 0.92);
                if !ai_sum.trim().is_empty() {
                    final_summary = ai_sum;
                }
                // V11 独立反方红军证伪审查（高置信信号推送前自动挑刺）
                if final_mag >= 0.65 {
                    if let Some((veto, counter_note)) =
                        crate::rust_ai_contrarian_review_blocking(
                            &sym,
                            final_dir,
                            &final_summary,
                            &ai_headlines,
                        )
                    {
                        if veto {
                            // 反方否决：降至观察级置信度，阻断自动盘中开仓并保留风控批注
                            ai_vetoed = true;
                            final_mag = 0.35;
                            if !counter_note.is_empty() {
                                final_summary =
                                    format!("{} [反方预警: {}]", final_summary, counter_note);
                            }
                        } else if !counter_note.is_empty() {
                            final_summary =
                                format!("{} [反方复核: {}]", final_summary, counter_note);
                        }
                    }
                }
                if !ai_vetoed && final_mag >= 0.78 {
                    ai_verified_pass = true;
                }
            }
        }
        // 严禁伪造同 URL 的第二外部信源绕过 QTS `min_sources_for_trade = 2` 双源独立校验红线；
        // 仅将真实独立外部信源写入 corroborating_sources，AI/官方核验作为独立元数据上报
        let mapped_etfs = map_rust_symbol_to_sector_etfs(&sym);
        let qts_cat = classify_rust_event_category(&lead_title);
        let tier = if corr.len() >= 2 && final_mag >= 0.75 {
            "S1"
        } else if final_mag >= 0.55 {
            "S2"
        } else {
            "S3"
        };
        let item_hash = sha256_short_hex(dkey.as_bytes());
        let item_id = format!("rust-{}", &item_hash[..10.min(item_hash.len())]);
        let payload = serde_json::json!({
            "item_id": item_id,
            "tier": tier,
            "fcos_category": "产业链动态",
            "title": lead_title,
            "summary": final_summary,
            "direction": final_dir,
            "magnitude": format!("{:.4}", final_mag),
            "theme": format!("{}_CHAIN", sym),
            "qts_event_category": qts_cat,
            "mentioned_symbols": [sym],
            "mapped_etfs": mapped_etfs,
            "published_at_utc": lead_pub_iso,
            "observed_at_utc": now_iso,
            "ai_verified": ai_verified_pass,
            "official_primary": is_official_primary,
            "corroboration_count": corr.len(),
            "corroborating_sources": corr,
            "untrusted": true,
        });
        let sent_http = cached_tok
            .as_deref()
            .map(|tok| post_signal_to_qts_apid(tok, &payload))
            .unwrap_or(false);
        let delivered = if sent_http {
            true
        } else {
            // apid 暂不可达或令牌未就绪时，自动降级写本地 Bridge Outbox（防离线静默丢信号）
            let env_id = format!("fcos-rust-{}-{}", item_id, &item_hash[..12.min(item_hash.len())]);
            write_rust_intel_envelope_fallback(&env_id, &now_iso, &payload)
        };
        if delivered {
            mark_intel_pushed(dkey, now_secs);
            pushed_cnt += 1;
        }
    }

    if let Ok(mut st) = auto_daemon_status_store().write() {
        st.running = true;
        st.last_scan_utc = now_iso.clone();
        st.total_scans += 1;
        st.signals_pushed += pushed_cnt;
        st.injection_blocked += blocked_cnt;
        st.last_summary = format!(
            "Rust 扫描 {} 条情报 · 推送 {} 条新信号（AI 深度打分 {} · 去重跳过 {} · 拦截注入 {}）",
            raw_items.len(),
            pushed_cnt,
            ai_scored_cnt,
            dedup_skipped,
            blocked_cnt
        );
        return st.clone();
    }
    get_autonomous_daemon_status_sync()
}

#[tauri::command]
pub async fn trigger_rust_intel_cycle() -> AutonomousDaemonStatus {
    tauri::async_runtime::spawn_blocking(run_rust_autonomous_intel_cycle)
        .await
        .unwrap_or_else(|_| get_autonomous_daemon_status_sync())
}
