//! Local-First Markdown + YAML Frontmatter 投研知识库（Obsidian 标准兼容，零外部依赖）。
//!
//! 将 FCOS 每日行情复盘、复盘经验库、研究资料与已核验高优情报双写落盘为标准 `.md` 文件
//! （含 YAML Frontmatter 与 `[[TICKER]]` 双向链接），存放于 `%LOCALAPPDATA%\FCOS\vault\`：
//! - 彻底突破 WebView `localStorage` 5–10 MB 上限；
//! - 严格路径消毒与原子写入（`.tmp` -> rename），永不写入任何 DPAPI 密钥、QTS 令牌或券商凭据；
//! - 可直接用 Obsidian / VS Code / 任意文本编辑器打开浏览与归档。

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Deserialize)]
pub struct VaultDailyNoteInput {
    pub id: String,
    pub date: String,
    pub title: String,
    pub tickers: String,
    pub author: String,
    pub prediction: String,
    pub analysis: String,
    pub actual: String,
    pub review_summary: String,
    pub hit_status: String,
    pub lesson_note: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct VaultResearchDocInput {
    pub id: String,
    pub title: String,
    pub ticker: String,
    pub category: String,
    pub date: String,
    pub summary: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct VaultExperienceInput {
    pub id: String,
    pub date: String,
    pub tickers: String,
    pub hit_status: String,
    pub lesson: String,
    pub agent: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct VaultBriefingInput {
    pub id: String,
    pub tier: String,
    pub category: String,
    pub title: String,
    pub tickers: Vec<String>,
    pub summary: String,
    pub source_name: String,
    pub source_url: String,
    pub published_at: String,
    pub verified: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MarkdownVaultSyncPayload {
    #[serde(default)]
    pub daily_notes: Vec<VaultDailyNoteInput>,
    #[serde(default)]
    pub research_docs: Vec<VaultResearchDocInput>,
    #[serde(default)]
    pub experiences: Vec<VaultExperienceInput>,
    #[serde(default)]
    pub briefings: Vec<VaultBriefingInput>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MarkdownVaultInfo {
    pub ok: bool,
    pub vault_dir: String,
    pub files_written: usize,
    pub total_md_files: usize,
    pub error: String,
}

pub fn default_vault_root() -> PathBuf {
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            // 与 DPAPI 密钥库 (%LOCALAPPDATA%\FCOS\secrets\) 彻底物理隔离，Obsidian 打开目录时绝不接触凭证文件
            return PathBuf::from(local).join("FCOS").join("research_vault");
        }
    }
    if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        if !home.trim().is_empty() {
            return PathBuf::from(home).join(".fcos").join("research_vault");
        }
    }
    PathBuf::from(".").join("fcos_research_vault")
}

/// 严格文件名消毒：仅保留 ASCII 字母/数字/下划线/短横线，彻底杜绝目录穿越。
pub fn safe_slug(raw: &str, fallback: &str) -> String {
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

fn single_line_clean(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if matches!(c, '\r' | '\n' | '\u{0085}' | '\u{2028}' | '\u{2029}') || c.is_control() {
                ' '
            } else {
                c
            }
        })
        .collect::<String>()
        .trim()
        .to_string()
}

fn yaml_quote(raw: &str) -> String {
    let single_line = single_line_clean(raw);
    let escaped = single_line.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{}\"", escaped)
}

fn safe_https_ref(raw: &str) -> String {
    let cleaned = single_line_clean(raw);
    if cleaned.starts_with("https://") && !cleaned.chars().any(|c| c.is_whitespace()) {
        cleaned
    } else {
        "未提供公网 HTTPS 来源".to_string()
    }
}

fn format_wikilinks(tickers: &[String]) -> String {
    let cleaned: Vec<String> = tickers
        .iter()
        .map(|t| t.trim().to_uppercase())
        .filter(|t| !t.is_empty() && t.len() <= 10)
        .map(|t| format!("[[{}]]", t))
        .collect();
    if cleaned.is_empty() {
        "无".to_string()
    } else {
        cleaned.join(" · ")
    }
}

fn split_tickers(raw: &str) -> Vec<String> {
    raw.split(|c: char| matches!(c, ',' | '，' | ' ' | '/' | ';'))
        .map(|s| s.trim().trim_start_matches('$').to_uppercase())
        .filter(|s| !s.is_empty() && s.len() <= 8)
        .collect()
}

static VAULT_WRITE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn atomic_write_if_changed(path: &Path, content: &str) -> Result<bool, String> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err("refuse_symlink_target".to_string());
        }
    }
    if let Some(parent) = path.parent() {
        if let Ok(pmeta) = fs::symlink_metadata(parent) {
            if pmeta.file_type().is_symlink() {
                return Err("refuse_symlink_dir".to_string());
            }
        }
    }
    if let Ok(existing) = fs::read_to_string(path) {
        if existing == content {
            return Ok(false);
        }
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create_dir_failed: {}", e))?;
    }
    let seq = VAULT_WRITE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = path.with_extension(format!("md.{}.{}.tmp", std::process::id(), seq));
    fs::write(&tmp, content.as_bytes()).map_err(|e| format!("write_tmp_failed: {}", e))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("rename_failed: {}", e)
    })?;
    Ok(true)
}

fn count_md_files_bounded(dir: &Path, depth: usize) -> usize {
    if depth > 6 {
        return 0;
    }
    let mut total = 0usize;
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        let Ok(meta) = fs::symlink_metadata(&p) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            total += count_md_files_bounded(&p, depth + 1);
        } else if meta.is_file() && p.extension().and_then(|e| e.to_str()) == Some("md") {
            total += 1;
        }
    }
    total
}

fn count_md_files(dir: &Path) -> usize {
    count_md_files_bounded(dir, 0)
}

pub fn sync_vault_to_dir(
    root: &Path,
    payload: &MarkdownVaultSyncPayload,
) -> Result<MarkdownVaultInfo, String> {
    fs::create_dir_all(root).map_err(|e| format!("vault_dir_error: {}", e))?;
    let mut written = 0usize;

    let readme = "# FCOS Local-First Research Vault\n\n\
        本目录由 FCOS 桌面端自动双写维护（Obsidian 标准 Markdown + YAML Frontmatter + `[[TICKER]]` 双向链接）。\n\n\
        - `daily_notes/`：每日美股行情预判与盘后复盘\n\
        - `research_docs/`：企业研报与产业链调研资料\n\
        - `experience_bank/`：智能体与人工沉淀的复盘经验准则\n\
        - `briefings/`：高优已核验市场情报档案\n\n\
        > 安全声明：本目录严禁写入任何 API 密钥、DPAPI 凭据、QTS 令牌或券商账户信息。\n";
    if atomic_write_if_changed(&root.join("README.md"), readme)? {
        written += 1;
    }

    for n in payload.daily_notes.iter().take(200) {
        let tks = split_tickers(&n.tickers);
        let fname = format!(
            "{}-{}.md",
            safe_slug(&n.date, "note"),
            safe_slug(&n.id, "item")
        );
        let md = format!(
            "---\ntype: daily_note\nid: {}\ndate: {}\nauthor: {}\nhit_status: {}\ntickers: [{}]\ntags: [fcos, daily_review]\n---\n\n# {}\n\n- 关联标的：{}\n- 预判结论：{}\n\n## 深度分析\n{}\n\n## 盘后实际走势与复盘\n- 实际走势：{}\n- 复盘总结：{}\n- 经验沉淀：{}\n",
            yaml_quote(&n.id),
            yaml_quote(&n.date),
            yaml_quote(&n.author),
            yaml_quote(&n.hit_status),
            tks.iter().map(|t| yaml_quote(t)).collect::<Vec<_>>().join(", "),
            single_line_clean(&n.title),
            format_wikilinks(&tks),
            single_line_clean(&n.prediction),
            n.analysis.trim(),
            n.actual.trim(),
            n.review_summary.trim(),
            n.lesson_note.trim(),
        );
        if atomic_write_if_changed(&root.join("daily_notes").join(fname), &md)? {
            written += 1;
        }
    }

    for d in payload.research_docs.iter().take(200) {
        let tks = split_tickers(&d.ticker);
        let fname = format!(
            "{}-{}.md",
            safe_slug(&d.ticker, "DOC"),
            safe_slug(&d.id, "item")
        );
        let md = format!(
            "---\ntype: research_doc\nid: {}\ndate: {}\ncategory: {}\ntickers: [{}]\ntags: [fcos, research]\n---\n\n# {}\n\n- 关联标的：{}\n- 分类：{}\n\n## 核心摘要\n{}\n",
            yaml_quote(&d.id),
            yaml_quote(&d.date),
            yaml_quote(&d.category),
            tks.iter().map(|t| yaml_quote(t)).collect::<Vec<_>>().join(", "),
            single_line_clean(&d.title),
            format_wikilinks(&tks),
            single_line_clean(&d.category),
            d.summary.trim(),
        );
        if atomic_write_if_changed(&root.join("research_docs").join(fname), &md)? {
            written += 1;
        }
    }

    for e in payload.experiences.iter().take(200) {
        let tks = split_tickers(&e.tickers);
        let fname = format!(
            "{}-{}.md",
            safe_slug(&e.date, "exp"),
            safe_slug(&e.id, "item")
        );
        let md = format!(
            "---\ntype: experience\nid: {}\ndate: {}\nagent: {}\nhit_status: {}\ntickers: [{}]\ntags: [fcos, playbook]\n---\n\n# 复盘经验 ({})\n\n- 关联标的：{}\n- 命中状态：{}\n\n{}\n",
            yaml_quote(&e.id),
            yaml_quote(&e.date),
            yaml_quote(&e.agent),
            yaml_quote(&e.hit_status),
            tks.iter().map(|t| yaml_quote(t)).collect::<Vec<_>>().join(", "),
            e.date.trim(),
            format_wikilinks(&tks),
            e.hit_status.trim(),
            e.lesson.trim(),
        );
        if atomic_write_if_changed(&root.join("experience_bank").join(fname), &md)? {
            written += 1;
        }
    }

    for b in payload
        .briefings
        .iter()
        .filter(|b| b.verified || b.tier == "S1")
        .take(120)
    {
        let fname = format!(
            "{}-{}.md",
            safe_slug(&b.tier, "S2"),
            safe_slug(&b.id, "intel")
        );
        let md = format!(
            "---\ntype: briefing\nid: {}\ntier: {}\ncategory: {}\nverified: {}\npublished_at: {}\nsource: {}\ntickers: [{}]\ntags: [fcos, intel]\n---\n\n# {}\n\n- 关联标的：{}\n- 来源：{} ({})\n\n## 情报摘要\n{}\n",
            yaml_quote(&b.id),
            yaml_quote(&b.tier),
            yaml_quote(&b.category),
            b.verified,
            yaml_quote(&b.published_at),
            yaml_quote(&b.source_name),
            b.tickers.iter().map(|t| yaml_quote(t)).collect::<Vec<_>>().join(", "),
            single_line_clean(&b.title),
            format_wikilinks(&b.tickers),
            single_line_clean(&b.source_name),
            safe_https_ref(&b.source_url),
            b.summary.trim(),
        );
        if atomic_write_if_changed(&root.join("briefings").join(fname), &md)? {
            written += 1;
        }
    }

    let total_md = count_md_files(root);
    Ok(MarkdownVaultInfo {
        ok: true,
        vault_dir: root.to_string_lossy().to_string(),
        files_written: written,
        total_md_files: total_md,
        error: String::new(),
    })
}

#[tauri::command]
pub async fn sync_markdown_vault(payload: MarkdownVaultSyncPayload) -> MarkdownVaultInfo {
    let root = default_vault_root();
    tauri::async_runtime::spawn_blocking(move || match sync_vault_to_dir(&root, &payload) {
        Ok(info) => info,
        Err(e) => MarkdownVaultInfo {
            ok: false,
            vault_dir: root.to_string_lossy().to_string(),
            files_written: 0,
            total_md_files: 0,
            error: e,
        },
    })
    .await
    .unwrap_or_else(|_| MarkdownVaultInfo {
        ok: false,
        vault_dir: String::new(),
        files_written: 0,
        total_md_files: 0,
        error: "Markdown Vault 同步线程异常".to_string(),
    })
}

#[tauri::command]
pub async fn get_markdown_vault_info() -> MarkdownVaultInfo {
    let root = default_vault_root();
    tauri::async_runtime::spawn_blocking(move || {
        let total = if root.exists() {
            count_md_files(&root)
        } else {
            0
        };
        MarkdownVaultInfo {
            ok: true,
            vault_dir: root.to_string_lossy().to_string(),
            files_written: 0,
            total_md_files: total,
            error: String::new(),
        }
    })
    .await
    .unwrap_or(MarkdownVaultInfo {
        ok: false,
        vault_dir: String::new(),
        files_written: 0,
        total_md_files: 0,
        error: "读取 Vault 状态失败".to_string(),
    })
}

#[derive(Debug, Clone, Serialize)]
pub struct ScannedVaultDoc {
    pub id: String,
    pub title: String,
    pub ticker: String,
    pub category: String,
    pub date: String,
    pub summary: String,
    pub rel_path: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct MarkdownVaultScanResult {
    pub ok: bool,
    pub vault_dir: String,
    pub docs: Vec<ScannedVaultDoc>,
    pub error: String,
}

fn parse_markdown_doc_file(root: &Path, path: &Path) -> Option<ScannedVaultDoc> {
    let meta = fs::metadata(path).ok()?;
    if meta.len() == 0 || meta.len() > 256 * 1024 {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let mut fm_title = String::new();
    let mut fm_ticker = String::new();
    let mut fm_category = String::new();
    let mut fm_date = String::new();
    let mut body = trimmed;

    if let Some(rest) = trimmed.strip_prefix("---") {
        if let Some(end_idx) = rest.find("\n---") {
            let fm_block = &rest[..end_idx];
            body = rest[end_idx + 4..].trim();
            for line in fm_block.lines() {
                if let Some((k, v)) = line.split_once(':') {
                    let key = k.trim().to_ascii_lowercase();
                    let val = v.trim().trim_matches('"').trim_matches('\'').trim();
                    match key.as_str() {
                        "title" if !val.is_empty() => fm_title = val.to_string(),
                        "ticker" | "tickers" | "symbol" if !val.is_empty() => {
                            fm_ticker = val.to_uppercase();
                        }
                        "category" if !val.is_empty() => fm_category = val.to_string(),
                        "date" if !val.is_empty() => fm_date = val.chars().take(10).collect(),
                        _ => {}
                    }
                }
            }
        }
    }

    // Extract title from first `# heading` or file stem
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("obsidian-note")
        .to_string();
    let heading_title = body
        .lines()
        .find_map(|l| l.trim().strip_prefix("# ").map(|t| t.trim().to_string()))
        .unwrap_or_default();
    let title = if !fm_title.is_empty() {
        fm_title
    } else if !heading_title.is_empty() {
        heading_title
    } else {
        stem.clone()
    };

    // Extract [[TICKER]] wikilinks if frontmatter ticker is empty
    if fm_ticker.is_empty() {
        let mut found: Vec<String> = Vec::new();
        let mut rest = raw.as_str();
        while let Some(s) = rest.find("[[") {
            let after = &rest[s + 2..];
            if let Some(e) = after.find("]]") {
                let cand = after[..e].trim();
                if !cand.is_empty()
                    && cand.len() <= 6
                    && cand.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
                    && cand.chars().any(|c| c.is_ascii_uppercase())
                {
                    if !found.contains(&cand.to_string()) {
                        found.push(cand.to_string());
                    }
                }
                rest = &after[e + 2..];
            } else {
                break;
            }
        }
        if !found.is_empty() {
            fm_ticker = found.into_iter().take(4).collect::<Vec<_>>().join(", ");
        } else {
            fm_ticker = "MACRO".to_string();
        }
    }

    let rel_path = path
        .strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/");
    let id = format!("vault-{}", safe_slug(&rel_path, "note"));
    let summary: String = body.chars().take(6000).collect();
    if summary.trim().is_empty() {
        return None;
    }

    Some(ScannedVaultDoc {
        id,
        title: title.chars().take(120).collect(),
        ticker: fm_ticker,
        category: if fm_category.is_empty() {
            "产业链调研".to_string()
        } else {
            fm_category
        },
        date: fm_date,
        summary,
        rel_path,
    })
}

fn scan_vault_dir_docs(root: &Path) -> Vec<ScannedVaultDoc> {
    const MAX_SCAN_DEPTH: usize = 6;
    let mut out = Vec::new();
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        if depth > MAX_SCAN_DEPTH {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            // 安全防线：仅检查 symlink_metadata，严禁跟随符号链接跳出 Vault 目录或死循环
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                // Skip auto-exported FCOS folders that already live in localStorage
                let low = name.to_ascii_lowercase();
                if matches!(
                    low.as_str(),
                    "daily_notes" | "experience_bank" | "experiences" | "research_docs" | "briefings"
                ) {
                    continue;
                }
                if depth < MAX_SCAN_DEPTH {
                    stack.push((path, depth + 1));
                }
            } else if meta.is_file() {
                if name.eq_ignore_ascii_case("README.md") {
                    continue;
                }
                let ext = path
                    .extension()
                    .and_then(|s| s.to_str())
                    .map(|s| s.to_ascii_lowercase())
                    .unwrap_or_default();
                if ext == "md" || ext == "txt" {
                    if let Some(doc) = parse_markdown_doc_file(root, &path) {
                        out.push(doc);
                        if out.len() >= 60 {
                            return out;
                        }
                    }
                }
            }
        }
    }
    out
}

/// 反向扫描本地 Markdown Vault 目录中用户放入的 `.md`/`.txt` 研报与 Obsidian 笔记，实现双向知识互通。
#[tauri::command]
pub async fn scan_markdown_vault_docs() -> MarkdownVaultScanResult {
    let root = default_vault_root();
    tauri::async_runtime::spawn_blocking(move || {
        if !root.exists() {
            let _ = fs::create_dir_all(root.join("inbox"));
            return MarkdownVaultScanResult {
                ok: true,
                vault_dir: root.to_string_lossy().to_string(),
                docs: Vec::new(),
                error: String::new(),
            };
        }
        let _ = fs::create_dir_all(root.join("inbox"));
        let docs = scan_vault_dir_docs(&root);
        MarkdownVaultScanResult {
            ok: true,
            vault_dir: root.to_string_lossy().to_string(),
            docs,
            error: String::new(),
        }
    })
    .await
    .unwrap_or(MarkdownVaultScanResult {
        ok: false,
        vault_dir: String::new(),
        docs: Vec::new(),
        error: "反向扫描 Markdown Vault 失败".to_string(),
    })
}

#[tauri::command]
pub async fn open_markdown_vault_dir() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let root = default_vault_root();
        fs::create_dir_all(&root).map_err(|e| format!("create_dir_failed: {}", e))?;
        let path_str = root.to_string_lossy().to_string();
        #[cfg(target_os = "windows")]
        {
            std::process::Command::new("explorer.exe")
                .arg(&path_str)
                .spawn()
                .map_err(|e| format!("open_explorer_failed: {}", e))?;
        }
        Ok(path_str)
    })
    .await
    .map_err(|e| format!("join_failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_slug_blocks_path_traversal() {
        assert_eq!(safe_slug("../../etc/passwd", "x"), "etc_passwd");
        assert_eq!(safe_slug("..", "fallback"), "fallback");
        assert_eq!(safe_slug("NVDA-2026_12", "x"), "NVDA-2026_12");
    }

    #[test]
    fn sync_vault_writes_obsidian_frontmatter_and_wikilinks() {
        let tmp = std::env::temp_dir().join(format!(
            "fcos_md_vault_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);
        let payload = MarkdownVaultSyncPayload {
            daily_notes: vec![VaultDailyNoteInput {
                id: "note-1".to_string(),
                date: "2026-12-02".to_string(),
                title: "AI 算力主线观察".to_string(),
                tickers: "NVDA, TSM".to_string(),
                author: "研究总管".to_string(),
                prediction: "偏强".to_string(),
                analysis: "CoWoS 产能紧张".to_string(),
                actual: "NVDA +2.4%".to_string(),
                review_summary: "命中".to_string(),
                hit_status: "hit".to_string(),
                lesson_note: "紧盯量价共振".to_string(),
            }],
            research_docs: vec![],
            experiences: vec![],
            briefings: vec![],
        };
        let info = sync_vault_to_dir(&tmp, &payload).expect("sync ok");
        assert!(info.ok);
        assert_eq!(info.files_written, 2); // README + note-1
        assert_eq!(info.total_md_files, 2);
        let note_md =
            fs::read_to_string(tmp.join("daily_notes").join("2026-12-02-note-1.md")).unwrap();
        assert!(note_md.contains("type: daily_note"));
        assert!(note_md.contains("[[NVDA]] · [[TSM]]"));
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn scan_vault_dir_reads_external_obsidian_notes_and_skips_auto_exports() {
        let tmp = std::env::temp_dir().join(format!(
            "fcos_md_vault_scan_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("inbox")).unwrap();
        fs::create_dir_all(tmp.join("daily_notes")).unwrap();
        fs::write(tmp.join("README.md"), "# Auto Readme").unwrap();
        fs::write(tmp.join("daily_notes").join("2026-12-01.md"), "auto daily").unwrap();
        fs::write(
            tmp.join("inbox").join("blackwell_thesis.md"),
            "---\ntitle: Blackwell Supply Deep Dive\ndate: 2026-12-20\n---\n# Ignored\nKey thesis on [[NVDA]] and [[AVGO]] HBM4 ramp.",
        )
        .unwrap();

        let scanned = scan_vault_dir_docs(&tmp);
        assert_eq!(scanned.len(), 1);
        assert_eq!(scanned[0].title, "Blackwell Supply Deep Dive");
        assert_eq!(scanned[0].ticker, "NVDA, AVGO");
        assert_eq!(scanned[0].date, "2026-12-20");
        assert!(scanned[0].summary.contains("HBM4 ramp"));
        let _ = fs::remove_dir_all(&tmp);
    }
}
