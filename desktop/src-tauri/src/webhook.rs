//! 主动手机端推送与异常告警（Webhook · Windows DPAPI 加密 + 严格反 SSRF 校验）。
//!
//! 安全红线：
//! 1. Webhook URL 仅存储于 Windows DPAPI 加密保险库保留键 `fcos_webhook_url_v1`，绝不进入 localStorage 或迁移包；
//! 2. 仅允许公网 HTTPS（标准 443 端口），每次投递前均执行 DNS 公网 IP 校验 + `curl --resolve` 绑定 + 禁止重定向（`--max-redirs 0`）；
//! 3. `get_webhook_config` 永不向前端回传明文 URL，仅返回脱敏掩码提示；
//! 4. 请求体经 `stdin`（`--data-binary @-`）投递，避免在进程命令行或系统日志中泄露内容。

use crate::article_cleaner::{
    format_curl_resolve_entry, validate_public_https_url, verify_dns_resolves_public,
};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::process::{Command, Stdio};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

pub const DPAPI_WEBHOOK_URL_KEY: &str = "fcos_webhook_url_v1";
pub const DPAPI_WEBHOOK_PREFS_KEY: &str = "fcos_webhook_prefs_v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WebhookPrefs {
    pub enabled: bool,
    pub provider: String,
    #[serde(default)]
    pub telegram_chat_id: String,
    #[serde(default = "default_true")]
    pub notify_halt: bool,
    #[serde(default = "default_true")]
    pub notify_0dte_lockout: bool,
    #[serde(default = "default_true")]
    pub notify_daily_review: bool,
    #[serde(default = "default_true")]
    pub notify_weekly_review: bool,
    #[serde(default = "default_true")]
    pub notify_premarket_selfheal: bool,
}

fn default_true() -> bool {
    true
}

impl Default for WebhookPrefs {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: "feishu".to_string(),
            telegram_chat_id: String::new(),
            notify_halt: true,
            notify_0dte_lockout: true,
            notify_daily_review: true,
            notify_weekly_review: true,
            notify_premarket_selfheal: true,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct WebhookConfigView {
    pub enabled: bool,
    pub provider: String,
    pub telegram_chat_id: String,
    pub has_url: bool,
    pub masked_url: String,
    pub notify_halt: bool,
    pub notify_0dte_lockout: bool,
    pub notify_daily_review: bool,
    pub notify_weekly_review: bool,
    pub notify_premarket_selfheal: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WebhookConfigSaveInput {
    pub enabled: bool,
    pub provider: String,
    #[serde(default)]
    pub webhook_url: Option<String>,
    #[serde(default)]
    pub clear_url: bool,
    #[serde(default)]
    pub telegram_chat_id: String,
    #[serde(default = "default_true")]
    pub notify_halt: bool,
    #[serde(default = "default_true")]
    pub notify_0dte_lockout: bool,
    #[serde(default = "default_true")]
    pub notify_daily_review: bool,
    #[serde(default = "default_true")]
    pub notify_weekly_review: bool,
    #[serde(default = "default_true")]
    pub notify_premarket_selfheal: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct WebhookSendResult {
    pub ok: bool,
    pub skipped: bool,
    pub status_code: u16,
    pub message: String,
}

pub(crate) fn build_curl_stdin_config(
    valid_url: &str,
    payload_json: &str,
) -> Result<String, String> {
    let url = valid_url.trim();
    if url.is_empty()
        || url
            .bytes()
            .any(|b| b < 0x20 || b == 0x7f || b == b'"' || b == b'\\')
    {
        return Err("Webhook URL 含非法控制字符或引号".to_string());
    }
    let escaped_body = payload_json
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\r', "\\r")
        .replace('\n', "\\n");
    Ok(format!(
        "url = \"{}\"\ndata-raw = \"{}\"\n",
        url, escaped_body
    ))
}

pub fn normalize_provider(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "feishu" | "lark" => "feishu".to_string(),
        "dingtalk" => "dingtalk".to_string(),
        "wecom" | "wechat" => "wecom".to_string(),
        "telegram" => "telegram".to_string(),
        _ => "custom".to_string(),
    }
}

pub fn mask_webhook_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let Some(rest) = trimmed.strip_prefix("https://") else {
        return "https://***".to_string();
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("***");
    let suffix: String = trimmed
        .chars()
        .rev()
        .take(4)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    format!("https://{}/••••{}", host, suffix)
}

pub fn build_provider_payload(
    provider: &str,
    telegram_chat_id: &str,
    event_kind: &str,
    title: &str,
    body: &str,
) -> serde_json::Value {
    let clean_title: String = title.chars().take(160).collect();
    let clean_body: String = body.chars().take(2400).collect();
    let text = format!("【FCOS × QTS】{}\n{}", clean_title, clean_body);
    match normalize_provider(provider).as_str() {
        "feishu" => serde_json::json!({
            "msg_type": "text",
            "content": { "text": text }
        }),
        "dingtalk" | "wecom" => serde_json::json!({
            "msgtype": "text",
            "text": { "content": text }
        }),
        "telegram" => serde_json::json!({
            "chat_id": telegram_chat_id.trim(),
            "text": text
        }),
        _ => {
            let epoch_secs = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            serde_json::json!({
                "source": "FCOS_QTS",
                "event_kind": event_kind,
                "title": clean_title,
                "body": clean_body,
                "sent_at_epoch_sec": epoch_secs,
            })
        }
    }
}

fn load_prefs() -> WebhookPrefs {
    let raw = crate::dpapi_get(DPAPI_WEBHOOK_PREFS_KEY);
    if raw.trim().is_empty() {
        return WebhookPrefs::default();
    }
    serde_json::from_str::<WebhookPrefs>(&raw).unwrap_or_default()
}

fn save_prefs(prefs: &WebhookPrefs) -> bool {
    let Ok(s) = serde_json::to_string(prefs) else {
        return false;
    };
    crate::dpapi_set(DPAPI_WEBHOOK_PREFS_KEY, &s)
}

fn event_enabled(prefs: &WebhookPrefs, event_kind: &str) -> bool {
    match event_kind.trim().to_ascii_lowercase().as_str() {
        "halt" => prefs.notify_halt,
        "lockout_0dte" => prefs.notify_0dte_lockout,
        "daily_review" => prefs.notify_daily_review,
        "weekly_review" => prefs.notify_weekly_review,
        "premarket_selfheal" => prefs.notify_premarket_selfheal,
        "test" => true,
        _ => true,
    }
}

#[tauri::command]
pub fn get_webhook_config() -> WebhookConfigView {
    let prefs = load_prefs();
    let url = crate::dpapi_get(DPAPI_WEBHOOK_URL_KEY);
    let has_url = !url.trim().is_empty();
    WebhookConfigView {
        enabled: prefs.enabled,
        provider: normalize_provider(&prefs.provider),
        telegram_chat_id: prefs.telegram_chat_id,
        has_url,
        masked_url: mask_webhook_url(&url),
        notify_halt: prefs.notify_halt,
        notify_0dte_lockout: prefs.notify_0dte_lockout,
        notify_daily_review: prefs.notify_daily_review,
        notify_weekly_review: prefs.notify_weekly_review,
        notify_premarket_selfheal: prefs.notify_premarket_selfheal,
    }
}

#[tauri::command]
pub fn save_webhook_config(input: WebhookConfigSaveInput) -> Result<WebhookConfigView, String> {
    if input.clear_url {
        let _ = crate::dpapi_set(DPAPI_WEBHOOK_URL_KEY, "");
    } else if let Some(ref raw_url) = input.webhook_url {
        let trimmed = raw_url.trim();
        if !trimmed.is_empty() {
            let valid = validate_public_https_url(trimmed)?;
            if !crate::dpapi_set(DPAPI_WEBHOOK_URL_KEY, &valid) {
                return Err("DPAPI 加密保存 Webhook URL 失败".to_string());
            }
        }
    }

    let provider = normalize_provider(&input.provider);
    let chat_id: String = input.telegram_chat_id.trim().chars().take(64).collect();
    if input.enabled && provider == "telegram" && chat_id.is_empty() {
        return Err("启用 Telegram 推送时必须填写有效的 Chat ID（如 -1001234567890）".to_string());
    }

    let prefs = WebhookPrefs {
        enabled: input.enabled,
        provider,
        telegram_chat_id: chat_id,
        notify_halt: input.notify_halt,
        notify_0dte_lockout: input.notify_0dte_lockout,
        notify_daily_review: input.notify_daily_review,
        notify_weekly_review: input.notify_weekly_review,
        notify_premarket_selfheal: input.notify_premarket_selfheal,
    };
    if !save_prefs(&prefs) {
        return Err("保存 Webhook 推送偏好失败".to_string());
    }
    Ok(get_webhook_config())
}

fn send_webhook_blocking(
    event_kind: String,
    title: String,
    body: String,
    force_test: bool,
) -> WebhookSendResult {
    let prefs = load_prefs();
    if !force_test && (!prefs.enabled || !event_enabled(&prefs, &event_kind)) {
        return WebhookSendResult {
            ok: true,
            skipped: true,
            status_code: 0,
            message: "Webhook 未启用或该事件类型已关闭，跳过投递".to_string(),
        };
    }
    let raw_url = crate::dpapi_get(DPAPI_WEBHOOK_URL_KEY);
    if raw_url.trim().is_empty() {
        return WebhookSendResult {
            ok: false,
            skipped: true,
            status_code: 0,
            message: "尚未配置加密 Webhook URL".to_string(),
        };
    }
    if normalize_provider(&prefs.provider) == "telegram" && prefs.telegram_chat_id.trim().is_empty() {
        return WebhookSendResult {
            ok: false,
            skipped: false,
            status_code: 0,
            message: "Telegram 通道缺少 Chat ID，请先填写并保存".to_string(),
        };
    }
    let valid_url = match validate_public_https_url(&raw_url) {
        Ok(u) => u,
        Err(e) => {
            return WebhookSendResult {
                ok: false,
                skipped: false,
                status_code: 0,
                message: format!("Webhook 安全拦截：{}", e),
            };
        }
    };
    let resolve_entry = match verify_dns_resolves_public(&valid_url) {
        Ok((host, pinned_ip)) => Some(format_curl_resolve_entry(&host, 443, pinned_ip)),
        Err(_) if crate::has_effective_https_proxy() => None,
        Err(e) => {
            return WebhookSendResult {
                ok: false,
                skipped: false,
                status_code: 0,
                message: format!("Webhook DNS 反 SSRF 拦截：{}", e),
            };
        }
    };
    let payload = build_provider_payload(
        &prefs.provider,
        &prefs.telegram_chat_id,
        &event_kind,
        &title,
        &body,
    );
    let payload_str = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
    let curl_cfg = match build_curl_stdin_config(&valid_url, &payload_str) {
        Ok(c) => c,
        Err(e) => {
            return WebhookSendResult {
                ok: false,
                skipped: false,
                status_code: 0,
                message: format!("Webhook 安全拦截：{}", e),
            };
        }
    };

    // 安全红线：Webhook URL 携带机器人密钥，严禁作为命令行参数传入，统一经 --config - 标准输入传递
    let mut args: Vec<&str> = vec![
        "-sS",
        "-X",
        "POST",
        "--proto",
        "=https",
        "--max-redirs",
        "0",
        "--max-filesize",
        "1048576",
        "--connect-timeout",
        "8",
        "--max-time",
        "12",
    ];
    if let Some(ref entry) = resolve_entry {
        args.push("--resolve");
        args.push(entry);
    }
    args.extend_from_slice(&[
        "-H",
        "Content-Type: application/json; charset=utf-8",
        "-w",
        "\n__HTTP_CODE__:%{http_code}",
        "--config",
        "-",
    ]);

    let mut cmd = Command::new("curl.exe");
    cmd.args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::apply_windows_proxy_env(&mut cmd);

    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return WebhookSendResult {
                ok: false,
                skipped: false,
                status_code: 0,
                message: format!("启动 curl 失败：{}", e),
            };
        }
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(curl_cfg.as_bytes());
    }
    let Some(output) = crate::wait_child_with_timeout(child, std::time::Duration::from_secs(15)) else {
        return WebhookSendResult {
            ok: false,
            skipped: false,
            status_code: 0,
            message: "Webhook 投递超时（>15s）".to_string(),
        };
    };
    let stdout_s = String::from_utf8_lossy(&output.stdout);
    let status_code = stdout_s
        .rsplit_once("__HTTP_CODE__:")
        .and_then(|(_, code)| code.trim().parse::<u16>().ok())
        .unwrap_or(0);
    if output.status.success() && (200..300).contains(&status_code) {
        WebhookSendResult {
            ok: true,
            skipped: false,
            status_code,
            message: format!("推送成功（HTTP {}）", status_code),
        }
    } else {
        WebhookSendResult {
            ok: false,
            skipped: false,
            status_code,
            message: format!(
                "推送失败（HTTP {}）：{}",
                status_code,
                String::from_utf8_lossy(&output.stderr)
                    .trim()
                    .chars()
                    .take(120)
                    .collect::<String>()
            ),
        }
    }
}

#[tauri::command]
pub async fn send_webhook_notification(
    event_kind: String,
    title: String,
    body: String,
    force_test: Option<bool>,
) -> WebhookSendResult {
    let ft = force_test.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        send_webhook_blocking(event_kind, title, body, ft)
    })
    .await
    .unwrap_or(WebhookSendResult {
        ok: false,
        skipped: false,
        status_code: 0,
        message: "Webhook 后台投递线程异常".to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_webhook_url_without_leaking_token() {
        let masked = mask_webhook_url("https://open.feishu.cn/open-apis/bot/v2/hook/secret-token-9876");
        assert!(masked.starts_with("https://open.feishu.cn/"));
        assert!(!masked.contains("secret-token"));
        assert!(masked.ends_with("9876"));
    }

    #[test]
    fn builds_provider_specific_payloads() {
        let feishu = build_provider_payload("feishu", "", "halt", "急停告警", "详情");
        assert_eq!(feishu["msg_type"], "text");
        assert!(feishu["content"]["text"].as_str().unwrap().contains("急停告警"));

        let ding = build_provider_payload("dingtalk", "", "daily_review", "盘后复盘", "OK");
        assert_eq!(ding["msgtype"], "text");
        assert!(ding["text"]["content"].as_str().unwrap().contains("盘后复盘"));

        let tg = build_provider_payload("telegram", "-1001234", "weekly_review", "周报", "内容");
        assert_eq!(tg["chat_id"], "-1001234");
    }

    #[test]
    fn ssrf_validator_rejects_internal_webhook_targets() {
        assert!(validate_public_https_url("http://open.feishu.cn/hook").is_err());
        assert!(validate_public_https_url("https://127.0.0.1/hook").is_err());
        assert!(validate_public_https_url("https://localhost/hook").is_err());
        assert!(validate_public_https_url("https://169.254.169.254/latest/meta-data").is_err());
        assert!(validate_public_https_url("https://open.feishu.cn/open-apis/bot/v2/hook/abc").is_ok());
    }

    #[test]
    fn formats_curl_config_stdin_safely_without_cli_secret() {
        let ok = build_curl_stdin_config(
            "https://open.feishu.cn/open-apis/bot/v2/hook/secret123",
            r#"{"msg_type":"text","content":{"text":"hello"}}"#,
        )
        .expect("valid webhook config");
        assert!(ok.contains("url = \"https://open.feishu.cn/open-apis/bot/v2/hook/secret123\""));
        assert!(ok.contains("data-raw = \"{\\\"msg_type\\\":\\\"text\\\""));
        assert!(build_curl_stdin_config(
            "https://open.feishu.cn/hook\"\noutput = \"C:/pwn",
            "{}"
        )
        .is_err());
    }
}
